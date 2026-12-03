import crypto from 'node:crypto';

/** Canonical hash of the request a key answered (common fields excluded). */
export function idempotencyFingerprint(params: Record<string, any>): string {
  const common = new Set(['sessionId', 'requestId', 'timeoutMs', 'idempotencyKey']);
  const scoped: Record<string, unknown> = {};
  for (const key of Object.keys(params).sort()) {
    if (!common.has(key)) scoped[key] = params[key];
  }
  return crypto.createHash('sha256').update(JSON.stringify(scoped)).digest('hex');
}

export type IdempotentReplay =
  | { kind: 'miss' }
  | { kind: 'hit'; result: Record<string, unknown> }
  | { kind: 'conflict' };

/** §3 (wire 1.11.0): a replay is only valid for the request the key answered. */
export function resolveIdempotentReplay(
  keys: Map<string, string>,
  cache: Map<string, Record<string, unknown>>,
  scope: string,
  fingerprint: string
): IdempotentReplay {
  const known = keys.get(scope);
  if (known === undefined) return { kind: 'miss' };
  if (known !== fingerprint) return { kind: 'conflict' };
  return { kind: 'hit', result: cache.get(scope) ?? {} };
}
