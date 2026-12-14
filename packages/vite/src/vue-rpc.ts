import type { ViteDevServer } from 'vite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import * as parser from '@babel/parser';
import { buildCommandAllowed } from './build-allowlist.js';
import { scanSourceForComponents } from '@tokensafe-ui/oumv/static';
import type { StaticDiscoveryResult } from '@tokensafe-ui/oumv/static';
import { createReactOumvController, type FrontendRuntimeProfile } from './react-rpc.js';
import { getCanonicalWorkspaceRoot } from './runtime-store.js';
import { applyEditBatch } from './batch-edit.js';
import { applyPatchHunks, type PatchHunkInput } from './patch-hunks.js';
import { isReadOnlyAbsentMethod } from './read-only.js';

const loadMcpTools = () => import('@tokensafe-ui/mcp');

const ERR_CONFLICT = -32001;
const ERR_SYNTAX = -32002;
const ERR_SECURITY = -32003;
const ERR_COMPONENT_NOT_FOUND = -32004;
const ERR_ACTION_NOT_FOUND = -32005;
const ERR_UNSUPPORTED = -32006;
const ERR_PERMISSION_DENIED = -32007;
const ERR_RUNTIME_UNAVAILABLE = -32008;
const ERR_RESOURCE_NOT_FOUND = -32009;
const ERR_STALE_RESOURCE_VERSION = -32010;
const ERR_VALIDATION_FAILED = -32011;
/** §3.2 (wire 1.8.0): the per-session request budget is exhausted. */
const ERR_RATE_LIMITED = -32012;
const ERR_INVALID_PARAMS = -32602;
const ERR_METHOD_NOT_FOUND = -32601;
const ERR_INTERNAL = -32603;

export interface VueRpcOptions {
  rootDir: string;
  sessionToken?: string;
  server?: ViteDevServer;
  /** §8.5: register only the read methods; mutating methods answer -32601. */
  readOnly?: boolean;
}

export interface VueComponentInfo {
  id: string;
  name: string;
  filePath: string;
  lineStart: number;
  lineEnd: number;
  propsKeys: string[];
  actions: string[];
  scripts: number;
}

export interface VueRouteInfo {
  path: string;
  name?: string;
  componentName?: string;
  filePath: string;
}

export interface VueStaticIndex {
  components: VueComponentInfo[];
  routes: VueRouteInfo[];
  files: string[];
  imports: Map<string, string[]>;
  totalScannedFiles: number;
}

export interface VueBridgeSnapshot {
  framework: string;
  route: string;
  title?: string;
  elementCount: number;
  mountedComponents: Array<{
    id: string;
    name: string;
    instances: number;
    propsKeys: string[];
    stateKeys: string[];
    source?: { fileName?: string };
  }>;
  interactiveSurface: Array<{
    id: string;
    tag: string;
    role?: string;
    label?: string;
    value?: unknown;
    disabled?: boolean;
    action?: string;
  }>;
  registeredStores?: Record<string, { state: Record<string, unknown>; actions: string[] }>;
  registeredComponents?: Record<string, { state: Record<string, unknown>; actions: string[] }>;
  contracts?: Array<Record<string, unknown>>;
  errorsCount?: number;
  tracesCount?: number;
  timestamp: number;
}

const SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  'build',
  'coverage',
  '.git',
  '.tokensafe',
  '.vite',
  '.nuxt',
  '.output',
]);

const SOURCE_EXTENSIONS = new Set(['.vue', '.ts', '.tsx', '.js', '.jsx', '.mjs']);

function walkSourceFiles(dir: string, out: string[] = []): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.') && entry.name !== '.') continue;
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walkSourceFiles(path.join(dir, entry.name), out);
      continue;
    }
    if (!entry.isFile()) continue;
    const ext = path.extname(entry.name);
    if (SOURCE_EXTENSIONS.has(ext)) out.push(path.join(dir, entry.name));
  }
  return out;
}

function sha256(content: string): string {
  return 'sha256:' + crypto.createHash('sha256').update(content, 'utf-8').digest('hex');
}

function lineCount(content: string): number {
  return content.split('\n').length;
}

interface SfcParts {
  script: string;
  scriptStartLine: number;
}

function extractSfcScript(source: string): SfcParts {
  const lines = source.split('\n');
  const match = /<script\b[^>]*>([\s\S]*?)<\/script>/i.exec(source);
  if (!match || match.index === undefined) return { script: '', scriptStartLine: 1 };
  const before = source.slice(0, match.index + match[0].indexOf('>') + 1);
  return { script: match[1], scriptStartLine: before.split('\n').length };
}

function extractSfcTemplate(source: string): { template: string; templateStartLine: number } {
  const match = /<template\b[^>]*>([\s\S]*?)<\/template>/i.exec(source);
  if (!match || match.index === undefined) return { template: '', templateStartLine: 1 };
  const before = source.slice(0, match.index + match[0].indexOf('>') + 1);
  return { template: match[1], templateStartLine: before.split('\n').length };
}

function parseScriptAst(script: string): { program: { body: any[] } } | null {
  if (!script.trim()) return null;
  try {
    return parser.parse(script, {
      sourceType: 'module',
      plugins: ['jsx', 'typescript', 'decorators-legacy'],
      errorRecovery: false,
    });
  } catch {
    return null;
  }
}

function nodeName(node: any): string | null {
  if (!node) return null;
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'StringLiteral') return node.value;
  return null;
}

/** Top-level declaration ranges of a script block, used for symbol edits and L3 slices. */
function collectScriptSymbols(script: string): Array<{ name: string; startLine: number; endLine: number }> {
  const ast = parseScriptAst(script);
  if (!ast) return [];
  const found: Array<{ name: string; startLine: number; endLine: number }> = [];
  const push = (name: string | null, node: any) => {
    if (!name || !node.loc) return;
    found.push({ name, startLine: node.loc.start.line, endLine: node.loc.end.line });
  };
  for (const node of ast.program.body as any[]) {
    if (node.type === 'FunctionDeclaration' || node.type === 'ClassDeclaration') {
      push(node.id ? node.id.name : null, node);
      continue;
    }
    if (node.type === 'ExportNamedDeclaration' || node.type === 'ExportDefaultDeclaration') {
      const decl = node.declaration;
      if (!decl) continue;
      if (decl.type === 'FunctionDeclaration' || decl.type === 'ClassDeclaration') {
        push(decl.id ? decl.id.name : null, decl);
      } else if (decl.type === 'VariableDeclaration') {
        for (const d of decl.declarations) push(nodeName(d.id), d);
      }
    }
    if (node.type === 'VariableDeclaration') {
      for (const d of node.declarations) push(nodeName(d.id), d);
    }
  }
  return found;
}

function extractSymbolRange(source: string, filePath: string, symbol: string): { source: string; startLine: number; endLine: number } | null {
  const ext = path.extname(filePath);
  const isSfc = ext === '.vue';
  const parts = isSfc ? extractSfcScript(source) : { script: source, scriptStartLine: 1 };
  const symbols = collectScriptSymbols(parts.script);
  const hit = symbols.find((s) => s.name === symbol);
  const lines = source.split('\n');
  if (!hit) {
    // A Vue component's implicit symbol is the file itself.
    if (isSfc && symbol === path.basename(filePath, ext)) {
      return { source, startLine: 1, endLine: lines.length };
    }
    return null;
  }
  const offset = parts.scriptStartLine - 1;
  const startLine = hit.startLine + offset;
  const endLine = hit.endLine + offset;
  return { source: lines.slice(startLine - 1, endLine).join('\n'), startLine, endLine };
}

function readPropsKeys(script: string, template: string): string[] {
  const keys = new Set<string>();
  const generic = /defineProps\s*<\s*\{([\s\S]*?)\}\s*>/.exec(script);
  if (generic) {
    for (const m of generic[1].matchAll(/([A-Za-z_$][\w$]*)\s*\??\s*:/g)) keys.add(m[1]);
  }
  const array = /defineProps\s*\(\s*\[([\s\S]*?)\]\s*\)/.exec(script);
  if (array) {
    for (const m of array[1].matchAll(/['"]([^'"]+)['"]/g)) keys.add(m[1]);
  }
  const object = /props\s*:\s*\{([\s\S]*?)\n\s*\}/.exec(script);
  if (object) {
    for (const m of object[1].matchAll(/^\s*([A-Za-z_$][\w$]*)\s*:/gm)) keys.add(m[1]);
  }
  for (const m of template.matchAll(/\bprops\.([A-Za-z_$][\w$]*)/g)) keys.add(m[1]);
  return Array.from(keys).slice(0, 30);
}

function readActions(script: string, template: string): string[] {
  const actions = new Set<string>();
  for (const m of template.matchAll(/@[a-zA-Z][\w.-]*\s*=\s*"([^"]+)"/g)) {
    const expression = m[1].trim();
    const call = /^([A-Za-z_$][\w$]*)\s*\(/.exec(expression);
    if (call) actions.add(call[1]);
  }
  for (const m of script.matchAll(/function\s+([A-Za-z_$][\w$]*)\s*\(/g)) actions.add(m[1]);
  for (const m of script.matchAll(/(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\([^)]*\)\s*=>/g)) {
    actions.add(m[1]);
  }
  for (const m of script.matchAll(/^\s{2,}([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{/gm)) actions.add(m[1]);
  return Array.from(actions).slice(0, 40);
}

function readImports(source: string): string[] {
  const out = new Set<string>();
  for (const m of source.matchAll(/\bimport\s+[^'"]*?from\s+['"]([^'"]+)['"]/g)) out.add(m[1]);
  for (const m of source.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) out.add(m[1]);
  return Array.from(out);
}

/** Static Vue project index: SFCs, routes, import graph — no code execution. */
export function scanVueProject(rootDir: string): VueStaticIndex {
  const components: VueComponentInfo[] = [];
  const routes: VueRouteInfo[] = [];
  const imports = new Map<string, string[]>();
  const files = walkSourceFiles(rootDir);
  const routeHits: Array<{ path: string; name?: string; componentName?: string; filePath: string }> = [];

  for (const file of files) {
    const rel = path.relative(rootDir, file).split(path.sep).join('/');
    let source = '';
    try {
      source = fs.readFileSync(file, 'utf-8');
    } catch {
      continue;
    }
    imports.set(rel, readImports(source));

    const ext = path.extname(file);
    if (ext === '.vue') {
      const { script } = extractSfcScript(source);
      const { template } = extractSfcTemplate(source);
      components.push({
        id: `frontend.component:${path.basename(file, ext)}`,
        name: path.basename(file, ext),
        filePath: rel,
        lineStart: 1,
        lineEnd: lineCount(source),
        propsKeys: readPropsKeys(script, template),
        actions: readActions(script, template),
        scripts: script ? 1 : 0,
      });
      continue;
    }

    if (ext === '.ts' || ext === '.tsx' || ext === '.js' || ext === '.jsx' || ext === '.mjs') {
      for (const discovered of scanSourceForComponents(source, rel)) {
        components.push({
          id: discovered.id,
          name: discovered.name,
          filePath: rel,
          lineStart: discovered.lineStart,
          lineEnd: discovered.lineEnd,
          propsKeys: discovered.propsInterface ? [discovered.propsInterface] : [],
          actions: discovered.actionTriggers || [],
          scripts: 1,
        });
      }
      const lines = source.split('\n');
      for (let i = 0; i < lines.length; i++) {
        const pathMatch = /path\s*:\s*['"]([^'"]+)['"]/.exec(lines[i]);
        if (!pathMatch) continue;
        const windowText = lines.slice(Math.max(0, i - 6), Math.min(lines.length, i + 12)).join('\n');
        const componentMatch = /component\s*:\s*(?:\(\)\s*=>\s*)?(?:import\s*\(\s*['"][^'"]+['"]\s*\)|([A-Za-z_$][\w$]*))/.exec(windowText);
        const nameMatch = /name\s*:\s*['"]([^'"]+)['"]/.exec(windowText);
        routeHits.push({
          path: pathMatch[1],
          name: nameMatch ? nameMatch[1] : undefined,
          componentName: componentMatch && componentMatch[1] ? componentMatch[1] : undefined,
          filePath: rel,
        });
      }
    }
  }

  routes.push(...routeHits.slice(0, 100));
  return { components, routes, files, imports, totalScannedFiles: files.length };
}

function pageSlice<T>(items: T[], limitRaw: unknown, cursorRaw: unknown): { page: T[]; hasMore?: boolean; nextCursor?: string } {
  const limit = Number.isFinite(Number(limitRaw)) && Number(limitRaw) > 0 ? Math.min(Number(limitRaw), 100) : items.length;
  const cursor = Number.isFinite(Number(cursorRaw)) && Number(cursorRaw) > 0 ? Number(cursorRaw) : 0;
  const page = items.slice(cursor, cursor + limit);
  const next = cursor + page.length;
  return next < items.length ? { page, hasMore: true, nextCursor: String(next) } : { page };
}

export function validateVueSource(filePath: string, source: string): void {
  const ext = path.extname(filePath);
  if (ext === '.vue') {
    const hasTemplate = /<template[\s>]/i.test(source);
    const hasScript = /<script[\s>]/i.test(source);
    if (!hasTemplate && !hasScript) {
      throw new Error('SYNTAX_ERROR: invalid Vue SFC — missing <template> or <script> block');
    }
    const { script } = extractSfcScript(source);
    if (script.trim() && !parseScriptAst(script)) {
      throw new Error('SYNTAX_ERROR: the SFC <script> block does not parse');
    }
    const open = (source.match(/<template[\s>]/gi) || []).length;
    const close = (source.match(/<\/template>/gi) || []).length;
    if (open !== close) {
      throw new Error('SYNTAX_ERROR: unbalanced <template> block');
    }
    return;
  }
  try {
    parser.parse(source, { sourceType: 'module', plugins: ['jsx', 'typescript'], errorRecovery: false });
  } catch (err: any) {
    throw new Error(`SYNTAX_ERROR: pre-flight parse failed: ${err.message}`);
  }
}

/* §12: credential names every OUMV runtime refuses, even inside the workspace. */
const SENSITIVE_FILE = /(^|[\\/])(\.env(\..*)?|id_rsa|id_ed25519|\.npmrc|\.pypirc|credentials\.json|secrets\.ya?ml)($|[\\/])|(^|[\\/])(\.git|\.tokensafe[\\/]keys)([\\/]|$)|\.(pem|key)$/i;

function realpathSegments(resolved: string, seen: Set<string> = new Set()): string {
  const root = path.parse(resolved).root;
  const segments = path.relative(root, resolved).split(path.sep).filter(Boolean);
  let current = root;
  for (let i = 0; i < segments.length; i += 1) {
    const candidate = path.join(current, segments[i]);
    let info: fs.Stats | undefined;
    try {
      info = fs.lstatSync(candidate, { throwIfNoEntry: false });
    } catch {
      return candidate;
    }
    if (!info) {
      return path.join(candidate, ...segments.slice(i + 1));
    }
    if (!info.isSymbolicLink()) {
      current = candidate;
      continue;
    }
    try {
      current = fs.realpathSync(candidate);
    } catch (error: any) {
      if (error?.code !== 'ENOENT') throw error;
      if (seen.has(candidate)) {
        throw new Error(`Security Violation: Symlink loop blocked for '${resolved}'.`);
      }
      seen.add(candidate);
      const rawTarget = fs.readlinkSync(candidate);
      const target = path.isAbsolute(rawTarget)
        ? path.normalize(rawTarget)
        : path.resolve(path.dirname(candidate), rawTarget);
      current = realpathSegments(target, seen);
    }
  }
  return path.resolve(current);
}

function validateProjectPath(inputPath: string, projectRoot: string): string {
  const canonicalRoot = realpathSegments(path.resolve(projectRoot));
  const rawTarget = path.isAbsolute(inputPath) ? path.resolve(inputPath) : path.resolve(canonicalRoot, inputPath);
  const resolved = realpathSegments(rawTarget);
  const rootWithSep = canonicalRoot.endsWith(path.sep) ? canonicalRoot : canonicalRoot + path.sep;
  if (resolved !== canonicalRoot && !resolved.startsWith(rootWithSep)) {
    throw new Error(
      `Security Violation: Path traversal blocked. Target '${inputPath}' escapes workspace root '${projectRoot}'.`
    );
  }
  if (SENSITIVE_FILE.test(resolved)) {
    throw new Error(`SECURITY_VIOLATION: access to a credential file is blocked: '${inputPath}'.`);
  }
  return resolved;
}

interface Hunk {
  target: string;
  replacement: string;
  startLine?: number;
  endLine?: number;
  replaceAll?: boolean;
}

function applyHunksToSource(source: string, hunks: Hunk[]): { source: string; hunksApplied: number } {
  // Wire 1.7.0: one matcher for every frontend runtime — hunk windows plus the
  // actionable -32009 `occurrences`/`nearest` + `suggestedWindow` data.
  const applied = applyPatchHunks(source, hunks as PatchHunkInput[]);
  if (!applied.ok) {
    const err: any = new Error(applied.message);
    err.rpcCode = applied.code;
    err.rpcData = applied.data;
    throw err;
  }
  return { source: applied.text, hunksApplied: hunks.length };
}

export function createVueOumvController(options: VueRpcOptions) {
  // §6 shared controller: Vue is a profile of the framework-neutral controller
  // (static discovery from SFCs), not a second JSON-RPC implementation.
  return createReactOumvController({
    ...options,
    profile: VUE_RUNTIME_PROFILE,
  });
}

/** Vue identity for the shared controller. */
export const VUE_RUNTIME_PROFILE: FrontendRuntimeProfile = {
  framework: 'vue',
  displayName: 'Vue',
  runtimeName: 'vue',
  runtimeLabel: 'Vue + Vite',
  sourceAdapter: 'tokensafe-ui-vue-vite',
  wsPrefix: 'oumv:vue',
  bridgeName: 'vue-bridge',
  devServerNote: 'Vite Vue DevServer is online; open the app in a browser tab for live DOM telemetry.',
  packageName: 'vue',
  fallbackVersion: '3.x',
  staticIndex: scanVueDiscovery,
  extractSymbol: vueSfcSymbolRange,
  validateSource: validateVueSource,
};

/** Maps the SFC scanner onto the shared discovery shape. */
export function scanVueDiscovery(rootDir: string): StaticDiscoveryResult {
  const index = scanVueProject(rootDir);
  return {
    components: index.components.map((component) => ({
      id: `frontend.component:${component.name}`,
      name: component.name,
      filePath: component.filePath,
      lineStart: component.lineStart,
      lineEnd: component.lineEnd,
      ...(component.propsKeys.length > 0 ? { propsInterface: component.propsKeys.join(', ') } : {}),
      actionTriggers: component.actions,
      isDefaultExport: false,
    })),
    routes: index.routes.map((route) => ({
      id: `frontend.route:${route.path}`,
      path: route.path,
      ...(route.componentName ? { componentName: route.componentName } : {}),
      filePath: route.filePath,
    })),
    totalScannedFiles: index.totalScannedFiles,
  };
}

/**
 * SFC-aware symbol slicing: the declaration lives inside `<script>`, so the
 * returned ranges are whole-file 1-based lines and applyEdit's guard order is
 * unchanged. Falls back to null when the symbol is absent.
 */
export function vueSfcSymbolRange(
  source: string,
  symbol: string
): { source: string; startLine: number; endLine: number } | null {
  const match = /<script[^>]*>([\s\S]*?)<\/script>/.exec(source);
  if (!match) return null;
  const opening = source.slice(match.index, match.index + match[0].indexOf('>') + 1);
  const offset = source.slice(0, match.index + opening.length).split('\n').length - 1;
  const lines = match[1].split('\n');
  const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const declaration = new RegExp('\\b(?:function|const|let|var|class)\\s+' + escaped + '\\b');
  let start = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (declaration.test(lines[i])) {
      start = i;
      break;
    }
  }
  if (start === -1) return null;
  let end = start;
  let depth = 0;
  let seenBrace = false;
  for (let i = start; i < lines.length; i += 1) {
    for (const ch of lines[i]) {
      if (ch === '{') {
        depth += 1;
        seenBrace = true;
      } else if (ch === '}') {
        depth -= 1;
      }
    }
    end = i;
    if (seenBrace ? depth <= 0 : /;\s*$/.test(lines[i])) break;
  }
  return {
    source: lines.slice(start, end + 1).join('\n'),
    startLine: offset + start + 1,
    endLine: offset + end + 1,
  };
}
