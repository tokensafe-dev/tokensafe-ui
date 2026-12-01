import { describe, it, expect } from 'vitest';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createBridgeMiddleware } from '../src/angular-builder/index.js';

const BATCH = '[{"jsonrpc":"2.0","id":"wire-batch-a","method":"oumv/handshake","params":{"protocolVersion":"1.8.0"}},{"jsonrpc":"2.0","id":"wire-batch-b","method":"oumv/handshake","params":{"protocolVersion":"1.8.0"}},{"jsonrpc":"2.0","method":"notifications/oumv.state","params":{"sessionId":"wire-none"}}]';

function fakeRequest(url: string, body: string): any {
  const req: any = new EventEmitter();
  req.method = 'POST';
  req.url = url;
  req.headers = { 'content-type': 'application/json', host: 'localhost:4300' };
  req.destroy = () => {};
  setImmediate(() => {
    req.emit('data', Buffer.from(body));
    req.emit('end');
  });
  return req;
}

function fakeResponse(): any {
  const res: any = new EventEmitter();
  res.status = 0;
  res.chunks = [] as string[];
  res.writeHead = (status: number) => {
    res.status = status;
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

describe('batch repro on a real controller', () => {
  it('answers a batch of two handshakes plus a notification', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oumv-batch-repro-'));
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'x', dependencies: { '@angular/core': '^22.0.0' } }));
    fs.writeFileSync(
      path.join(dir, 'src', 'app.component.ts'),
      "import { Component } from '@angular/core';\n@Component({ selector: 'app-root', standalone: true, template: '<button data-agent-id=\"probe-btn\">go</button>' })\nexport class AppComponent {}\n"
    );
    process.env.TOKENSAFE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'oumv-batch-home-'));
    // The §2.3 batch shape is the subject; token enforcement defaults on now.
    const middleware = createBridgeMiddleware({ rootDir: dir, clientCode: 'export {};', requireAuth: false });
    const res = fakeResponse();
    middleware(fakeRequest('/__oumv/rpc', BATCH), res, () => {});
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(res.status).toBe(200);
    const body = JSON.parse(res.chunks.join(''));
    // §2.3: a batch answers the requests and drops the notification.
    expect(Array.isArray(body)).toBe(true);
    expect(body.map((entry: any) => entry.id)).toEqual(['wire-batch-a', 'wire-batch-b']);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
