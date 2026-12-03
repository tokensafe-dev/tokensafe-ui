// @vitest-environment node
/**
 * Audit 2026-12-03: §3 (wire 1.11.0) binds an idempotency key to its request.
 * A retry with the same params replays; different params are -32001
 * idempotency_key_reused, never a silent replay.
 */
import { describe, expect, it } from 'vitest';
import { idempotencyFingerprint, resolveIdempotentReplay } from '../src/idempotency.js';

describe('idempotency key binding', () => {
  it('replays the first result only for the same params', () => {
    const keys = new Map<string, string>();
    const cache = new Map<string, Record<string, unknown>>();
    const first = {
      sessionId: 'sess-1',
      idempotencyKey: 'edit-1',
      path: 'src/a.ts',
      mode: 'create',
      replacement: 'one\n',
    };
    const second = { ...first, replacement: 'two\n' };
    const firstFp = idempotencyFingerprint(first);
    const secondFp = idempotencyFingerprint(second);
    expect(firstFp).not.toBe(secondFp);

    keys.set('sess-1:edit-1', firstFp);
    cache.set('sess-1:edit-1', { status: 'APPLIED', path: 'src/a.ts' });

    expect(resolveIdempotentReplay(keys, cache, 'sess-1:edit-1', firstFp)).toEqual({
      kind: 'hit',
      result: { status: 'APPLIED', path: 'src/a.ts' },
    });
    expect(resolveIdempotentReplay(keys, cache, 'sess-1:edit-1', secondFp)).toEqual({ kind: 'conflict' });
    expect(resolveIdempotentReplay(keys, cache, 'sess-1:other', firstFp)).toEqual({ kind: 'miss' });
  });

  it('ignores correlation fields when hashing', () => {
    const a = idempotencyFingerprint({
      sessionId: 's1',
      requestId: 'r1',
      timeoutMs: 10,
      idempotencyKey: 'k1',
      path: 'src/a.ts',
      replacement: 'x',
    });
    const b = idempotencyFingerprint({
      sessionId: 's2',
      requestId: 'r2',
      timeoutMs: 20,
      idempotencyKey: 'k2',
      path: 'src/a.ts',
      replacement: 'x',
    });
    expect(a).toBe(b);
  });
});
