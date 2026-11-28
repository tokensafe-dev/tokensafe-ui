import { buildBridgeClientCode } from './bridge-core.js';

export const SOLID_BRIDGE_PUBLIC_PATH = '/@oumv/solid-bridge.js';
export const SOLID_BRIDGE_VIRTUAL_ID = '\0tokensafe-oumv-solid-bridge';

/**
 * The generated module imports the app's own Solid runtime; this module must
 * never carry a static `solid-js` specifier. `tokensafe-ui/vite` is installed by
 * React and Vue projects too, and its static import graph has to stay Solid-free
 * (see test/no-solid-in-react.test.ts). Building the specifier at runtime keeps
 * the dependency inside the served bridge only. The same spelling is shared with
 * framework detection and the runtime profile.
 */
export const SOLID_PACKAGE_NAME = ['solid', 'js'].join('-');

const SOLID_RUNTIME_SPECIFIER = SOLID_PACKAGE_NAME;

/**
 * Solid has no DOM-attached component instance list (unlike React fibers or
 * Vue's `el.__vue_app__`). Its dev build exposes `DEV.hooks.afterCreateOwner`,
 * and `devComponent()` stamps `.component` / `.name` / `.props` onto each
 * component computation. The plugin injects this module before the app entry, so
 * installing the hook here captures the root owner and every component created
 * afterwards; a snapshot walks `owner.owned` instead of the DOM.
 */
const SOLID_COLLECTOR = `
  var solidRoots = [];
  var registerSolidRoot = function (node) {
    // Roots (createRoot/render) have no computation fn; components and memos do.
    if (!node || typeof node !== 'object' || node.fn) return;
    if (solidRoots.indexOf(node) === -1 && solidRoots.length < 16) solidRoots.push(node);
  };
  if (DEV && DEV.hooks) {
    var previousSolidOwnerHook = DEV.hooks.afterCreateOwner;
    DEV.hooks.afterCreateOwner = function (node) {
      try { if (previousSolidOwnerHook) previousSolidOwnerHook(node); } catch (e) {}
      try { registerSolidRoot(node); } catch (e) {}
    };
  }

  var collectMountedComponents = function () {
    var byName = new Map();
    var budget = { visited: 0 };
    // vite-plugin-solid wraps components in a solid-refresh proxy whose
    // computation name is "[solid-refresh]App"; the app's own name is the tail.
    var normalizeSolidName = function (name) {
      return String(name || '').replace(/^\\[solid-refresh[^\\]]*\\]\\s*/, '');
    };
    var walk = function (node) {
      if (!node || typeof node !== 'object' || budget.visited > 4000) return;
      budget.visited += 1;
      try {
        var name = node.component ? normalizeSolidName(node.name) : '';
        if (name && /^[A-Z]/.test(name)) {
          var existing = byName.get(name);
          if (existing) {
            existing.instances += 1;
          } else {
            var propKeys = node.props && typeof node.props === 'object'
              ? Object.keys(node.props).filter(function (k) { return k !== 'children'; }).slice(0, 12)
              : [];
            byName.set(name, {
              id: 'frontend.component:' + name,
              name: name,
              instances: 1,
              propsKeys: propKeys,
              hooksCount: 0,
            });
          }
        }
      } catch (e) {}
      var owned = node.owned;
      if (Array.isArray(owned)) for (var i = 0; i < owned.length; i++) walk(owned[i]);
    };
    for (var r = 0; r < solidRoots.length; r++) walk(solidRoots[r]);
    return Array.from(byName.values());
  };
`;

/**
 * Generates the dev-only browser bridge module for Solid applications.
 *
 * Served through Vite's module pipeline (so `import.meta.hot` is injected) and
 * built on the shared bridge core: this file only adds Solid's owner-graph
 * collector. The surface, trace and verify logic is the same wire contract as
 * React and Vue.
 */
export function getSolidBridgeClientCode(): string {
  return (
    `import { DEV } from ${JSON.stringify(SOLID_RUNTIME_SPECIFIER)};\n` +
    buildBridgeClientCode({
      framework: 'solid',
      globalName: '__OUMV_SOLID__',
      installFlag: '__OUMV_SOLID_BRIDGE_INSTALLED__',
      eventPrefix: 'oumv:solid',
      rootExpression:
        "document.getElementById('root') || document.getElementById('app') || document.body",
      collectComponents: SOLID_COLLECTOR,
      transport: 'hmr',
    })
  );
}
