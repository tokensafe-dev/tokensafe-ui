import type { AgentVNode, AgentChild, ComponentInstance } from './types.js';
import { effect, signal, Signal, createScope, ReactiveScope, untrack, createRoot } from './signals.js';
import { Show, For, ErrorBoundary } from './control.js';
import {
  createHookContext,
  setCurrentHookContext,
  flushComponentEffects,
  disposeComponentEffects,
} from './hooks.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const SVG_TAGS = new Set([
  'svg', 'path', 'circle', 'rect', 'line', 'polygon', 'polyline',
  'ellipse', 'g', 'defs', 'clipPath', 'mask', 'pattern', 'text',
  'tspan', 'use', 'image', 'symbol', 'linearGradient', 'radialGradient', 'stop'
]);

const isValidChild = (c: any) => c !== null && c !== undefined && c !== false && c !== true;

export function h(
  type: any,
  props: Record<string, any> | null,
  ...children: any[]
): AgentVNode {
  const normalizedProps = props || {};
  let flatChildren: AgentChild[] = children
    .flat()
    .filter(isValidChild);

  if (flatChildren.length === 0 && normalizedProps.children) {
    if (Array.isArray(normalizedProps.children)) {
      flatChildren = normalizedProps.children.flat().filter(isValidChild);
    } else if (isValidChild(normalizedProps.children)) {
      flatChildren = [normalizedProps.children];
    } else {
      flatChildren = [];
    }
  } else if (flatChildren.length > 0 && !normalizedProps.children) {
    normalizedProps.children = flatChildren.length === 1 ? flatChildren[0] : flatChildren;
  }

  return {
    type,
    props: normalizedProps,
    children: flatChildren,
    agentId: normalizedProps['data-agent-id'],
  };
}

export function Fragment(props: any): any {
  return props?.children || [];
}

export function mount(
  instanceOrVNode: ComponentInstance<any, any, any> | AgentChild,
  container?: HTMLElement
): HTMLElement {
  const targetContainer = container || document.createElement('div');
  // If container already hosts an active component, unmount it cleanly first
  const prevInstance = (targetContainer as any).__tokensafe_instance__;
  if (prevInstance && typeof prevInstance.unmount === 'function') {
    prevInstance.unmount();
  }

  let root: Node;
  let instance: any = null;

  if (instanceOrVNode && typeof instanceOrVNode === 'object' && 'vnode' in (instanceOrVNode as any)) {
    instance = instanceOrVNode as ComponentInstance<any, any, any>;
    root = instance.scope
      ? instance.scope.run(() => renderVNode(instance.vnode, instance))
      : renderVNode(instance.vnode, instance);
    instance.isMounted = true;
    (targetContainer as any).__tokensafe_instance__ = instance;
  } else {
    root = renderVNode(instanceOrVNode as any);
  }

  targetContainer.innerHTML = '';
  targetContainer.appendChild(root);

  if (instance) {
    if (root instanceof HTMLElement) {
      instance.rootElement = root;
    } else {
      const wrapper = document.createElement('div');
      wrapper.appendChild(root);
      instance.rootElement = wrapper;
    }

    // Execute onMount lifecycle hook if provided
    if (typeof instance.config?.onMount === 'function') {
      try {
        const mountCleanup = instance.config.onMount({
          state: instance.state,
          emit: instance.emit,
          dispatch: instance.dispatch,
        });
        if (typeof mountCleanup === 'function') {
          (instance as any)._cleanups?.add(mountCleanup);
        }
      } catch (err: any) {
        instance.runtimeLog?.push({
          timestamp: Date.now(),
          type: 'error',
          error: `onMount hook error: ${err.message}`,
        });
      }
    }

    return instance.rootElement;
  }

  return root instanceof HTMLElement ? root : targetContainer;
}

export function unmount(target: ComponentInstance<any, any, any> | HTMLElement): void {
  if (!target) return;
  if ('unmount' in target && typeof (target as any).unmount === 'function') {
    (target as any).unmount();
  } else if (target instanceof HTMLElement && (target as any).__tokensafe_instance__) {
    (target as any).__tokensafe_instance__.unmount();
    delete (target as any).__tokensafe_instance__;
  }
}

export interface FormBindingProps {
  value?: any;
  checked?: boolean;
  onInput?: (e: any) => void;
  onChange?: (e: any) => void;
}

/**
 * Two-way form binding helper for inputs, checkboxes, and select elements.
 * Supports:
 * - bind(emit.setTitle, state.title)
 * - bind(emit, 'title', state)
 * - bind(signal)
 */
export function bind<T = any>(
  target: any,
  valueOrKey?: any,
  stateObj?: any
): FormBindingProps {
  // Case 1: Raw Signal passed: bind(mySignal)
  if (target && typeof target === 'object' && 'value' in target && typeof target.peek === 'function') {
    const sig = target as Signal<any>;
    const isBool = typeof sig.peek() === 'boolean';
    if (isBool) {
      return {
        checked: sig.peek(),
        onChange: (e: any) => {
          sig.value = e && e.target !== undefined ? e.target.checked : Boolean(e);
        },
      };
    }
    return {
      value: sig.peek(),
      onInput: (e: any) => {
        sig.value = e && e.target !== undefined ? e.target.value : e;
      },
      onChange: (e: any) => {
        sig.value = e && e.target !== undefined ? e.target.value : e;
      },
    };
  }

  // Case 2: Component Emitters object: bind(emit, 'title', state)
  if (typeof target === 'object' && typeof valueOrKey === 'string' && stateObj) {
    const key = valueOrKey;
    const actionName =
      target[`set${key.charAt(0).toUpperCase()}${key.slice(1)}`] ||
      target[key];
    const val = stateObj[key];
    return bind(actionName, val);
  }

  // Case 3: Action emitter function and value: bind(emit.setTitle, state.title)
  if (typeof target === 'function') {
    const emitter = target;
    const isBool = typeof valueOrKey === 'boolean';
    if (isBool) {
      return {
        checked: Boolean(valueOrKey),
        onChange: (e: any) => {
          emitter(e && e.target !== undefined ? e.target.checked : Boolean(e));
        },
      };
    }

    return {
      value: valueOrKey !== undefined && valueOrKey !== null ? valueOrKey : '',
      onInput: (e: any) => {
        const val =
          e && e.target !== undefined
            ? e.target.type === 'checkbox'
              ? e.target.checked
              : e.target.value
            : e;
        emitter(val);
      },
      onChange: (e: any) => {
        const val =
          e && e.target !== undefined
            ? e.target.type === 'checkbox'
              ? e.target.checked
              : e.target.value
            : e;
        emitter(val);
      },
    };
  }

  return {};
}

/**
 * Isomorphic Client-Side Hydration Engine.
 * Attaches event listeners and reactive signal bindings to server-rendered HTML nodes
 * without wiping the container or recreating DOM elements.
 */
export function hydrate(
  instance: ComponentInstance<any, any, any>,
  container: HTMLElement
): HTMLElement {
  const existingRoot = container.firstElementChild;
  if (!existingRoot) {
    return mount(instance, container);
  }

  try {
    hydrateNode(existingRoot, instance.vnode, instance);
    instance.rootElement = existingRoot as HTMLElement;
    return existingRoot as HTMLElement;
  } catch (err: any) {
    console.warn(`[TokenSafe UI Hydration Warning] Mismatch: ${err.message}. Re-mounting on client.`);
    return mount(instance, container);
  }
}

function hydrateNode(
  domNode: Node,
  vnode: AgentChild,
  instance: ComponentInstance<any, any, any>
): void {
  if (!vnode || typeof vnode !== 'object') return;

  if (typeof vnode.type === 'function') {
    return;
  }

  if (domNode.nodeType === 1 && typeof vnode.type === 'string') {
    const el = domNode as HTMLElement;

    // Attach event listeners & reactive property effects
    for (const [key, value] of Object.entries(vnode.props || {})) {
      if (key === 'children') continue;

      if (key.startsWith('on') && typeof value === 'function') {
        const eventName = key.slice(2).toLowerCase();
        el.addEventListener(eventName, value);
      } else if (key === 'class' || key === 'className') {
        if (typeof value === 'function') {
          const agentId = el.getAttribute('data-agent-id') || el.tagName.toLowerCase();
          effect(() => {
            el.className = String(value());
          }, {
            name: `dom:${agentId}.class`,
            kind: 'dom_binding',
          });
        }
      } else if (typeof value === 'function') {
        const agentId = el.getAttribute('data-agent-id') || el.tagName.toLowerCase();
        effect(() => {
          const val = value();
          if (typeof val === 'boolean') {
            if (val) el.setAttribute(key, '');
            else el.removeAttribute(key);
          } else {
            const sVal = String(val);
            if (isUnsafeUrlAttr(key, sVal)) el.removeAttribute(key);
            else el.setAttribute(key, sVal);
          }
        }, {
          name: `dom:${agentId}.${key}`,
          kind: 'dom_binding',
        });
      }
    }

    // Hydrate children
    const childNodes = Array.from(el.childNodes);
    const vnodeChildren = vnode.children || [];
    let childDomIdx = 0;

    for (let i = 0; i < vnodeChildren.length; i++) {
      const vChild = vnodeChildren[i];
      if (typeof vChild === 'function') {
        // Find matching text node
        const targetTextNode = childNodes[childDomIdx];
        if (targetTextNode && targetTextNode.nodeType === 3) {
          const parentAgentId = el.getAttribute('data-agent-id') || el.tagName.toLowerCase();
          effect(() => {
            targetTextNode.textContent = String(vChild());
          }, {
            name: `dom:${parentAgentId}.text`,
            kind: 'dom_binding',
          });
          childDomIdx++;
        }
      } else if (vChild && typeof vChild === 'object' && 'type' in vChild) {
        while (childDomIdx < childNodes.length && childNodes[childDomIdx].nodeType !== 1) {
          childDomIdx++;
        }
        if (childDomIdx < childNodes.length) {
          hydrateNode(childNodes[childDomIdx], vChild, instance);
          childDomIdx++;
        }
      } else if (typeof vChild === 'string' || typeof vChild === 'number') {
        childDomIdx++;
      }
    }
  }
}

let idSeq = 0;
const fallbackDispatcher: any = {
  readContext: (ctx: any) => ctx?._currentValue,
  useCallback: (fn: any) => fn,
  useContext: (ctx: any) => ctx?._currentValue,
  useEffect: () => {},
  useImperativeHandle: () => {},
  useInsertionEffect: () => {},
  useLayoutEffect: () => {},
  useMemo: (fn: any) => fn(),
  useReducer: (_: any, init: any) => [init, () => {}],
  useRef: (init: any) => ({ current: init }),
  useState: (init: any) => [typeof init === 'function' ? init() : init, () => {}],
  useDebugValue: () => {},
  useDeferredValue: (v: any) => v,
  useTransition: () => [false, (fn: any) => fn()],
  useId: () => `:r${++idSeq}:`,
};

function ensureReactDispatcher(): void {
  try {
    const React = (globalThis as any).React || (typeof window !== 'undefined' && (window as any).React);
    if (!React) return;
    const clientInternals = (React as any).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
    if (clientInternals && !clientInternals.H) {
      clientInternals.H = fallbackDispatcher;
    }
    const secretInternals = (React as any).__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED;
    if (secretInternals?.ReactCurrentDispatcher && !secretInternals.ReactCurrentDispatcher.current) {
      secretInternals.ReactCurrentDispatcher.current = fallbackDispatcher;
    }
  } catch {}
}

function convertReactNode(rn: any): any {
  if (!rn || typeof rn !== 'object') return rn;
  if (Array.isArray(rn)) return rn.map(convertReactNode);
  if ('props' in rn && 'type' in rn) {
    const props = { ...(rn.props || {}) };
    const rawChildren = props.children;
    let children: any[] = [];
    if (Array.isArray(rawChildren)) {
      children = rawChildren.flat().filter((c: any) => c !== null && c !== undefined).map(convertReactNode);
    } else if (rawChildren !== null && rawChildren !== undefined) {
      children = [convertReactNode(rawChildren)];
    }
    return {
      type: rn.type,
      props,
      children,
      agentId: props['data-agent-id'],
    };
  }
  return rn;
}

function renderVNode(node: AgentChild, instance?: ComponentInstance<any, any, any>): Node {
  if (typeof node === 'function') {
    return renderVNode((node as any)(), instance);
  }

  if (typeof node === 'boolean' || node === null || node === undefined) {
    return document.createTextNode('');
  }

  if (typeof node === 'string' || typeof node === 'number') {
    return document.createTextNode(String(node));
  }

  if (Array.isArray(node)) {
    const fragment = document.createDocumentFragment();
    for (const child of node) {
      if (child !== null && child !== undefined && child !== false && child !== true) {
        fragment.appendChild(renderVNode(child, instance));
      }
    }
    return fragment;
  }

  if (!node || typeof node !== 'object') {
    return document.createTextNode('');
  }

  // Handle nested ComponentInstance if passed directly or returned by a component factory
  if ('vnode' in (node as any) && (node as any).vnode) {
    const childInstance = node as any;
    const root = childInstance.scope
      ? childInstance.scope.run(() => renderVNode(childInstance.vnode, childInstance))
      : renderVNode(childInstance.vnode, childInstance);
    if (root instanceof HTMLElement) {
      childInstance.rootElement = root;
    }
    childInstance.isMounted = true;
    if (typeof childInstance.config?.onMount === 'function') {
      try {
        const cleanup = childInstance.config.onMount({
          state: childInstance.state,
          emit: childInstance.emit,
          dispatch: childInstance.dispatch,
        });
        if (typeof cleanup === 'function') {
          (childInstance as any)._cleanups = (childInstance as any)._cleanups || new Set();
          (childInstance as any)._cleanups.add(cleanup);
        }
      } catch (err) {}
    }
    return root;
  }

  let vnode: any = node;
  if ('props' in vnode && (!('children' in vnode) || !Array.isArray(vnode.children) || '$$typeof' in vnode)) {
    vnode = convertReactNode(vnode);
  }

  let targetType = vnode.type;
  if (typeof targetType === 'object' && targetType !== null) {
    if (targetType.$$typeof && targetType.type) {
      targetType = targetType.type;
    }
    if (typeof targetType.render === 'function') {
      ensureReactDispatcher();
      const rendered = targetType.render(vnode.props, vnode.props?.ref || null);
      return renderVNode(convertReactNode(rendered), instance);
    }
  }

  const rawChildren = vnode.children ?? vnode.props?.children;
  const childrenList: any[] = Array.isArray(rawChildren)
    ? rawChildren
    : rawChildren !== null && rawChildren !== undefined
    ? [rawChildren]
    : [];

  if (typeof targetType === 'function') {
    if (targetType === Fragment) {
      const fragment = document.createDocumentFragment();
      for (const child of childrenList) {
        fragment.appendChild(renderVNode(child, instance));
      }
      return fragment;
    }

    // 1. Show Component
    if (targetType === Show) {
      const container = document.createDocumentFragment();
      const startAnchor = document.createComment('agent-dom:show-start');
      const endAnchor = document.createComment('agent-dom:show-end');
      container.appendChild(startAnchor);
      container.appendChild(endAnchor);

      let currentNodes: Node[] = [];
      let currentScope: ReactiveScope | null = null;

      effect(() => {
        const whenVal =
          typeof vnode.props.when === 'function' ? vnode.props.when() : vnode.props.when;

        if (currentScope) {
          currentScope.dispose();
          currentScope = null;
        }

        for (const n of currentNodes) {
          if (n.parentNode) n.parentNode.removeChild(n);
        }
        currentNodes = [];

        if (whenVal) {
          const { result: rendered, scope: branchScope } = createScope(() => {
            const branch = untrack(() =>
              typeof vnode.props.children === 'function'
                ? vnode.props.children(whenVal)
                : vnode.props.children
            );
            return untrack(() => (branch ? renderVNode(branch, instance) : null));
          });
          currentScope = branchScope;
          if (rendered) {
            const parent = endAnchor.parentNode || container;
            parent.insertBefore(rendered, endAnchor);
            currentNodes.push(rendered);
          }
        } else if (vnode.props.fallback) {
          const { result: rendered, scope: branchScope } = createScope(() => {
            return untrack(() => renderVNode(vnode.props.fallback, instance));
          });
          currentScope = branchScope;
          if (rendered) {
            const parent = endAnchor.parentNode || container;
            parent.insertBefore(rendered, endAnchor);
            currentNodes.push(rendered);
          }
        }
      }, {
        name: `control:show:${instance?.id || 'root'}`,
        kind: 'dom_binding',
      });

      return container;
    }

    // 2. For Component
    if (vnode.type === For) {
      const container = document.createDocumentFragment();
      const startAnchor = document.createComment('agent-dom:for-start');
      const endAnchor = document.createComment('agent-dom:for-end');
      container.appendChild(startAnchor);
      container.appendChild(endAnchor);

      type KeyItem = {
        key: any;
        node: Node;
        indexSignal: Signal<number>;
        scope?: ReactiveScope;
      };
      let currentMap = new Map<any, KeyItem>();

      effect(() => {
        const rawItems =
          typeof vnode.props.each === 'function'
            ? vnode.props.each()
            : vnode.props.each || [];
        const items = Array.isArray(rawItems) ? rawItems : [];
        const newMap = new Map<any, KeyItem>();
        const parent = endAnchor.parentNode || container;

        items.forEach((item: any, idx: number) => {
          let itemKey: any;
          if (typeof vnode.props.key === 'function') {
            itemKey = vnode.props.key(item, idx);
          } else if (vnode.props.key && typeof item === 'object') {
            itemKey = item[vnode.props.key];
          } else {
            itemKey = item?.id ?? item?.key ?? (typeof item === 'string' ? item : idx);
          }

          let existing = currentMap.get(itemKey);
          if (existing) {
            if (existing.indexSignal.peek() !== idx) {
              existing.indexSignal.value = idx;
            }
            newMap.set(itemKey, existing);
            currentMap.delete(itemKey);
            parent.insertBefore(existing.node, endAnchor);
          } else {
            const indexSignal = signal(idx);
            let rendered!: Node;
            let itemScope!: ReactiveScope;

            createRoot((dispose) => {
              const res = createScope(() => {
                const childVNode = vnode.props.children(item, () => indexSignal.value);
                return renderVNode(childVNode, instance);
              });
              rendered = res.result;
              itemScope = res.scope;
              itemScope.cleanups.add(dispose);
            });

            existing = { key: itemKey, node: rendered, indexSignal, scope: itemScope };
            newMap.set(itemKey, existing);
            parent.insertBefore(rendered, endAnchor);
          }
        });

        // Clean up removed items
        for (const [_, item] of currentMap) {
          if (item.scope) {
            item.scope.dispose();
          }
          if (item.node.parentNode) {
            item.node.parentNode.removeChild(item.node);
          }
        }

        currentMap = newMap;
      }, {
        name: `control:for:${instance?.id || 'root'}`,
        kind: 'dom_binding',
      });

      return container;
    }

    // 3. Error Boundary Component
    if (targetType === ErrorBoundary) {
      try {
        return renderVNode(vnode.props.children, instance);
      } catch (err: any) {
        if (instance?.runtimeLog) {
          instance.runtimeLog.push({
            timestamp: Date.now(),
            type: 'error',
            error: `ErrorBoundary: ${err.message}`,
          });
        }
        return renderVNode(vnode.props.fallback(err), instance);
      }
    }

    // 4. Reactive Functional Component
    const container = document.createDocumentFragment();
    const compName = targetType.name || 'Component';
    const startAnchor = document.createComment(`agent-dom:${compName}-start`);
    const endAnchor = document.createComment(`agent-dom:${compName}-end`);
    container.appendChild(startAnchor);
    container.appendChild(endAnchor);

    let currentNodes: Node[] = [];
    let currentScope: ReactiveScope | null = null;
    let isInitial = true;
    const hookCtx = createHookContext();

    const stop = effect(() => {
      if (currentScope) {
        currentScope.dispose();
        currentScope = null;
      }

      hookCtx.hookIndex = 0;
      hookCtx.effectIndex = 0;
      setCurrentHookContext(hookCtx);

      // Execute component within a reactive scope
      const { result: rawChild, scope: compScope } = createScope(() => {
        try {
          let res = targetType(vnode.props);
          if (typeof res === 'function') {
            res = res();
          }
          return res;
        } finally {
          setCurrentHookContext(null);
        }
      });
      currentScope = compScope;

      let rendered: Node | null = null;
      if (rawChild !== null && rawChild !== undefined && typeof rawChild !== 'boolean') {
        rendered = untrack(() => renderVNode(rawChild, instance));
      }

      if (isInitial) {
        if (rendered) {
          if (rendered.nodeType === 11) {
            currentNodes = Array.from(rendered.childNodes);
          } else {
            currentNodes = [rendered];
          }
          const targetParent = endAnchor.parentNode || container;
          targetParent.insertBefore(rendered, endAnchor);
        } else {
          currentNodes = [];
        }
        isInitial = false;
      } else {
        const parent = endAnchor.parentNode;
        if (!parent) return;

        for (const n of currentNodes) {
          if (n.parentNode === parent) {
            parent.removeChild(n);
          }
        }
        currentNodes = [];

        if (rendered) {
          if (rendered.nodeType === 11) {
            currentNodes = Array.from(rendered.childNodes);
          } else {
            currentNodes = [rendered];
          }
          parent.insertBefore(rendered, endAnchor);
        }
      }

      // Flush hooks effects after DOM insertion
      flushComponentEffects(hookCtx);
    }, {
      name: `component:${compName}`,
      kind: 'dom_binding',
    });

    if (instance && (instance as any)._cleanups) {
      (instance as any)._cleanups.add(() => {
        stop();
        disposeComponentEffects(hookCtx);
      });
    }

    if (instance && (instance as any)._cleanups) {
      (instance as any)._cleanups.add(stop);
    }

    return container;
  }

  // Create native HTML or SVG Element
  const tagName = typeof vnode.type === 'string' ? vnode.type : String(vnode.type);
  const isSvg = SVG_TAGS.has(tagName.toLowerCase());
  const el = isSvg
    ? document.createElementNS(SVG_NS, tagName)
    : document.createElement(tagName);
  const cleanups = (instance as any)?._cleanups;

  // Set props and reactive bindings
  for (const [key, value] of Object.entries(vnode.props || {})) {
    if (key === 'children') continue;

    if (key === 'ref') {
      if (typeof value === 'function') {
        value(el);
      } else if (value && typeof value === 'object' && 'current' in value) {
        value.current = el;
      }
      continue;
    }

    if (key === 'dangerouslySetInnerHTML' && value && typeof value === 'object' && '__html' in value) {
      el.innerHTML = String(value.__html);
      continue;
    }

    if (key === 'innerHTML') {
      continue;
    }

    const lowerKey = key.toLowerCase();
    if (lowerKey.startsWith('on')) {
      if (typeof value === 'function') {
        const eventName = lowerKey.slice(2);
        el.addEventListener(eventName, value);
        if ((value as any)?._actionName && !vnode.props['data-agent-action']) {
          el.setAttribute('data-agent-action', (value as any)._actionName);
        }
      }
      continue;
    } else if (key === 'class' || key === 'className') {
      if (typeof value === 'function') {
        const agentId = el.getAttribute('data-agent-id') || el.tagName.toLowerCase();
        const stop = effect(() => {
          el.setAttribute('class', String(value()));
        }, {
          name: `dom:${agentId}.class`,
          kind: 'dom_binding',
        });
        if (cleanups) cleanups.add(stop);
      } else {
        el.setAttribute('class', String(value));
      }
    } else if (key === 'style') {
      if (typeof value === 'function') {
        const stop = effect(() => {
          const s = value();
          if (typeof s === 'object' && s) {
            Object.assign(el.style, s);
          } else {
            el.setAttribute('style', String(s));
          }
        }, {
          name: `dom:${el.tagName.toLowerCase()}.style`,
          kind: 'dom_binding',
        });
        if (cleanups) cleanups.add(stop);
      } else if (typeof value === 'object' && value) {
        Object.assign(el.style, value);
      } else {
        el.setAttribute('style', String(value));
      }
    } else if (typeof value === 'function') {
      // Dynamic reactive attribute binding
      const agentId = el.getAttribute('data-agent-id') || el.tagName.toLowerCase();
      const stop = effect(() => {
        const val = value();
        if (typeof val === 'boolean') {
          if (val) el.setAttribute(key, '');
          else el.removeAttribute(key);
        } else {
          const strVal = String(val);
          if (isUnsafeUrlAttr(key, strVal)) el.removeAttribute(key);
          else el.setAttribute(key, strVal);
        }
      }, {
        name: `dom:${agentId}.${key}`,
        kind: 'dom_binding',
      });
      if (cleanups) cleanups.add(stop);
    } else if (value !== false && value !== null && value !== undefined) {
      const strVal = value === true ? '' : String(value);
      if (!isUnsafeUrlAttr(key, strVal)) {
        el.setAttribute(key, strVal);
      }
    }
  }

  // Render children
  for (const child of childrenList) {
    if (typeof child === 'function') {
      const parentAgentId = el.getAttribute('data-agent-id') || el.tagName.toLowerCase();
      // Use dynamic anchors for reactive child rendering
      const startAnchor = document.createComment(`tokensafe:dyn-start`);
      const endAnchor = document.createComment(`tokensafe:dyn-end`);
      el.appendChild(startAnchor);
      el.appendChild(endAnchor);

      let currentNodes: Node[] = [];
      const textNode = document.createTextNode('');

      const stop = effect(() => {
        const val = child();

        // 1. Array of VNodes / children: [h('li', ...), h('li', ...)]
        if (Array.isArray(val)) {
          for (const n of currentNodes) {
            if (n.parentNode) n.parentNode.removeChild(n);
          }
          currentNodes = [];
          for (const item of val) {
            if (item !== null && item !== undefined && typeof item !== 'boolean') {
              const rendered = renderVNode(item, instance);
              if (rendered.nodeType === 11) {
                currentNodes.push(...Array.from(rendered.childNodes));
              } else {
                currentNodes.push(rendered);
              }
              endAnchor.parentNode?.insertBefore(rendered, endAnchor);
            }
          }
          return;
        }

        // 2. Single VNode object: { type: ..., props: ... }
        if (val && typeof val === 'object' && ('type' in val || 'props' in val)) {
          for (const n of currentNodes) {
            if (n.parentNode) n.parentNode.removeChild(n);
          }
          currentNodes = [];
          const rendered = renderVNode(val, instance);
          if (rendered.nodeType === 11) {
            currentNodes = Array.from(rendered.childNodes);
          } else {
            currentNodes = [rendered];
          }
          endAnchor.parentNode?.insertBefore(rendered, endAnchor);
          return;
        }

        // 3. Null or false or undefined: render nothing
        if (val === null || val === undefined || typeof val === 'boolean') {
          for (const n of currentNodes) {
            if (n.parentNode) n.parentNode.removeChild(n);
          }
          currentNodes = [];
          return;
        }

        // 4. Primitive text / number: bind to text node
        for (const n of currentNodes) {
          if (n !== textNode && n.parentNode) n.parentNode.removeChild(n);
        }
        textNode.textContent = String(val);
        if (!textNode.parentNode) {
          endAnchor.parentNode?.insertBefore(textNode, endAnchor);
        }
        currentNodes = [textNode];
      }, {
        name: `dom:${parentAgentId}.reactive-child`,
        kind: 'dom_binding',
      });
      if (cleanups) cleanups.add(stop);
    } else {
      if (child !== null && child !== undefined && child !== false && child !== true) {
        el.appendChild(renderVNode(child, instance));
      }
    }
  }

  return el;
}

export function renderToString(instanceOrVNode: ComponentInstance<any, any, any> | AgentChild): string {
  if (instanceOrVNode && typeof instanceOrVNode === 'object' && 'vnode' in (instanceOrVNode as any)) {
    const instance = instanceOrVNode as ComponentInstance<any, any, any>;
    const html = vnodeToString(instance.vnode);
    const stateSnapshot: Record<string, any> = {};
    for (const [k, sig] of Object.entries(instance.signals)) {
      stateSnapshot[k] = sig.peek();
    }

    const stateScript = `<script id="__TOKENSAFE_UI_STATE__" type="application/json">${serializeJsonForScript({
      [instance.id]: stateSnapshot,
    })}</script>`;

    return `${html}\n${stateScript}`;
  }
  return vnodeToString(instanceOrVNode as any);
}

function vnodeToString(node: AgentChild): string {
  if (typeof node === 'boolean' || node === null || node === undefined) {
    return '';
  }
  if (typeof node === 'string' || typeof node === 'number') {
    return escapeHtml(String(node));
  }
  if (typeof node === 'function') {
    try {
      const val = (node as any)();
      return vnodeToString(val);
    } catch {
      return '';
    }
  }
  if (!node || typeof node !== 'object') {
    return '';
  }
  if ('vnode' in (node as any) && (node as any).vnode) {
    return vnodeToString((node as any).vnode);
  }
  if (Array.isArray(node)) {
    return node.map(vnodeToString).join('');
  }

  // Convert React elements or objects without an array .children
  let vnode: any = node;
  if ('props' in vnode && (!('children' in vnode) || !Array.isArray(vnode.children) || '$$typeof' in vnode)) {
    vnode = convertReactNode(vnode);
  }

  let targetType = vnode.type;
  if (typeof targetType === 'object' && targetType !== null) {
    if (targetType.$$typeof && targetType.type) {
      targetType = targetType.type;
    }
    if (typeof targetType.render === 'function') {
      ensureReactDispatcher();
      const rendered = targetType.render(vnode.props, vnode.props?.ref || null);
      return vnodeToString(convertReactNode(rendered));
    }
  }

  const rawChildren = vnode.children ?? vnode.props?.children;
  const childrenList: any[] = Array.isArray(rawChildren)
    ? rawChildren
    : rawChildren !== null && rawChildren !== undefined
    ? [rawChildren]
    : [];

  if (typeof targetType === 'function') {
    if (targetType === Fragment) {
      return childrenList.map(vnodeToString).join('');
    }
    if (targetType === Show) {
      const whenVal =
        typeof vnode.props.when === 'function' ? vnode.props.when() : vnode.props.when;
      const branch = whenVal
        ? typeof vnode.props.children === 'function'
          ? vnode.props.children(whenVal)
          : vnode.props.children
        : vnode.props.fallback;
      return branch ? vnodeToString(branch) : '';
    }
    if (targetType === For) {
      const rawItems =
        typeof vnode.props.each === 'function'
          ? vnode.props.each()
          : vnode.props.each || [];
      const items = Array.isArray(rawItems) ? rawItems : [];
      return items.map((item: any, idx: number) => {
        const childNode = vnode.props.children(item, () => idx);
        return vnodeToString(childNode);
      }).join('');
    }
    if (targetType === ErrorBoundary) {
      try {
        return vnodeToString(vnode.props.children);
      } catch (err: any) {
        return vnodeToString(vnode.props.fallback(err));
      }
    }
    return vnodeToString(targetType(vnode.props));
  }

  const safeTag = typeof vnode.type === 'string' && SAFE_IDENT.test(vnode.type) ? vnode.type : 'div';
  const attrs: string[] = [];
  for (let [key, value] of Object.entries(vnode.props || {})) {
    const lowerKey = key.toLowerCase();
    if (
      key === 'children' ||
      key === 'dangerouslySetInnerHTML' ||
      key === 'innerHTML' ||
      key === 'ref' ||
      key === 'key' ||
      lowerKey.startsWith('on')
    ) {
      continue;
    }
    if (!SAFE_ATTR.test(key)) continue;
    if (typeof value === 'function') {
      try {
        value = value();
      } catch {
        continue;
      }
    }
    if (key === 'class' || key === 'className') {
      attrs.push(`class="${escapeHtml(String(value))}"`);
    } else if (typeof value === 'boolean') {
      if (value) attrs.push(key);
    } else if (value !== null && value !== undefined) {
      const strVal = String(value);
      if (isUnsafeUrlAttr(key, strVal)) continue;
      attrs.push(`${key}="${escapeHtml(strVal)}"`);
    }
  }

  const attrStr = attrs.length > 0 ? ' ' + attrs.join(' ') : '';
  if (vnode.props?.dangerouslySetInnerHTML?.__html) {
    return `<${safeTag}${attrStr}>${vnode.props.dangerouslySetInnerHTML.__html}</${safeTag}>`;
  }
  const childrenStr = childrenList.map(vnodeToString).join('');

  return `<${safeTag}${attrStr}>${childrenStr}</${safeTag}>`;
}

const SAFE_IDENT = /^[A-Za-z][A-Za-z0-9:-]*$/;
const SAFE_ATTR = /^[A-Za-z_:][A-Za-z0-9_.:-]*$/;
const URL_ATTRS = new Set([
  'href', 'src', 'srcset', 'data', 'background', 'cite', 'ping',
  'action', 'formaction', 'xlink:href', 'poster',
]);

function isUnsafeUrlValue(value: string): boolean {
  const normalized = value.replace(/[\u0000-\u0020\u007f]+/g, '').toLowerCase();
  if (normalized.startsWith('javascript:') || normalized.startsWith('vbscript:')) {
    return true;
  }
  if (normalized.startsWith('data:')) {
    return !/^data:image\/(?:png|jpeg|jpg|gif|webp|avif|bmp|x-icon);/.test(normalized);
  }
  return false;
}

function isUnsafeUrlAttr(key: string, value: string): boolean {
  const lower = key.toLowerCase();
  if (!URL_ATTRS.has(lower)) return false;
  if (lower === 'srcset') {
    return value.split(',').some((candidate) => {
      const url = candidate.trim().split(/\s+/)[0] || '';
      return isUnsafeUrlValue(url);
    });
  }
  if (lower === 'ping') {
    return value.trim().split(/\s+/).some((url) => isUnsafeUrlValue(url));
  }
  return isUnsafeUrlValue(value);
}

function serializeJsonForScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
