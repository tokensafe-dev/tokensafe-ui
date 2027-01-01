// @vitest-environment node
/**
 * Audit 2026-12-03: native RPC branch — read-only gating, OCC on existing
 * files, realpath jail and the 1 MiB body ceiling. The native core/patcher are
 * mocked: loading the real workspace packages in a unit test made the handler
 * wait forever (the dynamic import was never resolved), which made any native
 * assertion flaky.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@tokensafe-ui/core', () => ({
  activeInstances: new Map(),
  testAction: async (_id: string, _action: string, _payload: unknown, options?: { expect?: Record<string, unknown> }) => {
    const state: Record<string, unknown> = { count: 1 };
    const key = Object.keys(options?.expect ?? {}).find((name) => state[name] !== options!.expect![name]);
    return key
      ? { status: 'failed', assertionMismatch: { key, expected: options!.expect![key], received: state[key], message: 'mismatch' } }
      : { status: 'passed' };
  },
}));
vi.mock('@tokensafe-ui/patcher', () => ({
  applyPatch: () => ({ success: true, code: 'patched' }),
}));

import { tokensafeUi } from '../src/index.js';
import { computeContentVersion } from '../src/oumv-contract.js';

interface FakeResponse {
  statusCode: number;
  body: string;
}

function callHttp(
  handler: (req: any, res: any) => void,
  init: { headers?: Record<string, string>; body?: unknown }
): Promise<FakeResponse> {
  return new Promise((resolve) => {
    const req: any = new EventEmitter();
    req.method = 'POST';
    req.url = '/';
    req.headers = { host: '127.0.0.1:5173', 'content-type': 'application/json', ...(init.headers ?? {}) };
    const res: any = {
      statusCode: 200,
      setHeader() {},
      writeHead(status: number) {
        this.statusCode = status;
      },
      write() {},
      end(chunk?: string) {
        resolve({ statusCode: res.statusCode, body: chunk ?? '' });
      },
    };
    handler(req, res);
    setImmediate(() => {
      if (init.body !== undefined) req.emit('data', JSON.stringify(init.body));
      req.emit('end');
    });
  });
}

describe('native RPC branch hardening', () => {
  let root: string;
  let outside: string;
  let httpServer: EventEmitter & { address: () => null };

  const mount = (plugin: any) => {
    plugin.configResolved({ command: 'serve', root });
    const handlers = new Map<string, (req: any, res: any) => void>();
    httpServer = Object.assign(new EventEmitter(), { address: () => null });
    plugin.configureServer({
      config: { root, server: { port: 5173 } },
      ws: { on: () => {}, send: () => {} },
      middlewares: { use: (route: string, handler: any) => handlers.set(route, handler) },
      httpServer,
    });
    return handlers.get('/__oumv/rpc')!;
  };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'oumv-native-'));
    outside = fs.mkdtempSync(path.join(os.tmpdir(), 'oumv-native-outside-'));
    process.env.TOKENSAFE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'oumv-native-home-'));
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'package.json'), '{}');
    fs.writeFileSync(path.join(root, 'src', 'App.tsx'), 'export default function App() { return null; }\n');
    fs.writeFileSync(path.join(outside, 'evil.ts'), 'export const evil = 1;\n');
    fs.symlinkSync(outside, path.join(root, 'link'), 'dir');
  });

  afterEach(() => {
    httpServer?.emit('close');
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });

  it('refuses test_effect, reload_module and apply_patch in a read-only deployment', async () => {
    const rpc = mount(tokensafeUi({ readOnly: true, requireAuth: false }));
    for (const body of [
      { jsonrpc: '2.0', id: 1, method: 'test_effect', params: { componentId: 'App' } },
      { jsonrpc: '2.0', id: 2, method: 'reload_module', params: { filePath: 'src/App.tsx' } },
      { jsonrpc: '2.0', id: 3, method: 'apply_patch', params: { filePath: 'src/App.tsx', patch: {} } },
      { jsonrpc: '2.0', id: 4, method: 'test_action', params: { componentId: 'App', action: 'inc' } },
      { jsonrpc: '2.0', id: 5, method: 'test_action', params: { componentId: 'App', action: 'inc', payload: null } },
      { jsonrpc: '2.0', id: 6, method: 'test_action', params: { componentId: 'App', action: 'inc', payload: { id: 99 } } },
    ]) {
      const res = await callHttp(rpc, { body });
      expect(res.statusCode, String(body.method)).toBe(403);
      expect(JSON.parse(res.body).id, String(body.method)).toBe(body.id);
    }
  });

  it('evaluates expect.state and reports the assertions it cannot run', async () => {
    const rpc = mount(tokensafeUi({ requireAuth: false }));
    const verify = async (expected?: Record<string, unknown>) => {
      const params = { target: 'App', action: 'inc', ...(expected ? { expect: expected } : {}) };
      return JSON.parse((await callHttp(rpc, { body: { jsonrpc: '2.0', id: 7, method: 'oumv/verify', params } })).body).result;
    };

    const failed = await verify({ state: { count: 2 } });
    expect(failed.status).toBe('failed');
    expect(failed.assertionStatus).toBe('failed');
    expect(failed.assertionMismatches).toEqual([
      { path: 'state.count', op: 'eq', expected: 2, received: 1, message: 'mismatch' },
    ]);
    expect((await verify({ state: { count: 1 } })).assertionStatus).toBe('passed');
    expect((await verify({ state: { count: 1 }, statusCode: 200 })).assertionStatus).toBe('not_checked');
    expect(await verify()).not.toHaveProperty('assertionStatus');
  });

  it('requires expectedVersion for existing files and applies atomically', async () => {
    const rpc = mount(tokensafeUi({ requireAuth: false }));
    const source = fs.readFileSync(path.join(root, 'src', 'App.tsx'));
    const version = computeContentVersion(source);
    const mutate = (params: Record<string, unknown>) => ({
      jsonrpc: '2.0',
      id: 4,
      method: 'oumv/mutate',
      params: { path: 'src/App.tsx', patch: {}, ...params },
    });

    const missing = await callHttp(rpc, { body: mutate({}) });
    expect(missing.statusCode).toBe(409);
    expect(missing.body).toContain('expectedVersion');

    const stale = await callHttp(rpc, { body: mutate({ expectedVersion: 'deadbeef' }) });
    expect(stale.statusCode).toBe(409);
    expect(stale.body).toContain('stale version');

    const ok = await callHttp(rpc, { body: mutate({ expectedVersion: version }) });
    expect(ok.statusCode).toBe(200);
    expect(fs.readFileSync(path.join(root, 'src', 'App.tsx'), 'utf-8')).toBe('patched');
    const leftovers = fs.readdirSync(path.join(root, 'src')).filter((name) => name.includes('.tmp-'));
    expect(leftovers).toEqual([]);

    const patchMissing = await callHttp(rpc, {
      body: { jsonrpc: '2.0', id: 5, method: 'apply_patch', params: { filePath: 'src/App.tsx', patch: {} } },
    });
    expect(patchMissing.statusCode).toBe(409);
  });

  it('validates handshake protocolVersion and advertises honest 1.5.0 native capabilities', async () => {
    const rpc = mount(tokensafeUi({ requireAuth: false }));
    const ok = await callHttp(rpc, {
      body: { jsonrpc: '2.0', id: 10, method: 'oumv/handshake', params: { protocolVersion: '1.5.0' } },
    });
    expect(ok.statusCode).toBe(200);
    const okJson = JSON.parse(ok.body);
    expect(okJson.result.protocolVersion).toBe('1.5.0');
    expect(okJson.result.negotiatedVersion).toBe('1.5.0');
    expect(okJson.result.capabilities.index).toBeUndefined();
    expect(okJson.result.capabilities.sessions).toBeUndefined();
    expect(okJson.result.runtimeInfo.version).not.toBe('0.1.18');

    const bad = await callHttp(rpc, {
      body: { jsonrpc: '2.0', id: 11, method: 'oumv/handshake', params: { protocolVersion: '1.9.0' } },
    });
    expect(JSON.parse(bad.body).error.code).toBe(-32006);

    const malformed = await callHttp(rpc, {
      body: { jsonrpc: '2.0', id: 12, method: 'oumv/handshake', params: { protocolVersion: '1.2' } },
    });
    expect(JSON.parse(malformed.body).error.code).toBe(-32006);
  });

  it('returns JSON-RPC error envelopes for unknown methods and readOnly disabled actions', async () => {
    const rpc = mount(tokensafeUi({ readOnly: true, requireAuth: false }));
    const disabled = await callHttp(rpc, {
      body: { jsonrpc: '2.0', id: 20, method: 'reload_module', params: { filePath: 'src/App.tsx' } },
    });
    expect(disabled.statusCode).toBe(403);
    expect(JSON.parse(disabled.body)).toMatchObject({ jsonrpc: '2.0', id: 20, error: { code: -32601 } });

    const unknown = await callHttp(rpc, {
      body: { jsonrpc: '2.0', id: 21, method: 'no_such_method', params: {} },
    });
    expect(JSON.parse(unknown.body)).toMatchObject({ jsonrpc: '2.0', id: 21, error: { code: -32601 } });
  });

  it('jails absolute paths and symlink escapes', async () => {
    const rpc = mount(tokensafeUi({ requireAuth: false }));
    const absolute = await callHttp(rpc, {
      body: { jsonrpc: '2.0', id: 6, method: 'oumv/mutate', params: { path: '/etc/hosts', patch: {}, expectedVersion: 'x' } },
    });
    expect(absolute.statusCode).toBe(403);

    const symlink = await callHttp(rpc, {
      body: { jsonrpc: '2.0', id: 7, method: 'oumv/mutate', params: { path: 'link/evil.ts', patch: {}, expectedVersion: 'x' } },
    });
    expect(symlink.statusCode).toBe(403);
  });

  it('caps the native request body at 1 MiB', async () => {
    const rpc = mount(tokensafeUi({ requireAuth: false }));
    const res = await callHttp(rpc, {
      body: {
        jsonrpc: '2.0',
        id: 8,
        method: 'get_status',
        params: { pad: 'x'.repeat(1024 * 1024 + 16) },
      },
    });
    expect(res.statusCode).toBe(413);
  });

  it('rejects non-JSON POST content-type with 415 and preserves file mode on mutate', async () => {
    const rpc = mount(tokensafeUi({ requireAuth: false }));
    const rejected = await callHttp(rpc, {
      headers: { 'content-type': 'text/plain' },
      body: { jsonrpc: '2.0', id: 9, method: 'get_status', params: {} },
    });
    expect(rejected.statusCode).toBe(415);

    const targetPath = path.join(root, 'src', 'App.tsx');
    fs.chmodSync(targetPath, 0o750);
    const source = fs.readFileSync(targetPath);
    const version = computeContentVersion(source);
    const ok = await callHttp(rpc, {
      body: {
        jsonrpc: '2.0',
        id: 10,
        method: 'oumv/mutate',
        params: { path: 'src/App.tsx', patch: {}, expectedVersion: version },
      },
    });
    expect(ok.statusCode).toBe(200);
    expect(fs.statSync(targetPath).mode & 0o777).toBe(0o750);
  });
});
