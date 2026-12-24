import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  createReactOumvController,
  scanVueDiscovery,
  scanAngularProject,
  REACT_RUNTIME_PROFILE,
} from '../src/index.js';
import { rpcCall } from './helpers/rpc-call.js';

function createWatcherServer() {
  const watcherHandlers = new Map<string, Array<(...args: any[]) => void>>();
  const wsHandlers: Record<string, Function> = {};
  const server: any = {
    watcher: {
      on: (event: string, fn: (...args: any[]) => void) => {
        const list = watcherHandlers.get(event) || [];
        list.push(fn);
        watcherHandlers.set(event, list);
      },
    },
    ws: {
      on: (event: string, fn: Function) => {
        wsHandlers[event] = fn;
      },
      send: () => {},
    },
  };
  const emitWatch = (event: 'all' | 'change' | 'add' | 'unlink', filePath = '') => {
    for (const fn of watcherHandlers.get(event) || []) fn(filePath);
  };
  return { server, wsHandlers, emitWatch };
}

function makeMinifiedBundle(): string {
  // > 4096 bytes on a single line with PascalCase symbols like public/buffer.js
  const symbols = ['W', 'X', 'E', 'L', 'Y', 'P', 'F', 'Br', 'A'];
  const defs = symbols.map((s) => `export function ${s}(a){return a+1;}`).join('');
  const pad = '/*'.padEnd(4200, 'x') + '*/';
  return defs + pad;
}

describe('@tokensafe-ui/vite — observe L1, static scan & caching fixes', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oumv-observe-fixes-'));
    fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'observe-fixes-app', dependencies: { react: '^18.3.1' } }),
      'utf-8'
    );
    fs.writeFileSync(
      path.join(tmpDir, 'src', 'Counter.tsx'),
      `export function Counter() {\n  return <button data-agent-id="btn-inc">Inc</button>;\n}\n`,
      'utf-8'
    );
    fs.writeFileSync(
      path.join(tmpDir, 'src', 'CounterPanel.tsx'),
      `export function CounterPanel() {\n  return <div>Panel</div>;\n}\n`,
      'utf-8'
    );
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('excludes public/, noisy dirs, *.min.js, and minified bundles from static scanning', async () => {
    const minified = makeMinifiedBundle();

    // public/buffer.js (the exact real-world regression)
    fs.mkdirSync(path.join(tmpDir, 'public'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'public', 'buffer.js'), minified, 'utf-8');
    fs.writeFileSync(
      path.join(tmpDir, 'public', 'PublicWidget.tsx'),
      `export function PublicWidget() { return <div />; }\n`,
      'utf-8'
    );

    // Other excluded dirs
    for (const dir of ['.claude', '.worktrees', '.bun-cache', 'backups', 'graphify-out', 'coverage']) {
      fs.mkdirSync(path.join(tmpDir, dir), { recursive: true });
      fs.writeFileSync(
        path.join(tmpDir, dir, 'Ignored.tsx'),
        `export function Ignored_${dir.replace(/\W/g, '')}() { return <div />; }\n`,
        'utf-8'
      );
    }

    // Minified files inside src/
    fs.writeFileSync(
      path.join(tmpDir, 'src', 'vendor.min.js'),
      `export function MinVendor() { return 1; }\n`,
      'utf-8'
    );
    fs.writeFileSync(path.join(tmpDir, 'src', 'bundle.js'), minified, 'utf-8');

    const controller = createReactOumvController({ rootDir: tmpDir });
    const l1 = await rpcCall(controller, {
      id: 1,
      method: 'oumv/observe',
      params: { level: 'L1', format: 'json', limit: 100 },
    });

    const names = l1.body.result.data.items.map((i: any) => i.name);
    expect(names).toContain('Counter');
    expect(names).toContain('CounterPanel');
    for (const bad of ['W', 'X', 'E', 'L', 'Y', 'P', 'F', 'Br', 'A', 'PublicWidget', 'MinVendor']) {
      expect(names).not.toContain(bad);
    }
    expect(names.some((n: string) => n.startsWith('Ignored_'))).toBe(false);

    // Also verify Vue and Angular scanners share the same exclusions
    const vueIdx = scanVueDiscovery(tmpDir);
    const vueNames = vueIdx.components.map((c) => c.name);
    for (const bad of ['W', 'PublicWidget', 'MinVendor']) {
      expect(vueNames).not.toContain(bad);
    }

    fs.writeFileSync(
      path.join(tmpDir, 'public', 'ng-pub.component.ts'),
      `import { Component } from '@angular/core';\n@Component({ selector: 'x', template: '' })\nexport class NgPubComponent {}\n`,
      'utf-8'
    );
    fs.writeFileSync(
      path.join(tmpDir, 'src', 'ng-min.min.ts'),
      `export class MinNg {}\n`,
      'utf-8'
    );
    const ngIdx = scanAngularProject(tmpDir);
    expect(ngIdx.components.map((c) => c.name)).not.toContain('NgPubComponent');
  });

  it('honors params.path in oumv/observe L1 (relative, ./-prefixed, absolute, and with target)', async () => {
    const controller = createReactOumvController({ rootDir: tmpDir });

    const relRes = await rpcCall(controller, {
      id: 1,
      method: 'oumv/observe',
      params: { level: 'L1', format: 'json', path: 'src/Counter.tsx' },
    });
    expect(relRes.body.result.data.items.map((i: any) => i.name)).toEqual(['Counter']);
    expect(relRes.body.result.data.total).toBe(1);

    const dotRelRes = await rpcCall(controller, {
      id: 2,
      method: 'oumv/observe',
      params: { level: 'L1', format: 'json', path: './src/Counter.tsx' },
    });
    expect(dotRelRes.body.result.data.items.map((i: any) => i.name)).toEqual(['Counter']);

    const absRes = await rpcCall(controller, {
      id: 3,
      method: 'oumv/observe',
      params: { level: 'L1', format: 'json', path: path.join(tmpDir, 'src', 'Counter.tsx') },
    });
    expect(absRes.body.result.data.items.map((i: any) => i.name)).toEqual(['Counter']);

    // Path + target intersection
    const mismatchRes = await rpcCall(controller, {
      id: 4,
      method: 'oumv/observe',
      params: { level: 'L1', format: 'json', path: 'src/Counter.tsx', target: 'CounterPanel' },
    });
    expect(mismatchRes.body.result.data.items).toEqual([]);
    expect(mismatchRes.body.result.data.total).toBe(0);

    // Fallback substring match when only target is set
    const targetOnly = await rpcCall(controller, {
      id: 5,
      method: 'oumv/observe',
      params: { level: 'L1', format: 'json', target: 'Counter' },
    });
    expect(targetOnly.body.result.data.items.map((i: any) => i.name)).toEqual(
      expect.arrayContaining(['Counter', 'CounterPanel'])
    );
    expect(targetOnly.body.result.data.total).toBe(2);
  });

  it('reports full matching count in L1 total even when paged by limit or exceeding default staticLimit', async () => {
    for (let i = 1; i <= 20; i++) {
      fs.writeFileSync(
        path.join(tmpDir, 'src', `Widget${i}.tsx`),
        `export function Widget${i}() { return <div />; }\n`,
        'utf-8'
      );
    }

    const controller = createReactOumvController({ rootDir: tmpDir });

    // Offline default (staticLimit=15, no explicit limit)
    const defaultL1 = await rpcCall(controller, {
      id: 1,
      method: 'oumv/observe',
      params: { level: 'L1', format: 'json' },
    });
    expect(defaultL1.body.result.data.total).toBe(22);

    // Offline paged with limit=5
    const pagedL1 = await rpcCall(controller, {
      id: 2,
      method: 'oumv/observe',
      params: { level: 'L1', format: 'json', limit: 5 },
    });
    expect(pagedL1.body.result.data.items).toHaveLength(5);
    expect(pagedL1.body.result.data.hasMore).toBe(true);
    expect(pagedL1.body.result.data.nextCursor).toBe('5');
    expect(pagedL1.body.result.data.total).toBe(22);

    // Online connected tab with 1 mounted (matching Counter), 1 element, 22 static (1 deduped) => 23 total
    const { server, wsHandlers } = createWatcherServer();
    const onlineCtrl = createReactOumvController({ rootDir: tmpDir, server });
    wsHandlers['oumv:react-snapshot']?.({
      framework: 'react',
      route: '/',
      title: 'Test',
      elementCount: 10,
      mountedComponents: [
        { id: 'frontend.component:Counter', name: 'Counter', instances: 1, propsKeys: [], hooksCount: 1 },
      ],
      interactiveSurface: [
        { id: 'btn-inc', tag: 'button', role: 'button', label: 'Inc', action: 'click', component: 'Counter' },
      ],
      registeredStores: {},
      registeredComponents: {},
      contracts: [],
      errorsCount: 0,
      errors: [],
      tracesCount: 0,
      timestamp: Date.now(),
    });
    const onlineL1 = await rpcCall(onlineCtrl, {
      id: 3,
      method: 'oumv/observe',
      params: { level: 'L1', format: 'json', limit: 5 },
    });
    expect(onlineL1.body.result.data.items).toHaveLength(5);
    expect(onlineL1.body.result.data.hasMore).toBe(true);
    expect(onlineL1.body.result.data.total).toBe(23);
  });

  it('omits duplicate data.payload for format=json and computes accurate tokenEstimate', async () => {
    const controller = createReactOumvController({ rootDir: tmpDir });

    for (const params of [
      { level: 'L0', format: 'json' },
      { level: 'L1', format: 'json' },
      { level: 'L2', format: 'json', target: 'Counter' },
      { level: 'L3', format: 'json', target: 'src/Counter.tsx' },
      { level: 'L4', format: 'json' },
    ]) {
      const res = await rpcCall(controller, { id: 1, method: 'oumv/observe', params });
      const result = res.body.result;
      expect(result.payload).toBeUndefined();
      expect(result.data.payload).toBeUndefined();
      expect(result.tokenEstimate).toBe(Math.ceil(JSON.stringify(result.data).length / 4));
      if (params.level === 'L0' || params.level === 'L2' || params.level === 'L3' || params.level === 'L4') {
        expect(result.data.evidence).toBeDefined();
        expect(result.data.evidence.sourceAdapter).toBeTruthy();
      }
    }

    const yamlRes = await rpcCall(controller, {
      id: 2,
      method: 'oumv/observe',
      params: { level: 'L1', format: 'yaml' },
    });
    expect(typeof yamlRes.body.result.data.payload).toBe('string');
    expect(yamlRes.body.result.tokenEstimate).toBe(
      Math.ceil(JSON.stringify(yamlRes.body.result.data).length / 4)
    );
  });

  it('caches scanStatic within TTL, invalidates on watcher change/add/unlink, and leaves custom staticIndex uncached', async () => {
    const { server, emitWatch } = createWatcherServer();
    const controller = createReactOumvController({ rootDir: tmpDir, server });

    // Warm cache
    const first = await rpcCall(controller, {
      id: 1,
      method: 'oumv/observe',
      params: { level: 'L1', format: 'json' },
    });
    expect(first.body.result.data.items.map((i: any) => i.name)).not.toContain('AddedLater');

    // Write file without watcher event — cache hit should still return stale list
    fs.writeFileSync(
      path.join(tmpDir, 'src', 'AddedLater.tsx'),
      `export function AddedLater() { return <div />; }\n`,
      'utf-8'
    );
    const cached = await rpcCall(controller, {
      id: 2,
      method: 'oumv/observe',
      params: { level: 'L1', format: 'json' },
    });
    expect(cached.body.result.data.items.map((i: any) => i.name)).not.toContain('AddedLater');

    // Emit watcher 'add' — cache must invalidate immediately
    emitWatch('add', path.join(tmpDir, 'src', 'AddedLater.tsx'));
    const afterAdd = await rpcCall(controller, {
      id: 3,
      method: 'oumv/observe',
      params: { level: 'L1', format: 'json' },
    });
    expect(afterAdd.body.result.data.items.map((i: any) => i.name)).toContain('AddedLater');

    // Remove file and emit watcher 'unlink'
    fs.unlinkSync(path.join(tmpDir, 'src', 'AddedLater.tsx'));
    emitWatch('unlink', path.join(tmpDir, 'src', 'AddedLater.tsx'));
    const afterUnlink = await rpcCall(controller, {
      id: 4,
      method: 'oumv/observe',
      params: { level: 'L1', format: 'json' },
    });
    expect(afterUnlink.body.result.data.items.map((i: any) => i.name)).not.toContain('AddedLater');

    // Custom profile.staticIndex must stay uncached
    let calls = 0;
    const customCtrl = createReactOumvController({
      rootDir: tmpDir,
      profile: {
        ...REACT_RUNTIME_PROFILE,
        staticIndex: () => {
          calls++;
          return {
            components: [
              {
                id: `frontend.component:Stub${calls}`,
                name: `Stub${calls}`,
                filePath: `src/Stub${calls}.tsx`,
                lineStart: 1,
                lineEnd: 3,
                actionTriggers: [],
                isDefaultExport: false,
              },
            ],
            routes: [],
            totalScannedFiles: 1,
          };
        },
      },
    });
    const stub1 = await rpcCall(customCtrl, {
      id: 5,
      method: 'oumv/observe',
      params: { level: 'L1', format: 'json' },
    });
    const stub2 = await rpcCall(customCtrl, {
      id: 6,
      method: 'oumv/observe',
      params: { level: 'L1', format: 'json' },
    });
    expect(stub1.body.result.data.items[0].name).toBe('Stub1');
    expect(stub2.body.result.data.items[0].name).toBe('Stub2');
    expect(calls).toBe(2);
  });

  it('extracts TS interface/type declarations and lists availableSymbols on -32009 miss', async () => {
    fs.writeFileSync(
      path.join(tmpDir, 'src', 'types-sample.ts'),
      [
        'export interface TaskItem { id: string; title: string; }',
        'export type TaskFilter = "all" | "done";',
        'export function selectFilteredTasks(items: TaskItem[]) { return items; }',
        'export class TaskStore { toggle(id: string) { return id; } }',
      ].join('\n') + '\n',
      'utf-8'
    );
    const controller = createReactOumvController({ rootDir: tmpDir });

    const okRes = await rpcCall(controller, {
      id: 1,
      method: 'oumv/getSource',
      params: { path: 'src/types-sample.ts', symbol: 'TaskItem' },
    });
    expect(okRes.body.error).toBeUndefined();
    expect(okRes.body.result.source).toContain('export interface TaskItem');

    const typeRes = await rpcCall(controller, {
      id: 2,
      method: 'oumv/getSource',
      params: { path: 'src/types-sample.ts', symbol: 'TaskFilter' },
    });
    expect(typeRes.body.error).toBeUndefined();
    expect(typeRes.body.result.source).toContain('export type TaskFilter');

    const missRes = await rpcCall(controller, {
      id: 3,
      method: 'oumv/getSource',
      params: { path: 'src/types-sample.ts', symbol: 'DoesNotExist' },
    });
    expect(missRes.body.error.code).toBe(-32009);
    expect(missRes.body.error.message).toContain('selectFilteredTasks');
    expect(missRes.body.error.data.availableSymbols).toEqual(
      expect.arrayContaining(['TaskItem', 'TaskFilter', 'selectFilteredTasks', 'TaskStore', 'TaskStore.toggle'])
    );
  });
});
