import { describe, it, expect } from 'vitest';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createBridgeMiddleware, injectBridgeScript, devServerBuilder, BRIDGE_SCRIPT_PATH } from '../src/angular-builder/index.js';

/** Minimal IncomingMessage: an EventEmitter that can emit body chunks. */
function fakeRequest(method: string, url: string, body?: unknown): any {
  const req: any = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = method === 'POST' ? { 'content-type': 'application/json' } : {};
  req.destroy = () => {};
  if (body !== undefined) {
    setImmediate(() => {
      req.emit('data', Buffer.from(JSON.stringify(body)));
      req.emit('end');
    });
  }
  return req;
}

/** Minimal ServerResponse that records what the middleware wrote. */
function fakeResponse(): any {
  const res: any = new EventEmitter();
  res.status = 0;
  res.headers = {};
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
  res.body = () => res.chunks.join('');
  res.json = () => JSON.parse(res.body());
  return res;
}

function tempApp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oumv-ng-builder-'));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'ng-app' }), 'utf-8');
  return dir;
}

async function call(middleware: any, req: any, res: any): Promise<{ nextCalled: boolean }> {
  let nextCalled = false;
  middleware(req, res, () => {
    nextCalled = true;
  });
  // let the body/async handlers settle
  await new Promise((resolve) => setTimeout(resolve, 20));
  return { nextCalled };
}

describe('Angular dev-server builder bridge', () => {
  it('serves the bridge module and leaves other requests to Angular', async () => {
    const dir = tempApp();
    const middleware = createBridgeMiddleware({
      rootDir: dir,
      clientCode: 'console.log("bridge");',
      createController: () => ({ handleRpcPayload: async () => ({}) }),
    });
    try {
      const res = fakeResponse();
      const { nextCalled } = await call(middleware, fakeRequest('GET', BRIDGE_SCRIPT_PATH), res);
      expect(nextCalled).toBe(false);
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toContain('javascript');
      expect(res.body()).toContain('bridge');

      const other = fakeResponse();
      const passthrough = await call(middleware, fakeRequest('GET', '/main.js'), other);
      expect(passthrough.nextCalled).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('registers a page, streams commands to it and routes its replies to the controller', async () => {
    const dir = tempApp();
    const replies: Array<{ kind: string; payload: any }> = [];
    const middleware = createBridgeMiddleware({
      rootDir: dir,
      clientCode: 'export {};',
      createController: () => ({ handleRpcPayload: async () => ({}) }),
    });
    try {
      // 1. Register.
      const regRes = fakeResponse();
      await call(middleware, fakeRequest('POST', '/__oumv/rpc', { kind: 'register', url: 'http://localhost:4200/', title: 'app' }), regRes);
      expect(regRes.status).toBe(200);
      const { sessionId, token } = regRes.json();
      expect(sessionId).toBeTruthy();
      expect(token).toBeTruthy();

      // 2. Open the SSE stream; the middleware writes an initial `ready` event.
      const streamRes = fakeResponse();
      const query = `?session=${encodeURIComponent(sessionId)}&t=${encodeURIComponent(token)}`;
      await call(middleware, fakeRequest('GET', `/__oumv/rpc${query}`), streamRes);
      expect(streamRes.status).toBe(200);
      expect(streamRes.headers['content-type']).toContain('text/event-stream');
      expect(streamRes.body()).toContain('event: ready');

      // 3. A snapshot marks the page as attached; the channel reports it connected.
      const snapRes = fakeResponse();
      await call(
        middleware,
        fakeRequest('POST', `/__oumv/rpc${query}`, { kind: 'snapshot', snapshot: { route: '/', components: [] } }),
        snapRes
      );
      expect(snapRes.status).toBe(204);
      expect(middleware.broker.isConnected(sessionId)).toBe(true);

      // 4. A command from the controller reaches the page over the open stream.
      (middleware.channel as any).send('oumv:angular-verify', { requestId: 'r1', target: 'btn' });
      expect(streamRes.body()).toContain('event: command');
      expect(streamRes.body()).toContain('"kind":"verify"');

      // 5. The page's reply is dispatched to the controller's handler.
      const snapshots: any[] = [];
      (middleware.channel as any).on('oumv:angular-snapshot', (payload: any) => snapshots.push(payload));
      const snap2 = fakeResponse();
      await call(
        middleware,
        fakeRequest('POST', `/__oumv/rpc${query}`, { kind: 'snapshot', snapshot: { route: '/', mountedComponents: [{ name: 'App' }] } }),
        snap2
      );
      // The handler must receive the snapshot itself, not the `{kind, snapshot}` wrapper.
      expect(snapshots[0]?.mountedComponents?.[0]?.name).toBe('App');

      (middleware.channel as any).on('oumv:angular-verify-res', (payload: any) => replies.push({ kind: 'verify-res', payload }));
      const replyRes = fakeResponse();
      await call(
        middleware,
        fakeRequest('POST', `/__oumv/rpc${query}`, { kind: 'verify-res', requestId: 'r1', status: 'passed', surfaceDiff: [] }),
        replyRes
      );
      expect(replyRes.status).toBe(204);
      expect(replies).toHaveLength(1);
      expect(replies[0].payload.requestId).toBe('r1');

      // 6. A JSON-RPC call is answered by the hosted controller.
      const rpcMiddleware = createBridgeMiddleware({
        rootDir: dir,
        clientCode: 'export {};',
        // Routing is the subject here; the now-default token gate is opted out.
        requireAuth: false,
        createController: () => ({ handleRpcPayload: async (payload: any) => ({ jsonrpc: '2.0', id: payload.id, result: { method: payload.method } }) }),
      });
      const rpcRes = fakeResponse();
      await call(rpcMiddleware, fakeRequest('POST', '/__oumv/rpc', { jsonrpc: '2.0', id: 7, method: 'oumv/handshake' }), rpcRes);
      expect(rpcRes.status).toBe(200);
      expect(rpcRes.json().result.method).toBe('oumv/handshake');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects a stream for an unknown session or a bad token', async () => {
    const dir = tempApp();
    const middleware = createBridgeMiddleware({
      rootDir: dir,
      clientCode: 'export {};',
      createController: () => ({ handleRpcPayload: async () => ({}) }),
    });
    try {
      const res = fakeResponse();
      await call(middleware, fakeRequest('GET', '/__oumv/rpc?session=nope&t=bad'), res);
      expect(res.status).toBe(403);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('answers a malformed body with a JSON-RPC parse error over HTTP 200', async () => {
    const dir = tempApp();
    const middleware = createBridgeMiddleware({ rootDir: dir, clientCode: 'export {};', createController: () => ({ handleRpcPayload: async () => ({}) }) });
    try {
      const res = fakeResponse();
      const req: any = new EventEmitter();
      req.method = 'POST';
      req.url = '/__oumv/rpc';
      req.headers = { 'content-type': 'application/json' };
      req.destroy = () => {};
      setImmediate(() => {
        req.emit('data', Buffer.from('{not json'));
        req.emit('end');
      });
      let nextCalled = false;
      middleware(req, res, () => { nextCalled = true; });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(nextCalled).toBe(false);
      expect(res.status).toBe(200);
      expect(res.json().error.code).toBe(-32700);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a non-JSON content type with 415', async () => {
    const dir = tempApp();
    const middleware = createBridgeMiddleware({ rootDir: dir, clientCode: 'export {};', createController: () => ({ handleRpcPayload: async () => ({}) }) });
    try {
      const res = fakeResponse();
      const req = fakeRequest('POST', '/__oumv/rpc', { jsonrpc: '2.0', id: 1, method: 'oumv/handshake' });
      req.headers = { 'content-type': 'text/plain' };
      await call(middleware, req, res);
      expect(res.status).toBe(415);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('injects the module script exactly once, head-prepend', () => {
    const html = '<html><head><title>App</title></head><body><app-root></app-root></body></html>';
    const once = injectBridgeScript(html);
    expect(once).toContain('<script type="module" src="/@oumv/angular-bridge.js"></script></head>');
    expect(injectBridgeScript(once)).toBe(once);
  });

  it('delegates to @angular/build with the index.html transformer and middleware', async () => {
    const dir = tempApp();
    const buildDir = path.join(dir, 'node_modules', '@angular', 'build');
    fs.mkdirSync(path.join(buildDir, 'src', 'builders', 'dev-server'), { recursive: true });
    fs.writeFileSync(path.join(buildDir, 'package.json'), JSON.stringify({ name: '@angular/build', version: '22.3.0' }));
    fs.writeFileSync(
      path.join(buildDir, 'src', 'builders', 'dev-server', 'builder.js'),
      `export async function* execute(options, context, extensions) {
         globalThis.__oumvCaptured = extensions;
         yield { success: true, baseUrl: 'http://localhost:4200/' };
       }\n`
    );
    try {
      const results: any[] = [];
      for await (const result of devServerBuilder({}, { workspaceRoot: dir })) results.push(result);
      expect(results).toHaveLength(1);
      const captured = (globalThis as any).__oumvCaptured;
      expect(typeof captured?.indexHtmlTransformer).toBe('function');
      expect(Array.isArray(captured?.middleware)).toBe(true);
      const html = await captured.indexHtmlTransformer('<html><head></head><body></body></html>');
      expect(html).toContain(BRIDGE_SCRIPT_PATH);
      delete (globalThis as any).__oumvCaptured;
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses an Angular major the private API does not cover', async () => {
    const dir = tempApp();
    const buildDir = path.join(dir, 'node_modules', '@angular', 'build');
    fs.mkdirSync(path.join(buildDir, 'src', 'builders', 'dev-server'), { recursive: true });
    fs.writeFileSync(path.join(buildDir, 'package.json'), JSON.stringify({ name: '@angular/build', version: '30.0.0' }));
    fs.writeFileSync(path.join(buildDir, 'src', 'builders', 'dev-server', 'builder.js'), 'export async function* execute() {}');
    try {
      await expect(async () => {
        for await (const _ of devServerBuilder({}, { workspaceRoot: dir })) {
          /* unreachable */
        }
      }).rejects.toThrow(/not supported/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
