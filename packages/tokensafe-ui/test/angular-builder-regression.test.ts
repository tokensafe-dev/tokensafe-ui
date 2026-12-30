// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createBridgeMiddleware, BRIDGE_RPC_PATH } from '../src/angular-builder/index.js';

function callMiddleware(mw: any, method: string, url: string, headers: Record<string, string>, body?: unknown) {
  return new Promise<{ status: number; body: string; res: any }>((resolve) => {
    const req: any = new EventEmitter();
    req.method = method;
    req.url = url;
    req.headers = { host: '127.0.0.1:4200', ...headers };
    req.pause = () => {};
    req.destroy = () => {};
    const chunks: string[] = [];
    const res: any = new EventEmitter();
    res.status = 200;
    res.writableLength = 0;
    res.destroyed = false;
    res.writeHead = (s: number) => { res.status = s; };
    res.write = (c: string) => { chunks.push(c); return true; };
    res.destroy = () => {
      res.destroyed = true;
      res.emit('close');
    };
    res.end = (c?: string) => {
      if (c) chunks.push(c);
      resolve({ status: res.status, body: chunks.join(''), res });
    };
    mw(req, res, () => resolve({ status: 404, body: '', res }));
    if (method === 'POST') {
      setImmediate(() => {
        if (body !== undefined) req.emit('data', Buffer.from(JSON.stringify(body)));
        req.emit('end');
      });
    }
  });
}

describe('angular-builder SSE backpressure & readOnly mode', () => {
  it('disconnects slow SSE client when writableLength exceeds maxBufferedBytes', () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ng-bp-'));
    try {
      const mw = createBridgeMiddleware({
        rootDir,
        clientCode: 'export {};',
        maxBufferedBytes: 10,
      });
      const session = mw.broker.register('http://127.0.0.1:4200/', 'App');
      const req: any = new EventEmitter();
      req.method = 'GET';
      req.url = `${BRIDGE_RPC_PATH}?session=${session.sessionId}&t=${session.token}`;
      req.headers = { host: '127.0.0.1:4200' };
      req.pause = () => {};
      req.destroy = () => {};

      const res: any = new EventEmitter();
      res.writableLength = 50;
      res.destroyed = false;
      res.writeHead = () => {};
      res.write = () => { throw new Error('must not write past maxBufferedBytes'); };
      res.destroy = () => { res.destroyed = true; res.emit('close'); };
      res.end = () => {};

      vi.useFakeTimers();
      try {
        mw(req, res, () => {});
        expect(res.destroyed).toBe(true);
        expect(mw.broker.isConnected()).toBe(false);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('returns -32601 before auth check under readOnly: true with default requireAuth: true', async () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ng-ro-auth-'));
    try {
      const mw = createBridgeMiddleware({
        rootDir,
        clientCode: 'export {};',
        readOnly: true,
      });
      const single = await callMiddleware(
        mw,
        'POST',
        BRIDGE_RPC_PATH,
        { 'content-type': 'application/json' },
        { jsonrpc: '2.0', id: 10, method: 'oumv/applyEdit', params: {} }
      );
      expect(single.status).toBe(200);
      expect(JSON.parse(single.body).error.code).toBe(-32601);

      const batch = await callMiddleware(
        mw,
        'POST',
        BRIDGE_RPC_PATH,
        { 'content-type': 'application/json' },
        [
          { jsonrpc: '2.0', id: 11, method: 'oumv/applyEdit', params: {} },
          { jsonrpc: '2.0', id: 12, method: 'oumv/observe', params: {} },
        ]
      );
      expect(batch.status).toBe(200);
      const arr = JSON.parse(batch.body);
      expect(arr[0].error.code).toBe(-32601);
      expect(arr[1].error.code).toBe(-32007);
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('wires readOnly mode to controller and rejects mutating RPC with -32601', async () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ng-ro-'));
    try {
      const mw = createBridgeMiddleware({
        rootDir,
        clientCode: 'export {};',
        readOnly: true,
        requireAuth: false,
      });
      const out = await callMiddleware(
        mw,
        'POST',
        BRIDGE_RPC_PATH,
        { 'content-type': 'application/json' },
        { jsonrpc: '2.0', id: 1, method: 'oumv/applyEdit', params: {} }
      );
      expect(JSON.parse(out.body).error.code).toBe(-32601);
    } finally {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });
});
