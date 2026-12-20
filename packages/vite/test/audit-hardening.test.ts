// @vitest-environment node
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  acquireFileLock,
  computeOccConflictDiff,
  lockPathForFile,
  resolveWorkspacePath,
  withFileLockSync,
  writeFileAtomic,
} from '../src/oumv-contract.js';
import {
  resolveWorkspacePath as mcpResolveWorkspacePath,
} from '../../mcp/src/oumv-contract.js';
import { isSensitiveField } from '../src/sensitive-field.js';
import { idempotencyFingerprint } from '../src/idempotency.js';
import { createReactOumvController } from '../src/react-rpc.js';
import { attachStreamTransports } from '../src/streams.js';
import { tokensafeUi } from '../src/plugin.js';
import { BridgeBroker } from '@tokensafe-ui/core';
import { createVueAdapter } from '../../oumv/src/vue.js';
import { createBridgeMiddleware } from '../../tokensafe-ui/src/angular-builder/index.js';

const FIXTURE_PATH = path.resolve(__dirname, '../../../../oumv/fixtures/sensitive-paths.json');
const SENSITIVE_VECTORS: Array<{ path: string; expect: 'allow' | 'deny' }> = fs.existsSync(FIXTURE_PATH)
  ? JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf-8')).vectors
  : [
      { path: '.env', expect: 'deny' },
      { path: 'config/.env.local', expect: 'deny' },
      { path: '.env.example', expect: 'allow' },
      { path: 'deploy/.env.sample', expect: 'allow' },
      { path: '.env.template', expect: 'allow' },
      { path: '.git/config', expect: 'deny' },
      { path: '.tokensafe/keys/signing.json', expect: 'deny' },
      { path: '.npmrc', expect: 'deny' },
      { path: '.pypirc', expect: 'deny' },
      { path: '.netrc', expect: 'deny' },
      { path: 'credentials.json', expect: 'deny' },
      { path: 'service_account.json', expect: 'deny' },
      { path: 'config/secrets.json', expect: 'deny' },
      { path: 'config/secrets.yaml', expect: 'deny' },
      { path: 'config/secrets.yml', expect: 'deny' },
      { path: 'keys/id_rsa', expect: 'deny' },
      { path: 'keys/id_dsa', expect: 'deny' },
      { path: 'keys/id_ecdsa', expect: 'deny' },
      { path: 'keys/id_ed25519', expect: 'deny' },
      { path: 'certs/server.pem', expect: 'deny' },
      { path: 'certs/private.key', expect: 'deny' },
      { path: 'certs/bundle.p12', expect: 'deny' },
      { path: 'certs/bundle.pfx', expect: 'deny' },
      { path: 'certs/trust.jks', expect: 'deny' },
      { path: 'certs/app.keystore', expect: 'deny' },
      { path: 'src/app.ts', expect: 'allow' },
    ];

function makeMaskFrame(opcode: number, payload: Buffer, fin = true): Buffer {
  const mask = Buffer.from([0x11, 0x22, 0x33, 0x44]);
  const b0 = (fin ? 0x80 : 0) | opcode;
  const header = payload.length < 126
    ? Buffer.from([b0, 0x80 | payload.length])
    : (() => {
        const h = Buffer.alloc(4);
        h[0] = b0;
        h[1] = 0x80 | 126;
        h.writeUInt16BE(payload.length, 2);
        return h;
      })();
  const masked = Buffer.from(payload.map((b, i) => b ^ mask[i % 4]));
  return Buffer.concat([header, mask, masked]);
}

describe('audit hardening — canonical contracts & security', () => {
  let root: string;
  let home: string;
  const origHome = process.env.TOKENSAFE_HOME;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'oumv-audit-root-'));
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'oumv-audit-home-'));
    process.env.TOKENSAFE_HOME = home;
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'audit-app' }));
  });

  afterEach(() => {
    if (origHome === undefined) delete process.env.TOKENSAFE_HOME;
    else process.env.TOKENSAFE_HOME = origHome;
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('matches all canonical sensitive-paths.json vectors in both vite and mcp shims', () => {
    for (const vec of SENSITIVE_VECTORS) {
      if (vec.expect === 'deny') {
        expect(() => resolveWorkspacePath(vec.path, root), `vite deny ${vec.path}`).toThrow(/SECURITY_VIOLATION/);
        expect(() => mcpResolveWorkspacePath(vec.path, root), `mcp deny ${vec.path}`).toThrow(/SECURITY_VIOLATION/);
      } else {
        expect(() => resolveWorkspacePath(vec.path, root), `vite allow ${vec.path}`).not.toThrow();
        expect(() => mcpResolveWorkspacePath(vec.path, root), `mcp allow ${vec.path}`).not.toThrow();
      }
    }
  });

  it('uses canonical cross-language lockfile path, preserves mode, and reclaims dead-PID locks', async () => {
    const file = path.join(root, 'src', 'Comp.tsx');
    writeFileAtomic(file, 'export const A = "привет";\n', 0o750);
    expect(fs.statSync(file).mode & 0o777).toBe(0o750);

    const lockPath = lockPathForFile(file);
    expect(lockPath.startsWith(path.join(home, 'locks'))).toBe(true);
    expect(path.basename(lockPath)).toMatch(/^[0-9a-f]{16}\.lock$/);

    // Plant a stale lock owned by a non-existent PID
    fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 99999999, startedAt: Date.now() - 120_000, token: 'dead' }));

    const release = await acquireFileLock(root, file, { timeoutMs: 1000 });
    const meta = JSON.parse(fs.readFileSync(lockPath, 'utf-8'));
    expect(meta.pid).toBe(process.pid);
    expect(meta.token).not.toBe('dead');
    release();
    expect(fs.existsSync(lockPath)).toBe(false);

    // Owner-token check: sync lock creates & cleans up cleanly
    const result = withFileLockSync(file, () => {
      expect(fs.existsSync(lockPath)).toBe(true);
      return 'ok';
    });
    expect(result).toBe('ok');
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it('enforces checkSecretLeak on create, patch, symbol, and Vue create', async () => {
    const secret = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
    const appPath = path.join(root, 'src', 'App.tsx');
    const initial = 'export function App() {\n  return <div>ok</div>;\n}\n';
    fs.writeFileSync(appPath, initial);
    const ver = 'sha256:' + crypto.createHash('sha256').update(initial).digest('hex');

    const ctrl = createReactOumvController({ rootDir: root });
    const hs = await ctrl.handleRpcPayload({ jsonrpc: '2.0', id: 1, method: 'oumv/handshake' });
    const sessionId = hs.body.result.sessionId;

    const createRes = await ctrl.handleRpcPayload({
      jsonrpc: '2.0', id: 2, method: 'oumv/applyEdit',
      params: { sessionId, path: 'src/Leak.tsx', mode: 'create', replacement: `export const t = "${secret}";\n` },
    });
    expect(createRes.body.error?.code).toBe(-32003);
    expect(fs.existsSync(path.join(root, 'src', 'Leak.tsx'))).toBe(false);

    const patchRes = await ctrl.handleRpcPayload({
      jsonrpc: '2.0', id: 3, method: 'oumv/applyEdit',
      params: {
        sessionId, path: 'src/App.tsx', mode: 'patch', expectedVersion: ver,
        hunks: [{ target: '<div>ok</div>', replacement: `<div>${secret}</div>` }],
      },
    });
    expect(patchRes.body.error?.code).toBe(-32003);

    const symRes = await ctrl.handleRpcPayload({
      jsonrpc: '2.0', id: 4, method: 'oumv/applyEdit',
      params: {
        sessionId, path: 'src/App.tsx', mode: 'symbol', symbol: 'App', expectedVersion: ver,
        replacement: `export function App() { return "${secret}"; }`,
      },
    });
    expect(symRes.body.error?.code).toBe(-32003);

    // Vue create
    const vueAdapter = createVueAdapter({ projectRoot: root });
    await expect(
      vueAdapter.applyEdit({
        path: 'src/Leak.vue',
        mode: 'create',
        replacement: `<template><div>${secret}</div></template>`,
      })
    ).rejects.toThrow(/SECURITY_VIOLATION/);
  });

  it('checks expectedVersion before hunk/symbol parsing, enforces mutate=false before idempotency replay, and validates semver', async () => {
    const appPath = path.join(root, 'src', 'App.tsx');
    const initial = 'export function App() { return 1; }\n';
    fs.writeFileSync(appPath, initial);
    const ver = 'sha256:' + crypto.createHash('sha256').update(initial).digest('hex');

    const ctrl = createReactOumvController({ rootDir: root, sessionToken: 'tok-a' });
    const badSemver = await ctrl.handleRpcPayload({
      jsonrpc: '2.0', id: 1, method: 'oumv/handshake', params: { protocolVersion: '1.-1.0' },
    });
    expect(badSemver.body.error?.code).toBe(-32006);

    const hs = await ctrl.handleRpcPayload({ jsonrpc: '2.0', id: 2, method: 'oumv/handshake' });
    const sessionId = hs.body.result.sessionId;

    // Binding mismatch must NOT evict the legitimate session
    const ctrlOther = createReactOumvController({ rootDir: root, sessionToken: 'tok-b' });
    const dis = await ctrlOther.handleRpcPayload({
      jsonrpc: '2.0', id: 3, method: 'oumv/disconnect', params: { sessionId },
    });
    expect(dis.body.result.closed).toBe(false);

    // Stale expectedVersion wins over missing hunk/symbol
    const stalePatch = await ctrl.handleRpcPayload({
      jsonrpc: '2.0', id: 4, method: 'oumv/applyEdit',
      params: {
        sessionId, path: 'src/App.tsx', mode: 'patch', expectedVersion: 'sha256:stale',
        hunks: [{ target: 'DOES_NOT_EXIST', replacement: 'x' }],
      },
    });
    expect(stalePatch.body.error?.code).toBe(-32001);

    const staleSym = await ctrl.handleRpcPayload({
      jsonrpc: '2.0', id: 5, method: 'oumv/applyEdit',
      params: {
        sessionId, path: 'src/App.tsx', mode: 'symbol', symbol: 'NoSuchSymbol',
        expectedVersion: 'sha256:stale', replacement: 'export function X() {}',
      },
    });
    expect(staleSym.body.error?.code).toBe(-32001);

    // Keyed edit succeeds, then policy disables mutate -> replay MUST be refused with -32007
    const okEdit = await ctrl.handleRpcPayload({
      jsonrpc: '2.0', id: 6, method: 'oumv/applyEdit',
      params: {
        sessionId, idempotencyKey: 'k1', path: 'src/App.tsx', mode: 'replace',
        expectedVersion: ver, replacement: 'export function App() { return 2; }\n',
      },
    });
    expect(okEdit.body.result?.status).toBe('APPLIED');

    fs.mkdirSync(path.join(root, '.tokensafe'), { recursive: true });
    fs.writeFileSync(path.join(root, '.tokensafe', 'oumv.json'), JSON.stringify({ permissions: { mutate: false } }));

    const blockedReplay = await ctrl.handleRpcPayload({
      jsonrpc: '2.0', id: 7, method: 'oumv/applyEdit',
      params: {
        sessionId, idempotencyKey: 'k1', path: 'src/App.tsx', mode: 'replace',
        expectedVersion: ver, replacement: 'export function App() { return 2; }\n',
      },
    });
    expect(blockedReplay.body.error?.code).toBe(-32007);
  });

  it('blocks URL-encoded, double-encoded, dot-segment, and backslash /.tokensafe/ bypasses in Angular builder', async () => {
    const mw = createBridgeMiddleware({
      rootDir: root,
      clientCode: 'export {};',
      requireAuth: false,
      createController: () => ({ handleRpcPayload: async () => ({ statusCode: 200, body: {} }) }),
    });

    const hit = async (method: string, url: string, headers: Record<string, string> = {}) => {
      const req: any = new EventEmitter();
      req.method = method;
      req.url = url;
      req.headers = { host: 'localhost:4200', ...headers };
      req.destroy = () => {};
      req.pause = () => {};
      const res: any = new EventEmitter();
      res.status = 0;
      res.writeHead = (s: number) => { res.status = s; };
      res.write = () => true;
      res.end = () => {};
      mw(req, res, () => { res.status = 999; });
      await new Promise((r) => setImmediate(() => { req.emit('end'); setTimeout(r, 15); }));
      return res.status;
    };

    expect(await hit('GET', '/%2etokensafe/runtime.json')).toBe(404);
    expect(await hit('GET', '/%252etokensafe/runtime.json')).toBe(404);
    expect(await hit('GET', '/a/../.tokensafe/runtime.json')).toBe(404);
    expect(await hit('GET', '/.tokensafe%5cruntime.json')).toBe(404);
    expect(await hit('GET', '/%E0%A4%A')).toBe(400);
    expect(await hit('POST', '/__oumv/rpc')).toBe(415);
  });

  it('hardens sensitive-field, idempotency deep sort/cycles/BigInt, BridgeBroker eviction, and native nonLoopbackWithoutAuth', async () => {
    expect(isSensitiveField({ tagName: 'INPUT', type: 'PASSWORD', id: '', getAttribute: () => '' })).toBe(true);
    expect(isSensitiveField({ tagName: 'INPUT', type: 'text', id: '', getAttribute: (k: string) => (k === 'autocomplete' ? 'section-billing cc-number' : '') })).toBe(true);
    for (const name of ['otp_code', 'totp', 'mfa_pin', 'csrf_token', 'client_secret', 'private_key', 'access_key', 'passcode']) {
      expect(isSensitiveField({ tagName: 'INPUT', type: 'text', id: '', getAttribute: (k: string) => (k === 'name' ? name : '') }), name).toBe(true);
    }

    const a = idempotencyFingerprint({ nested: { z: 1, a: 2 }, big: BigInt(42) });
    const b = idempotencyFingerprint({ big: BigInt(42), nested: { a: 2, z: 1 } });
    expect(a).toBe(b);
    const cyc: any = { x: 1 };
    cyc.self = cyc;
    expect(() => idempotencyFingerprint(cyc)).not.toThrow();

    const diff = computeOccConflictDiff('line1\nold\nline3', 'line1\nnew\nline3');
    expect(diff.changedLines).toEqual([2]);
    expect(diff.compactDiff).toContain('L2:');

    const broker = new BridgeBroker({ maxSessions: 1 });
    const s1 = broker.register('http://localhost/', 'Tab 1');
    broker.openStream(s1.sessionId, s1.token, () => {});
    broker.markSnapshot(s1.sessionId, s1.token);
    expect(broker.isConnected(s1.sessionId)).toBe(true);
    expect(() => broker.register('http://evil/', 'Flood')).toThrow(/capacity/i);
    expect(broker.isConnected(s1.sessionId)).toBe(true);

    // Native Vite nonLoopbackWithoutAuth returns 403
    const plugin: any = tokensafeUi({ requireAuth: false });
    plugin.configResolved({ command: 'serve', root });
    const handlers = new Map<string, any>();
    const httpServer = Object.assign(new EventEmitter(), { address: () => null });
    plugin.configureServer({
      config: { root, server: { host: '0.0.0.0', port: 5173 } },
      ws: { on: () => {}, send: () => {} },
      middlewares: { use: (r: string, h: any) => handlers.set(r, h) },
      httpServer,
    });
    const status = await new Promise<number>((resolve) => {
      const req: any = new EventEmitter();
      req.method = 'POST';
      req.url = '/';
      req.headers = { host: '127.0.0.1:5173', 'content-type': 'application/json' };
      const res: any = { statusCode: 200, setHeader() {}, end() { resolve(this.statusCode); } };
      handlers.get('/__oumv/rpc')(req, res);
    });
    expect(status).toBe(403);
    httpServer.emit('close');
  });

  it('hardens WS upgrade headers, binary pong echo, invalid UTF-8 1007, and interleaved fragments 1002', async () => {
    const httpServer = new EventEmitter() as any;
    const detach = attachStreamTransports({
      middlewares: { use: () => {} },
      httpServer,
      ssePaths: ['/__oumv/events'],
      wsPaths: ['/__oumv/rpc'],
      authorize: () => true,
      getTracesSince: () => [],
      handleRpcPayload: async () => ({ statusCode: 200, body: { jsonrpc: '2.0', id: 1, result: {} } }),
    });

    const makeSocket = () => {
      const written: Buffer[] = [];
      const sock: any = new EventEmitter();
      sock.writableLength = 0;
      sock.write = (buf: any) => { written.push(Buffer.isBuffer(buf) ? buf : Buffer.from(buf)); return true; };
      sock.end = () => sock.emit('close');
      sock.destroy = () => sock.emit('close');
      return { sock, written };
    };

    // Missing upgrade / version -> 400
    const bad = makeSocket();
    httpServer.emit('upgrade', { url: '/__oumv/rpc', headers: { host: '127.0.0.1:5173', 'sec-websocket-key': 'abc' } }, bad.sock);
    expect(Buffer.concat(bad.written).toString()).toContain('400 Bad Request');

    // Binary ping echoes exact bytes
    const good = makeSocket();
    httpServer.emit('upgrade', {
      url: '/__oumv/rpc',
      headers: { host: '127.0.0.1:5173', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' },
    }, good.sock);
    const bin = Buffer.from([0xff, 0xfe, 0x00, 0x80]);
    good.sock.emit('data', makeMaskFrame(0x9, bin));
    const pong = good.written[good.written.length - 1];
    expect(pong[0]).toBe(0x8a);
    expect(pong.subarray(2)).toEqual(bin);

    // Invalid UTF-8 text frame -> close 1007
    good.sock.emit('data', makeMaskFrame(0x1, Buffer.from([0xff, 0xfe])));
    const close1007 = good.written[good.written.length - 1];
    expect(close1007[0]).toBe(0x88);
    expect(close1007.readUInt16BE(2)).toBe(1007);

    // Interleaved fragment -> close 1002
    const frag = makeSocket();
    httpServer.emit('upgrade', {
      url: '/__oumv/rpc',
      headers: { host: '127.0.0.1:5173', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' },
    }, frag.sock);
    frag.sock.emit('data', makeMaskFrame(0x1, Buffer.from('hi'), false));
    frag.sock.emit('data', makeMaskFrame(0x1, Buffer.from('interleave'), true));
    const close1002 = frag.written[frag.written.length - 1];
    expect(close1002[0]).toBe(0x88);
    expect(close1002.readUInt16BE(2)).toBe(1002);

    detach();
  });
});
