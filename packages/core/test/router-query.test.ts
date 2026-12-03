import { describe, it, expect, vi } from 'vitest';
import { createQuery, invalidateQueries, matchPath } from '../src/index.js';

describe('Router & Query Primitives', () => {
  it('matchPath accurately parses static and dynamic routes', () => {
    expect(matchPath('/', '/')).toEqual({});
    expect(matchPath('/blog/:slug', '/blog/shared-team-cache-l3')).toEqual({
      slug: 'shared-team-cache-l3',
    });
    expect(matchPath('/orgs/:orgId/seats/:seatId', '/orgs/org_123/seats/seat_456')).toEqual({
      orgId: 'org_123',
      seatId: 'seat_456',
    });
    expect(matchPath('/docs', '/pricing')).toBeNull();
  });

  it('createQuery manages reactive data fetching and invalidation', async () => {
    let callCount = 0;
    const mockFetcher = vi.fn(async () => {
      callCount++;
      return { count: callCount, message: 'ok' };
    });

    const query = createQuery({
      queryKey: ['test-query'],
      queryFn: mockFetcher,
    });

    expect(query.isLoading.value).toBe(true);

    // Await initial fetch
    await new Promise((r) => setTimeout(r, 10));

    expect(query.isLoading.value).toBe(false);
    expect(query.data.value).toEqual({ count: 1, message: 'ok' });
    expect(query.error.value).toBeNull();

    // Trigger invalidation
    invalidateQueries(['test-query']);
    await new Promise((r) => setTimeout(r, 10));

    expect(query.data.value).toEqual({ count: 2, message: 'ok' });
    expect(mockFetcher).toHaveBeenCalledTimes(2);

    query.dispose();
  });

  it('createQuery dispose stops polling and evicts the cache entry', async () => {
    const mockFetcher = vi.fn(async () => ({ count: 1 }));
    const query = createQuery({
      queryKey: ['disposable-query'],
      queryFn: mockFetcher,
      refetchInterval: 40,
    });
    await new Promise((r) => setTimeout(r, 10));

    query.dispose();
    const callsBefore = mockFetcher.mock.calls.length;

    // No further polls after dispose.
    await new Promise((r) => setTimeout(r, 120));
    expect(mockFetcher.mock.calls.length).toBe(callsBefore);

    // A fresh handle for the same key creates a fresh entry (cache was evicted).
    const secondFetcher = vi.fn(async () => ({ count: 9 }));
    const revived = createQuery({ queryKey: ['disposable-query'], queryFn: secondFetcher });
    await new Promise((r) => setTimeout(r, 10));
    expect(secondFetcher).toHaveBeenCalled();
    expect(revived.data.value).toEqual({ count: 9 });
    revived.dispose();
  });

  it('createQuery pauses polling while the document is hidden and resumes on visibilitychange', async () => {
    vi.useFakeTimers();
    try {
      const mockFetcher = vi.fn(async () => ({ count: 1 }));
      const query = createQuery({
        queryKey: ['visibility-query'],
        queryFn: mockFetcher,
        refetchInterval: 1000,
      });
      await vi.advanceTimersByTimeAsync(10);
      expect(mockFetcher).toHaveBeenCalledTimes(1);

      // Visible: polls fire on the interval.
      await vi.advanceTimersByTimeAsync(3000);
      expect(mockFetcher.mock.calls.length).toBeGreaterThanOrEqual(4);

      // Hide the tab: the poller must pause.
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
      document.dispatchEvent(new Event('visibilitychange'));
      const callsWhileHidden = mockFetcher.mock.calls.length;
      await vi.advanceTimersByTimeAsync(3000);
      expect(mockFetcher.mock.calls.length).toBe(callsWhileHidden);

      // Show the tab again: polling resumes.
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
      document.dispatchEvent(new Event('visibilitychange'));
      await vi.advanceTimersByTimeAsync(1000);
      expect(mockFetcher.mock.calls.length).toBeGreaterThan(callsWhileHidden);

      query.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});
