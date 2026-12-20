import crypto from 'node:crypto';

function canonicalize(value: unknown, seen: WeakSet<object>): unknown {
  if (typeof value === 'bigint') return value.toString();
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value as object)) return '[Circular]';
  seen.add(value as object);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => canonicalize(item, seen));
    }
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      sorted[key] = canonicalize((value as Record<string, unknown>)[key], seen);
    }
    return sorted;
  } finally {
    seen.delete(value as object);
  }
}

/** Canonical hash of the request a key answered (common fields excluded). */
export function idempotencyFingerprint(params: Record<string, any>): string {
  const common = new Set(['sessionId', 'requestId', 'timeoutMs', 'idempotencyKey']);
  const scoped: Record<string, unknown> = {};
  for (const key of Object.keys(params).sort()) {
    if (!common.has(key)) scoped[key] = params[key];
  }
  const normalized = canonicalize(scoped, new WeakSet());
  return crypto.createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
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
