// @vitest-environment node
/**
 * Cross-site guard for the OUMV dev-server endpoints: Origin allowlist, DNS
 * rebinding (Host) and CORS reflection on HTTP RPC, OPTIONS, SSE and the
 * WebSocket upgrade.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { attachStreamTransports } from '../src/streams.js';
import { createOumvRequestGuard, isLoopbackHostname, tokensafeReact } from '../src/index.js';

const TOKEN = 'guard-token';
const EVIL = 'https://evil.example';

describe('createOumvRequestGuard', () => {
  const guard = createOumvRequestGuard({ env: {} });
  const check = (headers: Record<string, string>) => guard.check({ headers });

  it('classifies loopback host names', () => {
    for (const host of ['localhost', 'app.localhost', '127.0.0.1', '127.1.2.3', '[::1]', '::1', 'LOCALHOST.']) {
      expect(isLoopbackHostname(host)).toBe(true);
    }
    for (const host of ['evil.example', 'localhost.evil.example', '128.0.0.1', '0.0.0.0', '192.168.1.5', '127.0.0.1.evil.example']) {
      expect(isLoopbackHostname(host)).toBe(false);
    }
  });

  it('accepts no-Origin requests, same origin and loopback origins; rejects foreign and null', () => {
    expect(check({ host: 'localhost:5173' })).toEqual({ allowed: true });
    expect(check({ host: 'localhost:5173', origin: 'http://localhost:5173' })).toEqual({ allowed: true });
    expect(check({ host: 'localhost:5173', origin: 'http://127.0.0.1:3000' })).toEqual({
      allowed: true,
      corsOrigin: 'http://127.0.0.1:3000',
    });
    expect(check({ host: 'localhost:5173', origin: 'https://ui.localhost' }).corsOrigin).toBe('https://ui.localhost');
    expect(check({ host: 'localhost:5173', origin: 'http://[::1]:8080' }).allowed).toBe(true);
    expect(check({ host: 'localhost:5173', origin: EVIL }).allowed).toBe(false);
    expect(check({ host: 'localhost:5173', origin: 'null' }).allowed).toBe(false);
    expect(check({ host: 'localhost:5173', origin: 'file://' }).allowed).toBe(false);
    expect(check({ host: 'localhost:5173', origin: 'not a url' }).allowed).toBe(false);
  });

  it('rejects a rebinding Host without requireAuth and skips the Host check with it', () => {
    // The rebinding page is "same origin": Origin and Host both name evil.example.
    expect(check({ host: 'evil.example:5173', origin: 'http://evil.example:5173' }).allowed).toBe(false);
    expect(check({ host: 'evil.example:5173' }).allowed).toBe(false);
    const authGuard = createOumvRequestGuard({ requireAuth: true, env: {} });
    expect(authGuard.check({ headers: { host: 'evil.example:5173' } }).allowed).toBe(true);
    // Origin is still enforced when the token is required.
    expect(authGuard.check({ headers: { host: 'localhost:5173', origin: EVIL } }).allowed).toBe(false);
  });

  it('refuses a loopback origin that the browser labels cross-site, unless allowlisted', () => {
    const crossSite = { host: 'localhost:5173', origin: 'http://127.0.0.1:3000', 'sec-fetch-site': 'cross-site' };
    expect(check(crossSite)).toEqual({
      allowed: false,
      reason: 'cross-site request from a loopback origin; add it to OUMV_ALLOWED_ORIGINS',
      code: 'origin_not_allowed',
    });
    // Same-origin and same-site tabs are unaffected; allowlisted origins stay trusted.
    expect(check({ ...crossSite, origin: 'http://localhost:5173' }).allowed).toBe(true);
    expect(check({ ...crossSite, 'sec-fetch-site': 'same-site' }).allowed).toBe(true);
    const allow = createOumvRequestGuard({ allowedOrigins: ['http://127.0.0.1:3000'], env: {} });
    expect(allow.check({ headers: crossSite }).allowed).toBe(true);
  });

  it('honours the allowlists from options and environment', () => {
    const allow = createOumvRequestGuard({
      allowedOrigins: ['https://tools.example.com/'],
      allowedHosts: ['.dev.example'],
      env: { OUMV_ALLOWED_ORIGINS: 'https://a.example, https://b.example:8443', OUMV_ALLOWED_HOSTS: 'box.lan' },
    });
    expect(allow.check({ headers: { host: 'localhost', origin: 'https://tools.example.com' } }).corsOrigin).toBe(
      'https://tools.example.com'
    );
    expect(allow.check({ headers: { host: 'localhost', origin: 'https://b.example:8443' } }).allowed).toBe(true);
    expect(allow.check({ headers: { host: 'localhost', origin: 'https://b.example' } }).allowed).toBe(false);
    expect(allow.check({ headers: { host: 'box.lan:5173' } }).allowed).toBe(true);
    expect(allow.check({ headers: { host: 'dev.example' } }).allowed).toBe(true);
    expect(allow.check({ headers: { host: 'app.dev.example' } }).allowed).toBe(true);
    expect(allow.check({ headers: { host: 'notdev.example' } }).allowed).toBe(false);
  });

  it('only emits CORS headers for an accepted cross-origin request, never *', () => {
    expect(guard.corsHeaders(check({ host: 'localhost:5173' }))).toEqual({});
    expect(guard.corsHeaders(check({ host: 'localhost:5173', origin: 'http://localhost:3000' }))).toEqual({
      'Access-Control-Allow-Origin': 'http://localhost:3000',
      Vary: 'Origin',
    });
    expect(guard.corsHeaders(check({ host: 'localhost:5173', origin: EVIL }))).toEqual({});
  });
});

// ---------------------------------------------------------------------------
// Plugin wiring: HTTP RPC (all aliases), OPTIONS, SSE and the WS upgrade.
// ---------------------------------------------------------------------------

interface FakeResponse {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
}

function callHttp(
  handler: (req: any, res: any) => void,
  init: { method?: string; headers?: Record<string, string>; body?: unknown }
): Promise<FakeResponse> {
  return new Promise((resolve) => {
    const req: any = new EventEmitter();
    req.method = init.method ?? 'POST';
    req.url = '/';
    req.headers = { 'content-type': 'application/json', ...(init.headers ?? {}) };
    const res: any = {
      statusCode: 200,
      headers: {} as Record<string, string>,
      setHeader(name: string, value: string) {
        this.headers[name.toLowerCase()] = value;
      },
      writeHead(status: number, headers: Record<string, string> = {}) {
        this.statusCode = status;
        for (const [k, v] of Object.entries(headers)) this.headers[k.toLowerCase()] = v;
      },
      write() {},
      end(chunk?: string) {
        resolve({ statusCode: res.statusCode, headers: res.headers, body: chunk ?? '' });
      },
    };
    handler(req, res);
    setImmediate(() => {
      if (init.body !== undefined) req.emit('data', JSON.stringify(init.body));
      req.emit('end');
    });
  });
}

function fakeSocket() {
  const socket: any = new EventEmitter();
  socket.written = [] as string[];
  socket.destroyed = false;
  socket.write = (chunk: any) => {
    socket.written.push(String(chunk));
    return true;
  };
  socket.destroy = () => {
    socket.destroyed = true;
  };
  socket.end = () => {
    socket.destroyed = true;
  };
  return socket;
}

function upgradeRequest(headers: Record<string, string>, url = '/__oumv/rpc'): any {
  return {
    url,
    method: 'GET',
    headers: {
      connection: 'Upgrade',
      upgrade: 'websocket',
      'sec-websocket-version': '13',
      'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
      ...headers,
    },
  };
}

const HANDSHAKE = { jsonrpc: '2.0', id: 1, method: 'oumv/handshake', params: {} };

describe('tokensafe plugin cross-site guard', () => {
  let tmpDir: string;
  let httpServer: EventEmitter & { address: () => null };

  const mount = (options: Parameters<typeof tokensafeReact>[0] = {}, viteServer: Record<string, unknown> = {}) => {
    // An explicit token now enforces auth by default; these cases cover the
    // tokenless guard, so they opt out unless a test asks for requireAuth.
    const plugin = tokensafeReact({ sessionToken: TOKEN, requireAuth: false, ...options });
    (plugin as any).configResolved({ command: 'serve', root: tmpDir });
    const handlers = new Map<string, (req: any, res: any) => void>();
    httpServer = Object.assign(new EventEmitter(), { address: () => null });
    (plugin.configureServer as Function)({
      config: { root: tmpDir, server: { port: 5173, ...viteServer } },
      ws: { on: () => {}, send: () => {} },
      middlewares: { use: (route: string, handler: any) => handlers.set(route, handler) },
      httpServer,
    });
    return handlers;
  };

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oumv-guard-'));
    fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify({ dependencies: { react: '^19.0.0' } }));
    fs.writeFileSync(path.join(tmpDir, 'src', 'App.tsx'), 'export default function App() { return <main/>; }\n');
  });

  afterEach(() => {
    httpServer?.emit('close');
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('rejects a foreign Origin on POST for every RPC alias with 403 and no CORS headers', async () => {
    const handlers = mount();
    for (const route of ['/__oumv/rpc', '/__tokensafe_ui/rpc', '/__agent_dom/rpc']) {
      const res = await callHttp(handlers.get(route)!, {
        headers: { host: 'localhost:5173', origin: EVIL },
        body: { jsonrpc: '2.0', id: 1, method: 'oumv/applyEdit', params: { path: 'src/App.tsx', mode: 'replace', replacement: 'x' } },
      });
      expect(res.statusCode).toBe(403);
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
    }
    expect(fs.readFileSync(path.join(tmpDir, 'src', 'App.tsx'), 'utf-8')).toContain('<main/>');
  });

  it('rejects a foreign Origin preflight and answers a loopback preflight with a reflected origin', async () => {
    const handlers = mount();
    const rpc = handlers.get('/__oumv/rpc')!;
    const refused = await callHttp(rpc, { method: 'OPTIONS', headers: { host: 'localhost:5173', origin: EVIL } });
    expect(refused.statusCode).toBe(403);
    expect(refused.headers['access-control-allow-origin']).toBeUndefined();

    const allowed = await callHttp(rpc, { method: 'OPTIONS', headers: { host: 'localhost:5173', origin: 'http://localhost:3000' } });
    expect(allowed.statusCode).toBe(204);
    expect(allowed.headers['access-control-allow-origin']).toBe('http://localhost:3000');
    expect(allowed.headers['vary']).toBe('Origin');
    expect(allowed.headers['access-control-allow-origin']).not.toBe('*');
  });

  it('serves loopback-origin, same-origin and no-Origin requests', async () => {
    const rpc = mount().get('/__oumv/rpc')!;
    const loopback = await callHttp(rpc, { headers: { host: 'localhost:5173', origin: 'http://127.0.0.1:5173' }, body: HANDSHAKE });
    expect(loopback.statusCode).toBe(200);
    expect(JSON.parse(loopback.body).result).toBeTruthy();
    expect(loopback.headers['access-control-allow-origin']).toBe('http://127.0.0.1:5173');

    const same = await callHttp(rpc, { headers: { host: 'localhost:5173', origin: 'http://localhost:5173' }, body: HANDSHAKE });
    expect(same.statusCode).toBe(200);
    expect(same.headers['access-control-allow-origin']).toBeUndefined();

    const agent = await callHttp(rpc, { headers: { host: '127.0.0.1:5173' }, body: HANDSHAKE });
    expect(agent.statusCode).toBe(200);
    expect(JSON.parse(agent.body).result).toBeTruthy();
  });

  it('serves an allowlisted origin (option and env) with CORS reflection', async () => {
    const previous = process.env.OUMV_ALLOWED_ORIGINS;
    process.env.OUMV_ALLOWED_ORIGINS = 'https://env.example';
    try {
      const rpc = mount({ allowedOrigins: ['https://tools.example'] }).get('/__oumv/rpc')!;
      for (const origin of ['https://tools.example', 'https://env.example']) {
        const res = await callHttp(rpc, { headers: { host: 'localhost:5173', origin }, body: HANDSHAKE });
        expect(res.statusCode).toBe(200);
        expect(res.headers['access-control-allow-origin']).toBe(origin);
        expect(res.headers['vary']).toBe('Origin');
      }
    } finally {
      if (previous === undefined) delete process.env.OUMV_ALLOWED_ORIGINS;
      else process.env.OUMV_ALLOWED_ORIGINS = previous;
    }
  });

  it('rejects Origin: null', async () => {
    const rpc = mount().get('/__oumv/rpc')!;
    const res = await callHttp(rpc, { headers: { host: 'localhost:5173', origin: 'null' }, body: HANDSHAKE });
    expect(res.statusCode).toBe(403);
  });

  it('rejects Host: evil.example without requireAuth; accepts it with requireAuth and the token', async () => {
    const open = mount().get('/__oumv/rpc')!;
    const rebound = await callHttp(open, { headers: { host: 'evil.example:5173', origin: 'http://evil.example:5173' }, body: HANDSHAKE });
    expect(rebound.statusCode).toBe(403);
    const noOrigin = await callHttp(open, { headers: { host: 'evil.example' }, body: HANDSHAKE });
    expect(noOrigin.statusCode).toBe(403);
    httpServer.emit('close');

    const guarded = mount({ requireAuth: true }).get('/__oumv/rpc')!;
    const withToken = await callHttp(guarded, {
      headers: { host: 'evil.example', 'x-oumv-session-token': TOKEN },
      body: HANDSHAKE,
    });
    expect(withToken.statusCode).toBe(200);
    const withoutToken = await callHttp(guarded, { headers: { host: 'evil.example' }, body: HANDSHAKE });
    expect(withoutToken.statusCode).toBe(401);
  });

  it("honours Vite's server.allowedHosts array and the allowedHosts option", async () => {
    const rpc = mount({ allowedHosts: ['opt.lan'] }, { allowedHosts: ['.devbox.lan'] }).get('/__oumv/rpc')!;
    for (const host of ['opt.lan:5173', 'devbox.lan', 'me.devbox.lan:5173']) {
      expect((await callHttp(rpc, { headers: { host }, body: HANDSHAKE })).statusCode).toBe(200);
    }
    expect((await callHttp(rpc, { headers: { host: 'other.lan' }, body: HANDSHAKE })).statusCode).toBe(403);
  });

  it('guards the SSE stream', async () => {
    const sse = mount().get('/__oumv/events')!;
    const res = await callHttp(sse, { method: 'GET', headers: { host: 'localhost:5173', origin: EVIL } });
    expect(res.statusCode).toBe(403);
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('refuses a cross-site WebSocket upgrade with 403 before the 101', () => {
    mount();
    for (const headers of [
      { host: 'localhost:5173', origin: EVIL },
      { host: 'localhost:5173', origin: 'null' },
      { host: 'evil.example:5173', origin: 'http://evil.example:5173' },
    ]) {
      const socket = fakeSocket();
      httpServer.emit('upgrade', upgradeRequest(headers), socket);
      expect(socket.written.join('')).toMatch(/^HTTP\/1\.1 403 Forbidden\r\n/);
      expect(socket.written.join('')).not.toContain('101');
      expect(socket.destroyed).toBe(true);
    }
  });

  it('accepts a loopback-origin and a no-Origin WebSocket upgrade', () => {
    mount();
    for (const headers of [{ host: 'localhost:5173', origin: 'http://localhost:5173' }, { host: '127.0.0.1:5173' }] as Array<Record<string, string>>) {
      const socket = fakeSocket();
      httpServer.emit('upgrade', upgradeRequest(headers, '/__tokensafe_ui/rpc'), socket);
      expect(socket.written[0]).toMatch(/^HTTP\/1\.1 101 Switching Protocols\r\n/);
      expect(socket.destroyed).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// Streams over a real HTTP server.
// ---------------------------------------------------------------------------

describe('stream transports guard over real HTTP', () => {
  let server: http.Server;
  let port: number;
  let detach: () => void;

  beforeEach(async () => {
    server = http.createServer();
    detach = attachStreamTransports({
      middlewares: {
        use(route, handler) {
          server.on('request', (req, res) => {
            if ((req.url || '').split('?')[0] === route) handler(req, res);
          });
        },
      },
      httpServer: server,
      ssePaths: ['/__oumv/events'],
      wsPaths: ['/__oumv/rpc'],
      authorize: () => true,
      guard: createOumvRequestGuard({ allowedOrigins: ['https://tools.example'], env: {} }),
      getTracesSince: () => [],
      handleRpcPayload: async () => ({ statusCode: 200, body: {} }),
      pollMs: 10,
      heartbeatMs: 1000,
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as any).port;
  });

  afterEach(async () => {
    detach();
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const sse = (headers: Record<string, string>) =>
    new Promise<http.IncomingMessage>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/__oumv/events', method: 'GET', headers }, (res) => {
        resolve(res);
        res.destroy();
      });
      req.on('error', reject);
      req.end();
    });

  const upgrade = (headers: Record<string, string>) =>
    new Promise<number>((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port,
        path: '/__oumv/rpc',
        headers: {
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Version': '13',
          'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
          ...headers,
        },
      });
      req.on('upgrade', (res, socket) => {
        socket.destroy();
        resolve(res.statusCode ?? 0);
      });
      req.on('response', (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
      req.end();
    });

  it('SSE: foreign origin 403, loopback and allowlisted origins reflected, no Origin plain', async () => {
    const foreign = await sse({ Origin: EVIL });
    expect(foreign.statusCode).toBe(403);
    expect(foreign.headers['access-control-allow-origin']).toBeUndefined();

    const loopback = await sse({ Origin: 'http://localhost:3000' });
    expect(loopback.statusCode).toBe(200);
    expect(loopback.headers['access-control-allow-origin']).toBe('http://localhost:3000');
    expect(loopback.headers['vary']).toBe('Origin');

    const listed = await sse({ Origin: 'https://tools.example' });
    expect(listed.statusCode).toBe(200);
    expect(listed.headers['access-control-allow-origin']).toBe('https://tools.example');

    const agent = await sse({});
    expect(agent.statusCode).toBe(200);
    expect(agent.headers['access-control-allow-origin']).toBeUndefined();

    expect((await sse({ Origin: 'null' })).statusCode).toBe(403);
    expect((await sse({ Host: 'evil.example' })).statusCode).toBe(403);
  });

  it('WS: foreign, null and rebinding upgrades get 403; loopback, allowlisted and no-Origin get 101', async () => {
    expect(await upgrade({ Origin: EVIL })).toBe(403);
    expect(await upgrade({ Origin: 'null' })).toBe(403);
    expect(await upgrade({ Host: 'evil.example', Origin: 'http://evil.example' })).toBe(403);
    expect(await upgrade({ Origin: `http://127.0.0.1:${port}` })).toBe(101);
    expect(await upgrade({ Origin: 'http://localhost:9999' })).toBe(101);
    expect(await upgrade({ Origin: 'https://tools.example' })).toBe(101);
    expect(await upgrade({})).toBe(101);
  });
});
