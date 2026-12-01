// @vitest-environment node
/**
 * The Angular dev-server bridge serves the same OUMV RPC endpoint, so it gets
 * the same cross-site guard as the Vite plugin (Origin, Host, CORS).
 */
import { describe, it, expect, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createBridgeMiddleware, BRIDGE_SCRIPT_PATH } from '../src/angular-builder/index.js';

function fakeRequest(method: string, url: string, headers: Record<string, string>, body?: unknown): any {
  const req: any = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = { 'content-type': 'application/json', ...headers };
  req.destroy = () => {};
  req.pause = () => {};
  setImmediate(() => {
    if (body !== undefined) req.emit('data', Buffer.from(JSON.stringify(body)));
    req.emit('end');
  });
  return req;
}

function fakeResponse(): any {
  const res: any = new EventEmitter();
  res.status = 0;
  res.headers = {} as Record<string, string>;
  res.chunks = [] as string[];
  res.writeHead = (status: number, headers: Record<string, string> = {}) => {
    res.status = status;
    res.headers = { ...res.headers, ...headers };
    return res;
  };
  res.write = (chunk: string) => {
    res.chunks.push(String(chunk));
    return true;
  };
  res.end = (chunk?: string) => {
    if (chunk) res.chunks.push(String(chunk));
  };
  return res;
}

async function call(middleware: any, req: any): Promise<any> {
  const res = fakeResponse();
  middleware(req, res, () => {});
  await new Promise((resolve) => setTimeout(resolve, 20));
  return res;
}

describe('Angular bridge cross-site guard', () => {
  const dirs: string[] = [];
  const make = (extra: Record<string, unknown> = {}) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oumv-ng-guard-'));
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'ng-app' }));
    dirs.push(dir);
    return createBridgeMiddleware({
      rootDir: dir,
      clientCode: 'export {};',
      // These cases exercise the cross-site guard, not the token gate; the
      // token is enforced by default now, so opt out explicitly.
      requireAuth: false,
      createController: () => ({
        handleRpcPayload: async (payload: any) => ({ statusCode: 200, body: { jsonrpc: '2.0', id: payload?.id, result: { ok: true } } }),
      }),
      ...extra,
    });
  };
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  const RPC = { jsonrpc: '2.0', id: 1, method: 'oumv/observe', params: { level: 'L0' } };

  it('rejects a foreign Origin on POST and OPTIONS without CORS headers', async () => {
    const mw = make();
    for (const method of ['POST', 'OPTIONS']) {
      const res = await call(mw, fakeRequest(method, '/__oumv/rpc', { host: 'localhost:4200', origin: 'https://evil.example' }, method === 'POST' ? RPC : undefined));
      expect(res.status).toBe(403);
      expect(res.headers['Access-Control-Allow-Origin']).toBeUndefined();
    }
    const nullOrigin = await call(mw, fakeRequest('POST', '/__oumv/rpc', { host: 'localhost:4200', origin: 'null' }, RPC));
    expect(nullOrigin.status).toBe(403);
  });

  it('keeps the in-page bridge working: same-origin register and no-Origin agent calls', async () => {
    const mw = make();
    const register = await call(
      mw,
      fakeRequest('POST', '/__oumv/rpc', { host: 'localhost:4200', origin: 'http://localhost:4200' }, { kind: 'register', url: 'http://localhost:4200/', title: 'app' })
    );
    expect(register.status).toBe(200);
    expect(JSON.parse(register.chunks.join('')).sessionId).toBeTruthy();

    const agent = await call(mw, fakeRequest('POST', '/__oumv/rpc', { host: '127.0.0.1:4200' }, RPC));
    expect(agent.status).toBe(200);
    expect(agent.headers['Access-Control-Allow-Origin']).toBeUndefined();
  });

  it('reflects a loopback or allowlisted cross-origin, never *', async () => {
    const mw = make({ allowedOrigins: ['https://tools.example'] });
    const preflight = await call(mw, fakeRequest('OPTIONS', '/__oumv/rpc', { host: 'localhost:4200', origin: 'http://localhost:3000' }));
    expect(preflight.status).toBe(204);
    expect(preflight.headers['Access-Control-Allow-Origin']).toBe('http://localhost:3000');
    expect(preflight.headers.Vary).toBe('Origin');

    const listed = await call(mw, fakeRequest('POST', '/__oumv/rpc', { host: 'localhost:4200', origin: 'https://tools.example' }, RPC));
    expect(listed.status).toBe(200);
    expect(listed.headers['Access-Control-Allow-Origin']).toBe('https://tools.example');
  });

  it('rejects a DNS-rebinding Host unless allowlisted', async () => {
    const rebound = await call(make(), fakeRequest('POST', '/__oumv/rpc', { host: 'evil.example:4200', origin: 'http://evil.example:4200' }, RPC));
    expect(rebound.status).toBe(403);
    const lan = await call(make({ allowedHosts: ['devbox.lan'] }), fakeRequest('POST', '/__oumv/rpc', { host: 'devbox.lan:4200' }, RPC));
    expect(lan.status).toBe(200);
  });

  it('does not gate the bridge script or the rest of the app', async () => {
    const mw = make();
    const script = await call(mw, fakeRequest('GET', BRIDGE_SCRIPT_PATH, { host: 'localhost:4200' }));
    expect(script.status).toBe(200);
  });

  it('never serves the runtime descriptor directory', async () => {
    // It can carry the OUMV session token; requireAuth is pointless if the dev
    // server hands the token to any caller.
    const res = await call(make(), fakeRequest('GET', '/.tokensafe/runtime.json', { host: 'localhost:4200' }));
    expect(res.status).toBe(404);
  });
});
