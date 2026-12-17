import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { createReactOumvController } from '../src/index.js';
import { rpcCall } from './helpers/rpc-call.js';

const sha = (text: string) => 'sha256:' + createHash('sha256').update(text).digest('hex');

const SOURCE = [
  'export const alpha = 1;', // 1
  'export const beta = 2;', // 2
  'export function sum() {', // 3
  '  return alpha + beta;', // 4
  '}', // 5
  'export const gamma = 3;', // 6
].join('\n');

interface FakeBridge {
  handlers: Record<string, Function>;
  server: any;
}

function fakeBridge(options: { verify?: 'passed' | 'failed' | 'silent' } = {}): FakeBridge {
  const handlers: Record<string, Function> = {};
  const server = {
    ws: {
      on: (event: string, handler: Function) => {
        handlers[event] = handler;
      },
      send: (event: string, payload: any) => {
        if (event !== 'oumv:react-verify') return;
        if (options.verify === 'silent') return;
        handlers['oumv:react-verify-res']?.({
          requestId: payload.requestId,
          status: options.verify ?? 'passed',
          target: payload.target,
          action: payload.action,
          diff: { text: { before: 'Monthly', after: 'Annual' } },
          surfaceDiff: [{ op: 'text', target: payload.target, before: 'Monthly', after: 'Annual' }],
          durationMs: 3.5,
          latency: { actionMs: 1.1, totalMs: 3.5 },
          ...(options.verify === 'failed' ? { error: 'click target missing' } : {}),
        });
      },
    },
  };
  return { handlers, server };
}

function announceBrowser(bridge: FakeBridge, route = '/pricing') {
  bridge.handlers['oumv:react-snapshot']?.({
    framework: 'react',
    route,
    title: 'Pricing',
    elementCount: 8,
    mountedComponents: [],
    interactiveSurface: [{ id: 'btn-annual', tag: 'button', role: 'button', label: 'Annual', action: 'click' }],
    registeredStores: {},
    registeredComponents: {},
    contracts: [],
    errorsCount: 0,
    errors: [],
    tracesCount: 0,
    timestamp: Date.now(),
  });
}

describe('@tokensafe-ui/vite - OUMV wire 1.7.0', () => {
  let tmpDir: string;
  let file: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oumv-wire-17-'));
    fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'wire-17-app', dependencies: { react: '^19.0.0' } }),
      'utf-8'
    );
    file = path.join(tmpDir, 'src', 'data.ts');
    fs.writeFileSync(file, SOURCE, 'utf-8');
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('serves protocolVersion 1.11.0 and accepts every 1.x minor up to 11', async () => {
    const controller = createReactOumvController({ rootDir: tmpDir });
    const served = await rpcCall(controller, { id: 1, method: 'oumv/handshake' });
    expect(served.body.result.protocolVersion).toBe('1.11.0');

    for (const version of ['1.0.0', '1.6.0', '1.7.0']) {
      const accepted = await rpcCall(controller, {
        id: 2,
        method: 'oumv/handshake',
        params: { protocolVersion: version },
      });
      expect(accepted.body.error).toBeUndefined();
      expect(accepted.body.result.protocolVersion).toBe('1.11.0');
    }

    const rejected = await rpcCall(controller, {
      id: 3,
      method: 'oumv/handshake',
      params: { protocolVersion: '1.12.0' },
    });
    expect(rejected.body.error.code).toBe(-32006);
  });

  it('does not advertise mutate.inlineVerify without an in-process verify dispatcher', async () => {
    // The headless stdio controller has no DevServer bridge: verify would always
    // be -32008, so the capability must stay absent instead of promising a verdict.
    const controller = createReactOumvController({ rootDir: tmpDir });
    const hs = await rpcCall(controller, { id: 1, method: 'oumv/handshake' });
    expect(hs.body.result.capabilities.mutate.occ).toBe(true);
    expect(hs.body.result.capabilities.mutate.inlineVerify).toBeUndefined();

    const applied = await rpcCall(controller, {
      id: 2,
      method: 'oumv/applyEdit',
      params: {
        path: 'src/data.ts',
        mode: 'replace',
        replacement: 'export const alpha = 9;\n',
        expectedVersion: sha(SOURCE),
        verify: { target: 'btn-annual', action: 'click' },
      },
    });
    const result = applied.body.result;
    expect(result.status).toBe('APPLIED');
    expect(result.verify).toBeUndefined();
    expect(result.verifyError.code).toBe(-32601);
    expect(result.verifyError.data.reason).toBe('inline_verify_unavailable');
    // The edit is kept: verify never rolls it back.
    expect(fs.readFileSync(file, 'utf-8')).toBe('export const alpha = 9;\n');
  });

  it('keeps mutate.inlineVerify unadvertised even with a bridge, and still honours the parameter', async () => {
    // The browser certificate runs the capability phase without a page bound to the
    // bridge, where the same request answers verifyError instead of a verdict — so
    // the handshake must not promise it. The parameter itself works once a page
    // is attached.
    const bridge = fakeBridge({ verify: 'passed' });
    const controller = createReactOumvController({ rootDir: tmpDir, server: bridge.server });
    const hs = await rpcCall(controller, { id: 1, method: 'oumv/handshake' });
    expect(hs.body.result.capabilities.mutate.inlineVerify).toBeUndefined();
    announceBrowser(bridge);

    const applied = await rpcCall(controller, {
      id: 2,
      method: 'oumv/applyEdit',
      params: {
        path: 'src/data.ts',
        mode: 'replace',
        replacement: 'export const alpha = 9;\n',
        expectedVersion: sha(SOURCE),
        verify: { target: 'btn-annual', action: 'click' },
      },
    });
    const result = applied.body.result;
    expect(result.status).toBe('APPLIED');
    expect(result.verifyError).toBeUndefined();
    expect(result.verify.status).toBe('passed');
    expect(result.verify.target).toBe('btn-annual');
    expect(result.verify.diff.text.after).toBe('Annual');
    expect(fs.readFileSync(file, 'utf-8')).toBe('export const alpha = 9;\n');
  });

  it('reports a failed inline verify beside a kept patch edit (verifyError, no rollback)', async () => {
    const bridge = fakeBridge({ verify: 'failed' });
    const controller = createReactOumvController({ rootDir: tmpDir, server: bridge.server });
    announceBrowser(bridge);

    const applied = await rpcCall(controller, {
      id: 1,
      method: 'oumv/applyEdit',
      params: {
        path: 'src/data.ts',
        mode: 'patch',
        expectedVersion: sha(SOURCE),
        hunks: [{ target: 'export const beta = 2;', replacement: 'export const beta = 22;' }],
        verify: { target: 'btn-annual', action: 'click' },
      },
    });
    const result = applied.body.result;
    expect(result.status).toBe('APPLIED');
    expect(result.hunksApplied).toBe(1);
    expect(result.verify).toBeUndefined();
    expect(result.verifyError.code).toBe(-32005);
    expect(fs.readFileSync(file, 'utf-8')).toContain('export const beta = 22;');
  });

  it('reports an unreachable browser as verifyError while the edit stays applied', async () => {
    const bridge = fakeBridge();
    const controller = createReactOumvController({ rootDir: tmpDir, server: bridge.server });
    // No snapshot: the controller cannot reach a tab.
    const applied = await rpcCall(controller, {
      id: 1,
      method: 'oumv/applyEdit',
      params: {
        path: 'src/data.ts',
        mode: 'patch',
        expectedVersion: sha(SOURCE),
        hunks: [{ target: 'export const gamma = 3;', replacement: 'export const gamma = 33;' }],
        verify: { target: 'btn-annual', action: 'click' },
      },
    });
    const result = applied.body.result;
    expect(result.status).toBe('APPLIED');
    expect(result.verifyError.code).toBe(-32008);
    expect(fs.readFileSync(file, 'utf-8')).toContain('export const gamma = 33;');
  });

  it('refuses verify on a batch envelope before any write (-32011 verify_not_batchable)', async () => {
    const other = path.join(tmpDir, 'src', 'other.ts');
    const otherSource = 'export const delta = 4;\n';
    fs.writeFileSync(other, otherSource, 'utf-8');
    const controller = createReactOumvController({ rootDir: tmpDir });

    const refused = await rpcCall(controller, {
      id: 1,
      method: 'oumv/applyEdit',
      params: {
        edits: [
          { path: 'src/data.ts', mode: 'replace', expectedVersion: sha(SOURCE), replacement: 'export const alpha = 9;\n' },
          { path: 'src/other.ts', mode: 'replace', expectedVersion: sha(otherSource), replacement: 'export const delta = 5;\n' },
        ],
        verify: { target: 'btn-annual', action: 'click' },
      },
    });

    const error = refused.body.error;
    expect(error.code).toBe(-32011);
    expect(error.message).toBe(
      'VALIDATION_FAILED: verify is not supported on an applyEdit batch; send a single edit or call verify separately'
    );
    expect(error.data).toEqual({ reason: 'verify_not_batchable' });
    // Neither file was touched: the refusal precedes the write phase.
    expect(fs.readFileSync(file, 'utf-8')).toBe(SOURCE);
    expect(fs.readFileSync(other, 'utf-8')).toBe(otherSource);
  });

  it('returns -32009 with nearest lines and a suggested window for an absent target', async () => {
    const controller = createReactOumvController({ rootDir: tmpDir });
    const missed = await rpcCall(controller, {
      id: 1,
      method: 'oumv/applyEdit',
      params: {
        path: 'src/data.ts',
        mode: 'patch',
        expectedVersion: sha(SOURCE),
        hunks: [
          {
            target: 'export const delta = 4;\nreturn gamma + delta;',
            replacement: 'export const delta = 5;',
          },
        ],
      },
    });
    const error = missed.body.error;
    expect(error.code).toBe(-32009);
    expect(error.data.reason).toBe('target_not_found');
    expect(error.data.hunk).toBe(0);
    expect(Array.isArray(error.data.nearest)).toBe(true);
    expect(error.data.nearest.length).toBeGreaterThan(0);
    expect(error.data.nearest.length).toBeLessThanOrEqual(5);
    expect(error.data.nearest[0]).toHaveProperty('line');
    expect(error.data.nearest[0]).toHaveProperty('text');
    expect(error.data.suggestedWindow.startLine).toBeGreaterThanOrEqual(1);
    expect(error.data.suggestedWindow.endLine).toBeGreaterThanOrEqual(error.data.suggestedWindow.startLine);
    // No bytes written on a miss.
    expect(fs.readFileSync(file, 'utf-8')).toBe(SOURCE);
  });

  it('relocates a unique target outside the window and reports the move', async () => {
    const controller = createReactOumvController({ rootDir: tmpDir });
    const applied = await rpcCall(controller, {
      id: 1,
      method: 'oumv/applyEdit',
      params: {
        path: 'src/data.ts',
        mode: 'patch',
        expectedVersion: sha(SOURCE),
        hunks: [
          {
            target: 'export const gamma = 3;',
            replacement: 'export const gamma = 33;',
            startLine: 1,
            endLine: 2,
          },
        ],
      },
    });
    expect(applied.body.error).toBeUndefined();
    expect(applied.body.result.status).toBe('APPLIED');
    expect(applied.body.result.relocated).toEqual([
      { hunk: 0, declaredStart: 1, declaredEnd: 2, actualLine: 6 },
    ]);
    expect(fs.readFileSync(file, 'utf-8')).toContain('export const gamma = 33;');
  });

  it('keeps -32009 with occurrences when the target outside the window is not unique', async () => {
    fs.writeFileSync(file, `${SOURCE}\nexport const gamma = 3;`, 'utf-8');
    const doubled = `${SOURCE}\nexport const gamma = 3;`;
    const controller = createReactOumvController({ rootDir: tmpDir });
    const missed = await rpcCall(controller, {
      id: 1,
      method: 'oumv/applyEdit',
      params: {
        path: 'src/data.ts',
        mode: 'patch',
        expectedVersion: sha(doubled),
        hunks: [
          {
            target: 'export const gamma = 3;',
            replacement: 'export const gamma = 33;',
            startLine: 1,
            endLine: 2,
          },
        ],
      },
    });
    const error = missed.body.error;
    expect(error.code).toBe(-32009);
    expect(error.data.occurrences).toEqual([
      { line: 6, text: 'export const gamma = 3;' },
      { line: 7, text: 'export const gamma = 3;' },
    ]);
    expect(error.data.suggestedWindow).toEqual({ startLine: 3, endLine: 7 });
    expect(fs.readFileSync(file, 'utf-8')).toBe(doubled);
  });

  it('scopes a hunk to startLine/endLine and clamps an oversized endLine', async () => {
    const controller = createReactOumvController({ rootDir: tmpDir });
    const applied = await rpcCall(controller, {
      id: 1,
      method: 'oumv/applyEdit',
      params: {
        path: 'src/data.ts',
        mode: 'patch',
        expectedVersion: sha(SOURCE),
        hunks: [
          { target: 'export const beta = 2;', replacement: 'export const beta = 22;', startLine: 2, endLine: 999 },
        ],
      },
    });
    expect(applied.body.result.status).toBe('APPLIED');
    expect(applied.body.result.hunksApplied).toBe(1);
    expect(fs.readFileSync(file, 'utf-8')).toContain('export const beta = 22;');

    const inverted = await rpcCall(createReactOumvController({ rootDir: tmpDir }), {
      id: 2,
      method: 'oumv/applyEdit',
      params: {
        path: 'src/data.ts',
        mode: 'patch',
        expectedVersion: sha(fs.readFileSync(file, 'utf-8')),
        hunks: [{ target: 'export const gamma = 3;', replacement: 'x', startLine: 5, endLine: 2 }],
      },
    });
    expect(inverted.body.error.code).toBe(-32011);
    expect(inverted.body.error.data.reason).toBe('inverted_line_range');
  });

  it('reports every ambiguous occurrence with a scoped retry (-32011)', async () => {
    fs.writeFileSync(file, 'const a = 1;\nconst a = 1;\n', 'utf-8');
    const text = fs.readFileSync(file, 'utf-8');
    const controller = createReactOumvController({ rootDir: tmpDir });
    const ambiguous = await rpcCall(controller, {
      id: 1,
      method: 'oumv/applyEdit',
      params: {
        path: 'src/data.ts',
        mode: 'patch',
        expectedVersion: sha(text),
        hunks: [{ target: 'const a = 1;', replacement: 'const a = 2;' }],
      },
    });
    const error = ambiguous.body.error;
    expect(error.code).toBe(-32011);
    expect(error.data.reason).toBe('target_not_unique');
    expect(error.data.lines).toEqual([1, 2]);
    expect(error.data.occurrences).toEqual([
      { line: 1, text: 'const a = 1;' },
      { line: 2, text: 'const a = 1;' },
    ]);
    expect(error.data.suggestedHunks).toHaveLength(2);
  });

  it('a read-only deployment still omits mutate (and inlineVerify) entirely', async () => {
    const controller = createReactOumvController({ rootDir: tmpDir, readOnly: true });
    const hs = await rpcCall(controller, { id: 1, method: 'oumv/handshake' });
    expect(hs.body.result.protocolVersion).toBe('1.11.0');
    expect(hs.body.result.capabilities.readOnly).toBe(true);
    expect(hs.body.result.capabilities.mutate).toBeUndefined();
    expect(hs.body.result.capabilities.verify).toBeUndefined();

    const edit = await rpcCall(controller, {
      id: 2,
      method: 'oumv/applyEdit',
      params: { path: 'src/data.ts', mode: 'replace', replacement: 'x', expectedVersion: sha(SOURCE) },
    });
    expect(edit.body.error.code).toBe(-32601);
  });
});
