// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { attachStreamTransports } from '../src/streams.js';
import { createReactOumvController, tokensafeReact } from '../src/index.js';
import { checkSecretLeak, computeContentVersion } from '../src/oumv-contract.js';
import { rpcCall } from './helpers/rpc-call.js';

function maskClientFrame(text: string): Buffer {
  const payload = Buffer.from(text, 'utf-8');
  const mask = Buffer.from([0x12, 0x34, 0x56, 0x78]);
  let header: Buffer;
  if (payload.length < 126) {
    header = Buffer.from([0x81, 0x80 | payload.length]);
  } else if (payload.length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  const masked = Buffer.allocUnsafe(payload.length);
  for (let i = 0; i < payload.length; i += 1) {
    masked[i] = payload[i] ^ mask[i & 3];
  }
  return Buffer.concat([header, mask, masked]);
}

function makeFakeSocket() {
  const socket: any = new EventEmitter();
  socket.written = [] as Buffer[];
  socket.destroyed = false;
  socket.writableLength = 0;
  socket.write = (chunk: string | Buffer) => {
    socket.written.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    return true;
  };
  socket.end = () => {
    socket.emit('close');
  };
  socket.destroy = () => {
    socket.destroyed = true;
    socket.emit('close');
  };
  return socket;
}

describe('audit fixes regression suite', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'oumv-audit-reg-'));
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'reg', dependencies: { react: '^19.0.0' } }));
    fs.writeFileSync(path.join(root, 'src', 'index.ts'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(root, 'docs', 'index.ts'), 'export const doc = 1;\n');
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('rejects SSE and WS streams with 403 when nonLoopbackWithoutAuth is true', () => {
    const sseHandlers = new Map<string, any>();
    const server = new EventEmitter();
    const detach = attachStreamTransports({
      middlewares: { use: (route, handler) => sseHandlers.set(route, handler) },
      httpServer: server as any,
      ssePaths: ['/__oumv/events'],
      wsPaths: ['/__oumv/rpc'],
      authorize: () => true,
      nonLoopbackWithoutAuth: true,
      getTracesSince: () => [],
      handleRpcPayload: async () => ({ statusCode: 200, body: {} }),
    });

    const sseRes: any = {
      statusCode: 200,
      headers: {} as Record<string, string>,
      body: '',
      setHeader(k: string, v: string) { this.headers[k] = v; },
      end(chunk?: string) { this.body = chunk ?? ''; },
    };
    sseHandlers.get('/__oumv/events')({ method: 'GET', headers: { host: '127.0.0.1:5173' } }, sseRes);
    expect(sseRes.statusCode).toBe(403);
    expect(sseRes.body).toContain('token_required_non_loopback');

    const socket = makeFakeSocket();
    server.emit('upgrade', {
      url: '/__oumv/rpc',
      headers: {
        host: '127.0.0.1:5173',
        upgrade: 'websocket',
        'sec-websocket-version': '13',
        'sec-websocket-key': crypto.randomBytes(16).toString('base64'),
      },
    }, socket);
    const out = Buffer.concat(socket.written).toString('utf-8');
    expect(out).toContain('403 Forbidden');
    expect(out).toContain('token_required_non_loopback');
    expect(socket.destroyed).toBe(true);
    detach();
  });

  it('omits unknown Sec-WebSocket-Protocol and decodes two pipelined 600KB frames without 1009', async () => {
    const received: string[] = [];
    const server = new EventEmitter();
    const detach = attachStreamTransports({
      middlewares: { use: () => {} },
      httpServer: server as any,
      ssePaths: ['/__oumv/events'],
      wsPaths: ['/__oumv/rpc'],
      authorize: () => true,
      getTracesSince: () => [],
      handleRpcPayload: async (payload) => {
        received.push(payload.id);
        return { statusCode: 200, body: { jsonrpc: '2.0', id: payload.id, result: { ok: true } } };
      },
    });

    const socket = makeFakeSocket();
    server.emit('upgrade', {
      url: '/__oumv/rpc',
      headers: {
        host: '127.0.0.1:5173',
        upgrade: 'websocket',
        'sec-websocket-version': '13',
        'sec-websocket-key': crypto.randomBytes(16).toString('base64'),
        'sec-websocket-protocol': 'evil-injected-proto',
      },
    }, socket);

    const handshake = Buffer.concat(socket.written).toString('utf-8');
    expect(handshake).toContain('101 Switching Protocols');
    expect(handshake.toLowerCase()).not.toContain('sec-websocket-protocol');

    const pad = 'x'.repeat(600 * 1024);
    const f1 = maskClientFrame(JSON.stringify({ jsonrpc: '2.0', id: 'p1', method: 'oumv/observe', params: { pad } }));
    const f2 = maskClientFrame(JSON.stringify({ jsonrpc: '2.0', id: 'p2', method: 'oumv/observe', params: { pad } }));
    socket.emit('data', Buffer.concat([f1, f2]));

    await new Promise((r) => setTimeout(r, 30));
    expect(received).toEqual(['p1', 'p2']);
    expect(socket.destroyed).toBe(false);
    detach();
  });

  it('respects path-scoped .gitignore rules in workspaceDigest', async () => {
    fs.writeFileSync(path.join(root, '.gitignore'), 'docs/index.ts\n*.log\ndocs/*.md\nfoo?.js\ndist/**\n');
    const controller = createReactOumvController({ rootDir: root });
    const first = await rpcCall(controller, { id: 1, method: 'oumv/observe', params: { level: 'L0' } });
    const v1 = first.body.result.workspaceVersion;

    // Modify ignored docs/index.ts -> digest must stay unchanged after TTL.
    await new Promise((r) => setTimeout(r, 550));
    fs.writeFileSync(path.join(root, 'docs', 'index.ts'), 'export const doc = 2222;\n');
    const afterDoc = await rpcCall(controller, { id: 2, method: 'oumv/observe', params: { level: 'L0' } });
    expect(afterDoc.body.result.workspaceVersion).toBe(v1);

    // Create wildcard-ignored files -> digest must stay unchanged.
    await new Promise((r) => setTimeout(r, 550));
    fs.writeFileSync(path.join(root, 'app.log'), 'log\n');
    fs.writeFileSync(path.join(root, 'docs', 'note.md'), '# note\n');
    fs.writeFileSync(path.join(root, 'fooa.js'), 'export const a = 1;\n');
    fs.mkdirSync(path.join(root, 'dist', 'sub'), { recursive: true });
    fs.writeFileSync(path.join(root, 'dist', 'sub', 'out.js'), 'export const out = 1;\n');
    const afterGlobs = await rpcCall(controller, { id: 21, method: 'oumv/observe', params: { level: 'L0' } });
    expect(afterGlobs.body.result.workspaceVersion).toBe(v1);

    // Modify non-ignored src/index.ts -> digest MUST change (basename stripping used to skip it).
    await new Promise((r) => setTimeout(r, 550));
    fs.writeFileSync(path.join(root, 'src', 'index.ts'), 'export const a = 99999;\n');
    const afterSrc = await rpcCall(controller, { id: 3, method: 'oumv/observe', params: { level: 'L0' } });
    expect(afterSrc.body.result.workspaceVersion).not.toBe(v1);
  });

  it('preserves empty intersection arrays and narrows booleans in requestedCapabilities', async () => {
    const controller = createReactOumvController({ rootDir: root });
    const res = await rpcCall(controller, {
      id: 1,
      method: 'oumv/handshake',
      params: {
        requestedCapabilities: {
          observe: { levels: [], formats: ['xml'] },
          understand: { causality: false },
          index: { symbols: false },
          sessions: { cancel: false },
        },
      },
    });
    expect(res.body.result.capabilities.observe.levels).toEqual([]);
    expect(res.body.result.capabilities.observe.formats).toEqual([]);
    expect(res.body.result.capabilities.understand.causality).toBe(false);
    expect(res.body.result.capabilities.index.symbols).toBe(false);
    expect(res.body.result.capabilities.sessions.cancel).toBe(false);
  });

  it('returns -32601 for absent items and -32007 for read items in mixed unauthenticated readOnly batch', async () => {
    const plugin: any = tokensafeReact({ readOnly: true, sessionToken: 'secret-token' });
    plugin.configResolved({ command: 'serve', root });
    const handlers = new Map<string, any>();
    const httpServer = Object.assign(new EventEmitter(), { address: () => null });
    plugin.configureServer({
      config: { root, server: { port: 5173 } },
      ws: { on: () => {}, send: () => {} },
      middlewares: { use: (route: string, handler: any) => handlers.set(route, handler) },
      httpServer,
    });
    const rpc = handlers.get('/__oumv/rpc')!;
    const out: any = await new Promise((resolve) => {
      const req: any = new EventEmitter();
      req.method = 'POST';
      req.headers = { host: '127.0.0.1:5173', 'content-type': 'application/json' };
      const res: any = {
        statusCode: 200,
        setHeader() {},
        end(chunk?: string) { resolve({ statusCode: res.statusCode, body: JSON.parse(chunk || '[]') }); },
      };
      rpc(req, res);
      setImmediate(() => {
        req.emit('data', JSON.stringify([
          { jsonrpc: '2.0', id: 1, method: 'oumv/observe', params: { level: 'L0' } },
          { jsonrpc: '2.0', id: 2, method: 'oumv/applyEdit', params: {} },
        ]));
        req.emit('end');
      });
    });
    expect(out.statusCode).toBe(200);
    expect(out.body[0].error.code).toBe(-32007);
    expect(out.body[1].error.code).toBe(-32601);
    httpServer.emit('close');
  });

  it('rejects If-Match header conflicting with params.expectedVersion', async () => {
    const plugin: any = tokensafeReact({ sessionToken: 'tok' });
    plugin.configResolved({ command: 'serve', root });
    const handlers = new Map<string, any>();
    const httpServer = Object.assign(new EventEmitter(), { address: () => null });
    plugin.configureServer({
      config: { root, server: { port: 5173 } },
      ws: { on: () => {}, send: () => {} },
      middlewares: { use: (route: string, handler: any) => handlers.set(route, handler) },
      httpServer,
    });
    const rpc = handlers.get('/__oumv/rpc')!;
    const ver = computeContentVersion(fs.readFileSync(path.join(root, 'src', 'index.ts')));
    const out: any = await new Promise((resolve) => {
      const req: any = new EventEmitter();
      req.method = 'POST';
      req.headers = {
        host: '127.0.0.1:5173',
        'content-type': 'application/json',
        'x-oumv-session-token': 'tok',
        'if-match': '"sha256:0000"',
      };
      const res: any = {
        statusCode: 200,
        setHeader() {},
        end(chunk?: string) { resolve({ statusCode: res.statusCode, body: JSON.parse(chunk || '{}') }); },
      };
      rpc(req, res);
      setImmediate(() => {
        req.emit('data', JSON.stringify({
          jsonrpc: '2.0',
          id: 9,
          method: 'oumv/applyEdit',
          params: { path: 'src/index.ts', expectedVersion: ver, replacement: 'export const a = 2;\n' },
        }));
        req.emit('end');
      });
    });
    expect(out.body.error.code).toBe(-32602);
    expect(out.body.error.data.reason).toBe('if_match_conflicts_with_expected_version');
    httpServer.emit('close');
  });

  it('detects expanded private keys and token prefixes in checkSecretLeak', () => {
    const samples = [
      '-----BEGIN OPENSSH PRIVATE KEY-----',
      '-----BEGIN EC PRIVATE KEY-----',
      '-----BEGIN PGP PRIVATE KEY BLOCK-----',
      'AKIA' + '1234567890ABCDEF',
      'ghu_' + 'a'.repeat(36),
      'ghs_' + 'b'.repeat(36),
      'github_pat_' + 'c'.repeat(24),
      'glpat-' + 'd'.repeat(22),
      'sk_live_' + 'e'.repeat(26),
      'sk_test_' + 'f'.repeat(26),
    ];
    for (const s of samples) {
      expect(checkSecretLeak(s).hasLeak, s).toBe(true);
    }
    expect(checkSecretLeak('export const safe = "hello";').hasLeak).toBe(false);
  });

  it('does not deadlock when mode=replace and mode=patch run concurrently on the same file', async () => {
    const controller = createReactOumvController({ rootDir: root });
    const srcPath = path.join(root, 'src', 'index.ts');
    const ver = computeContentVersion(fs.readFileSync(srcPath));
    const started = Date.now();
    const [rPatch, rReplace] = await Promise.all([
      rpcCall(controller, {
        id: 101,
        method: 'oumv/applyEdit',
        params: {
          path: 'src/index.ts',
          mode: 'patch',
          expectedVersion: ver,
          hunks: [{ target: 'export const a = 1;', replacement: 'export const a = 2;' }],
        },
      }),
      rpcCall(controller, {
        id: 102,
        method: 'oumv/applyEdit',
        params: {
          path: 'src/index.ts',
          mode: 'replace',
          expectedVersion: ver,
          replacement: 'export const a = 3;\n',
        },
      }),
    ]);
    const elapsed = Date.now() - started;
    expect(elapsed).toBeLessThan(2000);
    const statuses = [rPatch.body.result?.status, rReplace.body.result?.status].filter(Boolean);
    const codes = [rPatch.body.error?.code, rReplace.body.error?.code].filter(Boolean);
    expect(statuses).toEqual(['APPLIED']);
    expect(codes).toEqual([-32001]);
  });

  it('omits bogus whole-file OCC diff when patch preview fails in batch-edit', async () => {
    const { applyEditBatch } = await import('../src/batch-edit.js');
    const { resolveWorkspacePath } = await import('../src/oumv-contract.js');
    const out = applyEditBatch({
      rootDir: root,
      edits: [{
        path: 'src/index.ts',
        mode: 'patch',
        expectedVersion: `sha256:${'0'.repeat(64)}`,
        hunks: [{ target: 'does_not_exist_xyz', replacement: 'export const b = 999;' }],
      }],
      resolvePath: (rel) => resolveWorkspacePath(rel, root),
      syntaxCheck: () => {},
    });
    expect(out.ok).toBe(false);
    if (!out.ok) {
      expect(out.code).toBe(-32001);
      expect(out.data?.changedLines).toBeUndefined();
      expect(out.data?.compactDiff).toBeUndefined();
    }
  });

  it('findDomTarget shares interactive selector with collectInteractiveSurface so [role] containers do not hijack labels or shift IDs', async () => {
    const { getReactBridgeClientCode } = await import('../src/react-bridge.js');
    const script = getReactBridgeClientCode();
    expect(script).not.toContain('[role="switch"], [role], [data-agent-id]');
    expect(script).toContain("var roleFallback = root.querySelectorAll('[role]');");
  });
});
