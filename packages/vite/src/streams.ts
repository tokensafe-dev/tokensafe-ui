/**
 * Streaming OUMV transports for the Vite dev server (spec §2.3 SSE, §2.4 WS).
 *
 * Both bindings are optional and must be advertised; they are attached to the
 * same HTTP server as the POST /__oumv/rpc endpoint. The WebSocket server is a
 * minimal RFC 6455 implementation (handshake + text frames + ping/pong) so the
 * plugin keeps its dependency surface unchanged — `ws` would be resolved to its
 * browser shim by the workspace's `browser` export conditions.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { createHash } from 'node:crypto';
import type { OumvStreamTrace } from '@tokensafe-ui/oumv/contracts';
import {
  OUMV_CORS_ALLOW_HEADERS,
  createOumvRequestGuard,
  rejectOumvHttp,
  rejectOumvUpgrade,
  type OumvRequestGuard,
} from './request-guard.js';

/** Minimal `http.Server` surface needed for the WS upgrade listener. */
export interface UpgradeHost {
  on(event: 'upgrade', listener: (req: IncomingMessage, socket: Duplex) => void): unknown;
  off(event: 'upgrade', listener: (req: IncomingMessage, socket: Duplex) => void): unknown;
}

export interface StreamTransportOptions {
  /** `ViteDevServer.middlewares` of the dev server. */
  middlewares: { use: (route: string, handler: (req: any, res: any, next?: () => void) => void) => void };
  /** `ViteDevServer.httpServer` (upgrade listener target). */
  httpServer: UpgradeHost | null | undefined;
  /** SSE routes, canonical first. */
  ssePaths: string[];
  /** WebSocket routes, canonical first. */
  wsPaths: string[];
  /** True when the request may use the runtime (same token check as HTTP). */
  authorize: (req: IncomingMessage) => boolean;
  /** When true, refuse SSE and WebSocket connections with 403 (`token_required_non_loopback`). */
  nonLoopbackWithoutAuth?: boolean;
  /**
   * Origin / Host guard (same instance as the HTTP endpoint). Defaults to the
   * strict loopback-only guard so a caller cannot forget it.
   */
  guard?: OumvRequestGuard;
  /** Traces newer than the cursor (monotonic `seq`). */
  getTracesSince: (seq: number) => OumvStreamTrace[];
  /** Trace + state events in one monotonic id space (canonical when present). */
  getEventsSince?: (
    seq: number
  ) => Array<{ seq: number; type: 'trace' | 'state' | 'diagnostic'; data: Record<string, unknown> }>;
  /** Same dispatcher as POST /__oumv/rpc. */
  handleRpcPayload: (payload: any) => Promise<{ statusCode: number; body: any }>;
  heartbeatMs?: number;
  pollMs?: number;
  /** §2.3: a client that lets this many bytes queue is disconnected and replays
   * from Last-Event-ID; it never makes the dev server grow without bound. */
  maxBufferedBytes?: number;
}

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_WS_PEERS = 64;
const SUPPORTED_WS_SUBPROTOCOLS = new Set(['oumv', 'oumv.v1', 'tokensafe-oumv']);
const FATAL_UTF8 = new TextDecoder('utf-8', { fatal: true });

function acceptKey(key: string): string {
  return createHash('sha1').update(key + WS_GUID).digest('base64');
}

function encodeBinaryFrame(payload: Buffer, opcode: number): Buffer {
  const length = payload.length;
  let header: Buffer;
  if (length < 126) {
    header = Buffer.from([0x80 | opcode, length]);
  } else if (length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  return Buffer.concat([header, payload]);
}

function encodeFrame(text: string, opcode = 0x1): Buffer {
  return encodeBinaryFrame(Buffer.from(text, 'utf-8'), opcode);
}

interface Frame {
  fin: boolean;
  opcode: number;
  payload: Buffer;
  size: number;
}

type FrameResult = { frame: Frame } | { incomplete: true } | { errorCode: number; errorReason: string };

function decodeFrame(buffer: Buffer): FrameResult {
  if (buffer.length < 2) return { incomplete: true };
  const first = buffer[0];
  const second = buffer[1];
  const fin = (first & 0x80) !== 0;
  const opcode = first & 0x0f;
  const masked = (second & 0x80) !== 0;
  if (!masked) {
    return { errorCode: 1002, errorReason: 'unmasked client frame' };
  }
  let length = second & 0x7f;
  let offset = 2;
  if (length === 126) {
    if (buffer.length < 4) return { incomplete: true };
    length = buffer.readUInt16BE(2);
    offset = 4;
  } else if (length === 127) {
    if (buffer.length < 10) return { incomplete: true };
    const bigLen = buffer.readBigUInt64BE(2);
    if (bigLen > BigInt(MAX_WS_MESSAGE_BYTES)) {
      return { errorCode: 1009, errorReason: 'message too big' };
    }
    length = Number(bigLen);
    offset = 10;
  }
  if (length > MAX_WS_MESSAGE_BYTES) {
    return { errorCode: 1009, errorReason: 'message too big' };
  }
  const maskOffset = offset;
  if (masked) offset += 4;
  if (buffer.length < offset + length) return { incomplete: true };
  let payload = buffer.subarray(offset, offset + length);
  if (masked) {
    const mask = buffer.subarray(maskOffset, maskOffset + 4);
    const unmasked = Buffer.allocUnsafe(length);
    for (let i = 0; i < length; i += 1) {
      unmasked[i] = payload[i] ^ mask[i & 3];
    }
    payload = unmasked;
  }
  return { frame: { fin, opcode, payload, size: offset + length } };
}

/** §2.2 body ceiling mirrored on the WS binding: a frame or a fragmented
 * message larger than this closes the peer with 1009 instead of growing memory
 * without bound (audit Low: no WS frame limit). */
const MAX_WS_MESSAGE_BYTES = 1024 * 1024;

class WebSocketPeer {
  private buffer = Buffer.alloc(0);
  private fragments: Buffer[] = [];
  private fragmentOpcode = 0;
  private chain: Promise<void> = Promise.resolve();
  sessionId = '';
  closed = false;

  constructor(
    private socket: Duplex,
    private onMessage: (peer: WebSocketPeer, text: string) => void | Promise<void>,
    private maxBufferedBytes = 1_000_000
  ) {
    socket.on('data', (chunk: Buffer) => this.feed(chunk));
    socket.on('close', () => {
      this.closed = true;
    });
    socket.on('error', () => {
      this.closed = true;
    });
  }

  send(text: string): void {
    if (this.closed) return;
    if ((this.socket as any).writableLength >= this.maxBufferedBytes) {
      this.closed = true;
      this.socket.destroy();
      return;
    }
    try {
      this.socket.write(encodeFrame(text));
    } catch {
      this.closed = true;
    }
  }

  notify(method: string, params: Record<string, unknown>): void {
    this.send(JSON.stringify({ jsonrpc: '2.0', method, params }));
  }

  close(code = 1000, reason = ''): void {
    if (this.closed) return;
    this.closed = true;
    try {
      const reasonBytes = Buffer.from(reason, 'utf-8').subarray(0, 123);
      const body = Buffer.alloc(2 + reasonBytes.length);
      body.writeUInt16BE(code, 0);
      reasonBytes.copy(body, 2);
      this.socket.write(Buffer.concat([Buffer.from([0x88, body.length]), body]));
    } catch {}
    this.socket.end();
  }

  private feed(chunk: Buffer): void {
    if (this.closed) return;
    // Avoid allocating for an obviously oversized first frame header before concatenating.
    if (this.buffer.length + chunk.length > MAX_WS_MESSAGE_BYTES + 14) {
      const need = Math.max(0, 14 - this.buffer.length);
      const probe = Buffer.concat([this.buffer.subarray(0, Math.min(this.buffer.length, 14)), chunk.subarray(0, need)]);
      const head = decodeFrame(probe);
      if ('errorCode' in head) {
        this.buffer = Buffer.alloc(0);
        this.fragments = [];
        this.fragmentOpcode = 0;
        this.close(head.errorCode, head.errorReason);
        return;
      }
      // Cap absurdly large combined bursts while allowing multiple valid pipelined frames.
      if (this.buffer.length + chunk.length > (MAX_WS_MESSAGE_BYTES + 14) * 8) {
        this.buffer = Buffer.alloc(0);
        this.fragments = [];
        this.fragmentOpcode = 0;
        this.close(1009, 'message too big');
        return;
      }
    }
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      const decoded = decodeFrame(this.buffer);
      if ('incomplete' in decoded) {
        if (this.buffer.length > MAX_WS_MESSAGE_BYTES + 14) {
          this.buffer = Buffer.alloc(0);
          this.fragments = [];
          this.fragmentOpcode = 0;
          this.close(1009, 'message too big');
        }
        return;
      }
      if ('errorCode' in decoded) {
        this.buffer = Buffer.alloc(0);
        this.fragments = [];
        this.fragmentOpcode = 0;
        this.close(decoded.errorCode, decoded.errorReason);
        return;
      }
      const frame = decoded.frame;
      this.buffer = this.buffer.subarray(frame.size);
      // RFC 6455 §5.5: control frames MUST NOT be fragmented and payload <= 125 bytes.
      if (frame.opcode >= 0x8) {
        if (!frame.fin || frame.payload.length > 125) {
          this.close(1002, 'invalid control frame');
          return;
        }
      }
      if (frame.opcode === 0x8) {
        if (frame.payload.length === 1) {
          this.close(1002, 'invalid close payload');
          return;
        }
        if (frame.payload.length >= 2) {
          try {
            FATAL_UTF8.decode(frame.payload.subarray(2));
          } catch {
            this.close(1007, 'invalid UTF-8 in close reason');
            return;
          }
        }
        this.close(1000);
        return;
      }
      if (frame.opcode === 0x9) {
        try {
          if ((this.socket as any).writableLength < this.maxBufferedBytes) {
            this.socket.write(encodeBinaryFrame(frame.payload, 0xa));
          }
        } catch {}
        continue;
      }
      if (frame.opcode === 0xa) continue;
      if (frame.opcode === 0x0 || frame.opcode === 0x1 || frame.opcode === 0x2) {
        if (frame.opcode === 0x0) {
          if (this.fragments.length === 0) {
            this.close(1002, 'unexpected continuation frame');
            return;
          }
        } else {
          if (this.fragments.length > 0) {
            this.close(1002, 'interleaved data frame');
            return;
          }
          this.fragmentOpcode = frame.opcode;
        }
        const pending = this.fragments.reduce((total, part) => total + part.length, 0) + frame.payload.length;
        if (frame.payload.length > MAX_WS_MESSAGE_BYTES || pending > MAX_WS_MESSAGE_BYTES) {
          this.fragments = [];
          this.fragmentOpcode = 0;
          this.close(1009, 'message too big');
          return;
        }
        this.fragments.push(frame.payload);
        if (!frame.fin) continue;
        const combined = Buffer.concat(this.fragments);
        const messageOpcode = this.fragmentOpcode;
        this.fragments = [];
        this.fragmentOpcode = 0;
        let text: string;
        try {
          text = messageOpcode === 0x1 ? FATAL_UTF8.decode(combined) : combined.toString('utf-8');
        } catch {
          this.close(1007, 'invalid UTF-8');
          return;
        }
        this.chain = this.chain
          .then(() => this.onMessage(this, text))
          .catch(() => {});
        continue;
      }
      this.close(1002, 'unsupported opcode');
      return;
    }
  }
}

/**
 * Attaches `GET /__oumv/events` (SSE) and WS upgrade handling for
 * `/__oumv/rpc` to the dev server. Returns an unsubscribe function.
 */
export function attachStreamTransports(options: StreamTransportOptions): () => void {
  const heartbeatMs = options.heartbeatMs ?? 15_000;
  const pollMs = options.pollMs ?? 300;
  const maxBufferedBytes = options.maxBufferedBytes ?? 1_000_000;
  const peers: WebSocketPeer[] = [];
  const cursors = new Map<WebSocketPeer, number>();
  const sseCleanups = new Set<() => void>();
  const guard = options.guard ?? createOumvRequestGuard();

  const sseHandler = (req: IncomingMessage, res: ServerResponse) => {
    if (options.nonLoopbackWithoutAuth) {
      res.statusCode = 403;
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: {
            code: -32007,
            message: 'PERMISSION_DENIED: non-loopback OUMV binding requires auth',
            data: { reason: 'token_required_non_loopback' },
          },
        })
      );
      return;
    }
    const decision = guard.check(req);
    if (!decision.allowed) {
      rejectOumvHttp(res, decision);
      return;
    }
    const cors = guard.corsHeaders(decision);
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        ...cors,
        ...(decision.corsOrigin
          ? {
              'Access-Control-Allow-Methods': 'GET, OPTIONS',
              'Access-Control-Allow-Headers': OUMV_CORS_ALLOW_HEADERS,
            }
          : {}),
      });
      res.end();
      return;
    }
    if (req.method !== 'GET') {
      res.statusCode = 405;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: 'SSE requires GET' }));
      return;
    }
    if (!options.authorize(req)) {
      res.statusCode = 401;
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32007, message: 'PERMISSION_DENIED: invalid OUMV session token' },
        })
      );
      return;
    }

    res.writeHead(200, {
      ...cors,
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(': connected\n\n');

    // §2.3: a client that stops reading must not grow the dev server's memory.
    // Past the bound the socket is dropped; Last-Event-ID replays what it missed.
    const writeSse = (chunk: string): boolean => {
      if (res.destroyed) return false;
      if (res.writableLength >= maxBufferedBytes) {
        res.destroy();
        return false;
      }
      res.write(chunk);
      return true;
    };

    const lastEventId = String(req.headers['last-event-id'] ?? '');
    let cursor = Number.parseInt(lastEventId, 10);
    if (!Number.isFinite(cursor)) cursor = 0;

    const flush = () => {
      if (res.destroyed) return;
      if (options.getEventsSince) {
        for (const event of options.getEventsSince(cursor)) {
          if (!writeSse(`id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event.data)}\n\n`)) return;
          cursor = event.seq;
        }
        return;
      }
      for (const trace of options.getTracesSince(cursor)) {
        if (!writeSse(`id: ${trace.seq}\nevent: trace\ndata: ${JSON.stringify(trace)}\n\n`)) return;
        cursor = trace.seq;
      }
    };
    flush();

    const poll = setInterval(flush, pollMs);
    const heartbeat = setInterval(() => {
      writeSse(`event: heartbeat\ndata: ${JSON.stringify(new Date().toISOString())}\n\n`);
    }, heartbeatMs);

    let stopped = false;
    const stop = () => {
      if (stopped) return;
      stopped = true;
      clearInterval(poll);
      clearInterval(heartbeat);
      sseCleanups.delete(stop);
      try {
        res.end();
      } catch {}
    };
    sseCleanups.add(stop);
    req.on('close', stop);
    if (typeof res.on === 'function') {
      res.on('close', stop);
      res.on('error', stop);
    }
  };

  for (const route of options.ssePaths) {
    options.middlewares.use(route, sseHandler);
  }

  const handleUpgrade = (req: IncomingMessage, socket: Duplex) => {
    const pathname = String(req.url || '').split('?')[0];
    if (!options.wsPaths.includes(pathname)) return; // Vite HMR owns the rest.
    // Browsers apply no CORS to WebSockets: Origin/Host are checked first and a
    // refused upgrade is closed before any 101 is written.
    if (options.nonLoopbackWithoutAuth) {
      const body = JSON.stringify({
        jsonrpc: '2.0',
        id: null,
        error: {
          code: -32007,
          message: 'PERMISSION_DENIED: non-loopback OUMV binding requires auth',
          data: { reason: 'token_required_non_loopback' },
        },
      });
      socket.write(
        `HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`
      );
      socket.destroy();
      return;
    }
    if (!guard.check(req).allowed) {
      rejectOumvUpgrade(socket);
      return;
    }
    if (!options.authorize(req)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n');
      socket.destroy();
      return;
    }
    const upgradeHdr = String(req.headers['upgrade'] ?? '').toLowerCase();
    const versionHdr = String(req.headers['sec-websocket-version'] ?? '').trim();
    if (upgradeHdr !== 'websocket' || versionHdr !== '13') {
      socket.write('HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n');
      socket.destroy();
      return;
    }
    if (peers.length >= MAX_WS_PEERS) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\n\r\n');
      socket.destroy();
      return;
    }
    const key = req.headers['sec-websocket-key'];
    if (typeof key !== 'string' || !key.trim()) {
      socket.write('HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n');
      socket.destroy();
      return;
    }

    const headers = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${acceptKey(key)}`,
    ];
    const requestedProtocols = String(req.headers['sec-websocket-protocol'] ?? '')
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean);
    const negotiatedProtocol = requestedProtocols.find((proto) => SUPPORTED_WS_SUBPROTOCOLS.has(proto));
    if (negotiatedProtocol) {
      headers.push(`Sec-WebSocket-Protocol: ${negotiatedProtocol}`);
    }
    socket.write(headers.join('\r\n') + '\r\n\r\n');

    const peer = new WebSocketPeer(socket, (self, text) => handleFrame(self, text), maxBufferedBytes);
    peers.push(peer);
    socket.on('close', () => {
      const index = peers.indexOf(peer);
      if (index >= 0) peers.splice(index, 1);
      cursors.delete(peer);
      // Spec §2.4: closing the socket ends the session bound to it.
      if (peer.sessionId) {
        void options
          .handleRpcPayload({
            jsonrpc: '2.0',
            id: 0,
            method: 'oumv/disconnect',
            params: { sessionId: peer.sessionId },
          })
          .catch(() => {});
      }
    });
  };

  const handleFrame = async (peer: WebSocketPeer, text: string) => {
    let payload: any;
    try {
      payload = JSON.parse(text);
    } catch (err: any) {
      peer.send(
        JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: `Parse error: ${err.message}` },
        })
      );
      return;
    }

    const isNotification =
      !Array.isArray(payload) && payload && typeof payload === 'object' && payload.id === undefined;
    let out: { statusCode: number; body: any };
    try {
      out = await options.handleRpcPayload(payload);
    } catch (err: any) {
      peer.send(
        JSON.stringify({
          jsonrpc: '2.0',
          id: Array.isArray(payload) ? null : (payload?.id ?? null),
          error: { code: -32603, message: `INTERNAL_ERROR: ${err?.message ?? err}` },
        })
      );
      return;
    }
    if (isNotification && !out.body?.error) return;
    if (out.body !== undefined && out.body !== null) peer.send(JSON.stringify(out.body));
    if (!Array.isArray(payload) && payload?.method === 'oumv/handshake' && out.body?.result?.sessionId) {
      peer.sessionId = String(out.body.result.sessionId);
    }
  };

  if (options.httpServer) {
    options.httpServer.on('upgrade', handleUpgrade);
  }

  // Push new traces/states/diagnostics to handshaken WS peers:
  // `notifications/oumv.trace`, `notifications/oumv.state` and
  // `notifications/oumv.diagnostic` (spec §2.4/§2.6).
  const notify = setInterval(() => {
    if (peers.length === 0) return;
    for (const peer of peers) {
      if (!peer.sessionId || peer.closed) continue;
      const cursor = cursors.get(peer) ?? 0;
      if (options.getEventsSince) {
        for (const event of options.getEventsSince(cursor)) {
          if (event.type === 'state') {
            peer.notify('notifications/oumv.state', { sessionId: peer.sessionId, ...event.data });
          } else if (event.type === 'diagnostic') {
            peer.notify('notifications/oumv.diagnostic', { sessionId: peer.sessionId, ...event.data });
          } else {
            peer.notify('notifications/oumv.trace', { sessionId: peer.sessionId, trace: event.data });
          }
          cursors.set(peer, event.seq);
        }
        continue;
      }
      for (const trace of options.getTracesSince(cursor)) {
        peer.notify('notifications/oumv.trace', { sessionId: peer.sessionId, trace });
        cursors.set(peer, trace.seq);
      }
    }
  }, pollMs);

  return () => {
    clearInterval(notify);
    for (const stopSse of [...sseCleanups]) stopSse();
    for (const peer of peers) peer.close();
    if (options.httpServer) options.httpServer.off('upgrade', handleUpgrade);
  };
}
