import { describe, it, expect } from 'vitest';
import { REACT_COLLECTOR } from '../src/react-bridge.js';

// 2026-12-16: a Vike/vite page reported browserConnected=true, elements=1102 and
// mountedCount=0 — the React container sat behind a wrapper element, so the
// collector gave up after checking the mount node and its first child.
function collectorFor(root: any) {
  const factory = new Function('getRoot', `${REACT_COLLECTOR}\n  return collectMountedComponents;`);
  return factory(() => root) as () => Array<{ name: string; instances: number }>;
}

function fiberTree() {
  const appFiber: any = {
    type: function PricingView() {},
    memoizedProps: {},
    sibling: null,
    child: null,
    return: null,
  };
  const hostRoot: any = { type: null, memoizedProps: {}, sibling: null, child: appFiber, return: null };
  appFiber.return = hostRoot;
  return { appFiber, hostRoot };
}

describe('react fiber collector', () => {
  it('finds the React root behind a wrapper element', () => {
    const { hostRoot } = fiberTree();
    const mount: any = { __reactContainer$abc: hostRoot };
    const wrapper: any = { firstElementChild: mount, querySelectorAll: () => [mount] };
    expect(collectorFor(wrapper)().map((c) => c.name)).toContain('PricingView');
  });

  it('finds the React root on a deeper descendant', () => {
    const { hostRoot } = fiberTree();
    const shell: any = { id: 'shell' };
    const mount: any = { __reactContainer$xyz: hostRoot };
    const wrapper: any = { firstElementChild: shell, querySelectorAll: () => [shell, mount] };
    expect(collectorFor(wrapper)().map((c) => c.name)).toContain('PricingView');
  });

  it('returns an empty list when no fiber exists', () => {
    const empty: any = { firstElementChild: null, querySelectorAll: () => [] };
    expect(collectorFor(empty)()).toEqual([]);
  });
});
