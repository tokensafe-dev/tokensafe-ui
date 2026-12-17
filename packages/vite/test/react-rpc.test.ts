import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import {
  resolveFrameworkMode,
  tokensafeUi,
  tokensafeReact,
  createReactOumvController,
  getReactBridgeClientCode,
} from '../src/index.js';
import { rpcCall } from './helpers/rpc-call.js';

describe('@tokensafe-ui/vite - React OUMV Support', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oumv-vite-react-'));
    fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'sample-react-app',
        dependencies: { react: '^19.0.0', 'react-dom': '^19.0.0' },
        devDependencies: { 'tokensafe-ui': '0.1.18' },
      }),
      'utf-8'
    );
    fs.writeFileSync(
      path.join(tmpDir, 'src', 'Counter.tsx'),
      `import React from 'react';
export function Counter() {
  return <button data-agent-id="btn-inc" onClick={() => {}}>Inc</button>;
}
`,
      'utf-8'
    );
    fs.writeFileSync(
      path.join(tmpDir, 'src', 'App.tsx'),
      `import { Counter } from './Counter';
export default function App() {
  return <main><Counter /></main>;
}
`,
      'utf-8'
    );
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('applies a multi-file batch atomically and refuses a batch with one bad item', async () => {
    const controller = createReactOumvController({ rootDir: tmpDir });
    const versionA = 'sha256:' + createHash('sha256').update(fs.readFileSync(path.join(tmpDir, 'src', 'App.tsx'))).digest('hex');
    fs.writeFileSync(path.join(tmpDir, 'src', 'Extra.tsx'), 'export const extra = 1;\n', 'utf-8');
    const versionB = 'sha256:' + createHash('sha256').update(fs.readFileSync(path.join(tmpDir, 'src', 'Extra.tsx'))).digest('hex');

    const applied = await rpcCall(controller, {
      id: 'batch',
      method: 'oumv/applyEdit',
      params: {
        edits: [
          { path: 'src/App.tsx', mode: 'replace', expectedVersion: versionA, replacement: 'export default function App() { return <main />; }\n' },
          { path: 'src/Extra.tsx', mode: 'patch', expectedVersion: versionB, hunks: [{ target: 'extra = 1', replacement: 'extra = 2' }] },
          { path: 'src/New.tsx', mode: 'create', replacement: 'export const created = true;\n' },
        ],
      },
    });
    const payload: any = applied.body;
    expect(payload.result?.status).toBe('APPLIED');
    expect(payload.result?.edits).toHaveLength(3);
    expect(fs.readFileSync(path.join(tmpDir, 'src', 'Extra.tsx'), 'utf-8')).toContain('extra = 2');
    expect(fs.existsSync(path.join(tmpDir, 'src', 'New.tsx'))).toBe(true);

    // One stale version in the middle must leave every file untouched.
    const before = fs.readFileSync(path.join(tmpDir, 'src', 'App.tsx'), 'utf-8');
    const versionAfterBatch = 'sha256:' + createHash('sha256').update(before).digest('hex');
    const refused: any = (await rpcCall(controller, {
      id: 'batch-atomic',
      method: 'oumv/applyEdit',
      params: {
        edits: [
          { path: 'src/App.tsx', mode: 'replace', expectedVersion: versionAfterBatch, replacement: 'export const broken = 1;\n' },
          { path: 'src/Extra.tsx', mode: 'replace', expectedVersion: 'sha256:' + '0'.repeat(64), replacement: 'export const other = 1;\n' },
        ],
      },
    })).body;
    expect(refused.error?.code).toBe(-32001);
    expect(refused.error?.data?.editIndex).toBe(1);
    expect(fs.readFileSync(path.join(tmpDir, 'src', 'App.tsx'), 'utf-8')).toBe(before);
  });

  it('rejects a batch that repeats a path', async () => {
    const controller = createReactOumvController({ rootDir: tmpDir });
    const refused: any = (await rpcCall(controller, {
      id: 'batch-dup',
      method: 'oumv/applyEdit',
      params: {
        edits: [
          { path: 'src/New.tsx', mode: 'create', replacement: 'export const a = 1;\n' },
          { path: 'src/New.tsx', mode: 'create', replacement: 'export const b = 2;\n' },
        ],
      },
    })).body;
    expect(refused.error?.code).toBe(-32011);
    expect(refused.error?.data?.reason).toBe('duplicate_path');
    expect(fs.existsSync(path.join(tmpDir, 'src', 'New.tsx'))).toBe(false);

    const refusedDotSlash: any = (await rpcCall(controller, {
      id: 'batch-dup-norm',
      method: 'oumv/applyEdit',
      params: {
        edits: [
          { path: 'src/New.tsx', mode: 'create', replacement: 'export const a = 1;\n' },
          { path: './src/New.tsx', mode: 'create', replacement: 'export const b = 2;\n' },
        ],
      },
    })).body;
    expect(refusedDotSlash.error?.code).toBe(-32011);
    expect(refusedDotSlash.error?.data?.reason).toBe('duplicate_path');
  });

  it('auto-detects React mode and skips SolidJS JSX transformation', () => {
    expect(resolveFrameworkMode(tmpDir, 'auto')).toBe('react');

    const plugin = tokensafeReact();
    (plugin as any).configResolved({ command: 'serve', root: tmpDir });
    const transformed = (plugin as any).transform(
      'export function App() { return <div />; }',
      path.join(tmpDir, 'src', 'App.tsx')
    );
    expect(transformed).toBeNull();

    const htmlResult = (plugin as any).transformIndexHtml('<html><body></body></html>');
    expect(htmlResult.tags[0].attrs.src).toBe('/@oumv/react-bridge.js');
    expect(getReactBridgeClientCode()).toContain('__OUMV_REACT_BRIDGE_INSTALLED__');
  });

  it('keeps React mode when the app also installs tokensafe-ui', () => {
    // Regression: a React app following the docs installs tokensafe-ui, which used
    // to flip detection to native mode and rewrite its JSX into h() — breaking the app.
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'react-with-tokensafe',
        dependencies: { react: '^18.3.1', 'react-dom': '^18.3.1', 'tokensafe-ui': '^0.1.19' },
      }),
      'utf-8'
    );

    expect(resolveFrameworkMode(tmpDir, 'auto')).toBe('react');

    const plugin = tokensafeReact();
    (plugin as any).configResolved({ command: 'serve', root: tmpDir });
    const transformed = (plugin as any).transform(
      'export function App() { return <div />; }',
      path.join(tmpDir, 'src', 'App.tsx')
    );
    expect(transformed).toBeNull();

    // An explicit framework choice still wins over detection.
    expect(resolveFrameworkMode(tmpDir, 'tokensafe-ui')).toBe('tokensafe-ui');
  });

  it('detects Vue projects and leaves their templates alone', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'vue-app', dependencies: { vue: '^3.4.0' } }),
      'utf-8'
    );

    expect(resolveFrameworkMode(tmpDir, 'auto')).toBe('vue');
    const plugin = tokensafeReact();
    (plugin as any).configResolved({ command: 'serve', root: tmpDir });
    expect(
      (plugin as any).transform('export default { render() { return null; } }', path.join(tmpDir, 'src', 'App.tsx'))
    ).toBeNull();
  });

  it('serves handshake, static fallback observe, impact, OCC mutate, and honest verify when browser offline', async () => {
    const controller = createReactOumvController({ rootDir: tmpDir });

    const hs = await rpcCall(controller, { id: 1, method: 'oumv/handshake' });
    expect(hs.body.result.runtimeInfo.name).toBe('react');
    expect(hs.body.result.capabilities.observe.levels).toContain('L4');

    const l0 = await rpcCall(controller, {
      id: 2,
      method: 'oumv/observe',
      params: { level: 'L0' },
    });
    expect(l0.body.result.data.browserConnected).toBe(false);
    expect(l0.body.result.data.staticComponentsCount).toBeGreaterThanOrEqual(2);

    const l1 = await rpcCall(controller, {
      id: 3,
      method: 'oumv/observe',
      params: { level: 'L1' },
    });
    expect(l1.body.result.format).toBe('yaml');
    // §4.6: `payload` is a deprecated alias; the controller emits `data` only.
    expect(l1.body.result.payload).toBeUndefined();
    expect(l1.body.result.data.components.some((c: any) => c.name === 'Counter')).toBe(true);
    expect(JSON.stringify(l1.body.result).length).toBeLessThan(2000);

    const l1Json = await rpcCall(controller, {
      id: 31,
      method: 'oumv/observe',
      params: { level: 'L1', format: 'json' },
    });
    expect(l1Json.body.result.format).toBe('json');
    expect(Array.isArray(l1Json.body.result.data.resources)).toBe(true);
    expect(l1Json.body.result.data.components.some((c: any) => c.name === 'Counter')).toBe(true);

    const impact = await rpcCall(controller, {
      id: 4,
      method: 'oumv/understand',
      params: { query: 'impact', target: 'Counter' },
    });
    expect(impact.body.result.impact.directlyAffected).toContain('src/App.tsx');

    const src = await rpcCall(controller, {
      id: 5,
      method: 'oumv/getSource',
      params: { path: 'src/Counter.tsx', symbol: 'Counter' },
    });
    expect(src.body.result.version).toMatch(/^sha256:/);
    expect(src.body.result.source).toContain('btn-inc');

    // Syntax error rejected (-32002)
    const badEdit = await rpcCall(controller, {
      id: 6,
      method: 'oumv/applyEdit',
      params: {
        path: 'src/Counter.tsx',
        replacement: 'export function Counter() { return <div>; }',
        expectedVersion: src.body.result.version,
      },
    });
    expect(badEdit.body.error.code).toBe(-32002);

    // Conflict rejected (-32001)
    const conflict = await rpcCall(controller, {
      id: 7,
      method: 'oumv/applyEdit',
      params: {
        path: 'src/Counter.tsx',
        replacement: 'export function Counter() { return <button>Ok</button>; }',
        expectedVersion: 'sha256:0000',
      },
    });
    expect(conflict.body.error.code).toBe(-32001);

    // Missing expectedVersion rejected (-32011)
    const missingVer = await rpcCall(controller, {
      id: 71,
      method: 'oumv/applyEdit',
      params: {
        path: 'src/Counter.tsx',
        replacement: 'export function Counter() { return <button>Ok</button>; }',
      },
    });
    expect(missingVer.body.error.code).toBe(-32011);

    // Offline verify returns RUNTIME_UNAVAILABLE (-32008) honestly
    const verify = await rpcCall(controller, {
      id: 8,
      method: 'oumv/verify',
      params: { target: 'btn-inc', action: 'click' },
    });
    expect(verify.body.error.code).toBe(-32008);
  });

  it('handles JSON-RPC batches and per-call traces for the streaming transports', async () => {
    const controller = createReactOumvController({ rootDir: tmpDir });

    const batch = await rpcCall(controller, [
      { jsonrpc: '2.0', id: 1, method: 'oumv/handshake' },
      { jsonrpc: '2.0', method: 'oumv/observe', params: { level: 'L0' } }, // notification
      { jsonrpc: '2.0', id: 2, method: 'oumv/observe', params: { level: 'L1' } },
      'not-an-object',
    ]);

    expect(batch.statusCode).toBe(200);
    expect(batch.body).toHaveLength(3);
    expect(batch.body[0].id).toBe(1);
    expect(batch.body[1].id).toBe(2);
    expect(batch.body[2].error.code).toBe(-32600);
    expect(batch.body[0].result.sessionId).toMatch(/^sess-/);

    const expired = await rpcCall(controller, {
      id: 3,
      method: 'oumv/observe',
      params: { level: 'L0', sessionId: 'sess-missing' },
    });
    expect(expired.body.error.code).toBe(-32011);
    expect(expired.body.error.data.reason).toBe('session_expired');
  });

  it('narrows handshake capabilities to the requested observe levels and formats', async () => {
    const controller = createReactOumvController({ rootDir: tmpDir });

    const full = await rpcCall(controller, { id: 1, method: 'oumv/handshake' });
    expect(full.body.result.capabilities.observe.levels).toHaveLength(5);

    const narrowed = await rpcCall(controller, {
      id: 2,
      method: 'oumv/handshake',
      params: { requestedCapabilities: { observe: { levels: ['L0', 'L2'], formats: ['json', 'yaml'] } } },
    });
    expect(narrowed.body.result.capabilities.observe.levels).toEqual(['L0', 'L2']);
    expect(narrowed.body.result.capabilities.observe.formats).toEqual(['yaml', 'json']);

    const yamlOnly = await rpcCall(controller, {
      id: 3,
      method: 'oumv/handshake',
      params: { requestedCapabilities: { observe: { formats: ['hologram'] } } },
    });
    expect(yamlOnly.body.result.capabilities.observe.formats).toEqual([]);
    expect(yamlOnly.body.result.capabilities.observe.levels).toHaveLength(5);
  });

  it('creates a new file with mode=create and refuses to overwrite', async () => {
    const controller = createReactOumvController({ rootDir: tmpDir });

    const created = await rpcCall(controller, {
      id: 1,
      method: 'oumv/applyEdit',
      params: { path: 'src/Created.tsx', replacement: 'export const created = true;\n', mode: 'create' },
    });
    expect(created.body.result.created).toBe(true);
    expect(created.body.result.status).toBe('APPLIED');
    expect(fs.existsSync(path.join(tmpDir, 'src', 'Created.tsx'))).toBe(true);

    const conflict = await rpcCall(controller, {
      id: 2,
      method: 'oumv/applyEdit',
      params: { path: 'src/Created.tsx', replacement: 'x', mode: 'create' },
    });
    expect(conflict.body.error.code).toBe(-32001);

    const forbidden = await rpcCall(controller, {
      id: 3,
      method: 'oumv/applyEdit',
      params: {
        path: 'src/Other.tsx',
        replacement: 'x',
        mode: 'create',
        expectedVersion: 'sha256:' + '0'.repeat(64),
      },
    });
    expect(forbidden.body.error.code).toBe(-32011);

    const broken = await rpcCall(controller, {
      id: 4,
      method: 'oumv/applyEdit',
      params: { path: 'src/Broken.tsx', replacement: 'export function Broken( {', mode: 'create' },
    });
    expect(broken.body.error.code).toBe(-32002);
  });

  it('publishes a state event when a mutation is applied', async () => {
    const controller = createReactOumvController({ rootDir: tmpDir });

    const created = await rpcCall(controller, {
      id: 1,
      method: 'oumv/applyEdit',
      params: { path: 'src/Streamed.tsx', replacement: 'export const streamed = 1;\n', mode: 'create' },
    });
    expect(created.body.result.status).toBe('APPLIED');

    const state = controller.getEventsSince(0).find((event: any) => event.type === 'state') as any;
    expect(state).toBeTruthy();
    expect(state.data).toMatchObject({ path: 'src/Streamed.tsx', operation: 'create' });
    expect(state.data.version).toBe(created.body.result.newVersion);
    expect(state.seq).toBeGreaterThan(0);
    // The cursor moves past the delivered event: a reconnect at `seq` replays nothing.
    expect(controller.getEventsSince(state.seq).some((event: any) => event.type === 'state')).toBe(false);
  });

  it('normalizes browser traces for SSE ids and WS cursors without losing L4 fields', () => {
    const handlers: Record<string, Function> = {};
    const controller = createReactOumvController({
      rootDir: tmpDir,
      server: { ws: { on: (ev: string, fn: Function) => (handlers[ev] = fn), send: () => {} } } as any,
    });

    handlers['oumv:react-trace']({ type: 'fetch', method: 'GET', url: '/api/stats', status: 200, durationMs: 12 });
    handlers['oumv:react-trace']({ type: 'action', action: 'click', target: 'btn-inc', statusCode: 500, durationMs: 3 });

    const traces = controller.getTraces();
    expect(traces).toHaveLength(2);
    expect(traces[0]).toMatchObject({
      seq: 1,
      method: 'GET',
      path: '/api/stats',
      route: '/api/stats',
      statusCode: 200,
      durationMs: 12,
    });
    expect(traces[0].url).toBe('/api/stats');
    expect(traces[1]).toMatchObject({ seq: 2, method: 'click', path: 'btn-inc', statusCode: 500 });
    expect(traces.every((trace) => trace.timestamp.includes('T'))).toBe(true);
    expect(controller.getTracesSince(1)).toHaveLength(1);
    expect(controller.getTracesSince(2)).toHaveLength(0);
  });

  it('dispatches live browser snapshot, traces, and verify over Vite WS', async () => {
    const handlers: Record<string, Function> = {};
    const sent: Array<{ event: string; payload: any }> = [];
    const fakeServer: any = {
      ws: {
        on: (ev: string, fn: Function) => {
          handlers[ev] = fn;
        },
        send: (ev: string, payload: any) => {
          sent.push({ event: ev, payload });
          if (ev === 'oumv:react-observe') {
            handlers['oumv:react-observe-res']?.({
              requestId: payload.requestId,
              snapshot: {
                framework: 'react',
                tabId: 'tab-42',
                route: '/pricing',
                title: 'Pricing',
                elementCount: 42,
                mountedComponents: [{ id: 'frontend.component:PricingView', name: 'PricingView', instances: 1, propsKeys: [], hooksCount: 2 }],
                interactiveSurface: [{ id: 'btn-annual', tag: 'button', role: 'button', label: 'Annual', action: 'click', component: 'PricingView' }],
                registeredStores: {},
                registeredComponents: {},
                contracts: [],
                errorsCount: 0,
                errors: [],
                tracesCount: 1,
                timestamp: Date.now(),
              },
            });
          } else if (ev === 'oumv:react-verify') {
            const failed = payload.action === 'fail';
            handlers['oumv:react-verify-res']?.({
              requestId: payload.requestId,
              status: failed ? 'failed' : 'passed',
              target: payload.target,
              action: payload.action,
              ...(failed ? { error: 'the step threw' } : { diff: { text: { before: 'Monthly', after: 'Annual' } } }),
              surfaceDiff: failed ? [] : [{ op: 'text', target: 'btn-annual', before: 'Monthly', after: 'Annual' }],
              durationMs: 4.2,
              latency: { actionMs: 1.1, totalMs: 4.2 },
            });
          }
        },
      },
    };

    const controller = createReactOumvController({ rootDir: tmpDir, server: fakeServer });
    handlers['oumv:react-snapshot']?.({
      framework: 'react',
      tabId: 'tab-42',
      route: '/pricing',
      title: 'Pricing',
      elementCount: 42,
      mountedComponents: [{ id: 'frontend.component:PricingView', name: 'PricingView', instances: 1, propsKeys: [], hooksCount: 2 }],
      interactiveSurface: [{ id: 'btn-annual', tag: 'button', role: 'button', label: 'Annual', action: 'click', component: 'PricingView' }],
      registeredStores: {},
      registeredComponents: {},
      contracts: [],
      errorsCount: 0,
      errors: [],
      tracesCount: 0,
      timestamp: Date.now(),
    });
    handlers['oumv:react-trace']?.({ type: 'fetch', method: 'GET', url: '/api/stats', status: 200, durationMs: 12 });

    const l1 = await rpcCall(controller, { id: 1, method: 'oumv/observe', params: { level: 'L1', format: 'json' } });
    expect(l1.body.result.data.browserConnected).toBe(true);
    expect(l1.body.result.data.route).toBe('/pricing');
    expect(l1.body.result.data.elements[0].id).toBe('btn-annual');

    const l1Yaml = await rpcCall(controller, { id: 11, method: 'oumv/observe', params: { level: 'L1' } });
    expect(l1Yaml.body.result.format).toBe('yaml');
    expect(l1Yaml.body.result.payload).toBeUndefined();
    expect(JSON.stringify(l1Yaml.body.result.data)).toContain('btn-annual');
    expect(JSON.stringify(l1Yaml.body.result).length).toBeLessThan(2000);

    const l4 = await rpcCall(controller, { id: 2, method: 'oumv/observe', params: { level: 'L4' } });
    expect(l4.body.result.data.traces).toHaveLength(1);
    expect(l4.body.result.data.traces[0].url).toBe('/api/stats');

    const verify = await rpcCall(controller, {
      id: 3,
      method: 'oumv/verify',
      params: { target: 'btn-annual', action: 'click' },
    });
    expect(verify.body.result.status).toBe('passed');
    expect(verify.body.result.diff.text.after).toBe('Annual');
    expect(verify.body.result.evidence.provenance).toBe('runtime');

    // §7.4: the command names the tab that answered, so other open tabs stay
    // passive instead of each executing the click themselves.
    const verifyCommand = sent.filter((item) => item.event === 'oumv:react-verify').pop();
    expect(verifyCommand?.payload.tabId).toBe('tab-42');

    // A multi-step scenario with one failed step is not a passing verification.
    const multi = await rpcCall(controller, {
      id: 4,
      method: 'oumv/verify',
      params: {
        target: 'btn-annual',
        steps: [
          { target: 'btn-annual', action: 'click' },
          { target: 'btn-annual', action: 'fail' },
        ],
      },
    });
    expect(multi.body.result.status).toBe('failed');
    expect(multi.body.result.steps[1].status).toBe('failed');
  });

  it('keeps tokensafe-ui mode when @tokensafe-ui/core is in dependencies', () => {
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'native-app', dependencies: { '@tokensafe-ui/core': '^0.1.0' } }),
      'utf-8'
    );
    expect(resolveFrameworkMode(tmpDir, 'auto')).toBe('tokensafe-ui');
    const plugin = tokensafeUi();
    expect(plugin.name).toBe('tokensafe-ui');
  });

  it('slices class methods by bare name and by Class.method', async () => {
    fs.writeFileSync(
      path.join(tmpDir, 'src', 'store.ts'),
      [
        'export class Store {', // 1
        '  toggleTask(id: string) {', // 2
        '    return id;', // 3
        '  }', // 4
        '}', // 5
        '', // 6
        'export function helper() {', // 7
        '  return 1;', // 8
        '}', // 9
      ].join('\n'),
      'utf-8'
    );
    const adapter = createReactOumvController({ rootDir: tmpDir }).asOumvAdapter();

    const bare = await adapter.getSource({ path: 'src/store.ts', symbol: 'toggleTask' });
    expect(bare.startLine).toBe(2);
    expect(bare.endLine).toBe(4);
    expect(bare.source).toContain('return id');

    const qualified = await adapter.getSource({ path: 'src/store.ts', symbol: 'Store.toggleTask' });
    expect(qualified.source).toBe(bare.source);

    const wholeClass = await adapter.getSource({ path: 'src/store.ts', symbol: 'Store' });
    expect(wholeClass.startLine).toBe(1);
    expect(wholeClass.endLine).toBe(5);

    const global = await adapter.getSource({ path: 'src/store.ts', symbol: 'helper' });
    expect(global.source).toContain('return 1');
  });

  describe('wire 1.6.0', () => {
    it('previews an edit without writing bytes', async () => {
      const fakeServer: any = { ws: { on: () => {}, send: () => {} } };
      const controller = createReactOumvController({ rootDir: tmpDir, server: fakeServer });
      const handshake = await rpcCall(controller, { id: 1, method: 'oumv/handshake', params: { protocolVersion: '1.6.0' } });
      const sessionId = handshake.body.result.sessionId;
      expect(handshake.body.result.capabilities.mutate.preview).toBe(true);
      expect(handshake.body.result.capabilities.sessions.cancel).toBe(true);

      const file = path.join(tmpDir, 'PreviewTarget.tsx');
      fs.writeFileSync(file, 'export const value = 41;\n');
      const version = 'sha256:' + createHash('sha256').update(fs.readFileSync(file, 'utf-8')).digest('hex');
      const preview = await rpcCall(controller, {
        id: 2,
        method: 'oumv/previewEdit',
        params: { sessionId, path: 'PreviewTarget.tsx', mode: 'replace', replacement: 'export const value = 42;\n', expectedVersion: version, requestId: 'op-42' },
      });
      const result = preview.body.result;
      expect(result.status).toBe('PREVIEW');
      expect(result.applied).toBe(false);
      expect(result.previews[0].wouldApply).toBe(true);
      expect(result.previews[0].newVersion).not.toBe(version);
      expect(preview.body.requestId).toBe('op-42');
      expect(fs.readFileSync(file, 'utf-8')).toBe('export const value = 41;\n');

      // §3: cancel is best-effort and never an error.
      const cancel = await rpcCall(controller, { id: 3, method: 'oumv/cancel', params: { sessionId, requestId: 'nope' } });
      expect(cancel.body.result.cancelled).toBe(false);
    });
  });

  it('refuses a scoped edit whose mode is absent (revision v1.22)', async () => {
    const controller = createReactOumvController({ rootDir: tmpDir });
    const file = path.join(tmpDir, 'src', 'App.tsx');
    const original = fs.readFileSync(file, 'utf-8');
    const version = 'sha256:' + createHash('sha256').update(original).digest('hex');

    const symbolEdit: any = (await rpcCall(controller, {
      id: 'sym',
      method: 'oumv/applyEdit',
      params: { path: 'src/App.tsx', symbol: 'App', replacement: 'export default function App() { return null; }', expectedVersion: version },
    })).body;
    expect(symbolEdit.error?.code).toBe(-32602);
    expect(symbolEdit.error?.data?.reason).toBe('mode_required_with_symbol');

    const hunksEdit: any = (await rpcCall(controller, {
      id: 'hunks',
      method: 'oumv/applyEdit',
      params: { path: 'src/App.tsx', hunks: [{ target: 'App', replacement: 'App2' }], expectedVersion: version },
    })).body;
    expect(hunksEdit.error?.code).toBe(-32602);
    expect(hunksEdit.error?.data?.reason).toBe('mode_required_with_hunks');

    const preview: any = (await rpcCall(controller, {
      id: 'preview',
      method: 'oumv/previewEdit',
      params: { path: 'src/App.tsx', symbol: 'App', replacement: 'x', expectedVersion: version },
    })).body;
    expect(preview.error?.code).toBe(-32602);
    expect(preview.error?.data?.reason).toBe('mode_required_with_symbol');
    expect(fs.readFileSync(file, 'utf-8')).toBe(original);
  });


  it('L0 explains an empty mounted list on a rendered page', async () => {
    // 2026-12-16: the bridge was connected, elements=1102, mountedCount=0;
    // L0 reported that as fact with no hint that the collector missed the root.
    const handlers: Record<string, Function> = {};
    const fakeServer: any = {
      ws: {
        on: (ev: string, fn: Function) => {
          handlers[ev] = fn;
        },
        send: (ev: string, payload: any) => {
          if (ev === 'oumv:react-observe') {
            handlers['oumv:react-observe-res']?.({
              requestId: payload.requestId,
              snapshot: {
                framework: 'react',
                tabId: 'tab-7',
                route: '/',
                title: 'Home',
                elementCount: 1102,
                mountedComponents: [],
                interactiveSurface: [],
                registeredStores: {},
                registeredComponents: {},
                contracts: [],
                errorsCount: 0,
                errors: [],
                tracesCount: 0,
                timestamp: Date.now(),
              },
            });
          }
        },
      },
    };
    const controller = createReactOumvController({ rootDir: tmpDir, server: fakeServer });
    handlers['oumv:react-snapshot']?.({
      framework: 'react',
      tabId: 'tab-7',
      route: '/',
      title: 'Home',
      elementCount: 1102,
      mountedComponents: [],
      interactiveSurface: [],
      registeredStores: {},
      registeredComponents: {},
      contracts: [],
      errorsCount: 0,
      errors: [],
      tracesCount: 0,
      timestamp: Date.now(),
    });
    const l0 = await rpcCall(controller, { id: 'l0', method: 'oumv/observe', params: { level: 'L0', format: 'json' } });
    expect(l0.body.result.data.mountedCount).toBe(0);
    expect(l0.body.result.data.elements).toBe(1102);
    expect(String(l0.body.result.data.note)).toContain('no React fiber');
  });

});
