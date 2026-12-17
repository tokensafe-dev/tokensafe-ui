import { buildBridgeClientCode } from './bridge-core.js';

export const REACT_BRIDGE_PUBLIC_PATH = '/@oumv/react-bridge.js';
export const REACT_BRIDGE_VIRTUAL_ID = '\0tokensafe-oumv-react-bridge';

export const REACT_COLLECTOR = `
  var findFiberOnNode = function (node) {
    if (!node || typeof node !== 'object') return null;
    var keys = Object.keys(node);
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      if (k.indexOf('__reactContainer$') === 0 || k.indexOf('__reactFiber$') === 0) {
        var val = node[k];
        if (val && typeof val === 'object') return val.current ? val.current : val;
      }
    }
    return null;
  };

  var getFiberDisplayName = function (fiber) {
    if (!fiber || !fiber.type) return null;
    var t = fiber.type;
    if (typeof t === 'function') return t.displayName || t.name || null;
    if (typeof t === 'object') {
      if (t.displayName) return t.displayName;
      if (t.render && (t.render.displayName || t.render.name)) return t.render.displayName || t.render.name;
      if (t.type && (t.type.displayName || t.type.name)) return t.type.displayName || t.type.name;
    }
    return null;
  };

  var countHooks = function (fiber) {
    var count = 0;
    var cur = fiber && fiber.memoizedState;
    while (cur && count < 64) { count++; cur = cur.next; }
    return count;
  };

  var findNearestComponentName = function (el) {
    var fiber = findFiberOnNode(el);
    var steps = 0;
    while (fiber && steps < 40) {
      var name = getFiberDisplayName(fiber);
      if (name && name.indexOf('Clerk') !== 0 && name !== 'Anonymous') return name;
      fiber = fiber.return;
      steps++;
    }
    return undefined;
  };

  var topOfFiber = function (fiber) {
    var cur = fiber;
    var steps = 0;
    while (cur && cur.return && steps < 200) { cur = cur.return; steps++; }
    return cur;
  };

  // The container key sits on React's own mount element. A wrapper between
  // getRoot() (#root/#app/body) and that element (Vike pages, a shell div) hides
  // it from the first child, so the mounted list came back empty on a fully
  // rendered page (2026-12-16: elements=1102, mountedCount=0).
  var findRootFiberInDom = function (root) {
    if (!root) return null;
    var direct = findFiberOnNode(root);
    if (direct) return topOfFiber(direct);
    if (root.firstElementChild) {
      var first = findFiberOnNode(root.firstElementChild);
      if (first) return topOfFiber(first);
    }
    var nodes = root.querySelectorAll ? root.querySelectorAll('*') : [];
    var limit = Math.min(nodes.length, 4000);
    for (var i = 0; i < limit; i++) {
      var f = findFiberOnNode(nodes[i]);
      if (f) return topOfFiber(f);
    }
    return null;
  };

  var collectMountedComponents = function () {
    var root = getRoot();
    if (!root) return [];
    var rootFiber = findRootFiberInDom(root);
    if (!rootFiber) return [];

    var byName = new Map();
    var stack = [rootFiber];
    var visited = 0;
    var MAX_FIBERS = 800;

    while (stack.length > 0 && visited < MAX_FIBERS) {
      var fiber = stack.pop();
      if (!fiber) continue;
      visited++;
      var name = getFiberDisplayName(fiber);
      if (name && /^[A-Z]/.test(name)) {
        var existing = byName.get(name);
        var propKeys = fiber.memoizedProps && typeof fiber.memoizedProps === 'object'
          ? Object.keys(fiber.memoizedProps).filter(function (k) { return k !== 'children'; }).slice(0, 12)
          : [];
        var src = fiber._debugSource ? { fileName: fiber._debugSource.fileName, lineNumber: fiber._debugSource.lineNumber } : undefined;
        if (!existing) {
          byName.set(name, { id: 'frontend.component:' + name, name: name, instances: 1, propsKeys: propKeys, hooksCount: countHooks(fiber), source: src });
        } else {
          existing.instances += 1;
        }
      }
      if (fiber.sibling) stack.push(fiber.sibling);
      if (fiber.child) stack.push(fiber.child);
    }
    return Array.from(byName.values());
  };
`;

/**
 * Generates the dev-only browser bridge module for React 18/19 applications.
 * Served via Vite's module pipeline so `import.meta.hot` is automatically injected.
 */
export function getReactBridgeClientCode(): string {
  return buildBridgeClientCode({
    framework: 'react',
    globalName: '__OUMV_REACT__',
    installFlag: '__OUMV_REACT_BRIDGE_INSTALLED__',
    eventPrefix: 'oumv:react',
    rootExpression: "document.getElementById('root') || document.getElementById('app') || document.body",
    collectComponents: REACT_COLLECTOR,
    surfaceComponentExpression: 'findNearestComponentName(el)',
    transport: 'hmr',
  });
}
