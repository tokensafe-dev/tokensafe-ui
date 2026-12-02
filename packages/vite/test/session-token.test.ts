// @vitest-environment node
/**
 * OUMV §12 session token handed over through the environment: TokenSafe sets
 * TOKENSAFE_OUMV_AUTH_TOKEN (never argv) and the plugin then enforces it, while
 * the in-page bridge keeps talking over Vite's HMR socket without it.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  getGlobalRuntimeDescriptorPath,
  getReactBridgeClientCode,
  oumvTokensMatch,
  presentedOumvSessionToken,
  resolveOumvSessionToken,
  tokensafeReact,
  tokensafeUi,
} from '../src/index.js';

const HANDSHAKE = { jsonrpc: '2.0', id: 1, method: 'oumv/handshake', params: {} };
const ENV_NAMES = ['TOKENSAFE_OUMV_AUTH_TOKEN', 'OUMV_TOKEN', 'TOKENSAFE_HOME'] as const;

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

describe('resolveOumvSessionToken', () => {
  it('prefers the explicit value, then TOKENSAFE_OUMV_AUTH_TOKEN, then OUMV_TOKEN', () => {
    expect(resolveOumvSessionToken('code', { TOKENSAFE_OUMV_AUTH_TOKEN: 'env' })).toBe('code');
    expect(resolveOumvSessionToken(undefined, { TOKENSAFE_OUMV_AUTH_TOKEN: 'env', OUMV_TOKEN: 'php' })).toBe('env');
    expect(resolveOumvSessionToken(undefined, { OUMV_TOKEN: 'php' })).toBe('php');
    expect(resolveOumvSessionToken('  ', { TOKENSAFE_OUMV_AUTH_TOKEN: '  ', OUMV_TOKEN: '' })).toBeUndefined();
    expect(resolveOumvSessionToken(undefined, {})).toBeUndefined();
  });

  it('reads the header or a Bearer authorization', () => {
    expect(presentedOumvSessionToken({ headers: { 'x-oumv-session-token': 't1' } })).toBe('t1');
    expect(presentedOumvSessionToken({ headers: { authorization: 'Bearer t2' } })).toBe('t2');
    expect(presentedOumvSessionToken({ headers: {} })).toBe('');
  });
});

describe('tokensafe plugin session token from the environment', () => {
  let tmpDir: string;
  let homeDir: string;
  let httpServer: EventEmitter & { address: () => null };
  let wsHandlers: Map<string, (data: any) => void>;
  const saved: Record<string, string | undefined> = {};

  const mount = (plugin: any) => {
    plugin.configResolved({ command: 'serve', root: tmpDir });
    const handlers = new Map<string, (req: any, res: any) => void>();
    wsHandlers = new Map();
    httpServer = Object.assign(new EventEmitter(), { address: () => null });
    plugin.configureServer({
      config: { root: tmpDir, server: { port: 5173 } },
      ws: { on: (event: string, handler: any) => wsHandlers.set(event, handler), send: () => {} },
      middlewares: { use: (route: string, handler: any) => handlers.set(route, handler) },
      httpServer,
    });
    return handlers;
  };

  const readDescriptor = () => JSON.parse(fs.readFileSync(getGlobalRuntimeDescriptorPath(tmpDir), 'utf-8'));

  beforeEach(() => {
    for (const name of ENV_NAMES) {
      saved[name] = process.env[name];
      delete process.env[name];
    }
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oumv-envtoken-'));
    homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oumv-envtoken-home-'));
    process.env.TOKENSAFE_HOME = homeDir;
    fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify({ dependencies: { react: '^19.0.0' } }));
    fs.writeFileSync(path.join(tmpDir, 'src', 'App.tsx'), 'export default function App() { return <main/>; }\n');
  });

  afterEach(() => {
    httpServer?.emit('close');
    for (const name of ENV_NAMES) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  });

  it('enforces TOKENSAFE_OUMV_AUTH_TOKEN and publishes it in the runtime descriptor', async () => {
    process.env.TOKENSAFE_OUMV_AUTH_TOKEN = 'env-token';
    const handlers = mount(tokensafeReact());
    const rpc = handlers.get('/__oumv/rpc')!;

    expect((await callHttp(rpc, { body: HANDSHAKE })).statusCode).toBe(401);
    expect((await callHttp(rpc, { headers: { 'x-oumv-session-token': 'wrong' }, body: HANDSHAKE })).statusCode).toBe(401);
    const ok = await callHttp(rpc, { headers: { 'x-oumv-session-token': 'env-token' }, body: HANDSHAKE });
    expect(ok.statusCode).toBe(200);
    expect(JSON.parse(ok.body).result).toBeTruthy();
    const bearer = await callHttp(rpc, { headers: { authorization: 'Bearer env-token' }, body: HANDSHAKE });
    expect(bearer.statusCode).toBe(200);

    httpServer.emit('listening');
    expect(readDescriptor().frontend.sessionToken).toBe('env-token');
  });

  it('falls back to OUMV_TOKEN', async () => {
    process.env.OUMV_TOKEN = 'php-style';
    const rpc = mount(tokensafeReact()).get('/__oumv/rpc')!;
    expect((await callHttp(rpc, { body: HANDSHAKE })).statusCode).toBe(401);
    expect((await callHttp(rpc, { headers: { 'x-oumv-session-token': 'php-style' }, body: HANDSHAKE })).statusCode).toBe(200);
  });

  it('lets an explicit sessionToken win over the environment and enforces it by default', async () => {
    process.env.TOKENSAFE_OUMV_AUTH_TOKEN = 'env-token';
    const rpc = mount(tokensafeReact({ sessionToken: 'code-token' })).get('/__oumv/rpc')!;
    expect((await callHttp(rpc, { body: HANDSHAKE })).statusCode).toBe(401);
    expect((await callHttp(rpc, { headers: { 'x-oumv-session-token': 'env-token' }, body: HANDSHAKE })).statusCode).toBe(401);
    expect((await callHttp(rpc, { headers: { 'x-oumv-session-token': 'code-token' }, body: HANDSHAKE })).statusCode).toBe(200);
  });

  it('respects an explicit requireAuth: false (a wrong token is still refused)', async () => {
    process.env.TOKENSAFE_OUMV_AUTH_TOKEN = 'env-token';
    const handlers = mount(tokensafeReact({ requireAuth: false }));
    const rpc = handlers.get('/__oumv/rpc')!;
    expect((await callHttp(rpc, { body: HANDSHAKE })).statusCode).toBe(200);
    expect((await callHttp(rpc, { headers: { 'x-oumv-session-token': 'wrong' }, body: HANDSHAKE })).statusCode).toBe(401);
    httpServer.emit('listening');
    expect(readDescriptor().frontend.sessionToken).toBe('env-token');
  });

  it('requires the generated token too: tokenless loopback calls are refused', async () => {
    const rpc = mount(tokensafeReact()).get('/__oumv/rpc')!;
    // P0/D3: a generated token that is not required is not a token. The local
    // descriptor is the only handoff; the dev server never serves it over HTTP.
    expect((await callHttp(rpc, { body: HANDSHAKE })).statusCode).toBe(401);
    httpServer.emit('listening');
    const generated = readDescriptor().frontend.sessionToken;
    expect(generated).toMatch(/^[0-9a-f]{32}$/);
    const ok = await callHttp(rpc, {
      headers: { 'x-oumv-session-token': generated },
      body: HANDSHAKE,
    });
    expect(ok.statusCode).toBe(200);
  });

  it('keeps the in-page bridge working over HMR while the RPC endpoint is token-protected', async () => {
    process.env.TOKENSAFE_OUMV_AUTH_TOKEN = 'env-token';
    const plugin: any = tokensafeReact();
    const rpc = mount(plugin).get('/__oumv/rpc')!;

    // The page loads the bridge module and talks over import.meta.hot, so it
    // never needs (or sees) the session token.
    const injected = JSON.stringify(plugin.transformIndexHtml('<html><head></head><body></body></html>'));
    expect(injected).toContain('script');
    expect(injected).not.toContain('env-token');
    const clientCode = getReactBridgeClientCode();
    expect(clientCode).toContain('import.meta.hot');
    expect(clientCode).not.toContain('env-token');
    expect(clientCode).not.toContain('/__oumv/rpc');

    const onSnapshot = wsHandlers.get('oumv:react-snapshot');
    expect(onSnapshot).toBeTypeOf('function');
    onSnapshot!({
      framework: 'react',
      route: '/bridge-route',
      title: 'bridge',
      elementCount: 1,
      mountedComponents: [{ name: 'App' }],
      interactiveSurface: [],
      registeredStores: {},
      registeredComponents: {},
      contracts: [],
      errorsCount: 0,
      errors: [],
      tracesCount: 0,
      timestamp: Date.now(),
    });

    const observe = { jsonrpc: '2.0', id: 2, method: 'oumv/observe', params: { level: 'L0' } };
    expect((await callHttp(rpc, { body: observe })).statusCode).toBe(401);
    // Wire 1.11.0: authenticated calls also carry the handshake session.
    const handshake = await callHttp(rpc, {
      headers: { 'x-oumv-session-token': 'env-token' },
      body: { jsonrpc: '2.0', id: 'session', method: 'oumv/handshake', params: {} },
    });
    const sessionId = JSON.parse(handshake.body).result.sessionId;
    const seen = await callHttp(rpc, {
      headers: { 'x-oumv-session-token': 'env-token' },
      body: { ...observe, params: { ...observe.params, sessionId } },
    });
    expect(seen.statusCode).toBe(200);
    expect(JSON.stringify(JSON.parse(seen.body).result)).toContain('/bridge-route');
  });

  it('guards the native tokensafe-ui endpoint with the env token too', async () => {
    fs.writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify({ dependencies: {} }));
    process.env.TOKENSAFE_OUMV_AUTH_TOKEN = 'env-token';
    const rpc = mount(tokensafeUi({ framework: 'tokensafe-ui' })).get('/__oumv/rpc')!;
    const denied = await callHttp(rpc, { body: { jsonrpc: '2.0', id: 1, method: 'apply_patch', params: {} } });
    expect(denied.statusCode).toBe(401);
    expect(JSON.parse(denied.body).error.code).toBe(-32007);
    httpServer.emit('listening');
    expect(readDescriptor().frontend.sessionToken).toBe('env-token');
  });

  it('denies the runtime descriptor directory to the dev server', () => {
    // The repo-local descriptor can carry the token; Vite serves dot-files under
    // the root by default, so fs.deny must cover it (this used to hand the token
    // to any LAN caller while the RPC itself was token-protected).
    const config: any = (tokensafeReact() as any).config();
    expect(config.server.fs.deny).toEqual(
      expect.arrayContaining(['.tokensafe/**', '**/.tokensafe/**'])
    );
  });
});

describe('constant-time token comparison', () => {
  it('matches only an identical non-empty token', () => {
    expect(oumvTokensMatch('guard-token', 'guard-token')).toBe(true);
    expect(oumvTokensMatch('guard-token', 'guard-tokeX')).toBe(false);
    expect(oumvTokensMatch('guard-token', 'guard')).toBe(false);
    expect(oumvTokensMatch('', 'guard-token')).toBe(false);
    expect(oumvTokensMatch('guard-token', '')).toBe(false);
  });
});
