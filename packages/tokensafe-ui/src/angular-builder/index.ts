/**
 * OUMV adapter for the Angular CLI dev server (`ng serve`).
 *
 * Angular exposes no third-party Vite plugin slot, so the adapter cannot reuse
 * the Vite plugin. What it does expose (as an experimental API, see
 * `@angular/build/src/builders/dev-server/builder.js`) is the dev-server
 * builder's `execute(options, context, extensions)` where `extensions` accepts
 * `indexHtmlTransformer` and `middleware`. That is enough for the same mount the
 * Vite plugin performs: inject one module script, serve it, and host the OUMV
 * RPC controller behind HTTP.
 *
 * The controller is transport-agnostic (`BridgeChannel`): it sends commands over
 * the page's SSE stream and receives snapshots/traces/replies through POSTs.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
/**
 * Structural minimum the middleware needs from Node's request/response.
 *
 * The DTS rollup cannot resolve named exports of the ambient `node:http`
 * module (it emits `undefined` placeholders), and the adapter never touches the
 * rest of the Node types. Real `IncomingMessage`/`ServerResponse` satisfy these
 * interfaces structurally, so Angular's dev-server hook stays typed.
 */
export interface TokenSafeRequest {
  method?: string;
  url?: string;
  headers: Record<string, string | string[] | undefined>;
  on(event: string, listener: (...args: any[]) => void): unknown;
  pause(): void;
  destroy(): void;
}

export interface TokenSafeResponse {
  writeHead(status: number, headers?: Record<string, string>): unknown;
  /** SSE frames on the bridge stream. */
  write(chunk: string): unknown;
  end(body?: string): void;
  /** The stream closes when the page navigates away. */
  on(event: string, listener: (...args: any[]) => void): unknown;
}
import { BridgeBroker } from '@tokensafe-ui/core';
import {
  getAngularBridgeClientCode,
  createAngularOumvController,
  createOumvRequestGuard,
  rejectOumvHttp,
  OUMV_CORS_ALLOW_HEADERS,
  oumvTokensMatch,
  presentedOumvSessionToken,
  resolveOumvSessionToken,
  clearWorkspaceRuntimeDescriptor,
  isReadOnlyAbsentMethod,
} from '@tokensafe-ui/vite';
import type { BridgeChannel } from '@tokensafe-ui/vite';

export const BRIDGE_SCRIPT_PATH = '/@oumv/angular-bridge.js';
export const BRIDGE_RPC_PATH = '/__oumv/rpc';
const WS_PREFIX = 'oumv:angular';
const SUPPORTED_MAJOR = [20, 21, 22];

/** Page → server message kinds the controller subscribes to. */
const REPLY_KINDS = new Set(['snapshot', 'trace', 'observe-res', 'verify-res']);

class HttpChannel implements BridgeChannel {
  private handlers = new Map<string, Array<(data: any) => void>>();

  constructor(private broker: BridgeBroker) {}

  on(event: string, handler: (data: any) => void): void {
    const list = this.handlers.get(event) ?? [];
    list.push(handler);
    this.handlers.set(event, list);
  }

  send(event: string, data: unknown): void {
    const kind = event.startsWith(`${WS_PREFIX}-`) ? event.slice(WS_PREFIX.length + 1) : 'command';
    const target = this.broker.freshest();
    if (!target) return;
    const payload = data && typeof data === 'object' ? (data as Record<string, unknown>) : {};
    this.broker.command(target.sessionId, 'command', { kind, ...payload });
  }

  dispatch(kind: string, payload: unknown): void {
    for (const handler of this.handlers.get(`${WS_PREFIX}-${kind}`) ?? []) {
      try {
        handler(payload);
      } catch {
        /* a failing page message must not kill the dev server */
      }
    }
  }
}

export interface BridgeMiddlewareOptions {
  clientCode: string;
  broker?: BridgeBroker;
  channel?: BridgeChannel;
  controller?: { handleRpcPayload: (payload: unknown) => Promise<unknown> };
  rootDir: string;
  /** Injectable for tests; defaults to a real controller bound to `channel`. */
  createController?: (rootDir: string, channel: BridgeChannel) => { handleRpcPayload: (payload: unknown) => Promise<unknown> };
  /** Extra cross-origin pages allowed on the RPC endpoint (exact match); also `OUMV_ALLOWED_ORIGINS`. */
  allowedOrigins?: string[];
  /** Extra non-loopback Host names (DNS-rebinding guard); also `OUMV_ALLOWED_HOSTS`. */
  allowedHosts?: string[];
  /**
   * OUMV §12 session token for agent JSON-RPC calls. Defaults to
   * `TOKENSAFE_OUMV_AUTH_TOKEN` (then `OUMV_TOKEN`); without either a random
   * token is generated and published only in the local 0600 descriptor. The
   * page's own bridge messages keep their per-page broker token and never need it.
   */
  sessionToken?: string;
  /** Refuse agent calls without the token; defaults to true (generated token included). */
  requireAuth?: boolean;
  /** OUMV §8.5 read-only deployment: disable mutating methods and advertise `readOnly: true`. */
  readOnly?: boolean;
  /** §2.3 SSE backpressure bound; slow clients past this byte limit are disconnected. */
  maxBufferedBytes?: number;
}

export interface BridgeMiddleware {
  (req: TokenSafeRequest, res: TokenSafeResponse, next: (err?: unknown) => void): void;
  broker: BridgeBroker;
  channel: BridgeChannel;
  controller: { handleRpcPayload: (payload: unknown) => Promise<unknown> };
}

function readBody(req: TokenSafeRequest, limitBytes = 4 * 1024 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (tooLarge) return; // drain the rest so the client finishes sending
      if (size > limitBytes) {
        // Rejecting mid-upload closed the socket before the 413 could be read
        // (the conformance probe saw a reset, not a status). Discard the body
        // and answer once the request ends.
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) {
        const error: any = new Error(`request body exceeds ${limitBytes} bytes`);
        error.code = 'E_BODY_TOO_LARGE';
        reject(error);
        return;
      }
      resolve(Buffer.concat(chunks).toString('utf-8'));
    });
    req.on('error', reject);
  });
}

function isBlockedStaticPath(rawPathname: string): 'ok' | 'bad_encoding' | 'blocked' {
  let decoded = rawPathname;
  for (let round = 0; round < 4; round += 1) {
    let next: string;
    try {
      next = decodeURIComponent(decoded);
    } catch {
      return 'bad_encoding';
    }
    if (next === decoded) break;
    decoded = next;
  }
  if (/%[0-9a-f]{2}/i.test(decoded)) {
    return 'blocked';
  }
  const normalized = path.posix.normalize('/' + decoded.replace(/\\/g, '/').replace(/^\/+/, ''));
  const segments = normalized.toLowerCase().split('/').filter(Boolean);
  const envAllow = new Set(['.env.example', '.env.sample', '.env.template']);
  for (const seg of segments) {
    if (seg === '.tokensafe' || seg === '.git') return 'blocked';
    if ((seg === '.env' || seg.startsWith('.env.')) && !envAllow.has(seg)) return 'blocked';
  }
  return 'ok';
}

function sendJson(res: TokenSafeResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(text);
}

/**
 * Serves the bridge module, the SSE stream and the JSON-RPC endpoint.
 *
 * `next()` is called for anything else, so the Angular dev server keeps serving
 * the app exactly as before.
 */
export function createBridgeMiddleware(options: BridgeMiddlewareOptions): BridgeMiddleware {
  const broker = options.broker ?? new BridgeBroker();
  const channel = (options.channel ?? new HttpChannel(broker)) as BridgeChannel & { dispatch?: (kind: string, payload: unknown) => void };
  const controller =
    options.controller ??
    (options.createController ?? ((rootDir: string, ch: BridgeChannel) => createAngularOumvController({ rootDir, channel: ch, readOnly: options.readOnly })))(
      options.rootDir,
      channel
    );
  const maxBufferedBytes = options.maxBufferedBytes ?? 1_000_000;
  const configuredToken = resolveOumvSessionToken(options.sessionToken);
  const sessionToken = configuredToken || crypto.randomBytes(16).toString('hex');
  let descriptorWritten = false;
  // Enforced by default even for the generated token: an unauthenticated OUMV
  // surface on a dev server is what a DNS-rebinding page is looking for.
  const requireAuth = options.requireAuth ?? true;
  // The page bridge registers without the session token, so Origin and Host are
  // always checked; agent JSON-RPC calls additionally need the token when set.
  const guard = createOumvRequestGuard({
    allowedOrigins: options.allowedOrigins,
    allowedHosts: options.allowedHosts,
    requireAuth: false,
  });

  const middleware = ((req: TokenSafeRequest, res: TokenSafeResponse, next: (err?: unknown) => void) => {
    const rawUrl = String(req.url || '');
    const [pathname, search = ''] = rawUrl.split('?');
    const query = new URLSearchParams(search);
    // The runtime descriptor under .tokensafe can carry the OUMV session token;
    // the dev server must never serve it (same rule as the Vite fs.deny entry).
    const staticCheck = isBlockedStaticPath(pathname);
    if (staticCheck !== 'ok') {
      const mutable = res as any;
      const status = staticCheck === 'bad_encoding' ? 400 : 404;
      const body = staticCheck === 'bad_encoding' ? 'Bad Request' : 'Not found';
      if (typeof mutable.writeHead === 'function') {
        mutable.writeHead(status, { 'Content-Type': 'text/plain' });
      } else {
        mutable.statusCode = status;
      }
      res.end(body);
      return;
    }
    if (process.env.TOKENSAFE_BUILDER_LOG) {
      void fs.promises
        .appendFile(
          process.env.TOKENSAFE_BUILDER_LOG,
          `${req.method || 'GET'} ${pathname} ${String((req.headers || {})['content-type'] || '')}\n`
        )
        .catch(() => {
          /* logging must never break the dev server */
        });
    }

    if (pathname === BRIDGE_SCRIPT_PATH) {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' });
      res.end(options.clientCode);
      return;
    }

    if (pathname !== BRIDGE_RPC_PATH) {
      next();
      return;
    }

    const decision = guard.check(req);
    if (!decision.allowed) {
      rejectOumvHttp(res, decision);
      return;
    }
    const cors = guard.corsHeaders(decision);
    if (Object.keys(cors).length > 0) {
      // Every answer below goes through writeHead: carry the reflected origin on all of them.
      const writeHead = res.writeHead.bind(res);
      res.writeHead = (status: number, headers?: Record<string, string>) => writeHead(status, { ...(headers ?? {}), ...cors });
    }
    if ((req.method || 'GET').toUpperCase() === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': OUMV_CORS_ALLOW_HEADERS,
      });
      res.end();
      return;
    }

    const headerVal = (name: string): string => {
      const raw = (req.headers || {})[name];
      return Array.isArray(raw) ? String(raw[0] || '') : String(raw || '');
    };
    const sessionId = headerVal('x-oumv-bridge-session') || query.get('session') || '';
    const token = headerVal('x-oumv-bridge-token') || query.get('t') || '';

    // GET without a session is the SSE stream registration; with one it is the stream itself.
    if ((req.method || 'GET').toUpperCase() === 'GET') {
      if (!sessionId) {
        sendJson(res, 400, { error: 'session and t are required for the bridge stream' });
        return;
      }
      let closed = false;
      let heartbeat: ReturnType<typeof setInterval> | null = null;
      let cleanup = () => {};
      const writeSse = (chunk: string): boolean => {
        if (closed || (res as any).destroyed) return false;
        if (((res as any).writableLength ?? 0) >= maxBufferedBytes) {
          cleanup();
          if (typeof (res as any).destroy === 'function') (res as any).destroy();
          else res.end();
          return false;
        }
        res.write(chunk);
        return true;
      };
      const unsubscribe = broker.openStream(sessionId, token, (event, data) => {
        writeSse(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      });
      if (!unsubscribe) {
        sendJson(res, 403, { error: 'unknown session or token' });
        return;
      }
      cleanup = () => {
        if (closed) return;
        closed = true;
        if (heartbeat) {
          clearInterval(heartbeat);
          heartbeat = null;
        }
        unsubscribe();
      };
      req.on('close', cleanup);
      res.on('close', cleanup);
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-store',
        connection: 'keep-alive',
      });
      if (!writeSse('event: ready\ndata: {}\n\n')) {
        return;
      }
      heartbeat = setInterval(() => {
        try {
          writeSse('event: ping\ndata: {}\n\n');
        } catch {
          /* closed */
        }
      }, 15000);
      return;
    }

    if ((req.method || 'GET').toUpperCase() !== 'POST') {
      sendJson(res, 405, { error: 'use POST for the bridge or GET for the stream' });
      return;
    }

    // §2.2: a JSON-RPC endpoint refuses a body that is not JSON.
    const rawContentType = String((req.headers || {})['content-type'] || '');
    const mediaType = rawContentType.split(';')[0].trim().toLowerCase();
    if (mediaType !== 'application/json') {
      // The fixture checks both the status and the JSON-RPC error code.
      sendJson(res, 415, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: `Invalid Request: unsupported content-type ${rawContentType || 'none'}` },
      });
      return;
    }

    readBody(req)
      .then(async (raw) => {
        let payload: any;
        try {
          payload = raw ? JSON.parse(raw) : {};
        } catch {
          // §2.2: a malformed body is a JSON-RPC parse error answered with 200,
          // not an HTTP-level rejection.
          sendJson(res, 200, {
            jsonrpc: '2.0',
            id: null,
            error: { code: -32700, message: 'Parse error: invalid JSON body' },
          });
          return;
        }
        const kind = String(payload?.kind || '');

        // §9.2: the frontend writer publishes a descriptor so discovery sees this
        // dev server. Written when a page registers, not on every RPC: the registry
        // entry names this very endpoint, and writing it mid-call makes the
        // controller discover itself and fetch back into the request.
        const host = String((req.headers || {}).host || '');
        // Publish on the first request instead of waiting for a page to register:
        // discovery must see the builder as soon as the dev server answers.
        if (host && !descriptorWritten) {
          const socket = (req as any).socket;
          const scheme = socket && socket.encrypted ? 'https' : 'http';
          try {
            const { writeWorkspaceRuntimeDescriptor } = await import('@tokensafe-ui/vite');
            writeWorkspaceRuntimeDescriptor(options.rootDir, 'frontend', {
              type: 'frontend',
              name: 'angular',
              version: '0.1.0',
              url: `${scheme}://${host}${BRIDGE_RPC_PATH}`,
              ...(sessionToken ? { sessionToken } : {}),
              capabilities: {
                observeLevels: ['L0', 'L1', 'L2', 'L3', 'L4'],
                transports: ['http'],
                ...(options.readOnly ? { readOnly: true } : { occ: true, verify: true }),
              },
            });
            descriptorWritten = true;
          } catch {
            /* discovery is best effort; the RPC answer must not depend on it */
          }
        }

        if (kind === 'register') {
          try {
            const session = broker.register(payload.url, payload.title);
            sendJson(res, 200, { sessionId: session.sessionId, token: session.token });
          } catch (err: any) {
            sendJson(res, 503, { error: err?.message ?? 'bridge session capacity reached' });
          }
          return;
        }

        if (sessionId && REPLY_KINDS.has(kind)) {
          if (!broker.authenticate(sessionId, token)) {
            sendJson(res, 403, { error: 'unknown session or token' });
            return;
          }
          if (kind === 'snapshot') broker.markSnapshot(sessionId, token);
          // The browser posts `{kind:'snapshot', snapshot}` / `{kind:'trace', trace}`;
          // the controller's handlers expect the payload itself (that is what the
          // Vite HMR channel delivers). Passing the wrapper made
          // `snap.mountedComponents` undefined and crashed causality.
          const inner =
            kind === 'snapshot' ? payload.snapshot : kind === 'trace' ? payload.trace : payload;
          channel.dispatch?.(kind, inner);
          res.writeHead(204);
          res.end();
          return;
        }

        // Otherwise it is a JSON-RPC call from the agent.
        const presented = presentedOumvSessionToken(req as any);
        const authed = !sessionToken || ((!requireAuth && !presented) || oumvTokensMatch(presented, sessionToken));
        // §8.5: check read-only absent methods before session-token auth so stale/missing
        // tokens still receive -32601 METHOD_NOT_FOUND rather than -32007.
        if (options.readOnly) {
          if (Array.isArray(payload)) {
            const anyAbsent = payload.some((item) => isReadOnlyAbsentMethod(item?.method));
            if (anyAbsent && (!authed || payload.every((item) => isReadOnlyAbsentMethod(item?.method)))) {
              sendJson(
                res,
                200,
                payload.map((item) =>
                  isReadOnlyAbsentMethod(item?.method)
                    ? {
                        jsonrpc: '2.0',
                        id: item?.id ?? null,
                        error: { code: -32601, message: `Method not found: ${item?.method}` },
                      }
                    : {
                        jsonrpc: '2.0',
                        id: item?.id ?? null,
                        error: { code: -32007, message: 'PERMISSION_DENIED: invalid OUMV session token' },
                      }
                )
              );
              return;
            }
          } else if (isReadOnlyAbsentMethod(payload?.method)) {
            sendJson(res, 200, {
              jsonrpc: '2.0',
              id: payload?.id ?? null,
              error: { code: -32601, message: `Method not found: ${payload?.method}` },
            });
            return;
          }
        }
        if (!authed) {
          sendJson(res, 401, {
            jsonrpc: '2.0',
            id: null,
            error: { code: -32007, message: 'PERMISSION_DENIED: invalid OUMV session token' },
          });
          return;
        }
        try {
          const result: any = await controller.handleRpcPayload(payload);
          if (result === undefined || result === null) {
            res.writeHead(204);
            res.end();
            return;
          }
          // The controller answers `{statusCode, body}` (the Vite plugin unwraps it);
          // over HTTP the body is the response and its status carries the code.
          if (result && typeof result === 'object' && 'statusCode' in result && 'body' in result) {
            sendJson(res, Number(result.statusCode) || 200, result.body);
            return;
          }
          sendJson(res, 200, result);
        } catch (error) {
          if (process.env.TOKENSAFE_BUILDER_LOG) {
            const methods = Array.isArray(payload)
              ? payload.map((entry: any) => `${entry?.method || entry?.id}`).join(',')
              : String(payload?.method || '');
            void fs.promises
              .appendFile(
                process.env.TOKENSAFE_BUILDER_LOG,
                `RPC-ERROR ${methods}: ${error instanceof Error ? error.stack || error.message : String(error)}\n`
              )
              .catch(() => {
                /* logging only */
              });
          }
          sendJson(res, 500, {
            jsonrpc: '2.0',
            id: payload?.id ?? null,
            error: { code: -32603, message: error instanceof Error ? error.message : String(error) },
          });
        }
      })
      .catch((error) => {
        if ((error as any)?.code === 'E_BODY_TOO_LARGE') {
          // The body was not consumed, so this socket must not be reused: a keep-alive
          // continuation would be read as the next request's headers and fail there
          // (observed as a "fetch failed" on the following batched probe).
          res.writeHead(413, { 'content-type': 'application/json', connection: 'close' });
          res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
          // Do not destroy the request here: destroying it before the response is
          // flushed made the client see a socket error instead of the 413.
          // `Connection: close` already retires the socket after the answer.
          return;
        }
        sendJson(res, 400, { error: error instanceof Error ? error.message : String(error) });
      });
  }) as BridgeMiddleware;

  middleware.broker = broker;
  middleware.channel = channel;
  middleware.controller = controller;
  return middleware;
}

/** Injects the bridge module before `</head>` (head-prepend: Angular bootstraps after it). */
export function injectBridgeScript(html: string, scriptPath = BRIDGE_SCRIPT_PATH): string {
  const tag = `<script type="module" src="${scriptPath}"></script>`;
  if (html.includes(tag)) return html;
  if (/<\/head>/i.test(html)) return html.replace(/<\/head>/i, `${tag}</head>`);
  return `${tag}${html}`;
}

function resolveAngularBuild(workspaceRoot: string): string {
  const requireFromWorkspace = createRequire(path.join(workspaceRoot, 'package.json'));
  let manifestPath = '';
  try {
    manifestPath = requireFromWorkspace.resolve('@angular/build/package.json');
  } catch {
    throw new Error(
      `@angular/build is not installed in ${workspaceRoot} — the TokenSafe dev server wraps the Angular CLI dev server, so run it in an Angular workspace (npm i -D @angular/build).`
    );
  }
  let version = '';
  try {
    version = String(JSON.parse(fs.readFileSync(manifestPath, 'utf-8')).version || '');
  } catch {
    version = '';
  }
  const major = Number(version.split('.')[0] || 0);
  if (!SUPPORTED_MAJOR.includes(major)) {
    throw new Error(
      `@angular/build ${version || '(unknown)'} is not supported by the TokenSafe dev server (supported majors: ${SUPPORTED_MAJOR.join(', ')}). The builder wraps an experimental Angular API whose shape changes between majors.`
    );
  }
  return manifestPath;
}

/**
 * Builder entry: delegates to Angular's own dev-server builder with our
 * extensions. Reimplementing `initialize`/`serveWithVite` would couple us to
 * internals that change between minors; the extensions hook is the supported
 * seam.
 */
export async function* devServerBuilder(options: unknown, context: any): AsyncIterable<unknown> {
  const rootDir = String(context?.workspaceRoot || process.cwd());
  const manifestPath = resolveAngularBuild(rootDir);
  const builderPath = path.join(path.dirname(manifestPath), 'src/builders/dev-server/builder.js');
  // `require` first: Angular ships this file as CommonJS and requiring it from the
  // app root resolves its own dependencies correctly. A bundler-hosted test shim
  // may be ESM only, hence the fallback (and the @vite-ignore so Vite does not
  // try to transform a path outside its root).
  const requireFromWorkspace = createRequire(path.join(rootDir, 'package.json'));
  let official: any;
  try {
    official = requireFromWorkspace(builderPath);
  } catch {
    official = await import(/* @vite-ignore */ pathToFileURL(builderPath).href);
  }
  if (typeof official.execute !== 'function') {
    throw new Error(`@angular/build at ${builderPath} does not export execute(); the private API moved.`);
  }

  // `ng serve --allowed-hosts` widens the OUMV Host allowlist the same way.
  const ngAllowedHosts = (options as { allowedHosts?: unknown } | null)?.allowedHosts;
  const middleware = createBridgeMiddleware({
    rootDir,
    clientCode: getAngularBridgeClientCode({ transport: 'http', endpoint: BRIDGE_RPC_PATH }),
    ...(Array.isArray(ngAllowedHosts) ? { allowedHosts: ngAllowedHosts.map(String) } : {}),
  });

  try {
    yield* official.execute(options, context, {
      indexHtmlTransformer: async (html: string) => injectBridgeScript(html),
      middleware: [middleware],
    });
  } finally {
    try {
      clearWorkspaceRuntimeDescriptor(rootDir, 'frontend');
    } catch {
      /* shutdown cleanup is best effort */
    }
  }
}
