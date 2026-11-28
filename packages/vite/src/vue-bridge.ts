import { buildBridgeClientCode } from './bridge-core.js';

export const VUE_BRIDGE_PUBLIC_PATH = '/@oumv/vue-bridge.js';
export const VUE_BRIDGE_VIRTUAL_ID = '\0tokensafe-oumv-vue-bridge';

const VUE_COLLECTOR = `
  var getVueApp = function () {
    var root = getRoot();
    if (root && root.__vue_app__) return root.__vue_app__;
    if (window.__OUMV_VUE_APP__) return window.__OUMV_VUE_APP__;
    var nodes = document.querySelectorAll('*');
    for (var i = 0; i < nodes.length; i++) {
      if (nodes[i].__vue_app__) return nodes[i].__vue_app__;
    }
    return null;
  };

  var componentName = function (vnode) {
    var t = vnode && vnode.type;
    if (!t) return null;
    if (typeof t === 'function') return t.name || null;
    if (typeof t === 'object') {
      if (t.name) return t.name;
      if (t.__name) return t.__name;
      if (t.__file) {
        var parts = String(t.__file).split('/');
        var base = parts[parts.length - 1].replace(/\\.vue$/, '');
        if (base) return base;
      }
    }
    return null;
  };

  var walkVNodes = function (vnode, visit, budget) {
    if (!vnode || typeof vnode !== 'object' || budget.visited > 1200) return;
    budget.visited += 1;
    visit(vnode);
    var children = vnode.children;
    if (Array.isArray(children)) {
      for (var i = 0; i < children.length; i++) walkVNodes(children[i], visit, budget);
    }
    if (vnode.component && vnode.component.subTree) walkVNodes(vnode.component.subTree, visit, budget);
    if (vnode.suspense) {
      if (vnode.suspense.activeBranch) walkVNodes(vnode.suspense.activeBranch, visit, budget);
      if (vnode.suspense.fallback) walkVNodes(vnode.suspense.fallback, visit, budget);
    }
  };

  var addInstance = function (byName, name, inst, file) {
    if (!name || !/^[A-Z]/.test(name) || byName.has(name)) return;
    var propKeys = [];
    var stateKeys = [];
    try {
      propKeys = inst && inst.props ? Object.keys(inst.props).slice(0, 12) : [];
      var setup = inst && inst.setupState ? inst.setupState : {};
      stateKeys = Object.keys(setup).filter(function (k) { return k.charAt(0) !== '_'; }).slice(0, 20);
    } catch (e) {}
    byName.set(name, {
      id: 'frontend.component:' + name,
      name: name,
      instances: 1,
      propsKeys: propKeys,
      stateKeys: stateKeys,
      source: file ? { fileName: String(file) } : undefined,
    });
  };

  var collectMountedComponents = function () {
    var app = getVueApp();
    if (!app || !app._instance) return [];
    var byName = new Map();
    var budget = { visited: 0 };
    var rootInst = app._instance;
    var rootType = rootInst.type || {};
    var rootFile = rootType.__file;
    var rootBase = rootFile ? String(rootFile).split('/').pop().replace(/\\.vue$/, '') : '';
    addInstance(byName, rootType.name || rootType.__name || rootBase, rootInst, rootFile);

    walkVNodes(rootInst.subTree, function (vnode) {
      var name = componentName(vnode);
      if (!name || !/^[A-Z]/.test(name)) return;
      var existing = byName.get(name);
      if (existing) { existing.instances += 1; return; }
      addInstance(byName, name, vnode.component, vnode.type && vnode.type.__file);
    }, budget);
    return Array.from(byName.values());
  };

  var componentState = function (name) {
    var app = getVueApp();
    if (!app || !app._instance) return null;
    var read = function (inst, file) {
      var state = {};
      try {
        var setup = inst.setupState || {};
        for (var k in setup) {
          if (k.charAt(0) === '_') continue;
          state[k] = safeSerialize(setup[k]);
        }
      } catch (e) {}
      try {
        var props = inst.props || {};
        for (var p in props) state[p] = safeSerialize(props[p]);
      } catch (e) {}
      return { state: state, props: safeSerialize(inst.props || {}), file: file ? String(file) : undefined };
    };
    var rootInst = app._instance;
    var rootType = rootInst.type || {};
    var rootFile = rootType.__file;
    var rootBase = rootFile ? String(rootFile).split('/').pop().replace(/\\.vue$/, '') : '';
    if ((rootType.name || rootType.__name || rootBase) === name) return read(rootInst, rootFile);
    var found = null;
    var budget = { visited: 0 };
    walkVNodes(rootInst.subTree, function (vnode) {
      if (found) return;
      if (componentName(vnode) === name && vnode.component) {
        found = read(vnode.component, vnode.type && vnode.type.__file);
      }
    }, budget);
    return found;
  };
`;

/**
 * Generates the dev-only browser bridge module for Vue 3 applications.
 *
 * It reads the Vue app instance Vue's own dev build leaves on the mount element
 * (`el.__vue_app__`), so it needs no instrumented build and no app import. The
 * surface, trace and verify logic is the shared bridge core: the wire contract is
 * framework-neutral, only component discovery differs.
 */
export function getVueBridgeClientCode(): string {
  return buildBridgeClientCode({
    framework: 'vue',
    globalName: '__OUMV_VUE__',
    installFlag: '__OUMV_VUE_BRIDGE_INSTALLED__',
    eventPrefix: 'oumv:vue',
    rootExpression:
      "document.getElementById('app') || document.querySelector('[data-v-app]') || document.getElementById('root') || document.body",
    collectComponents: VUE_COLLECTOR,
    extraGlobals: '\n    getComponentState: componentState',
    transport: 'hmr',
  });
}
