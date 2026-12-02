import { timingSafeEqual } from 'node:crypto';

/**
 * OUMV §12 session token handed to a dev server through the environment.
 *
 * TokenSafe launches every runtime with the token in `TOKENSAFE_OUMV_AUTH_TOKEN`
 * (the PHP-style `OUMV_TOKEN` is accepted as a fallback) so it never appears on a
 * command line. A value passed in code always wins over the environment.
 */
export const OUMV_SESSION_TOKEN_ENV = ['TOKENSAFE_OUMV_AUTH_TOKEN', 'OUMV_TOKEN'] as const;

/** The configured session token (explicit, then env), or `undefined` when none is set. */
export function resolveOumvSessionToken(
  explicit?: string | null,
  env: Record<string, string | undefined> = process.env
): string | undefined {
  const own = typeof explicit === 'string' ? explicit.trim() : '';
  if (own) return own;
  for (const name of OUMV_SESSION_TOKEN_ENV) {
    const value = String(env[name] ?? '').trim();
    if (value) return value;
  }
  return undefined;
}

/** Token an HTTP/WS request presents: `X-OUMV-Auth-Token`, the legacy
 * `X-OUMV-Session-Token`, else `Authorization: Bearer`. */
export function presentedOumvSessionToken(req: { headers?: Record<string, unknown> } | null | undefined): string {
  const headers = (req?.headers ?? {}) as Record<string, unknown>;
  const direct = headers['x-oumv-auth-token'] ?? headers['x-oumv-session-token'];
  if (typeof direct === 'string' && direct) return direct;
  const authorization = headers.authorization;
  if (typeof authorization === 'string' && authorization.toLowerCase().startsWith('bearer ')) {
    return authorization.slice(7).trim();
  }
  return '';
}

/**
 * Constant-time token comparison (audit Low): a plain `!==` leaks the matching
 * prefix length through timing. A length mismatch still performs one comparison
 * so the two paths cost the same.
 */
export function oumvTokensMatch(provided: string, expected: string): boolean {
  if (!provided || !expected) return false;
  const left = Buffer.from(provided, 'utf-8');
  const right = Buffer.from(expected, 'utf-8');
  if (left.length !== right.length) {
    timingSafeEqual(left, left);
    return false;
  }
  return timingSafeEqual(left, right);
}
