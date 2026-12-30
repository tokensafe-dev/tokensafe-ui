// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createQuery } from '../src/query.js';
import { h, renderToString } from '../src/dom.js';

describe('core query & dom regression fixes', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('respects updated refetchInterval on visibilitychange', async () => {
    const fn1 = vi.fn(async () => 'v1');
    const fn2 = vi.fn(async () => 'v2');
    const q1 = createQuery({ queryKey: 'vis-key', queryFn: fn1, refetchInterval: 1000 });
    const q2 = createQuery({ queryKey: 'vis-key', queryFn: fn2, refetchInterval: 500 });

    await vi.advanceTimersByTimeAsync(0);
    fn1.mockClear();
    fn2.mockClear();

    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(1200);
    expect(fn2).not.toHaveBeenCalled();

    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(550);
    expect(fn2).toHaveBeenCalledTimes(1);
    expect(fn1).not.toHaveBeenCalled();

    q1.dispose();
    q2.dispose();
  });

  it('strips unsafe URLs from srcset, data, background, cite, and ping in renderToString', () => {
    const html = renderToString(
      h('div', {
        srcset: 'safe.png 1x, javascript:alert(1) 2x',
        data: 'javascript:alert(2)',
        background: 'vbscript:msgbox(1)',
        cite: 'data:text/html,<script>alert(1)</script>',
        ping: 'https://ok.example javascript:alert(3)',
      })
    );
    expect(html).not.toContain('javascript:');
    expect(html).not.toContain('vbscript:');
    expect(html).not.toContain('data:text/html');
    expect(html).not.toContain('srcset=');
    expect(html).not.toContain('data=');
    expect(html).not.toContain('background=');
    expect(html).not.toContain('cite=');
    expect(html).not.toContain('ping=');
  });

  it('blocks executable data: MIME types while preserving safe raster images', () => {
    const bad = renderToString(
      h('object', {
        data: "data:text/xml;charset=utf-8,<script xmlns='http://www.w3.org/1999/xhtml'>alert(1)</script>",
      })
    );
    expect(bad).not.toContain('data=');

    const jsSrc = renderToString(h('script', { src: 'data:text/javascript,alert(1)' }));
    expect(jsSrc).not.toContain('src=');

    const bareData = renderToString(h('a', { href: 'data:,alert(1)' }));
    expect(bareData).not.toContain('href=');

    const png = renderToString(h('img', { src: 'data:image/png;base64,iVBORw0KGgo=' }));
    expect(png).toContain('data:image/png;base64,iVBORw0KGgo=');
  });
});
