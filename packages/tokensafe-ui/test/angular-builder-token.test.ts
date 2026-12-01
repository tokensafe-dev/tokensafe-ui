// @vitest-environment node
/**
 * OUMV §12 session token on the Angular CLI bridge: TokenSafe hands it over in
 * TOKENSAFE_OUMV_AUTH_TOKEN. Agent JSON-RPC calls need it; the page bridge keeps
 * its own per-page broker token and registers without it.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getGlobalRuntimeDescriptorPath } from '@tokensafe-ui/vite';
import { createBridgeMiddleware } from '../src/angular-builder/index.js';

const ENV_NAMES = ['TOKENSAFE_OUMV_AUTH_TOKEN', 'OUMV_TOKEN', 'TOKENSAFE_HOME'] as const;
const RPC = { jsonrpc: '2.0', id: 7, method: 'oumv/handshake' };

function fakeRequest(method: string, url: string, headers: Record<string, string>, body?: unknown): any {
  const req: any = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = { host: 'localhost:4200', 'content-type': 'application/json', ...headers };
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
  res.json = () => JSON.parse(res.chunks.join(''));
  return res;
}

async function call(middleware: any, req: any): Promise<any> {
  const res = fakeResponse();
  middleware(req, res, () => {});
  await new Promise((resolve) => setTimeout(resolve, 20));
  return res;
}

describe('Angular bridge session token', () => {
  let dir: string;
  let home: string;
  const saved: Record<string, string | undefined> = {};

  const make = (extra: Record<string, unknown> = {}) =>
    createBridgeMiddleware({
      rootDir: dir,
      clientCode: 'export {};',
      createController: () => ({
        handleRpcPayload: async (payload: any) => ({ jsonrpc: '2.0', id: payload.id, result: { method: payload.method } }),
      }),
      ...extra,
    });

  beforeEach(() => {
    for (const name of ENV_NAMES) {
      saved[name] = process.env[name];
      delete process.env[name];
    }
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oumv-ng-token-'));
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'oumv-ng-token-home-'));
    process.env.TOKENSAFE_HOME = home;
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'ng-app' }));
  });

  afterEach(() => {
    for (const name of ENV_NAMES) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('enforces the env token on agent calls while the page bridge still registers, streams and replies', async () => {
    process.env.TOKENSAFE_OUMV_AUTH_TOKEN = 'env-token';
    const mw = make();

    const denied = await call(mw, fakeRequest('POST', '/__oumv/rpc', {}, RPC));
    expect(denied.status).toBe(401);
    expect(denied.json().error.code).toBe(-32007);
    expect((await call(mw, fakeRequest('POST', '/__oumv/rpc', { 'x-oumv-session-token': 'wrong' }, RPC))).status).toBe(401);
    const ok = await call(mw, fakeRequest('POST', '/__oumv/rpc', { 'x-oumv-session-token': 'env-token' }, RPC));
    expect(ok.status).toBe(200);
    expect(ok.json().result.method).toBe('oumv/handshake');

    // The page bridge: register without the session token, open its stream, reply.
    const reg = await call(mw, fakeRequest('POST', '/__oumv/rpc', {}, { kind: 'register', url: 'http://localhost:4200/', title: 'app' }));
    expect(reg.status).toBe(200);
    const { sessionId, token } = reg.json();
    const query = `?session=${encodeURIComponent(sessionId)}&t=${encodeURIComponent(token)}`;
    const stream = fakeResponse();
    mw(fakeRequest('GET', `/__oumv/rpc${query}`, {}), stream, () => {});
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(stream.status).toBe(200);
    const snap = await call(mw, fakeRequest('POST', `/__oumv/rpc${query}`, {}, { kind: 'snapshot', snapshot: { route: '/' } }));
    expect(snap.status).toBe(204);
    expect(mw.broker.isConnected(sessionId)).toBe(true);

    // The descriptor carries the token so the gateway can authenticate.
    const descriptor = JSON.parse(fs.readFileSync(getGlobalRuntimeDescriptorPath(dir), 'utf-8'));
    expect(descriptor.frontend.sessionToken).toBe('env-token');
  });

  it('falls back to OUMV_TOKEN and lets an explicit sessionToken win', async () => {
    process.env.OUMV_TOKEN = 'php-style';
    const fromEnv = make();
    expect((await call(fromEnv, fakeRequest('POST', '/__oumv/rpc', {}, RPC))).status).toBe(401);
    expect((await call(fromEnv, fakeRequest('POST', '/__oumv/rpc', { authorization: 'Bearer php-style' }, RPC))).status).toBe(200);

    const explicit = make({ sessionToken: 'code-token' });
    expect((await call(explicit, fakeRequest('POST', '/__oumv/rpc', { 'x-oumv-session-token': 'php-style' }, RPC))).status).toBe(401);
    expect((await call(explicit, fakeRequest('POST', '/__oumv/rpc', { 'x-oumv-session-token': 'code-token' }, RPC))).status).toBe(200);
  });

  it('respects an explicit requireAuth: false and enforces the generated token otherwise', async () => {
    process.env.TOKENSAFE_OUMV_AUTH_TOKEN = 'env-token';
    const optOut = make({ requireAuth: false });
    expect((await call(optOut, fakeRequest('POST', '/__oumv/rpc', {}, RPC))).status).toBe(200);
    expect((await call(optOut, fakeRequest('POST', '/__oumv/rpc', { 'x-oumv-session-token': 'wrong' }, RPC))).status).toBe(401);

    // D3: a generated token that is not required is not a token. Without a
    // configured token the builder now generates one and enforces it; the
    // local descriptor is the handoff, never the HTTP surface.
    delete process.env.TOKENSAFE_OUMV_AUTH_TOKEN;
    const enforced = make();
    expect((await call(enforced, fakeRequest('POST', '/__oumv/rpc', {}, RPC))).status).toBe(401);
    const register = await call(
      enforced,
      fakeRequest('POST', '/__oumv/rpc', {}, { kind: 'register', url: 'http://localhost:4200/', title: 'app' })
    );
    expect(register.status).toBe(200);
    const generated = JSON.parse(fs.readFileSync(getGlobalRuntimeDescriptorPath(dir), 'utf-8')).frontend.sessionToken;
    expect(generated).toMatch(/^[0-9a-f]{32}$/);
    expect((await call(enforced, fakeRequest('POST', '/__oumv/rpc', { 'x-oumv-session-token': generated }, RPC))).status).toBe(200);
  });
});
