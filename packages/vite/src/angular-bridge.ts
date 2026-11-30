import { buildBridgeClientCode } from './bridge-core.js';

export const ANGULAR_BRIDGE_PUBLIC_PATH = '/@oumv/angular-bridge.js';
export const ANGULAR_BRIDGE_VIRTUAL_ID = '\0tokensafe-oumv-angular-bridge';

/**
 * Angular discovery collector.
 *
 * Angular's dev build publishes the `ng` debug API on `window` (guarded by
 * `ngDevMode`): `getComponent(el)` returns the component whose *host* is the
 * element and `getOwningComponent(el)` the component whose template contains
 * it. Walking the DOM and de-duplicating by instance yields the mounted tree
 * without touching application code — the same zero-footprint shape React gets
 * from fibres and Vue from `__vue_app__`.
 *
 * There is no runtime source location (`_debugSource`/`__file` equivalent); the
 * controller resolves the file and class range from the static Angular index by
 * class name, which is why the collector deliberately reports no `source`.
 */
export const ANGULAR_COLLECTOR = `
  var angularApi = function () {
    return typeof window !== 'undefined' ? window.ng : null;
  };

  var angularComponentOf = function (el) {
    var api = angularApi();
    if (!api || !el || typeof el !== 'object') return null;
    try {
      if (typeof api.getComponent === 'function') {
        var direct = api.getComponent(el);
        if (direct) return direct;
      }
    } catch (e) {}
    try {
      return typeof api.getOwningComponent === 'function' ? api.getOwningComponent(el) : null;
    } catch (e) {
      return null;
    }
  };

  var angularComponentName = function (instance) {
    if (!instance || !instance.constructor) return null;
    return instance.constructor.name || null;
  };

  var angularInputNames = function (instance) {
    var names = [];
    try {
      var api = angularApi();
      var meta = api && typeof api.getDirectiveMetadata === 'function'
        ? api.getDirectiveMetadata(instance)
        : null;
      if (meta && meta.inputs) {
        for (var inputName in meta.inputs) {
          if (names.indexOf(inputName) === -1) names.push(inputName);
        }
      }
    } catch (e) {}
    try {
      for (var own in instance) {
        if (!Object.prototype.hasOwnProperty.call(instance, own)) continue;
        if (own.charAt(0) === '_' || own === 'constructor') continue;
        if (typeof instance[own] === 'function') continue;
        if (names.indexOf(own) === -1) names.push(own);
      }
    } catch (e) {}
    return names.slice(0, 12);
  };

  var angularLifecycleCount = function (instance) {
    var hooks = ['ngOnChanges', 'ngOnInit', 'ngDoCheck', 'ngAfterContentInit', 'ngAfterContentChecked', 'ngAfterViewInit', 'ngAfterViewChecked', 'ngOnDestroy'];
    var count = 0;
    for (var i = 0; i < hooks.length; i++) {
      try { if (typeof instance[hooks[i]] === 'function') count++; } catch (e) {}
    }
    return count;
  };

  var collectMountedComponents = function () {
    var api = angularApi();
    var root = getRoot();
    if (!api || typeof api.getComponent !== 'function' || !root) return [];
    var seen = new Set();
    var byName = new Map();
    var nodes = root.querySelectorAll('*');
    var max = 4000;
    for (var i = 0; i < nodes.length && i < max; i++) {
      var instance = angularComponentOf(nodes[i]);
      if (!instance || seen.has(instance)) continue;
      seen.add(instance);
      var name = angularComponentName(instance);
      if (!name || !/^[A-Z]/.test(name)) continue;
      var existing = byName.get(name);
      if (existing) { existing.instances += 1; continue; }
      byName.set(name, {
        id: 'frontend.component:' + name,
        name: name,
        instances: 1,
        propsKeys: angularInputNames(instance),
        hooksCount: angularLifecycleCount(instance),
      });
    }
    return Array.from(byName.values());
  };

  var findOwningAngularComponent = function (el) {
    var node = el;
    var steps = 0;
    while (node && steps < 24) {
      var name = angularComponentName(angularComponentOf(node));
      if (name) return name;
      node = node.parentElement;
      steps++;
    }
    return undefined;
  };
`;

/**
 * Generates the dev-only browser bridge module for Angular applications.
 * Served through Vite's module pipeline so `import.meta.hot` is injected; the
 * surface, trace and verify logic is the shared wire contract.
 */
export function getAngularBridgeClientCode(
  options: { transport?: 'hmr' | 'http'; endpoint?: string } = {}
): string {
  return buildBridgeClientCode({
    framework: 'angular',
    globalName: '__OUMV_ANGULAR__',
    installFlag: '__OUMV_ANGULAR_BRIDGE_INSTALLED__',
    eventPrefix: 'oumv:angular',
    rootExpression: "document.querySelector('app-root') || document.body",
    collectComponents: ANGULAR_COLLECTOR,
    surfaceComponentExpression: 'findOwningAngularComponent(el)',
    transport: options.transport ?? 'hmr',
    ...(options.endpoint ? { endpoint: options.endpoint } : {}),
  });
}
