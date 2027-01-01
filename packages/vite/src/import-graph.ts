import fs from 'node:fs';
import { builtinModules } from 'node:module';
import path from 'node:path';

const SCRIPT_EXTENSIONS = ['.tsx', '.ts', '.jsx', '.js', '.mts', '.cts', '.mjs', '.cjs', '.vue', '.svelte'];
/** NodeNext sources import the emitted name: `./x.js` is `x.ts` or `x.tsx` on disk. */
const EMITTED_EXTENSIONS: Record<string, string[]> = {
  '.js': ['.ts', '.tsx'],
  '.jsx': ['.tsx'],
  '.mjs': ['.mts'],
  '.cjs': ['.cts'],
};
const TSCONFIG_FILES = ['tsconfig.json', 'tsconfig.app.json', 'tsconfig.base.json', 'jsconfig.json'];
/** These register components without an import statement in the source. */
const AUTO_IMPORT_PACKAGES = ['unplugin-vue-components', 'unplugin-auto-import', 'nuxt'];

const COMMENTS = String.raw`(?:\s|\/\*[\s\S]*?\*\/)*`;
const STATIC_IMPORT = /\b(?:from|import)\s*(['"])([^'"\n]+)\1/g;
const CALL_IMPORT = new RegExp(
  String.raw`\b(?:import|require)${COMMENTS}\(${COMMENTS}(?:(['"\x60])([^'"\x60\n]*)\1${COMMENTS}([,)])?|(?=[^\s'"\x60)]))`,
  'g'
);
const HTML_SCRIPT = /<script\b[^>]*\bsrc\s*=\s*(['"])([^'"]+)\1/gi;

export interface UnresolvedImport {
  file: string;
  specifier: string;
}

export interface ImportGraph {
  /** Project-relative file -> project-relative files that import it. */
  importersOf: Map<string, string[]>;
  scannedFiles: number;
  /** Imports that may point at any project file; while one exists, "no importers" is not proven. */
  unresolved: UnresolvedImport[];
  /** Other reasons the graph may miss an importer. */
  gaps: string[];
}

interface PathAlias {
  prefix: string;
  suffix: string;
  targets: string[];
}

function isFile(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function readJson(file: string): any {
  const text = fs.readFileSync(file, 'utf-8');
  const noComments = text.replace(/("(?:\\.|[^"\\])*")|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (_m, str) => str ?? '');
  return JSON.parse(noComments.replace(/("(?:\\.|[^"\\])*")|,(?=\s*[}\]])/g, (_m, str) => str ?? ''));
}

function resolveFile(base: string): string | undefined {
  const extension = path.extname(base);
  const stem = base.slice(0, base.length - extension.length);
  return [
    base,
    ...(EMITTED_EXTENSIONS[extension] ?? []).map((ext) => stem + ext),
    ...SCRIPT_EXTENSIONS.map((ext) => base + ext),
    ...SCRIPT_EXTENSIONS.map((ext) => path.join(base, `index${ext}`)),
  ].find(isFile);
}

function readAliases(rootDir: string, gaps: string[]): { aliases: PathAlias[]; baseDirs: string[] } {
  const aliases: PathAlias[] = [];
  const baseDirs: string[] = [];
  for (const name of TSCONFIG_FILES) {
    const file = path.join(rootDir, name);
    if (!isFile(file)) continue;
    let options: any;
    try {
      options = readJson(file)?.compilerOptions;
    } catch {
      gaps.push(`${name} could not be parsed`);
      continue;
    }
    const baseDir = path.resolve(rootDir, typeof options?.baseUrl === 'string' ? options.baseUrl : '.');
    if (typeof options?.baseUrl === 'string') baseDirs.push(baseDir);
    for (const [pattern, targets] of Object.entries(options?.paths ?? {})) {
      const star = pattern.indexOf('*');
      aliases.push({
        prefix: star < 0 ? pattern : pattern.slice(0, star),
        suffix: star < 0 ? '' : pattern.slice(star + 1),
        targets: (Array.isArray(targets) ? targets : []).map((target) => path.resolve(baseDir, String(target))),
      });
    }
  }
  // The convention of every Vite/Next template; the bundler config that declares it is code we do not run.
  for (const prefix of ['@/', '~/']) {
    aliases.push({ prefix, suffix: '', targets: [path.join(rootDir, 'src', '*'), path.join(rootDir, '*')] });
  }
  return { aliases, baseDirs };
}

function isInstalledPackage(specifier: string, rootDir: string, declared: Set<string>): boolean {
  if (specifier.startsWith('node:') || builtinModules.includes(specifier)) return true;
  const parts = specifier.split('/');
  const name = specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
  if (declared.has(name)) return true;
  for (let dir = rootDir; ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, 'node_modules', name))) return true;
    if (dir === path.dirname(dir)) return false;
  }
}

function collectFiles(dir: string, skip: (dir: string) => boolean, gaps: string[], out: string[] = []): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    gaps.push(`${dir} could not be read`);
    return out;
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory() && skip(full)) continue;
    if (entry.isDirectory()) collectFiles(full, skip, gaps, out);
    else if (entry.isFile() && /\.(?:[cm]?[jt]s|[jt]sx|vue|svelte|html)$/.test(entry.name)) out.push(full);
  }
  return out;
}

export function buildImportGraph(
  rootDir: string,
  options: { skipDir: (dir: string) => boolean; skipFile: (file: string) => boolean }
): ImportGraph {
  const gaps: string[] = [];
  const unresolved: UnresolvedImport[] = [];
  const importersOf = new Map<string, string[]>();
  const relative = (file: string) => path.relative(rootDir, file).replace(/\\/g, '/');

  const declared = new Set<string>();
  try {
    const pkg = readJson(path.join(rootDir, 'package.json'));
    for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
      for (const name of Object.keys(pkg?.[field] ?? {})) declared.add(name);
    }
  } catch {}
  for (const name of AUTO_IMPORT_PACKAGES) {
    if (declared.has(name)) gaps.push(`${name} registers components without imports`);
  }
  const { aliases, baseDirs } = readAliases(rootDir, gaps);

  /** A project file, `external` for a package, or undefined when nobody can say. */
  const resolve = (from: string, raw: string): string | 'external' | undefined => {
    const specifier = raw.replace(/[?#].*$/, '') || raw;
    if (/^(?:https?:|data:|\/\/)/.test(specifier)) return 'external';
    if (specifier.startsWith('.')) return resolveFile(path.resolve(path.dirname(from), specifier));
    if (specifier.startsWith('/')) {
      return resolveFile(path.join(rootDir, specifier)) ?? resolveFile(path.join(rootDir, 'public', specifier));
    }
    for (const alias of aliases) {
      const exact = alias.suffix === '' && specifier === alias.prefix;
      if (!exact && !(specifier.startsWith(alias.prefix) && specifier.endsWith(alias.suffix))) continue;
      const rest = specifier.slice(alias.prefix.length, specifier.length - alias.suffix.length);
      for (const target of alias.targets) {
        if (!target.includes('*') && rest) continue;
        const found = resolveFile(target.replace('*', () => rest));
        if (found) return found;
      }
    }
    for (const baseDir of baseDirs) {
      const found = resolveFile(path.join(baseDir, specifier));
      if (found) return found;
    }
    return isInstalledPackage(specifier, rootDir, declared) ? 'external' : undefined;
  };

  const files = collectFiles(rootDir, options.skipDir, gaps).filter((file) => !options.skipFile(file));
  for (const file of files) {
    let source: string;
    try {
      source = fs.readFileSync(file, 'utf-8');
    } catch {
      gaps.push(`${relative(file)} could not be read`);
      continue;
    }
    const from = relative(file);
    const specifiers: string[] = [];
    if (file.endsWith('.html')) {
      for (const match of source.matchAll(HTML_SCRIPT)) specifiers.push(match[2].replace(/^(?![./]|\w+:)/, './'));
    } else {
      for (const match of source.matchAll(STATIC_IMPORT)) specifiers.push(match[2]);
      for (const match of source.matchAll(CALL_IMPORT)) {
        const literal = match[2] !== undefined && match[3] !== undefined && !match[2].includes('${');
        if (literal) specifiers.push(match[2]);
        else unresolved.push({ file: from, specifier: 'import(<expression>)' });
      }
      if (/\bimport\.meta\.glob\b/.test(source)) unresolved.push({ file: from, specifier: 'import.meta.glob' });
    }
    for (const specifier of specifiers) {
      const target = resolve(file, specifier);
      if (target === 'external') continue;
      if (target === undefined) {
        unresolved.push({ file: from, specifier });
        continue;
      }
      const key = relative(target);
      const importers = importersOf.get(key) ?? [];
      if (key !== from && !importers.includes(from)) importers.push(from);
      importersOf.set(key, importers);
    }
  }

  return { importersOf, scannedFiles: files.length, unresolved, gaps };
}

/** Every file that reaches `targets` through imports, split into direct and transitive importers. */
export function importersOfFiles(graph: ImportGraph, targets: string[]): { direct: string[]; indirect: string[] } {
  const seen = new Set(targets);
  const direct: string[] = [];
  const indirect: string[] = [];
  let level = targets;
  for (let depth = 0; level.length > 0; depth += 1) {
    const next: string[] = [];
    for (const file of level) {
      for (const importer of graph.importersOf.get(file) ?? []) {
        if (seen.has(importer)) continue;
        seen.add(importer);
        next.push(importer);
      }
    }
    (depth === 0 ? direct : indirect).push(...next);
    level = next;
  }
  return { direct, indirect };
}
