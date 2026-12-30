/**
 * Framework-neutral browser bridge generator.
 *
 * The bridge is a dev-only module that runs inside the page: it snapshots the
 * component tree and the interactive surface, records runtime traces (fetch,
 * errors, navigation, store updates), and executes verify actions against the
 * live DOM. Everything except component discovery is identical for React, Vue
 * and the Next.js instrumentation client, so the body lives here once and each
 * framework supplies its collector.
 *
 * Two transports exist:
 *  - `hmr`  — the Vite plugin serves the module through the dev server and the
 *             outcomes travel over `import.meta.hot` (`oumv:<fw>-*` events).
 *  - `next` — the module is served by the app's own Bridge Route Handler; the
 *             browser registers for a short-lived session token, receives
 *             commands over an EventSource and posts results back. No
 *             `import.meta.hot` reference is emitted at all.
 */

import { isSensitiveField } from './sensitive-field.js';

export type BridgeTransportKind = 'hmr' | 'next' | 'http';

export interface BridgeCoreOptions {
  /** Snapshot `framework` value: `react`, `vue`, `solid` or `angular`. */
  framework: 'react' | 'vue' | 'solid' | 'angular';
  /** Registry global the app-facing helpers attach to (`__OUMV_REACT__`). */
  globalName: string;
  /** Idempotency flag on `window`. */
  installFlag: string;
  /** `import.meta.hot` event namespace, e.g. `oumv:react` (hmr only). */
  eventPrefix: string;
  /** JS expression resolving the app root element. */
  rootExpression: string;
  /**
   * JS source defining `collectMountedComponents()`, plus any helpers it needs.
   * Emitted inside the bridge closure, before the snapshot builder.
   */
  collectComponents: string;
  /**
   * JS expression evaluated with `el` bound, returning the owning component
   * name for an interactive element (React only).
   */
  surfaceComponentExpression?: string;
  /** JS source for extra registry methods (Vue's `getComponentState`). */
  extraFunctions?: string;
  /** Object-literal fragment appended to the registry global. */
  extraGlobals?: string;
  transport: BridgeTransportKind;
  /** Bridge Route Handler path (next transport), same-origin. */
  endpoint?: string;
}

export const NEXT_BRIDGE_ENDPOINT = '/api/tokensafe/bridge';

function hmrTransport(eventPrefix: string): string {
  return `
  var EVENT_PREFIX = ${JSON.stringify(eventPrefix)};
  var emit = function (event, payload) {
    try {
      if (import.meta.hot) import.meta.hot.send(EVENT_PREFIX + '-' + event, payload);
    } catch (e) {}
  };
  var bindCommands = function (handleObserveCommand, handleVerifyCommand) {
    if (!import.meta.hot) return;
    // §7.4: Vite HMR delivers an event to every open tab. A command names the
    // tab that answered last, so the others stay passive instead of each running
    // the verify action (and firing its click) themselves.
    import.meta.hot.on(EVENT_PREFIX + '-observe', function (cmd) {
      if (cmd && cmd.tabId && cmd.tabId !== TAB_ID) return;
      handleObserveCommand(cmd);
    });
    import.meta.hot.on(EVENT_PREFIX + '-verify', function (cmd) {
      if (cmd && cmd.tabId && cmd.tabId !== TAB_ID) return;
      handleVerifyCommand(cmd);
    });
  };
  var afterRegister = function () {};
`;
}

function nextTransport(endpoint: string): string {
  return `
  var ENDPOINT = ${JSON.stringify(endpoint)};
  var session = null;
  var stream = null;
  var queue = [];
  var flushTimer = null;
  var retry = 0;
  var reconnectTimer = null;

  var bridgeUrl = function (suffix) {
    if (!session) return ENDPOINT;
    return ENDPOINT + '?session=' + encodeURIComponent(session.sessionId) +
      '&t=' + encodeURIComponent(session.token) + (suffix || '');
  };

  var MAX_QUEUE = 128;
  var heartbeatTimer = null;

  var sendNow = function (message) {
    try {
      var headers = { 'content-type': 'application/json' };
      if (session) {
        headers['x-oumv-bridge-session'] = session.sessionId;
        headers['x-oumv-bridge-token'] = session.token;
      }
      var serialized = JSON.stringify(message);
      fetch(ENDPOINT, {
        method: 'POST',
        headers: headers,
        body: serialized,
        keepalive: serialized.length <= 60000,
      });
    } catch (e) {}
  };

  var flush = function () {
    if (!session || queue.length === 0) return;
    var batch = queue.splice(0, queue.length);
    for (var i = 0; i < batch.length; i++) sendNow(batch[i]);
  };

  var send = function (message) {
    if (queue.length >= MAX_QUEUE) queue.shift();
    queue.push(message);
    if (queue.length >= 32) {
      if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
      flush();
      return;
    }
    if (!flushTimer) {
      flushTimer = setTimeout(function () { flushTimer = null; flush(); }, 120);
    }
  };

  var emit = function (event, payload) {
    if (event === 'trace') { send({ kind: 'trace', trace: payload }); return; }
    if (event === 'snapshot') { send({ kind: 'snapshot', snapshot: payload }); return; }
    var message = { kind: event };
    if (payload && typeof payload === 'object') {
      for (var k in payload) { if (Object.prototype.hasOwnProperty.call(payload, k)) message[k] = payload[k]; }
    }
    send(message);
    flush();
  };

  var handleCommand = function (cmd) {
    if (!cmd || typeof cmd !== 'object') return;
    // §7.4: a command names one tab. Without this every open tab executed the
    // verify action (a click fired in all of them) and the first reply won.
    if (cmd.tabId && cmd.tabId !== TAB_ID) return;
    if (cmd.kind === 'observe') handleObserveCommand(cmd);
    else if (cmd.kind === 'verify') handleVerifyCommand(cmd);
  };

  var connect = function () {
    if (!session || typeof EventSource === 'undefined') return;
    try { if (stream) stream.close(); } catch (e) {}
    try {
      stream = new EventSource(bridgeUrl(''));
      // The broker sends named events ('event: command'): EventSource routes
      // those to addEventListener listeners only, never to onmessage.
      stream.addEventListener('command', function (ev) {
        try { handleCommand(JSON.parse(ev.data)); } catch (e) {}
      });
      stream.onerror = function () {
        // EventSource reconnects on its own; a closed stream means the dev
        // server restarted, so re-register with exponential backoff.
        if (stream && stream.readyState === 2) {
          if (reconnectTimer) clearTimeout(reconnectTimer);
          reconnectTimer = setTimeout(function () { register(); }, Math.min(30000, 1000 * Math.pow(2, retry++)));
        }
      };
    } catch (e) {}
  };

  var register = function () {
    try {
      fetch(ENDPOINT, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'register', url: window.location.href, title: document.title || '' }),
      }).then(function (res) {
        if (res.status === 404) {
          window.__OUMV_BRIDGE_DISABLED__ = true;
          return null;
        }
        if (!res.ok) throw new Error('bridge register failed: ' + res.status);
        return res.json();
      }).then(function (info) {
        if (!info || !info.sessionId) return;
        session = { sessionId: info.sessionId, token: info.token };
        retry = 0;
        try { delete window.__OUMV_BRIDGE_DISABLED__; } catch (e) {}
        connect();
        flush();
        sendSnapshot();
      })['catch'](function () {
        if (window.__OUMV_BRIDGE_DISABLED__) return;
        if (reconnectTimer) clearTimeout(reconnectTimer);
        reconnectTimer = setTimeout(function () { register(); }, Math.min(30000, 500 * Math.pow(2, retry++)));
      });
    } catch (e) {}
  };

  var bindCommands = function (handleObserveCommandImpl, handleVerifyCommandImpl) {
    handleObserveCommand = handleObserveCommandImpl;
    handleVerifyCommand = handleVerifyCommandImpl;
    register();
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    heartbeatTimer = setInterval(function () { if (session) send({ kind: 'heartbeat', timestamp: Date.now() }); }, 15000);
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      var stopBridge = function () {
        if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
        if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
        if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
        try { if (stream) stream.close(); } catch (e) {}
      };
      window.addEventListener('pagehide', stopBridge, { once: true });
    }
  };

  var afterRegister = function () {};
`;
}

/**
 * Emits the bridge module body. Callers wrap it in `export function` getters.
 */
export function buildBridgeClientCode(options: BridgeCoreOptions): string {
  const transport =
    options.transport === 'next' || options.transport === 'http'
      ? nextTransport(options.endpoint ?? NEXT_BRIDGE_ENDPOINT)
      : hmrTransport(options.eventPrefix);

  const surfaceComponent = options.surfaceComponentExpression
    ? `component: (${options.surfaceComponentExpression}),`
    : '';

  return `
if (typeof window !== 'undefined' && !window.${options.installFlag}) {
  window.${options.installFlag} = true;

  // Stable per-tab identity: survives a reload (sessionStorage) and is sent with
  // every snapshot so a command can target exactly the tab that answered.
  var TAB_ID = (function () {
    try {
      var key = '__OUMV_TAB_ID__';
      var existing = sessionStorage.getItem(key);
      if (existing) return existing;
      var created = Math.random().toString(36).slice(2) + Date.now().toString(36);
      sessionStorage.setItem(key, created);
      return created;
    } catch (e) {
      return Math.random().toString(36).slice(2) + Date.now().toString(36);
    }
  })();
  var MAX_TRACES = 128;
  var MAX_ERRORS = 50;
  var stores = new Map();
  var components = new Map();
  var contracts = new Map();
  var traces = [];
  var errors = [];
  var FRAMEWORK = ${JSON.stringify(options.framework)};
${transport}
  var pushTrace = function (entry) {
    traces.push(entry);
    if (traces.length > MAX_TRACES) traces.shift();
    emit('trace', entry);
  };

  var pushError = function (errInfo) {
    if (errInfo && errInfo.timestamp === undefined) errInfo.timestamp = Date.now();
    errors.push(errInfo);
    if (errors.length > MAX_ERRORS) errors.shift();
    var merged = { type: 'error', timestamp: Date.now(), route: window.location.pathname || '/' };
    for (var k in errInfo) { if (errInfo[k] !== undefined) merged[k] = errInfo[k]; }
    pushTrace(merged);
  };

  var layoutShiftRing = [];
  if (typeof PerformanceObserver !== 'undefined') {
    try {
      var layoutObserver = new PerformanceObserver(function (list) {
        var entries = list.getEntries ? list.getEntries() : [];
        for (var li = 0; li < entries.length; li++) {
          var entry = entries[li];
          if (!entry || entry.hadRecentInput) continue;
          layoutShiftRing.push({ value: Number(entry.value) || 0, startTime: Number(entry.startTime) || 0 });
          if (layoutShiftRing.length > 32) layoutShiftRing.shift();
        }
      });
      layoutObserver.observe({ type: 'layout-shift', buffered: true });
    } catch (e) {}
  }

  var collectAriaSummary = function () {
    var root = getRoot() || document;
    var landmarks = 0, liveRegions = 0, invalidFields = 0, unlabeledInteractive = 0;
    try {
      landmarks = root.querySelectorAll('header, nav, main, footer, aside, [role="banner"], [role="main"], [role="navigation"], [role="contentinfo"], [role="complementary"], [role="search"]').length;
      liveRegions = root.querySelectorAll('[aria-live], [role="status"], [role="alert"], [role="log"]').length;
      invalidFields = root.querySelectorAll('[aria-invalid="true"]').length;
      var controls = root.querySelectorAll('button, input, select, textarea, a[href], [role="button"], [role="tab"], [role="link"], [role="checkbox"], [role="switch"]');
      for (var ai = 0; ai < controls.length && ai < 400; ai++) {
        var cel = controls[ai];
        if (!isVisibleElement(cel)) continue;
        var labelled = Boolean(cel.getAttribute('aria-label') || cel.getAttribute('aria-labelledby') || cel.getAttribute('title') || cel.getAttribute('placeholder'));
        if (!labelled && cel.id) {
          try { if (document.querySelector('label[for="' + CSS.escape(cel.id) + '"]')) labelled = true; } catch (e) {}
        }
        if (!labelled) {
          var tag = (cel.tagName || '').toLowerCase();
          if (!(tag === 'button' || tag === 'a' || String(cel.textContent || '').trim())) unlabeledInteractive++;
        }
      }
    } catch (e) {}
    return { landmarks: landmarks, liveRegions: liveRegions, invalidFields: invalidFields, unlabeledInteractive: unlabeledInteractive };
  };

  var collectVerifyTelemetry = function (tStartWall, tEndWall, t0, tEndPerf) {
    var recentErrors = [];
    for (var ei = 0; ei < errors.length; ei++) {
      var err = errors[ei];
      var ets = Number(err && err.timestamp) || 0;
      if (ets < tStartWall || ets > tEndWall) continue;
      recentErrors.push({ message: String((err && err.message) || '').slice(0, 200), timestamp: ets });
    }
    var networkErrors = [];
    for (var ti = 0; ti < traces.length; ti++) {
      var tr = traces[ti];
      if (!tr || tr.type !== 'fetch') continue;
      var ts = Number(tr.timestamp) || 0;
      if (ts < tStartWall || ts > tEndWall) continue;
      if (tr.ok && !(tr.status === 0 || tr.status >= 400)) continue;
      networkErrors.push({ url: String(tr.url || '').slice(0, 300), method: String(tr.method || 'GET'), status: Number(tr.status) || 0 });
    }
    var shiftCount = 0, shiftTotal = 0, shiftMax = 0;
    for (var si = 0; si < layoutShiftRing.length; si++) {
      var sh = layoutShiftRing[si];
      if (sh.startTime < t0 || sh.startTime > tEndPerf) continue;
      shiftCount++;
      shiftTotal += sh.value;
      if (sh.value > shiftMax) shiftMax = sh.value;
    }
    var telemetry = {
      errors: recentErrors.slice(0, 10),
      networkErrors: networkErrors.slice(0, 20),
      layoutShift: { count: shiftCount, totalValue: Number(shiftTotal.toFixed(4)), maxValue: Number(shiftMax.toFixed(4)) },
      aria: collectAriaSummary(),
    };
    try {
      while (telemetry.errors.length + telemetry.networkErrors.length > 0 && JSON.stringify(telemetry).length > 4096) {
        if (telemetry.networkErrors.length > telemetry.errors.length) telemetry.networkErrors.pop();
        else telemetry.errors.pop();
      }
    } catch (e) {}
    return telemetry;
  };

  var safeSerialize = function (val, depth) {
    depth = depth || 0;
    if (val === null || val === undefined) return val;
    if (typeof val === 'string') return val.length > 512 ? val.slice(0, 512) + '…' : val;
    if (typeof val === 'number' || typeof val === 'boolean') return val;
    if (typeof val === 'function') return '[Function]';
    if (depth >= 2) return Array.isArray(val) ? '[Array(' + val.length + ')]' : '[Object]';
    if (Array.isArray(val)) return val.slice(0, 15).map(function (item) { return safeSerialize(item, depth + 1); });
    if (typeof val === 'object') {
      var out = {};
      var keys = Object.keys(val).slice(0, 20);
      for (var i = 0; i < keys.length; i++) {
        var k = keys[i];
        if (k.charAt(0) === '_' || k === 'children') continue;
        try { out[k] = safeSerialize(val[k], depth + 1); } catch (e) { out[k] = '[Unserializable]'; }
      }
      return out;
    }
    return String(val);
  };

  var getRoot = function () { return ${options.rootExpression}; };

${options.collectComponents}
${options.extraFunctions || ''}
  // Inlined verbatim from src/sensitive-field.ts so the page and its unit
  // tests run exactly the same predicate.
  var isSensitiveField = ${isSensitiveField.toString()};

  var isVisibleElement = function (el) {
    try {
      // checkVisibility/offsetParent avoids a full style resolution per node;
      // the old getComputedStyle call ran for every element in the surface.
      if (typeof el.checkVisibility === 'function') {
        return el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
      }
      if (el.offsetParent === null && el.tagName !== 'BODY' && el.tagName !== 'HTML') return false;
      var rect = el.getBoundingClientRect();
      return rect.width > 0 || rect.height > 0;
    } catch (e) { return true; }
  };

  var slugify = function (txt) {
    return String(txt || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32);
  };

  var resolveElementId = function (el, index) {
    var explicit = el.getAttribute('data-agent-id') || el.getAttribute('data-testid') || el.id;
    if (explicit) return explicit;
    var tag = el.tagName.toLowerCase();
    var label = el.getAttribute('aria-label') || el.getAttribute('name') || el.getAttribute('placeholder') || (el.textContent || '').trim();
    var slug = slugify(label);
    return slug ? tag + ':' + slug : tag + '_' + index;
  };

  var collectInteractiveSurface = function () {
    var root = getRoot();
    if (!root) return [];
    var selector = 'button, input, select, textarea, a[href], [role="button"], [role="tab"], [role="link"], [role="checkbox"], [role="switch"], [data-agent-id], [data-testid]';
    var nodes = root.querySelectorAll(selector);
    var items = [];
    var seenIds = new Set();
    for (var i = 0; i < nodes.length && items.length < 80; i++) {
      var el = nodes[i];
      if (!isVisibleElement(el)) continue;
      var id = resolveElementId(el, i);
      if (seenIds.has(id)) id = id + '_' + i;
      seenIds.add(id);
      var tag = el.tagName.toLowerCase();
      var label = (el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('title') || el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 60);
      var value;
      // Never expose a sensitive field's value to the agent (snapshot, L1 and traces).
      if (isSensitiveField(el)) value = '[redacted]';
      else if (el instanceof HTMLInputElement) value = el.type === 'checkbox' || el.type === 'radio' ? el.checked : el.value;
      else if (el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement) value = el.value;
      items.push({
        id: id,
        tag: tag,
        role: el.getAttribute('role') || tag,
        label: label || undefined,
        value: value !== '' ? value : undefined,
        disabled: Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true') || undefined,
        href: tag === 'a' ? el.getAttribute('href') || undefined : undefined,
        action: el.getAttribute('data-action') || el.getAttribute('data-agent-action') || (tag === 'input' || tag === 'textarea' || tag === 'select' ? 'input' : 'click'),
        ${surfaceComponent}
      });
    }
    return items;
  };

  var buildSnapshot = function () {
    var root = getRoot();
    var mounted = collectMountedComponents();
    var surface = collectInteractiveSurface();
    var registeredStores = {};
    stores.forEach(function (store, id) {
      try {
        registeredStores[id] = { state: safeSerialize(store.getState ? store.getState() : {}), actions: Object.keys(store.actions || {}) };
      } catch (e) {}
    });
    var registeredComponents = {};
    components.forEach(function (comp, id) {
      try {
        registeredComponents[id] = { state: safeSerialize(comp.getState ? comp.getState() : {}), actions: Object.keys(comp.actions || {}) };
      } catch (e) {}
    });
    var contractList = [];
    contracts.forEach(function (c) { contractList.push(c); });
    return {
      framework: FRAMEWORK,
      tabId: TAB_ID,
      route: (window.location.pathname || '/') + (window.location.search || ''),
      title: document.title || '',
      elementCount: root ? root.querySelectorAll('*').length : 0,
      mountedComponents: mounted,
      interactiveSurface: surface,
      registeredStores: registeredStores,
      registeredComponents: registeredComponents,
      contracts: contractList,
      errorsCount: errors.length,
      errors: errors.slice(-10),
      tracesCount: traces.length,
      timestamp: Date.now(),
    };
  };

  var sendSnapshot = function () {
    try { emit('snapshot', buildSnapshot()); } catch (e) {}
  };

  // Debounce with a hard max-wait: a page that mutates faster than the 150 ms
  // quiet window (animations, timers) would otherwise never emit a snapshot.
  var snapshotTimer = null;
  var snapshotDeadline = 0;
  var scheduleSnapshot = function () {
    var now = Date.now();
    if (!snapshotDeadline) snapshotDeadline = now + 1000;
    if (snapshotTimer) clearTimeout(snapshotTimer);
    var wait = Math.min(150, Math.max(0, snapshotDeadline - now));
    snapshotTimer = setTimeout(function () {
      snapshotTimer = null;
      snapshotDeadline = 0;
      sendSnapshot();
    }, wait);
  };

  window.${options.globalName} = {
    registerStore: function (id, storeOrGetter, actions) {
      var getState = typeof storeOrGetter === 'function'
        ? storeOrGetter
        : function () { return storeOrGetter && typeof storeOrGetter.getState === 'function' ? storeOrGetter.getState() : {}; };
      var discovered = {};
      if (actions) for (var k in actions) discovered[k] = actions[k];
      try {
        var s = getState();
        if (s && typeof s === 'object') {
          for (var key in s) {
            if (typeof s[key] === 'function' && !discovered[key]) discovered[key] = s[key];
          }
        }
      } catch (e) {}
      stores.set(id, { id: id, getState: getState, actions: discovered });
      var unsub = null;
      if (storeOrGetter && typeof storeOrGetter.subscribe === 'function') {
        try {
          unsub = storeOrGetter.subscribe(function () {
            pushTrace({ type: 'store:update', storeId: id, route: window.location.pathname || '/', timestamp: Date.now() });
            scheduleSnapshot();
          });
        } catch (e) {}
      }
      scheduleSnapshot();
      return function () { stores.delete(id); if (typeof unsub === 'function') unsub(); };
    },
    registerComponent: function (def) {
      if (!def || !def.id) return function () {};
      components.set(def.id, def);
      scheduleSnapshot();
      return function () { components.delete(def.id); };
    },
    registerContract: function (record) {
      if (!record || !record.componentId) return;
      contracts.set(record.componentId, record);
      scheduleSnapshot();
    },
    getSnapshot: buildSnapshot,
    getTraces: function () { return traces.slice(); },${options.extraGlobals || ''}
  };

  var SKIP_URL_PARTS = ['/__oumv/', '/@oumv/', '/@vite/', ${JSON.stringify(options.endpoint ?? NEXT_BRIDGE_ENDPOINT)}];
  var shouldSkipUrl = function (url) {
    for (var i = 0; i < SKIP_URL_PARTS.length; i++) {
      if (url.indexOf(SKIP_URL_PARTS[i]) >= 0) return true;
    }
    return false;
  };

  if (typeof window.fetch === 'function') {
    var origFetch = window.fetch.bind(window);
    // A query string can carry credentials (?token=, ?license=, signed URLs).
    // Traces travel to the agent and into the dashboard, so only the path is kept.
    var traceUrl = function (raw) {
      var s = String(raw || '');
      var cut = s.indexOf('?');
      if (cut >= 0) s = s.slice(0, cut);
      cut = s.indexOf('#');
      if (cut >= 0) s = s.slice(0, cut);
      if (s.indexOf('://') >= 0) {
        try {
          var parsed = new URL(s);
          s = parsed.origin + parsed.pathname;
        } catch (e) {}
      }
      return s.slice(0, 512);
    };
    var makeHex = function (len) {
      if (typeof window !== 'undefined' && window.crypto && typeof window.crypto.getRandomValues === 'function') {
        var bytes = new Uint8Array(Math.ceil(len / 2));
        window.crypto.getRandomValues(bytes);
        var hex = '';
        for (var b = 0; b < bytes.length; b++) hex += bytes[b].toString(16).padStart(2, '0');
        return hex.slice(0, len);
      }
      var out = '';
      for (var i = 0; i < len; i++) out += Math.floor(Math.random() * 16).toString(16);
      return out;
    };
    var makeTraceparent = function () {
      return '00-' + makeHex(32) + '-' + makeHex(16) + '-01';
    };
    var extractTraceparent = function (initObj, inputObj) {
      try {
        var hdrs = (initObj && initObj.headers) || (inputObj && inputObj.headers);
        if (!hdrs) return null;
        if (typeof hdrs.get === 'function') return hdrs.get('traceparent') || null;
        if (typeof hdrs === 'object') {
          for (var k in hdrs) {
            if (Object.prototype.hasOwnProperty.call(hdrs, k) && k.toLowerCase() === 'traceparent') return String(hdrs[k]);
          }
        }
      } catch (e) {}
      return null;
    };
    var isSameOriginUrl = function (rawUrl) {
      try {
        if (!rawUrl || rawUrl.charAt(0) === '/') return true;
        var parsed = new URL(rawUrl, window.location.href);
        return parsed.origin === window.location.origin;
      } catch (e) {
        return false;
      }
    };
    window.fetch = function (input, init) {
      var url = typeof input === 'string' ? input : (input && input.url) || '';
      if (shouldSkipUrl(url)) return origFetch(input, init);
      var method = ((init && init.method) || (input && input.method) || 'GET').toUpperCase();
      var tp = extractTraceparent(init, input);
      if (!tp && isSameOriginUrl(url)) {
        tp = makeTraceparent();
        try {
          var nextInit = init ? Object.assign({}, init) : {};
          var h = new Headers(nextInit.headers || (input && input.headers) || undefined);
          if (!h.has('traceparent')) h.set('traceparent', tp);
          nextInit.headers = h;
          init = nextInit;
        } catch (e) {}
      }
      var t0 = performance.now();
      return origFetch(input, init).then(function (resp) {
        var entry = { type: 'fetch', method: method, url: traceUrl(url), status: resp.status, ok: resp.ok, durationMs: Number((performance.now() - t0).toFixed(2)), route: window.location.pathname || '/', timestamp: Date.now() };
        if (tp) entry.traceparent = tp;
        pushTrace(entry);
        return resp;
      }, function (err) {
        var entry = { type: 'fetch', method: method, url: traceUrl(url), status: 0, ok: false, error: err && err.message ? err.message : String(err), durationMs: Number((performance.now() - t0).toFixed(2)), route: window.location.pathname || '/', timestamp: Date.now() };
        if (tp) entry.traceparent = tp;
        pushTrace(entry);
        throw err;
      });
    };
    // TS-INT-05: Instrument XMLHttpRequest alongside fetch for runtime edge confirmation.
    if (typeof window.XMLHttpRequest === 'function' && window.XMLHttpRequest.prototype) {
      var origXhrOpen = window.XMLHttpRequest.prototype.open;
      var origXhrSend = window.XMLHttpRequest.prototype.send;
      var origXhrSetHeader = window.XMLHttpRequest.prototype.setRequestHeader;
      window.XMLHttpRequest.prototype.open = function (method, url) {
        try {
          this.__oumvMeta = { method: String(method || 'GET').toUpperCase(), url: String(url || ''), traceparent: null };
        } catch (e) {}
        return origXhrOpen.apply(this, arguments);
      };
      if (typeof origXhrSetHeader === 'function') {
        window.XMLHttpRequest.prototype.setRequestHeader = function (name, value) {
          try {
            if (this.__oumvMeta && String(name || '').toLowerCase() === 'traceparent' && value) {
              this.__oumvMeta.traceparent = String(value);
            }
          } catch (e) {}
          return origXhrSetHeader.apply(this, arguments);
        };
      }
      window.XMLHttpRequest.prototype.send = function () {
        var xhr = this;
        var meta = xhr.__oumvMeta;
        if (meta && !shouldSkipUrl(meta.url)) {
          var t0 = performance.now();
          var tp = meta.traceparent || (isSameOriginUrl(meta.url) ? makeTraceparent() : null);
          if (tp && !meta.traceparent && typeof origXhrSetHeader === 'function') {
            try { origXhrSetHeader.call(xhr, 'traceparent', tp); } catch (e) {}
          }
          xhr.addEventListener('loadend', function () {
            var entry = { type: 'xhr', method: meta.method, url: traceUrl(meta.url), status: xhr.status || 0, ok: xhr.status >= 200 && xhr.status < 400, durationMs: Number((performance.now() - t0).toFixed(2)), route: window.location.pathname || '/', timestamp: Date.now() };
            if (tp) entry.traceparent = tp;
            pushTrace(entry);
          });
        }
        return origXhrSend.apply(this, arguments);
      };
    }
  }

  window.addEventListener('error', function (ev) {
    pushError({ message: ev.message || 'Unhandled error', filename: ev.filename, lineno: ev.lineno });
  });
  window.addEventListener('unhandledrejection', function (ev) {
    var reason = ev.reason;
    pushError({ message: reason && reason.message ? reason.message : String(reason || 'Unhandled rejection') });
  });
  window.addEventListener('popstate', scheduleSnapshot);

  var origPushState = history.pushState.bind(history);
  history.pushState = function () { var res = origPushState.apply(null, arguments); scheduleSnapshot(); return res; };
  var origReplaceState = history.replaceState.bind(history);
  history.replaceState = function () { var res = origReplaceState.apply(null, arguments); scheduleSnapshot(); return res; };

  if (typeof MutationObserver !== 'undefined') {
    var observer = new MutationObserver(scheduleSnapshot);
    var startObserve = function () {
      var root = getRoot();
      // Only attributes the snapshot actually reads: a blanket attributes:true
      // woke the observer for every class/style churn on the page.
      if (root) observer.observe(root, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['disabled', 'hidden', 'aria-disabled', 'aria-expanded', 'aria-hidden', 'value'],
      });
      sendSnapshot();
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', startObserve, { once: true });
    else startObserve();
  }

  var findDomTarget = function (target) {
    var root = getRoot() || document;
    if (!target) return null;
    var byAttr = root.querySelector('[data-agent-id="' + CSS.escape(target) + '"]') ||
      root.querySelector('[data-testid="' + CSS.escape(target) + '"]') ||
      document.getElementById(target);
    if (byAttr) return byAttr;
    var targetLower = String(target).toLowerCase();
    var selector = 'button, input, select, textarea, a[href], [role="button"], [role="tab"], [role="link"], [role="checkbox"], [role="switch"], [data-agent-id], [data-testid]';
    var candidates = root.querySelectorAll(selector);
    var seenIds = new Set();
    var labelMatch = null;
    for (var i = 0; i < candidates.length; i++) {
      var el = candidates[i];
      if (!isVisibleElement(el)) continue;
      var id = resolveElementId(el, i);
      if (seenIds.has(id)) id = id + '_' + i;
      seenIds.add(id);
      if (id === target) return el;
      if (!labelMatch) {
        var txt = (el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.getAttribute('title') || el.textContent || '').replace(/\\s+/g, ' ').trim();
        if (txt && (txt.toLowerCase() === targetLower || txt.slice(0, 60).toLowerCase() === targetLower)) labelMatch = el;
      }
    }
    if (labelMatch) return labelMatch;
    var roleFallback = root.querySelectorAll('[role]');
    for (var j = 0; j < roleFallback.length; j++) {
      var rel = roleFallback[j];
      if (!isVisibleElement(rel)) continue;
      var rtxt = (rel.getAttribute('aria-label') || rel.getAttribute('placeholder') || rel.getAttribute('title') || rel.textContent || '').replace(/\\s+/g, ' ').trim();
      if (rtxt && (rtxt.toLowerCase() === targetLower || rtxt.slice(0, 60).toLowerCase() === targetLower)) return rel;
    }
    try { return root.querySelector(target); } catch (e) { return null; }
  };

  var setNativeInputValue = function (el, val) {
    var proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    var desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc && desc.set) desc.set.call(el, String(val));
    else el.value = String(val);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };

  var handleObserveCommand = async function (req) {
    try {
      emit('observe-res', { requestId: req && req.requestId, snapshot: buildSnapshot(), traces: traces.slice() });
    } catch (err) {
      emit('observe-res', { requestId: req && req.requestId, error: err && err.message ? err.message : String(err) });
    }
  };

  var handleVerifyCommand = async function (req) {
    var requestId = req && req.requestId;
    var target = (req && req.target) || '';
    var action = (req && req.action) || 'click';
    var payload = req && req.payload;
    var t0 = performance.now();
    var tStartWall = Date.now();
    var fail = function (errorCode, error) {
      emit('verify-res', { requestId: requestId, status: 'failed', errorCode: errorCode, error: error });
    };
    try {
      var reg = stores.get(target) || components.get(target);
      if (reg && reg.actions && typeof reg.actions[action] === 'function') {
        var beforeState = safeSerialize(reg.getState ? reg.getState() : {});
        var tAct = performance.now();
        await reg.actions[action](payload);
        await new Promise(function (r) { setTimeout(r, 20); });
        var actionMs = Number((performance.now() - tAct).toFixed(2));
        var afterState = safeSerialize(reg.getState ? reg.getState() : {});
        var stateDiff = {};
        var keys = Object.keys(beforeState || {}).concat(Object.keys(afterState || {}));
        for (var ki = 0; ki < keys.length; ki++) {
          var k = keys[ki];
          if (stateDiff[k]) continue;
          if (JSON.stringify(beforeState[k]) !== JSON.stringify(afterState[k])) stateDiff[k] = { before: beforeState[k], after: afterState[k] };
        }
        pushTrace({ type: 'verify:' + action, target: target, route: window.location.pathname || '/', diff: stateDiff, timestamp: Date.now() });
        emit('snapshot', buildSnapshot());
        emit('verify-res', {
          requestId: requestId,
          status: 'passed',
          target: target,
          action: action,
          diff: stateDiff,
          surfaceDiff: [],
          durationMs: Number((performance.now() - t0).toFixed(2)),
          latency: { actionMs: actionMs, totalMs: Number((performance.now() - t0).toFixed(2)) },
          browserTelemetry: collectVerifyTelemetry(tStartWall, Date.now(), t0, performance.now()),
        });
        return;
      }

      var el = findDomTarget(target);
      if (!el) {
        fail(-32004, "Target element or component '" + target + "' not found in live " + FRAMEWORK + ' DOM');
        return;
      }

      var beforeRoute = (window.location.pathname || '/') + (window.location.search || '');
      var beforeText = (el.textContent || '').trim().slice(0, 80);
      var beforeValue = 'value' in el ? (isSensitiveField(el) ? '[redacted]' : el.value) : undefined;
      var beforeDisabled = Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true');
      var beforeSurface = collectInteractiveSurface();
      var tActDom = performance.now();

      if (action === 'click' || action === 'invoke') el.click();
      else if (action === 'input' || action === 'setValue' || action === 'change') {
        var val = payload && typeof payload === 'object' && 'value' in payload ? payload.value : payload;
        setNativeInputValue(el, val === undefined || val === null ? '' : val);
      } else if (action === 'submit') {
        var form = el.tagName === 'FORM' ? el : el.closest('form');
        if (form && typeof form.requestSubmit === 'function') form.requestSubmit(); else el.click();
      } else if (action === 'focus') el.focus();
      else {
        fail(-32005, "Action '" + action + "' is not supported on DOM target '" + target + "'");
        return;
      }
      var actionMsDom = Number((performance.now() - tActDom).toFixed(2));

      await new Promise(function (resolve) { requestAnimationFrame(function () { setTimeout(resolve, 35); }); });

      var afterRoute = (window.location.pathname || '/') + (window.location.search || '');
      var afterText = (el.textContent || '').trim().slice(0, 80);
      var afterValue = 'value' in el ? (isSensitiveField(el) ? '[redacted]' : el.value) : undefined;
      var afterDisabled = Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true');
      var afterSurface = collectInteractiveSurface();
      var diff = {};
      if (beforeRoute !== afterRoute) diff.route = { before: beforeRoute, after: afterRoute };
      if (beforeText !== afterText) diff.text = { before: beforeText, after: afterText };
      if (beforeValue !== afterValue) diff.value = { before: beforeValue, after: afterValue };
      if (beforeDisabled !== afterDisabled) diff.disabled = { before: beforeDisabled, after: afterDisabled };
      if (beforeSurface.length !== afterSurface.length) diff.interactiveCount = { before: beforeSurface.length, after: afterSurface.length };

      var surfaceDiff = [];
      var beforeMap = new Map(beforeSurface.map(function (s) { return [s.id, s]; }));
      var afterMap = new Map(afterSurface.map(function (s) { return [s.id, s]; }));
      afterMap.forEach(function (item, id) {
        var prev = beforeMap.get(id);
        if (!prev) surfaceDiff.push({ op: 'visibility', target: id, before: false, after: true });
        else if (prev.label !== item.label) surfaceDiff.push({ op: 'text', target: id, before: prev.label, after: item.label });
        else if (prev.disabled !== item.disabled) surfaceDiff.push({ op: 'attr', target: id, attr: 'disabled', before: prev.disabled, after: item.disabled });
      });
      beforeMap.forEach(function (item, id) {
        if (!afterMap.has(id)) surfaceDiff.push({ op: 'visibility', target: id, before: true, after: false });
      });

      pushTrace({ type: 'verify:' + action, target: target, route: afterRoute, diff: diff, timestamp: Date.now() });
      emit('snapshot', buildSnapshot());
      emit('verify-res', {
        requestId: requestId,
        status: 'passed',
        target: target,
        action: action,
        diff: diff,
        surfaceDiff: surfaceDiff.slice(0, 30),
        durationMs: Number((performance.now() - t0).toFixed(2)),
        latency: { actionMs: actionMsDom, totalMs: Number((performance.now() - t0).toFixed(2)) },
        browserTelemetry: collectVerifyTelemetry(tStartWall, Date.now(), t0, performance.now()),
      });
    } catch (err) {
      fail(undefined, err && err.message ? err.message : String(err));
    }
  };

  bindCommands(handleObserveCommand, handleVerifyCommand);
}
`;
}
