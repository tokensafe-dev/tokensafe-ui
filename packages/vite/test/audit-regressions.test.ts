// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createReactOumvController } from '../src/index.js';

const sha = (bytes: string | Buffer) => 'sha256:' + createHash('sha256').update(bytes).digest('hex');

let root: string;
let sessionId: string;
let controller: ReturnType<typeof createReactOumvController>;

const write = (rel: string, text: string | Buffer) => {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text);
};
const read = (rel: string) => fs.readFileSync(path.join(root, rel));
const version = (rel: string) => sha(read(rel));
const call = async (method: string, params: Record<string, unknown>): Promise<any> =>
  (await controller.handleRpcPayload({ id: 1, method, params: { sessionId, ...params } })).body;
const open = async (server?: unknown) => {
  controller = createReactOumvController({ rootDir: root, ...(server ? { server: server as any } : {}) });
  const shake: any = await controller.handleRpcPayload({ id: 0, method: 'oumv/handshake', params: {} });
  sessionId = shake.body.result.sessionId;
};

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'oumv-audit-'));
  write('package.json', JSON.stringify({ name: 'audit-app', dependencies: { react: '^19.0.0' } }));
  await open();
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('impact never claims safety it did not establish', () => {
  const COMPONENT = `import React from 'react';\nexport function Widget() {\n  return <b>w</b>;\n}\n`;
  const impact = async (target = 'Widget') => {
    const body = await call('oumv/understand', { query: 'impact', target });
    return body.result.impact;
  };

  const importers: Array<[string, string, Record<string, string>]> = [
    ['a side-effect import', `import './Widget';\n`, {}],
    ['a dynamic import', `const load = () => import('./Widget');\n`, {}],
    ['a dynamic import with a bundler comment', `const load = () => import(/* webpackChunkName: "w" */ './Widget');\n`, {}],
    ['require', `const w = require('./Widget');\n`, {}],
    ['a .js specifier of a .tsx file', `import { Widget } from './Widget.js';\n`, {}],
    ['a re-export', `export * from './Widget';\n`, {}],
    ['a root-absolute specifier', `import { Widget } from '/src/Widget';\n`, {}],
    ['the conventional @/ alias', `import { Widget } from '@/Widget';\n`, {}],
    [
      'a tsconfig path',
      `import { Widget } from '#ui/Widget';\n`,
      { 'tsconfig.json': `{\n  // aliases\n  "compilerOptions": { "paths": { "#ui/*": ["./src/*"], }, },\n}\n` },
    ],
  ];
  for (const [name, source, extra] of importers) {
    it(`finds ${name}`, async () => {
      write('src/Widget.tsx', COMPONENT);
      write('src/user.ts', source);
      for (const [rel, text] of Object.entries(extra)) write(rel, text);
      const result = await impact();
      expect(result.directlyAffected).toContain('src/user.ts');
      expect(result.breakingRisk).toBe('medium');
      expect(result.recommendation).not.toMatch(/safe/i);
    });
  }

  it('finds importers outside src and in single-file components', async () => {
    write('src/Widget.tsx', COMPONENT);
    write('app/page.tsx', `import { Widget } from '../src/Widget';\nexport default function Page() { return <Widget />; }\n`);
    write('src/Host.vue', `<script setup>\nimport { Widget } from './Widget';\n</script>\n<template><Widget /></template>\n`);
    expect((await impact()).directlyAffected.sort()).toEqual(['app/page.tsx', 'src/Host.vue']);
  });

  it('follows importers transitively and keeps them out of safeComponents', async () => {
    write('src/Widget.tsx', COMPONENT);
    write('src/A.tsx', `import { Widget } from './Widget';\nexport function A() { return <Widget />; }\n`);
    write('src/B.tsx', `import { A } from './A';\nexport function B() { return <A />; }\n`);
    write('src/C.tsx', `import { B } from './B';\nexport function C() { return <B />; }\n`);
    write('src/Other.tsx', `export function Other() { return <i />; }\n`);
    const result = await impact();
    expect(result.directlyAffected).toEqual(['src/A.tsx']);
    expect(result.indirectlyAffected).toEqual(['src/B.tsx', 'src/C.tsx']);
    expect(result.safeComponents).toEqual(['Other']);
  });

  for (const [name, source] of [
    ['an unresolved alias', `import { Widget } from '~ui/Widget';\n`],
    ['a computed import', `export const load = (n: string) => import('./' + n);\n`],
    ['a template import', 'export const load = (n: string) => import(`./${n}.tsx`);\n'],
    ['import.meta.glob', `export const all = import.meta.glob('./*.tsx');\n`],
  ]) {
    it(`answers unknown when the project has ${name}`, async () => {
      write('src/Widget.tsx', COMPONENT);
      write('src/user.ts', source);
      const result = await impact();
      expect(result.breakingRisk).toBe('unknown');
      expect(result.recommendation).not.toMatch(/safe/i);
      expect(result.recommendation).toContain('src/user.ts');
      expect(result.safeComponents).toEqual([]);
      expect(result.analysis.complete).toBe(false);
    });
  }

  it('answers unknown for a target that does not exist', async () => {
    write('src/Widget.tsx', COMPONENT);
    const result = await impact('Wdiget');
    expect(result.observed).toBe(false);
    expect(result.breakingRisk).toBe('unknown');
    expect(result.recommendation).not.toMatch(/safe/i);
    expect(result.safeComponents).toEqual([]);
  });

  it('still says safe for a file that a complete scan shows is unused', async () => {
    write('src/Widget.tsx', COMPONENT);
    write('src/Other.tsx', `import React from 'react';\nimport fs from 'node:fs';\nexport function Other() { return <i />; }\n`);
    const result = await impact();
    expect(result.recommendation).toMatch(/^Safe/);
    expect(result.breakingRisk).toBe('low');
    expect(result.analysis.complete).toBe(true);
  });
});

describe('preview answers what applyEdit answers', () => {
  const SOURCE = `export const a = 1;\nexport function pick() {\n  return a;\n}\n`;
  const cases: Array<[string, string | Buffer, Record<string, unknown>]> = [
    ['hunks', SOURCE, { mode: 'patch', hunks: [{ target: 'a = 1', replacement: "a = '$&'" }] }],
    ['a symbol', SOURCE, { mode: 'symbol', symbol: 'pick', replacement: 'export function pick() {\n  return a + 1;\n}' }],
    ['a whole file', SOURCE, { mode: 'replace', replacement: 'export const a = 2;\n' }],
    ['a file with a BOM', `\uFEFF${SOURCE}`, { mode: 'replace', replacement: 'export const a = 2;\n' }],
  ];
  for (const [name, source, edit] of cases) {
    it(`reports the version applyEdit writes for ${name}`, async () => {
      write('src/a.ts', source);
      const params = { path: 'src/a.ts', expectedVersion: version('src/a.ts'), ...edit };
      const preview = (await call('oumv/previewEdit', params)).result.previews[0];
      expect(read('src/a.ts').toString()).toBe(source);
      const applied = (await call('oumv/applyEdit', params)).result;
      expect(applied.status).toBe('APPLIED');
      expect(preview.newVersion).toBe(version('src/a.ts'));
      expect(preview.unchanged).toBe(false);
    });
  }

  const refused: Array<[string, Record<string, unknown>]> = [
    ['a hunk that does not match', { mode: 'patch', hunks: [{ target: 'missing()', replacement: 'x' }] }],
    ['an ambiguous hunk', { mode: 'patch', hunks: [{ target: 'export', replacement: 'x' }] }],
    ['a patch that breaks the syntax', { mode: 'patch', hunks: [{ target: 'a = 1', replacement: 'a = (' }] }],
    ['a patch without hunks', { mode: 'patch' }],
    ['an unknown symbol', { mode: 'symbol', symbol: 'nope', replacement: 'export const z = 1;' }],
    ['a symbol edit without a symbol', { mode: 'symbol', replacement: 'export const z = 1;' }],
    ['a replace without a replacement', { mode: 'replace' }],
    ['a rename without a target', { mode: 'rename' }],
    ['a rename onto an existing file', { mode: 'rename', renameTo: 'src/b.ts' }],
    ['a delete with a replacement', { mode: 'delete', replacement: 'x' }],
  ];
  for (const [name, edit] of refused) {
    it(`refuses ${name} with the same error`, async () => {
      write('src/a.ts', SOURCE);
      write('src/b.ts', 'export {};\n');
      const params = { path: 'src/a.ts', expectedVersion: version('src/a.ts'), ...edit };
      const preview = await call('oumv/previewEdit', params);
      const applied = await call('oumv/applyEdit', params);
      expect(applied.error).toBeDefined();
      expect(preview.error?.code).toBe(applied.error.code);
      expect(preview.error?.data?.reason).toBe(applied.error.data?.reason);
      expect(read('src/a.ts').toString()).toBe(SOURCE);
    });
  }

  it('reports no new version for delete and rename', async () => {
    write('src/a.ts', SOURCE);
    for (const edit of [{ mode: 'delete' }, { mode: 'rename', renameTo: 'src/c.ts' }]) {
      const body = await call('oumv/previewEdit', { path: 'src/a.ts', expectedVersion: version('src/a.ts'), ...edit });
      expect(body.result.previews[0].wouldApply).toBe(true);
      expect(body.result.previews[0]).not.toHaveProperty('newVersion');
    }
    expect(fs.existsSync(path.join(root, 'src/c.ts'))).toBe(false);
  });

  it('previews a batch with the batch rules', async () => {
    write('src/a.ts', SOURCE);
    const patch = { path: 'src/a.ts', mode: 'patch', expectedVersion: version('src/a.ts'), hunks: [{ target: 'a = 1', replacement: 'a = 5' }] };
    const create = { path: 'src/n.ts', mode: 'create', replacement: 'export const n = 1;\n' };
    const preview = await call('oumv/previewEdit', { edits: [patch, create] });
    expect(fs.existsSync(path.join(root, 'src/n.ts'))).toBe(false);
    const applied = await call('oumv/applyEdit', { edits: [patch, create] });
    expect(preview.result.previews.map((p: any) => p.newVersion)).toEqual(applied.result.edits.map((e: any) => e.newVersion));

    const twice = await call('oumv/previewEdit', { edits: [create, create].map((e) => ({ ...e, path: 'src/m.ts' })) });
    expect(twice.error.data.reason).toBe('duplicate_path');
    const remove = await call('oumv/previewEdit', { edits: [{ path: 'src/a.ts', mode: 'delete', expectedVersion: version('src/a.ts') }] });
    expect(remove.error.code).toBe(-32006);
  });

  it('refuses a batch item that carries a symbol without a mode', async () => {
    write('src/a.ts', SOURCE);
    const edits = [{ path: 'src/a.ts', symbol: 'pick', replacement: 'export const z = 1;\n', expectedVersion: version('src/a.ts') }];
    const applied = await call('oumv/applyEdit', { edits });
    expect(applied.error?.data?.reason).toBe('mode_required_with_symbol');
    expect(read('src/a.ts').toString()).toBe(SOURCE);
  });
});

describe('concurrent replays of one idempotency key', () => {
  it('runs the edit once and gives both callers its result', async () => {
    const params = { path: 'src/new.ts', mode: 'create', replacement: 'export const n = 1;\n', idempotencyKey: 'k1' };
    const [first, second] = await Promise.all([call('oumv/applyEdit', params), call('oumv/applyEdit', params)]);
    expect(first.result?.status).toBe('APPLIED');
    expect(second.result).toEqual(first.result);
  });

  it('refuses a concurrent reuse of the key for another edit', async () => {
    const params = { path: 'src/new.ts', mode: 'create', replacement: 'export const n = 1;\n', idempotencyKey: 'k1' };
    const [, second] = await Promise.all([
      call('oumv/applyEdit', params),
      call('oumv/applyEdit', { ...params, path: 'src/other.ts' }),
    ]);
    expect(second.error?.data?.reason).toBe('idempotency_key_reused');
    expect(fs.existsSync(path.join(root, 'src/other.ts'))).toBe(false);
  });

  it('lets the waiting request run when the first one failed', async () => {
    write('src/a.ts', 'export const a = 1;\n');
    const params = { path: 'src/a.ts', mode: 'replace', replacement: 'export const a = 2;\n', idempotencyKey: 'k1' };
    const [bad, good] = await Promise.all([
      call('oumv/applyEdit', { ...params, expectedVersion: 'sha256:' + '0'.repeat(64) }),
      call('oumv/applyEdit', { ...params, expectedVersion: version('src/a.ts') }),
    ]);
    expect(bad.error?.code).toBe(-32001);
    expect(good.result?.status).toBe('APPLIED');
  });
});

describe('verify does not hide expectations it never ran', () => {
  beforeEach(async () => {
    const handlers: Record<string, (payload: any) => void> = {};
    await open({
      ws: {
        on: (event: string, handler: (payload: any) => void) => {
          handlers[event] = handler;
        },
        send: (event: string, payload: any) => {
          if (event !== 'oumv:react-verify') return;
          handlers['oumv:react-verify-res']?.({ requestId: payload.requestId, status: 'passed', target: payload.target, action: payload.action, diff: {} });
        },
      },
    });
    handlers['oumv:react-snapshot']?.({
      framework: 'react', route: '/', title: '', elementCount: 1, mountedComponents: [], interactiveSurface: [],
      registeredStores: {}, registeredComponents: {}, contracts: [], errorsCount: 0, errors: [], tracesCount: 0, timestamp: Date.now(),
    });
  });

  it('reports not_checked for a single action', async () => {
    const { result } = await call('oumv/verify', { target: 'save', action: 'click', expect: { fields: { ok: true } } });
    expect(result.assertionStatus).toBe('not_checked');
    expect(result.scope.notExecuted).toContain('expect assertions');
    const plain = await call('oumv/verify', { target: 'save', action: 'click' });
    expect(plain.result).not.toHaveProperty('assertionStatus');
  });

  it('reports not_checked for the step that carried it', async () => {
    const { result } = await call('oumv/verify', {
      steps: [{ target: 'open' }, { target: 'save', expect: { statusCode: 200 } }],
    });
    expect(result.assertionStatus).toBe('not_checked');
    expect(result.steps[0]).not.toHaveProperty('assertionStatus');
    expect(result.steps[1].assertionStatus).toBe('not_checked');
  });
});
