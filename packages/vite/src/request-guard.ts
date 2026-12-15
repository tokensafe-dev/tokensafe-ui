/**
 * Cross-site guard shared by every OUMV dev-server endpoint: HTTP JSON-RPC (all
 * aliases), OPTIONS preflights, SSE streams and the WebSocket upgrade.
 *
 * Browsers do not apply CORS to WebSockets, and a DNS-rebinding page is
 * same-origin with the dev server, so the session token alone (optional unless
 * `requireAuth`) does not stop a web page from driving OUMV — including source
 * edits. Every request therefore passes two checks before it reaches a handler:
 *
 * 1. Origin — when present it must be the dev server's own origin, a loopback
 *    origin (`localhost`, `*.localhost`, `127.0.0.0/8`, `[::1]`; http/https, any
 *    port) or an exact allowlist entry. `Origin: null` is rejected. Requests
 *    without an Origin (agents, the TokenSafe gateway) are unaffected.
 * 2. Host — unless a session token is required, the `Host` hostname must be
 *    loopback or allowlisted, which defeats DNS rebinding.
 *
 * CORS is never `*`: an accepted cross-origin request gets its origin reflected
 * with `Vary: Origin`; a rejected one gets 403 without CORS headers.
 */

export interface OumvRequestGuardOptions {
  /** Extra origins accepted verbatim (`https://app.example.com:8443`). */
  allowedOrigins?: string[];
  /** Extra Host names accepted when no token is required; `.example.com` also matches subdomains. */
  allowedHosts?: string[];
  /**
   * True when the endpoint enforces the session token on every request. The
   * Host check is then skipped: a rebinding page cannot present the token.
   */
  requireAuth?: boolean;
  /** Source of `OUMV_ALLOWED_ORIGINS` / `OUMV_ALLOWED_HOSTS`; defaults to `process.env`. */
  env?: Record<string, string | undefined>;
}

export interface OumvGuardDecision {
  allowed: boolean;
  /** Why the request was refused (for logs and the 403 message). */
  reason?: string;
  /** Spec §2.2 (v1.21) `data.reason` token for the 403 envelope. */
  code?: 'origin_not_allowed' | 'host_not_allowed';
  /** Set for an accepted cross-origin request: reflect it in `Access-Control-Allow-Origin`. */
  corsOrigin?: string;
}

export interface OumvRequestGuard {
  check(req: { headers?: Record<string, string | string[] | undefined> }): OumvGuardDecision;
  /** CORS headers for an accepted decision (empty for same-origin / no-Origin requests). */
  corsHeaders(decision: OumvGuardDecision): Record<string, string>;
}

export const OUMV_CORS_ALLOW_HEADERS =
  'Content-Type, Authorization, X-OUMV-Auth-Token, X-OUMV-Session-Token, X-OUMV-Bridge-Session, X-OUMV-Bridge-Token, Last-Event-ID';

function splitList(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function headerValue(
  headers: Record<string, string | string[] | undefined> | undefined,
  name: string
): string | undefined {
  const raw = headers?.[name];
  if (raw === undefined) return undefined;
  return Array.isArray(raw) ? raw[0] : String(raw);
}

/** Lower-cased hostname without IPv6 brackets or a trailing dot. */
function normalizeHostname(hostname: string): string {
  let out = hostname.trim().toLowerCase();
  if (out.startsWith('[') && out.endsWith(']')) out = out.slice(1, -1);
  if (out.endsWith('.')) out = out.slice(0, -1);
  return out;
}

/** True for `localhost`, `*.localhost`, `127.0.0.0/8` and `::1`. */
export function isLoopbackHostname(hostname: string): boolean {
  const host = normalizeHostname(hostname);
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host === '::1') return true;
  const octets = host.split('.');
  if (octets.length === 4 && octets[0] === '127') {
    return octets.every((octet) => /^\d{1,3}$/.test(octet) && Number(octet) <= 255);
  }
  return false;
}

/** Parses a `Host` header (`name:port`, `[::1]:port`) into a normalized hostname. */
function parseHostHeader(host: string): { hostname: string; host: string } | null {
  try {
    const url = new URL(`http://${host.trim()}`);
    if (url.username || url.password || (url.pathname !== '/' && url.pathname !== '')) return null;
    return { hostname: normalizeHostname(url.hostname), host: url.host.toLowerCase() };
  } catch {
    return null;
  }
}

function normalizeOrigin(origin: string): string | null {
  try {
    const url = new URL(origin.trim());
    if (url.origin === 'null') return null;
    return url.origin.toLowerCase();
  } catch {
    return null;
  }
}

function hostMatches(hostname: string, pattern: string): boolean {
  const entry = normalizeHostname(pattern);
  if (!entry) return false;
  // Vite `server.allowedHosts` semantics: `.example.com` covers the apex and subdomains.
  if (entry.startsWith('.')) {
    const apex = entry.slice(1);
    return hostname === apex || hostname.endsWith(entry);
  }
  return hostname === entry;
}

export function createOumvRequestGuard(options: OumvRequestGuardOptions = {}): OumvRequestGuard {
  const env = options.env ?? (typeof process !== 'undefined' ? process.env : {});
  const allowedOrigins = new Set(
    [...(options.allowedOrigins ?? []), ...splitList(env.OUMV_ALLOWED_ORIGINS)]
      .map((origin) => normalizeOrigin(origin))
      .filter((origin): origin is string => Boolean(origin))
  );
  const allowedHosts = [...(options.allowedHosts ?? []), ...splitList(env.OUMV_ALLOWED_HOSTS)];
  // Note: Host check stays enforced even when requireAuth is true so DNS-rebinding
  // Host headers never pass without explicit allowedHosts opt-in.
  void options.requireAuth;

  const check: OumvRequestGuard['check'] = (req) => {
    const headers = req.headers;
    const hostHeader = headerValue(headers, 'host');
    const host = hostHeader !== undefined ? parseHostHeader(hostHeader) : null;
    if (hostHeader !== undefined && !host) {
      return { allowed: false, reason: 'malformed Host header', code: 'host_not_allowed' };
    }

    let corsOrigin: string | undefined;
    // How an accepted cross-origin request earned its trust: a loopback origin
    // is accepted by default, an allowlist entry explicitly. Sec-Fetch-Site
    // separates the two (audit Low: any localhost port used to be trusted).
    let originTrust: 'same' | 'loopback' | 'allowlist' = 'same';
    const originHeader = headerValue(headers, 'origin');
    if (originHeader !== undefined) {
      if (originHeader.trim().toLowerCase() === 'null') {
        return { allowed: false, reason: 'opaque Origin (null) is not allowed', code: 'origin_not_allowed' };
      }
      let url: URL;
      try {
        url = new URL(originHeader.trim());
      } catch {
        return { allowed: false, reason: 'malformed Origin header', code: 'origin_not_allowed' };
      }
      const origin = url.origin.toLowerCase();
      const isHttp = url.protocol === 'http:' || url.protocol === 'https:';
      const sameOrigin = isHttp && host !== null && url.host.toLowerCase() === host.host;
      if (!sameOrigin) {
        if (allowedOrigins.has(origin)) {
          // An explicit entry wins over the implicit loopback allowance, so a
          // cross-site request from an allowlisted origin is still served.
          corsOrigin = url.origin;
          originTrust = 'allowlist';
        } else if (isHttp && isLoopbackHostname(url.hostname)) {
          corsOrigin = url.origin;
          originTrust = 'loopback';
        } else {
          return { allowed: false, reason: `Origin ${url.origin} is not allowed`, code: 'origin_not_allowed' };
        }
      }
    }

    // A browser that labels the request cross-site must prove the origin is
    // explicitly trusted: the implicit "any loopback port" allowance is not
    // enough for a cross-site page. Header-less agents are unaffected.
    if (
      originHeader !== undefined &&
      originTrust === 'loopback' &&
      (headerValue(headers, 'sec-fetch-site') || '').trim().toLowerCase() === 'cross-site'
    ) {
      return {
        allowed: false,
        reason: 'cross-site request from a loopback origin; add it to OUMV_ALLOWED_ORIGINS',
        code: 'origin_not_allowed',
      };
    }

    // DNS rebinding: the Host must always be one we serve. A valid token does
    // not make an attacker's hostname safe, and the allowed hosts are the
    // deployment's own names. A request without Host is not from a browser
    // (every browser sends it).
    if (host) {
      const ok = isLoopbackHostname(host.hostname) || allowedHosts.some((entry) => hostMatches(host.hostname, entry));
      if (!ok) return { allowed: false, reason: `Host ${host.hostname} is not allowed`, code: 'host_not_allowed' };
    }

    return corsOrigin ? { allowed: true, corsOrigin } : { allowed: true };
  };

  const corsHeaders: OumvRequestGuard['corsHeaders'] = (decision): Record<string, string> => {
    if (!decision.allowed || !decision.corsOrigin) return {};
    return { 'Access-Control-Allow-Origin': decision.corsOrigin, Vary: 'Origin' };
  };

  return { check, corsHeaders };
}

/** Body of the 403 answer for a refused request (no CORS headers). */
export function oumvForbiddenBody(decision: OumvGuardDecision): string {
  return JSON.stringify({
    jsonrpc: '2.0',
    id: null,
    error: {
      code: -32007,
      message: `PERMISSION_DENIED: ${decision.reason ?? 'cross-site request refused'}`,
      data: { reason: decision.code ?? 'origin_not_allowed' },
    },
  });
}

/**
 * Writes 403 on a Connect/Node response. Works with `writeHead` (Node, Angular
 * dev server) and with the `statusCode` + `setHeader` subset test doubles use.
 */
export function rejectOumvHttp(res: any, decision: OumvGuardDecision): void {
  const body = oumvForbiddenBody(decision);
  if (typeof res.writeHead === 'function') {
    res.writeHead(403, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  } else {
    res.statusCode = 403;
    res.setHeader?.('Content-Type', 'application/json');
  }
  res.end(body);
}

/** Refuses a WebSocket upgrade before any 101 is written. */
export function rejectOumvUpgrade(socket: { write(chunk: string): unknown; destroy(): void }): void {
  try {
    socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
  } catch {
    /* socket already gone */
  }
  socket.destroy();
}
