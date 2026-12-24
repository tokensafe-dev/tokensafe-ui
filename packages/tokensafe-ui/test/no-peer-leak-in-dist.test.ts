import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { builtinModules } from 'node:module';
import { describe, expect, it } from 'vitest';

const PKG_DIR = path.resolve(__dirname, '..');
const DIST_DIR = path.join(PKG_DIR, 'dist');
const NODE_BUILTINS = new Set(builtinModules.map((m) => m.replace(/^node:/, '')));
const BARE_IMPORT_RE = /(?:from\s+|import\s+|require\()["']([^./"'][^"']*)["']/g;

const ALLOWED_PEER_IMPORTS: Record<string, string[]> = {
  '@angular-devkit/architect': ['angular-builder-register.js', 'angular-builder-register.cjs'],
};

function rootPackageName(specifier: string): string {
  if (specifier.startsWith('@')) {
    return specifier.split('/').slice(0, 2).join('/');
  }
  return specifier.split('/')[0];
}

describe('tokensafe-ui global install hygiene', () => {
  it('never statically imports undeclared peer/dev packages (such as vite) from dist/', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(PKG_DIR, 'package.json'), 'utf8'));
    const deps = new Set<string>(Object.keys(pkg.dependencies || {}));
    const files = fs
      .readdirSync(DIST_DIR)
      .filter((name) => name.endsWith('.js') || name.endsWith('.cjs'))
      .sort();

    expect(files.length).toBeGreaterThan(0);
    const leaks: string[] = [];

    for (const file of files) {
      const content = fs.readFileSync(path.join(DIST_DIR, file), 'utf8');
      for (const line of content.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed.startsWith('//')) continue;
        if (!trimmed.startsWith('import ') && !trimmed.includes('require(')) continue;
        for (const match of trimmed.matchAll(BARE_IMPORT_RE)) {
          const spec = match[1];
          if (spec.startsWith('node:')) continue;
          const root = rootPackageName(spec);
          if (NODE_BUILTINS.has(root) || deps.has(root)) continue;
          const allowedFiles = ALLOWED_PEER_IMPORTS[root] || [];
          if (allowedFiles.includes(file)) continue;
          leaks.push(`${file}: ${spec}`);
        }
      }
    }

    expect(leaks).toEqual([]);
  });

  it('boots bin/cli.js --help from an empty cwd without ERR_MODULE_NOT_FOUND', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tokensafe-ui-help-'));
    try {
      const cli = path.join(PKG_DIR, 'bin', 'cli.js');
      const output = execFileSync(process.execPath, [cli, '--help'], {
        cwd: tmp,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      expect(output).not.toContain('ERR_MODULE_NOT_FOUND');
      expect(output.toLowerCase()).toContain('tokensafe');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
