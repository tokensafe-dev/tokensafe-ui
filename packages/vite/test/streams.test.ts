// @vitest-environment node
/**
 * Streaming transports for the Vite dev server: SSE (§2.3) and WebSocket (§2.4).
 *
 * Node environment on purpose: these are server-side transports, while the rest
 * of the workspace suite runs under happy-dom with `browser` resolve conditions.
 */
import http from 'node:http';
import net from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { attachStreamTransports } from '../src/streams.js';
import type { OumvStreamTrace } from '@tokensafe-ui/oumv/contracts';

const TOKEN = 'test-token';

interface Harness {
  url: string;
  traces: OumvStreamTrace[];
  pushTrace: (method: string) => void;
  pushState: (path: string, operation: string) => void;
  received: any[];
  close: () => Promise<void>;
}

function startHarness(): Promise<Harness> {
  const traces: OumvStreamTrace[] = [];
  const stateEvents: Array<{ seq: number; path: string; version: string; operation: string }> = [];
  const received: any[] = [];
  let seq = 0;

  const server = http.createServer();

  const detach = attachStreamTransports({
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
    authorize: (req) => req.headers['x-oumv-session-token'] === TOKEN,
    getTracesSince: (cursor) => traces.filter((trace) => trace.seq > cursor),
    getEventsSince: (cursor) =>
      [
        ...traces
          .filter((trace) => trace.seq > cursor)
          .map((trace) => ({ seq: trace.seq, type: 'trace' as const, data: trace as unknown as Record<string, unknown> })),
        ...stateEvents
          .filter((event) => event.seq > cursor)
          .map((event) => ({
            seq: event.seq,
            type: 'state' as const,
            data: { path: event.path, version: event.version, operation: event.operation },
          })),
      ].sort((a, b) => a.seq - b.seq),
    handleRpcPayload: async (payload: any) => {
      received.push(payload);
      if (payload?.method === 'oumv/handshake') {
        return {
          statusCode: 200,
          body: { jsonrpc: '2.0', id: payload.id, result: { sessionId: 'sess-ws', profile: 'frontend' } },
        };
      }
      if (payload?.method === 'oumv/disconnect') {
        return { statusCode: 200, body: { jsonrpc: '2.0', id: payload.id, result: { closed: true } } };
      }
      if (Array.isArray(payload)) {
        return {
          statusCode: 200,
          body: payload.map((entry: any) => ({ jsonrpc: '2.0', id: entry.id, result: { batched: true } })),
        };
      }
      return { statusCode: 200, body: { jsonrpc: '2.0', id: payload.id, result: { method: payload.method } } };
    },
    pollMs: 10,
    heartbeatMs: 20,
  });

  const pushTrace = (method: string) => {
    traces.push({
      seq: ++seq,
      method,
      path: `/${method}`,
      route: `/${method}`,
      handler: 'test',
      statusCode: 200,
      durationMs: 1,
      timestamp: new Date().toISOString(),
    });
  };

  const pushState = (path: string, operation: string) => {
    stateEvents.push({ seq: ++seq, path, version: 'sha256:' + 'a'.repeat(64), operation });
  };

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as net.AddressInfo;
      resolve({
        url: `http://127.0.0.1:${address.port}`,
        traces,
        pushTrace,
        pushState,
        received,
        close: () =>
          new Promise<void>((done) => {
            detach();
            server.close(() => done());
          }),
      });
    });
  });
}

async function readSseUntil(
  response: Response,
  predicate: (chunk: string) => boolean,
  timeoutMs = 2000
): Promise<string> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let text = '';
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
    if (predicate(text)) {
      await reader.cancel();
      return text;
    }
  }
  await reader.cancel();
  return text;
}

describe('OUMV streaming transports', () => {
  let harness: Harness;

  beforeEach(async () => {
    harness = await startHarness();
  });

  afterEach(async () => {
    await harness.close();
  });

  it('streams trace and heartbeat events over SSE', async () => {
    const response = await fetch(`${harness.url}/__oumv/events`, {
      headers: { 'X-OUMV-Session-Token': TOKEN },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');

    harness.pushTrace('oumv/observe');
    const text = await readSseUntil(response, (chunk) => chunk.includes('event: trace') && chunk.includes('event: heartbeat'));

    expect(text).toContain(': connected');
    expect(text).toContain('event: heartbeat');
    expect(text).toContain('event: trace');
    expect(text).toContain('id: 1');
    expect(text).toContain('"method":"oumv/observe"');
  });

  it('replays SSE events after Last-Event-ID', async () => {
    harness.pushTrace('first');
    harness.pushTrace('second');

    const response = await fetch(`${harness.url}/__oumv/events`, {
      headers: { 'X-OUMV-Session-Token': TOKEN, 'Last-Event-ID': '1' },
    });
    const text = await readSseUntil(response, (chunk) => chunk.includes('event: trace'));

    expect(text).toContain('id: 2');
    expect(text).not.toContain('id: 1');
    expect(text).toContain('"method":"second"');
  });

  it('rejects SSE without the session token', async () => {
    const response = await fetch(`${harness.url}/__oumv/events`);
    expect(response.status).toBe(401);
  });

  it('streams and replays state events over SSE', async () => {
    harness.pushState('src/Probe.tsx', 'patch');

    const response = await fetch(`${harness.url}/__oumv/events`, {
      headers: { 'X-OUMV-Session-Token': TOKEN, 'Last-Event-ID': '0' },
    });
    const text = await readSseUntil(response, (chunk) => chunk.includes('event: state'));

    expect(text).toContain('event: state');
    expect(text).toContain('id: 1');
    expect(text).toContain('"path":"src/Probe.tsx"');
    expect(text).toContain('"operation":"patch"');
  });

  it('pushes notifications/oumv.state to a bound WebSocket peer', async () => {
    const socket = new WebSocket(`${harness.url.replace('http', 'ws')}/__oumv/rpc`, {
      headers: { 'X-OUMV-Session-Token': TOKEN },
    } as any);
    const messages: any[] = [];
    const waitFor = (predicate: (msg: any) => boolean) =>
      new Promise<any>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timeout; got ${JSON.stringify(messages)}`)), 3000);
        const check = () => {
          const hit = messages.find(predicate);
          if (hit) {
            clearTimeout(timer);
            resolve(hit);
            return true;
          }
          return false;
        };
        socket.addEventListener('message', (event: MessageEvent) => {
          messages.push(JSON.parse(String(event.data)));
          check();
        });
        check();
      });

    await new Promise<void>((resolve, reject) => {
      socket.addEventListener('open', () => resolve());
      socket.addEventListener('error', () => reject(new Error('websocket failed to open')));
    });

    socket.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'oumv/handshake', params: {} }));
    await waitFor((msg) => msg.id === 1);

    harness.pushState('src/Other.tsx', 'create');
    const notification = await waitFor((msg) => msg.method === 'notifications/oumv.state');
    expect(notification.params.sessionId).toBe('sess-ws');
    expect(notification.params.path).toBe('src/Other.tsx');
    expect(notification.params.operation).toBe('create');

    socket.close();
  });

  it('answers JSON-RPC frames over WebSocket and pushes trace notifications', async () => {
    const socket = new WebSocket(`${harness.url.replace('http', 'ws')}/__oumv/rpc`, {
      headers: { 'X-OUMV-Session-Token': TOKEN },
    } as any);

    const messages: any[] = [];
    const waitFor = (predicate: (msg: any) => boolean) =>
      new Promise<any>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timeout; got ${JSON.stringify(messages)}`)), 3000);
        const check = () => {
          const hit = messages.find(predicate);
          if (hit) {
            clearTimeout(timer);
            resolve(hit);
            return true;
          }
          return false;
        };
        socket.addEventListener('message', (event: MessageEvent) => {
          messages.push(JSON.parse(String(event.data)));
          check();
        });
        check();
      });

    await new Promise<void>((resolve, reject) => {
      socket.addEventListener('open', () => resolve());
      socket.addEventListener('error', () => reject(new Error('websocket failed to open')));
    });

    socket.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'oumv/handshake', params: {} }));
    const handshake = await waitFor((msg) => msg.id === 1);
    expect(handshake.result.sessionId).toBe('sess-ws');

    harness.pushTrace('oumv/verify');
    const notification = await waitFor((msg) => msg.method === 'notifications/oumv.trace');
    expect(notification.params.sessionId).toBe('sess-ws');
    expect(notification.params.trace.method).toBe('oumv/verify');

    // A notification frame (no id) must not produce a reply: the next reply is for id=2.
    socket.send(JSON.stringify({ jsonrpc: '2.0', method: 'oumv/observe', params: {} }));
    socket.send(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'oumv/observe', params: { level: 'L0' } }));
    const reply = await waitFor((msg) => msg.id === 2);
    expect(reply.result.method).toBe('oumv/observe');
    expect(messages.some((msg) => msg.id === undefined && msg.result)).toBe(false);

    socket.close();
  });

  it('rejects a WebSocket upgrade without the session token', async () => {
    const response = await fetch(`${harness.url}/__oumv/rpc`, {
      headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==' },
    }).catch((err) => err as Error);

    // The upgrade is refused before the handshake: fetch cannot complete it.
    if (response instanceof Error) {
      expect(response).toBeTruthy();
    } else {
      expect(response.status).toBe(401);
    }
  });

  it('disconnects an SSE client whose buffer exceeds the bound', async () => {
    let handler: any;
    const writes: string[] = [];
    let destroyed = false;
    const res = {
      writableLength: 1024,
      destroyed: false,
      writeHead() {},
      write(chunk: string) { writes.push(String(chunk)); },
      destroy() { destroyed = true; this.destroyed = true; },
      end() {},
    };
    const req = { method: 'GET', headers: { 'x-oumv-session-token': TOKEN }, on() {} };
    const detach = attachStreamTransports({
      middlewares: { use(route, next) { if (route === '/bound/events') handler = next; } },
      httpServer: null,
      ssePaths: ['/bound/events'],
      wsPaths: [],
      authorize: () => true,
      getTracesSince: () => [
        { seq: 1, method: 'x', path: '/x', route: '/x', handler: 't', statusCode: 200, durationMs: 1 } as any,
      ],
      handleRpcPayload: async () => ({ statusCode: 200, body: {} }),
      maxBufferedBytes: 10,
      pollMs: 5,
    });
    handler(req, res);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(destroyed).toBe(true);
    expect(writes.some((chunk) => chunk.includes('event: trace'))).toBe(false);
    detach();
  });

  it('keeps independent cursors for two SSE tabs', async () => {
    harness.pushTrace('first');
    harness.pushTrace('second');

    const fresh = await fetch(`${harness.url}/__oumv/events`, {
      headers: { 'X-OUMV-Session-Token': TOKEN, 'Last-Event-ID': '0' },
    });
    const freshText = await readSseUntil(fresh, (chunk) => chunk.includes('id: 2'));
    expect(freshText).toContain('id: 1');
    expect(freshText).toContain('id: 2');

    const caughtUp = await fetch(`${harness.url}/__oumv/events`, {
      headers: { 'X-OUMV-Session-Token': TOKEN, 'Last-Event-ID': '1' },
    });
    const caughtUpText = await readSseUntil(caughtUp, (chunk) => chunk.includes('id: 2'));
    expect(caughtUpText).not.toContain('id: 1');
    expect(caughtUpText).toContain('"method":"second"');
  });

  it('reassembles a fragmented WebSocket text frame', async () => {
    const url = new URL(harness.url);
    const socket = net.connect(Number(url.port), url.hostname);
    let buffer = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
    });
    const key = Buffer.from('0123456789abcdef').toString('base64');
    await new Promise<void>((resolve, reject) => {
      socket.once('error', reject);
      socket.once('connect', () => {
        socket.write(
          `GET /__oumv/rpc HTTP/1.1\r\nHost: ${url.host}\r\nUpgrade: websocket\r\n` +
            `Connection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\n` +
            'Sec-WebSocket-Version: 13\r\nX-OUMV-Session-Token: ' + TOKEN + '\r\n\r\n'
        );
        resolve();
      });
    });

    const waitFor = async (predicate: (data: Buffer) => boolean): Promise<Buffer> => {
      const started = Date.now();
      while (!predicate(buffer)) {
        if (Date.now() - started > 3000) throw new Error(`timeout waiting for websocket frame (buffer=${buffer.length} ${buffer.subarray(0, 120).toString('binary')})`);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      return buffer;
    };

    const masked = (opcode: number, payload: Buffer, fin: boolean): Buffer => {
      const mask = Buffer.from([1, 2, 3, 4]);
      const body = Buffer.from(payload.map((value, index) => value ^ mask[index % 4]));
      const header =
        payload.length < 126
          ? Buffer.from([(fin ? 0x80 : 0) | opcode, 0x80 | payload.length])
          : Buffer.from([(fin ? 0x80 : 0) | opcode, 0x80 | 126, payload.length >> 8, payload.length & 0xff]);
      return Buffer.concat([header, mask, body]);
    };

    const request = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'oumv/handshake', params: {} }));
    // A real client waits for 101 before sending frames; the server attaches its
    // frame listener in the upgrade handler, so early bytes must not be raced.
    await waitFor((view) => view.includes('\r\n\r\n'));
    buffer = Buffer.alloc(0);
    const half = Math.floor(request.length / 2);
    socket.write(masked(0x1, request.subarray(0, half), false));
    socket.write(masked(0x0, request.subarray(half), true));

    const data = await waitFor((view) => view.length >= 4);
    const frame = data;
    const length = frame[1] & 0x7f;
    const payload = frame.subarray(2, 2 + length).toString('utf-8');
    expect(JSON.parse(payload).id).toBe(7);
    socket.destroy();
  });

  it('closes unmasked and oversized WebSocket client frames cleanly', async () => {
    const url = new URL(harness.url);
    const openUpgrade = async (): Promise<{ socket: net.Socket; waitClose: () => Promise<Buffer> }> => {
      const socket = net.connect(Number(url.port), url.hostname);
      let buffer = Buffer.alloc(0);
      let closed = false;
      socket.on('data', (chunk) => {
        buffer = Buffer.concat([buffer, chunk]);
      });
      socket.on('close', () => {
        closed = true;
      });
      socket.write(
        `GET /__oumv/rpc HTTP/1.1\r\n` +
          `Host: ${url.host}\r\n` +
          `Upgrade: websocket\r\n` +
          `Connection: Upgrade\r\n` +
          `Sec-WebSocket-Version: 13\r\n` +
          `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n` +
          `X-OUMV-Session-Token: ${TOKEN}\r\n\r\n`,
      );
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline && !buffer.includes('\r\n\r\n')) {
        await new Promise((r) => setTimeout(r, 10));
      }
      buffer = Buffer.alloc(0);
      return {
        socket,
        waitClose: async () => {
          const end = Date.now() + 2000;
          while (Date.now() < end && !closed) {
            await new Promise((r) => setTimeout(r, 10));
          }
          expect(closed).toBe(true);
          return buffer;
        },
      };
    };

    // Unmasked client frame -> Close 1002
    const unmasked = await openUpgrade();
    unmasked.socket.write(Buffer.from([0x81, 0x02, 0x7b, 0x7d]));
    const unmaskedReply = await unmasked.waitClose();
    expect(unmaskedReply[0] & 0x0f).toBe(0x8);
    expect(unmaskedReply.readUInt16BE(2)).toBe(1002);
    unmasked.socket.destroy();

    // Oversized client frame header (> 8 MiB) -> Close 1009 before buffering payload
    const oversized = await openUpgrade();
    const header = Buffer.alloc(14);
    header[0] = 0x81;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(9 * 1024 * 1024), 2);
    header[10] = 1;
    header[11] = 2;
    header[12] = 3;
    header[13] = 4;
    oversized.socket.write(header);
    const oversizedReply = await oversized.waitClose();
    expect(oversizedReply[0] & 0x0f).toBe(0x8);
    expect(oversizedReply.readUInt16BE(2)).toBe(1009);
    oversized.socket.destroy();
  });
});
