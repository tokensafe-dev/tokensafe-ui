import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  resolveFrameworkMode,
  tokensafeSolid,
  createSolidOumvController,
  getSolidBridgeClientCode,
  SOLID_BRIDGE_PUBLIC_PATH,
} from '../src/index.js';
import { rpcCall } from './helpers/rpc-call.js';

describe('@tokensafe-ui/vite - Solid OUMV support', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oumv-vite-solid-'));
    fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({
        name: 'sample-solid-app',
        dependencies: { 'solid-js': '^1.9.20' },
        devDependencies: { vite: '^6.0.0' },
      }),
      'utf-8'
    );
    fs.writeFileSync(
      path.join(tmpDir, 'src', 'Counter.jsx'),
      `export function Counter() {
  return <button data-agent-id="btn-inc">Inc</button>;
}
`,
      'utf-8'
    );
    fs.writeFileSync(
      path.join(tmpDir, 'src', 'App.jsx'),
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

  it('auto-detects Solid and leaves its JSX to the Solid compiler', () => {
    expect(resolveFrameworkMode(tmpDir, 'auto')).toBe('solid');

    const plugin = tokensafeSolid();
    (plugin as any).configResolved({ command: 'serve', root: tmpDir });
    const transformed = (plugin as any).transform(
      'export function App() { return <div />; }',
      path.join(tmpDir, 'src', 'App.jsx')
    );
    expect(transformed).toBeNull();

    // The owner hook has to run before the app entry.
    const htmlResult = (plugin as any).transformIndexHtml('<html><body></body></html>');
    expect(htmlResult.tags[0].attrs.src).toBe(SOLID_BRIDGE_PUBLIC_PATH);
    expect(htmlResult.tags[0].injectTo).toBe('head-prepend');
  });

  it('serves the same JSON-RPC surface with the Solid runtime identity', async () => {
    const controller = createSolidOumvController({ rootDir: tmpDir });
    const hs = await rpcCall(controller, { id: 1, method: 'oumv/handshake' });

    expect(hs.body.result.protocolVersion).toBe('1.11.0');
    expect(hs.body.result.runtimeInfo).toMatchObject({ name: 'solid', framework: 'Solid + Vite' });
    expect(hs.body.result.runtimeInfo.version).toBe('^1.9.20');
    expect(hs.body.result.capabilities.observe.levels).toEqual(['L0', 'L1', 'L2', 'L3', 'L4']);
    expect(hs.body.result.capabilities.mutate).toEqual({
      occ: true,
      syntaxGuard: true,
      ephemeralDispatch: true,
      preview: true,
      multiFile: true,
    });
    expect(hs.body.result.capabilities.index).toEqual({ symbols: true });
    expect(hs.body.result.capabilities.sessions).toEqual({
      ttlSeconds: true,
      cancel: true,
      idempotency: true,
      rateLimit: true,
    });
    expect(controller.solidVersion).toBe('^1.9.20');
  });

  it('reports Solid evidence and discovers components statically', async () => {
    const controller = createSolidOumvController({ rootDir: tmpDir });

    const l0 = await rpcCall(controller, { id: 2, method: 'oumv/observe', params: { level: 'L0' } });
    expect(l0.body.result.data.framework).toBe('solid');
    expect(l0.body.result.data.evidence.sourceAdapter).toBe('tokensafe-ui-solid-vite');
    expect(l0.body.result.data.staticComponentsCount).toBeGreaterThanOrEqual(2);

    const l1 = await rpcCall(controller, {
      id: 3,
      method: 'oumv/observe',
      params: { level: 'L1', format: 'json' },
    });
    expect(l1.body.result.data.framework).toBe('solid');
    expect(l1.body.result.data.components.some((c: any) => c.name === 'Counter')).toBe(true);
  });

  it('builds the Solid bridge on the shared core with a stripped solid-refresh name', () => {
    const code = getSolidBridgeClientCode();
    expect(code).toContain('__OUMV_SOLID_BRIDGE_INSTALLED__');
    expect(code).toContain('__OUMV_SOLID__');
    expect(code).toContain('import.meta.hot');
    expect(code).toContain('oumv:solid');
    expect(code).toContain('DEV.hooks.afterCreateOwner');
    expect(code).toContain('solid-refresh');
    expect(code).not.toContain('EventSource');
    // The bridge is the only place that imports the Solid runtime.
    expect(code.startsWith('import { DEV } from "')).toBe(true);
    for (const marker of [
      'collectInteractiveSurface',
      'surfaceDiff',
      'scheduleSnapshot',
      'registerContract',
      'pushTrace',
      'requestAnimationFrame',
    ]) {
      expect(code).toContain(marker);
    }
  });
});
