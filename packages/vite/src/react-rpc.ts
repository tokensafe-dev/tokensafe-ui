import type { ViteDevServer } from 'vite';
import { serverWsChannel, type BridgeChannel } from './channel.js';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import * as parser from '@babel/parser';
import { buildCommandAllowed, projectBuildCommand, tokenizeCommand } from './build-allowlist.js';
// Static discovery + contracts are solid-free entry points: importing the oumv
// index here would evaluate the native runtime for a React-only project.
import {
  scanProjectStaticResources,
  scanSourceForComponents,
  type StaticDiscoveryResult,
} from '@tokensafe-ui/oumv/static';
import { listOUMVComponentContracts, type OumvContractRecord, type OumvStreamTrace } from '@tokensafe-ui/oumv/contracts';
// Loaded lazily: the React controller must not evaluate the native runtime (or its
// solid-js dependency) just to serve observe/verify.
const loadMcpTools = () => import('@tokensafe-ui/mcp');
import { getCanonicalWorkspaceRoot, getGlobalContractsPath, getOutOfRepoBackupDir, writeFileAtomic } from './runtime-store.js';
import {
  checkSecretLeak,
  computeContentVersion,
  computeOccConflictDiff,
  decodeUtf8Fatal,
  ensureBackupDir,
  PathJailError,
  resolveWorkspacePath,
  withFileLock,
} from './oumv-contract.js';
import { applyEditBatchAsync, previewEditBatch } from './batch-edit.js';
import { applyPatchHunks } from './patch-hunks.js';
import { isReadOnlyAbsentMethod } from './read-only.js';
import { SOLID_PACKAGE_NAME } from './solid-bridge.js';
import { scanAngularProject } from './angular-scan.js';
import { idempotencyFingerprint, resolveIdempotentReplay } from './idempotency.js';
import { buildImportGraph, importersOfFiles } from './import-graph.js';

function readSidecarContracts(rootDir: string, sourceAdapter: string): OumvContractRecord[] {
  const candidateFiles = [
    getGlobalContractsPath(rootDir),
    path.join(rootDir, '.tokensafe', 'contracts.json'),
  ];
  const out: OumvContractRecord[] = [];
  for (const file of candidateFiles) {
    if (!fs.existsSync(file)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf-8'));
      const list = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.contracts)
          ? parsed.contracts
          : parsed && typeof parsed === 'object'
            ? Object.entries(parsed).map(([componentId, body]: [string, any]) => ({
                componentId,
                ...(body && typeof body === 'object' ? body : {}),
              }))
            : [];
      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const componentId = String(item.componentId || item.id || '').trim();
        if (!componentId) continue;
        const componentName = String(item.componentName || item.name || componentId).trim();
        out.push({
          componentId,
          componentName,
          description: String(item.description || ''),
          ...(item.actions ? { actions: item.actions } : {}),
          ...(item.constraints ? { constraints: item.constraints } : {}),
          ...(item.stateNotes ? { stateNotes: item.stateNotes } : {}),
          evidence: {
            provenance: 'contract',
            sourceAdapter: `${sourceAdapter}-sidecar`,
            confidence: 'confirmed',
          },
        });
      }
    } catch {}
  }
  return out;
}

export interface ReactBridgeComponent {
  id: string;
  name: string;
  instances: number;
  propsKeys: string[];
  hooksCount: number;
  source?: { fileName?: string; lineNumber?: number };
}

export interface ReactBridgeSurfaceItem {
  id: string;
  tag: string;
  role: string;
  label?: string;
  value?: unknown;
  disabled?: boolean;
  href?: string;
  action?: string;
  component?: string;
}

export interface ReactBridgeSnapshot {
  framework: 'react' | 'solid' | 'angular';
  route: string;
  title: string;
  elementCount: number;
  mountedComponents: ReactBridgeComponent[];
  interactiveSurface: ReactBridgeSurfaceItem[];
  registeredStores: Record<string, { state: Record<string, unknown>; actions: string[] }>;
  registeredComponents: Record<string, { state: Record<string, unknown>; actions: string[] }>;
  contracts: OumvContractRecord[];
  errorsCount: number;
  errors: Array<{ message: string; filename?: string; lineno?: number }>;
  tracesCount: number;
  timestamp: number;
}

export interface ReactRpcOptions {
  rootDir: string;
  sessionToken?: string;
  server?: ViteDevServer;
  /**
   * Transport override: a host without a Vite server (the Angular CLI builder)
   * supplies its own channel. When absent and a server is present, the server's
   * ws hub is used exactly as before.
   */
  channel?: BridgeChannel;
  /** §8.5: register only the read methods; mutating methods answer -32601. */
  readOnly?: boolean;
  /**
   * Framework identity override. Defaults to React; `createSolidOumvController`
   * passes the Solid profile so both runtimes share this one JSON-RPC surface.
   */
  profile?: FrontendRuntimeProfile;
}

/**
 * Identity of a JSX frontend runtime. Everything else in this controller is
 * framework-neutral: observe/understand/getSource/applyEdit/verify operate on
 * files and the browser bridge, never on React internals.
 */
export interface FrontendRuntimeProfile {
  /** Snapshot/observe `framework` value. */
  framework: 'react' | 'solid' | 'angular' | 'vue';
  /** Human-facing name used in notes and messages (`React`, `Solid`). */
  displayName: string;
  /** Handshake `runtimeInfo.name` and `asOumvAdapter().name`. */
  runtimeName: string;
  /** Handshake `runtimeInfo.framework` label. */
  runtimeLabel: string;
  /** Evidence `sourceAdapter` stamped on every observed resource. */
  sourceAdapter: string;
  /** Vite HMR event prefix shared with the browser bridge. */
  wsPrefix: string;
  /** Default `handler` field on normalized traces. */
  bridgeName: string;
  /** Offline L0 note, framework-specific so React's wording stays unchanged. */
  devServerNote: string;
  /** package.json dependency key used to report the framework version. */
  packageName: string;
  /** Version reported when package.json does not name the framework. */
  fallbackVersion: string;
  /**
   * Static index provider. Defaults to the shared TSX scanner; a framework whose
   * components are not JSX functions (Angular classes with `@Component`) supplies
   * its own scanner that returns the same `StaticDiscoveryResult` shape.
   */
  staticIndex?: (rootDir: string) => StaticDiscoveryResult;
  /**
   * Symbol range extractor. Defaults to the JSX/TS scanner; an SFC runtime
   * (Vue) supplies one that finds the declaration inside `<script>`.
   */
  extractSymbol?: (source: string, symbol: string) => { source: string; startLine: number; endLine: number } | null;
  /**
   * Syntax pre-flight. Defaults to a Babel JSX/TS parse; an SFC runtime (Vue)
   * validates `<template>`/`<script>` blocks instead of parsing the whole file.
   */
  validateSource?: (filePath: string, source: string) => void;
}

export const REACT_RUNTIME_PROFILE: FrontendRuntimeProfile = {
  framework: 'react',
  displayName: 'React',
  runtimeName: 'react',
  runtimeLabel: 'React + Vite',
  sourceAdapter: 'tokensafe-ui-react-vite',
  wsPrefix: 'oumv:react',
  bridgeName: 'react-bridge',
  devServerNote:
    'Vite React DevServer is online; open the app in a browser tab for live DOM/Fiber telemetry.',
  packageName: 'react',
  fallbackVersion: '18.x/19.x',
};

export const SOLID_RUNTIME_PROFILE: FrontendRuntimeProfile = {
  framework: 'solid',
  displayName: 'Solid',
  runtimeName: 'solid',
  runtimeLabel: 'Solid + Vite',
  sourceAdapter: 'tokensafe-ui-solid-vite',
  wsPrefix: 'oumv:solid',
  bridgeName: 'solid-bridge',
  devServerNote: 'Vite Solid DevServer is online; open the app in a browser tab for live DOM telemetry.',
  packageName: SOLID_PACKAGE_NAME,
  fallbackVersion: '1.x',
};

/**
 * Angular identity. Angular has no JSX: its components are decorated classes
 * discovered through the dev build's `window.ng` API inside the page, and its
 * file/class range comes from the static `@Component` scanner.
 */
export const ANGULAR_RUNTIME_PROFILE: FrontendRuntimeProfile = {
  framework: 'angular',
  displayName: 'Angular',
  runtimeName: 'angular',
  runtimeLabel: 'Angular + Vite',
  sourceAdapter: 'tokensafe-ui-angular-vite',
  wsPrefix: 'oumv:angular',
  bridgeName: 'angular-bridge',
  devServerNote:
    'Vite Angular DevServer is online; open the app in a browser tab for live DOM telemetry (Angular dev builds expose window.ng).',
  packageName: '@angular/core',
  fallbackVersion: '20.x/21.x/22.x',
  staticIndex: scanAngularProject,
};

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

export type OumvEvidenceProvenance = 'static' | 'runtime' | 'contract' | 'inferred' | 'external';
export type OumvEvidenceConfidence = 'confirmed' | 'probable' | 'unknown';

export interface OumvEvidenceMetadata {
  provenance: OumvEvidenceProvenance;
  sourceAdapter: string;
  confidence: OumvEvidenceConfidence;
  observedAt?: number;
  filePath?: string;
  lineRange?: [number, number];
}

export interface OumvResourceReference {
  id: string;
  type: 'frontend.component' | 'frontend.route' | 'frontend.action' | 'frontend.state' | 'frontend.effect';
  name: string;
  parentRef?: string;
  sourceLocation?: {
    filePath: string;
    lineStart?: number;
    lineEnd?: number;
  };
  versionToken?: string;
  evidence: OumvEvidenceMetadata;
  availableOperations: string[];
}

export interface OumvResourceCollection {
  resources: OumvResourceReference[];
  total: number;
  provenanceSummary: Record<OumvEvidenceProvenance, number>;
}

function summarizeProvenance(resources: OumvResourceReference[]): Record<OumvEvidenceProvenance, number> {
  const summary: Record<OumvEvidenceProvenance, number> = {
    static: 0,
    runtime: 0,
    contract: 0,
    inferred: 0,
    external: 0,
  };
  for (const r of resources) {
    summary[r.evidence.provenance] = (summary[r.evidence.provenance] || 0) + 1;
  }
  return summary;
}

function readFrameworkVersion(rootDir: string, profile: FrontendRuntimeProfile): string {
  try {
    const pkgPath = path.join(rootDir, 'package.json');
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8'));
      return (
        pkg.dependencies?.[profile.packageName] ||
        pkg.devDependencies?.[profile.packageName] ||
        profile.fallbackVersion
      );
    }
  } catch {}
  return profile.fallbackVersion;
}

function isMutateDisabled(rootDir: string): boolean {
  try {
    const oumvCfg = path.join(rootDir, '.tokensafe', 'oumv.json');
    if (fs.existsSync(oumvCfg)) {
      const cfg = JSON.parse(fs.readFileSync(oumvCfg, 'utf-8'));
      return cfg?.permissions?.mutate === false;
    }
  } catch {}
  return false;
}

const STATIC_SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  'build',
  'public',
  'coverage',
  'backups',
  'graphify-out',
  '.claude',
  '.worktrees',
  '.bun-cache',
]);

function isExcludedStaticPath(relPath: string): boolean {
  const segments = relPath.replace(/\\/g, '/').replace(/^\.\//, '').split('/');
  return segments.some((seg) => seg !== '' && seg !== '.' && (seg.startsWith('.') || STATIC_SKIP_DIRS.has(seg)));
}

function isMinifiedJsFile(filePath: string, source?: string): boolean {
  if (/\.min\.(m|c)?js$/i.test(filePath)) return true;
  if (source !== undefined) {
    if (source.length > 4096) {
      const lines = source.split('\n').length || 1;
      return source.length / lines > 400;
    }
    return false;
  }
  try {
    const stat = fs.statSync(filePath);
    if (stat.size <= 4096) return false;
    const content = fs.readFileSync(filePath, 'utf-8');
    const lines = content.split('\n').length || 1;
    return content.length / lines > 400;
  } catch {
    return false;
  }
}

function replaceLinesAt(source: string, startLine: number, endLine: number, replacement: string): string {
  const lines = source.split('\n');
  const before = lines.slice(0, startLine - 1);
  const after = lines.slice(endLine);
  const middle = replacement.split('\n');
  if (replacement.endsWith('\n')) middle.pop();
  let patched = [...before, ...middle, ...after].join('\n');
  if (source.endsWith('\n') && !patched.endsWith('\n')) patched += '\n';
  return patched;
}

function pageSlice<T>(items: T[], limitRaw: unknown, cursorRaw: unknown): { page: T[]; hasMore?: boolean; nextCursor?: string } {
  const raw = Number(limitRaw);
  const limit = Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0;
  let start = Number.parseInt(String(cursorRaw ?? ''), 10);
  if (!Number.isFinite(start) || start < 0) start = 0;
  if (start > items.length) start = items.length;
  if (limit && start + limit < items.length) {
    return { page: items.slice(start, start + limit), hasMore: true, nextCursor: String(start + limit) };
  }
  return { page: items.slice(start), ...(limit ? { hasMore: false } : {}) };
}

function extractSymbolRange(source: string, symbolName: string): { source: string; startLine: number; endLine: number } | null {
  try {
    const ast = parser.parse(source, { sourceType: 'module', plugins: ['jsx', 'typescript'] });
    const lines = source.split('\n');
    const slice = (startLine: number, endLine: number) => ({
      source: lines.slice(startLine - 1, endLine).join('\n'),
      startLine,
      endLine,
    });
    const classMatches = (node: any): { source: string; startLine: number; endLine: number } | null => {
      const declaration =
        node.type === 'ExportNamedDeclaration' || node.type === 'ExportDefaultDeclaration' ? node.declaration : node;
      if (!declaration || (declaration.type !== 'ClassDeclaration' && declaration.type !== 'ClassExpression')) return null;
      if (!declaration.loc) return null;
      const className: string = declaration.id?.name || '';
      if (className && className === symbolName) return slice(declaration.loc.start.line, declaration.loc.end.line);
      for (const member of declaration.body?.body || []) {
        const key = member.key;
        const memberName = key?.type === 'Identifier' ? key.name : key?.type === 'StringLiteral' ? key.value : undefined;
        // `toggleTask` and `TaskManagerStore.toggleTask` both address a method.
        if (member.loc && memberName && (memberName === symbolName || `${className}.${memberName}` === symbolName)) {
          return slice(member.loc.start.line, member.loc.end.line);
        }
      }
      return null;
    };
    for (const node of ast.program.body) {
      const member = classMatches(node);
      if (member) return member;
      let name: string | undefined;
      if (node.type === 'FunctionDeclaration' && node.id) {
        name = node.id.name;
      } else if (
        (node.type === 'TSInterfaceDeclaration' || node.type === 'TSTypeAliasDeclaration' || node.type === 'TSEnumDeclaration') &&
        node.id
      ) {
        name = node.id.name;
      } else if (node.type === 'ExportNamedDeclaration' && node.declaration) {
        if (node.declaration.type === 'FunctionDeclaration' && node.declaration.id) {
          name = node.declaration.id.name;
        } else if (
          (node.declaration.type === 'TSInterfaceDeclaration' ||
            node.declaration.type === 'TSTypeAliasDeclaration' ||
            node.declaration.type === 'TSEnumDeclaration') &&
          node.declaration.id
        ) {
          name = node.declaration.id.name;
        } else if (node.declaration.type === 'VariableDeclaration') {
          const first = node.declaration.declarations[0];
          if (first?.id.type === 'Identifier') name = first.id.name;
        }
      } else if (node.type === 'ExportDefaultDeclaration') {
        if (node.declaration.type === 'FunctionDeclaration' && node.declaration.id) {
          name = node.declaration.id.name;
        }
      } else if (node.type === 'VariableDeclaration') {
        const first = node.declarations[0];
        if (first?.id.type === 'Identifier') name = first.id.name;
      }
      if (name === symbolName && node.loc) {
        const startLine = node.loc.start.line;
        const endLine = node.loc.end.line;
        return {
          source: lines.slice(startLine - 1, endLine).join('\n'),
          startLine,
          endLine,
        };
      }
    }
  } catch {}
  return null;
}

function listSymbolNames(source: string, limit = 25): string[] {
  const names: string[] = [];
  const push = (n: string | undefined) => {
    if (!n || names.includes(n) || names.length >= limit) return;
    names.push(n);
  };
  try {
    const ast = parser.parse(source, { sourceType: 'module', plugins: ['jsx', 'typescript'] });
    for (const node of ast.program.body) {
      const decl =
        node.type === 'ExportNamedDeclaration' || node.type === 'ExportDefaultDeclaration'
          ? node.declaration
          : node;
      if (!decl) continue;
      if (decl.type === 'ClassDeclaration' || decl.type === 'ClassExpression') {
        const clsName: string | undefined = decl.id?.name;
        push(clsName);
        for (const member of decl.body?.body || []) {
          const key = (member as any).key;
          const memberName =
            key?.type === 'Identifier' ? key.name : key?.type === 'StringLiteral' ? key.value : undefined;
          if (memberName && memberName !== 'constructor') {
            push(clsName ? `${clsName}.${memberName}` : memberName);
          }
        }
      } else if (
        (decl.type === 'FunctionDeclaration' ||
          decl.type === 'TSInterfaceDeclaration' ||
          decl.type === 'TSTypeAliasDeclaration' ||
          decl.type === 'TSEnumDeclaration') &&
        decl.id?.name
      ) {
        push(decl.id.name);
      } else if (decl.type === 'VariableDeclaration') {
        for (const d of decl.declarations || []) {
          if (d?.id?.type === 'Identifier') push(d.id.name);
        }
      }
      if (names.length >= limit) break;
    }
  } catch {}
  return names;
}

/**
 * Realpath jail for every file operation the controller performs. Uses the
 * canonical `oumv@2df8bce` sensitive-path policy and fail-closed symlink walk.
 */
function validateProjectPath(inputPath: string, projectRoot: string): string {
  return resolveWorkspacePath(inputPath, projectRoot);
}

export function createReactOumvController(options: ReactRpcOptions) {
  // Every path the controller reports is relative to the canonical root. Without
  // this, a symlinked root (macOS /var → /private/var, a linked checkout) leaks
  // `../../..` into `path`/`backupPath`: the jail realpaths the file, not the root.
  const rootDir = getCanonicalWorkspaceRoot(options.rootDir);
  const { server } = options;
  const STATIC_SCAN_CACHE_TTL_MS = 5000;
  const staticScanCache = new Map<string, { at: number; result: StaticDiscoveryResult }>();
  const invalidateStaticScanCache = (dir?: string): void => {
    if (dir) staticScanCache.delete(dir);
    else staticScanCache.clear();
  };
  // §4.1: a watcher event is the precise invalidation for the digest and static
  // scan caches; TTLs only cover events the watcher missed.
  const onWatcherChange = () => {
    invalidateWorkspaceDigest(rootDir);
    invalidateStaticScanCache(rootDir);
  };
  server?.watcher?.on?.('all', onWatcherChange);
  server?.watcher?.on?.('change', onWatcherChange);
  server?.watcher?.on?.('add', onWatcherChange);
  server?.watcher?.on?.('unlink', onWatcherChange);
  const channel: BridgeChannel | undefined =
    options.channel ?? (server ? serverWsChannel(server) : undefined);
  const readOnly = options.readOnly === true;
  // Wire 1.11.0: handshake sessions are bound to the configured auth token.
  const credentialBinding = options.sessionToken
    ? crypto.createHash('sha256').update(options.sessionToken).digest('hex')
    : '';
  const profile = options.profile ?? REACT_RUNTIME_PROFILE;
  const runtimeVersion = readFrameworkVersion(rootDir, profile);
  // Angular components are classes, not JSX functions: its profile supplies a
  // `@Component` scanner. React and Solid keep the shared TSX scanner.
  // Keep custom profile.staticIndex stubs uncached in case tests mutate them between calls.
  const shouldCacheStaticScan = !profile.staticIndex;
  const rawScanStatic = profile.staticIndex ?? scanProjectStaticResources;
  const scanStatic = (dir: string): StaticDiscoveryResult => {
    if (!shouldCacheStaticScan) {
      return rawScanStatic(dir);
    }
    const cached = staticScanCache.get(dir);
    if (cached && Date.now() - cached.at < STATIC_SCAN_CACHE_TTL_MS) {
      return cached.result;
    }
    const raw = rawScanStatic(dir);
    const result: StaticDiscoveryResult = {
      components: raw.components.filter(
        (c) => !isExcludedStaticPath(c.filePath) && !/\.min\.(m|c)?js$/i.test(c.filePath)
      ),
      routes: raw.routes.filter(
        (r) => !isExcludedStaticPath(r.filePath) && !/\.min\.(m|c)?js$/i.test(r.filePath)
      ),
      totalScannedFiles: raw.totalScannedFiles,
    };
    staticScanCache.set(dir, { at: Date.now(), result });
    return result;
  };
  /** Profile-aware symbol slicing (JSX by default, SFC for Vue). */
  const extractSymbol = (source: string, symbol: string) =>
    profile.extractSymbol?.(source, symbol) ?? extractSymbolRange(source, symbol);
  /** Profile-aware syntax pre-flight (JSX by default, SFC for Vue). */
  const validateSource = (filePath: string, source: string): void => {
    if (profile.validateSource) return profile.validateSource(filePath, source);
    parser.parse(source, { sourceType: 'unambiguous', plugins: ['typescript', 'jsx'] });
  };
  type EditRefusal = { ok: false; code: number; message: string; data?: Record<string, unknown> };
  /** The bytes a content edit writes. applyEdit and previewEdit share it, so a preview cannot drift from the edit. */
  const renderEdit = (
    mode: string,
    edit: any,
    resolved: string,
    relPath: string,
    currentBytes: Buffer
  ): { ok: true; bytes: Buffer; syntaxChecked: boolean; relocated?: unknown[] } | EditRefusal => {
    const invalid = (reason: string, message: string): EditRefusal => ({
      ok: false,
      code: ERR_VALIDATION_FAILED,
      message: `VALIDATION_FAILED: ${message}`,
      data: { reason },
    });
    const replacement = edit?.replacement ?? edit?.source;
    const symbol = String(edit?.symbol || '').trim();
    const hunks: any[] = Array.isArray(edit?.hunks) ? edit.hunks : [];
    if (mode === 'patch' && hunks.length === 0) return invalid('hunks_required', 'hunks is required for mode=patch');
    if (mode === 'symbol' && !symbol) return invalid('symbol_required', 'symbol is required for mode=symbol');
    if (mode !== 'patch' && (typeof replacement !== 'string' || (replacement.length === 0 && mode !== 'replace'))) {
      return { ok: false, code: ERR_INVALID_PARAMS, message: `replacement is required for mode=${mode}` };
    }

    let text = String(replacement ?? '');
    let relocated: unknown[] | undefined;
    if (mode === 'patch' || mode === 'symbol') {
      let current: string;
      try {
        current = decodeUtf8Fatal(currentBytes);
      } catch {
        return invalid('invalid_utf8', `file is not valid UTF-8: ${relPath}`);
      }
      if (mode === 'patch') {
        const patched = applyPatchHunks(current, hunks);
        if (!patched.ok) return patched;
        text = patched.text;
        relocated = patched.relocated;
      } else {
        const range = extractSymbol(current, symbol);
        if (!range) {
          const available = listSymbolNames(current, 25);
          const hint = available.length ? ` (available: ${available.join(', ')})` : '';
          return {
            ok: false,
            code: ERR_RESOURCE_NOT_FOUND,
            message: `RESOURCE_NOT_FOUND: symbol ${JSON.stringify(symbol)} not found${hint}`,
            ...(available.length ? { data: { availableSymbols: available } } : {}),
          };
        }
        text = replaceLinesAt(current, range.startLine, range.endLine, text);
      }
    }

    const leak = checkSecretLeak(text);
    if (leak.hasLeak) {
      return { ok: false, code: ERR_SECURITY, message: `SECURITY_VIOLATION: ${leak.reason}`, data: { reason: 'secret_leak' } };
    }
    const syntaxChecked = mode !== 'replace' || /\.(tsx?|jsx?)$/.test(resolved);
    if (syntaxChecked) {
      try {
        validateSource(resolved, text);
      } catch (err: any) {
        return { ok: false, code: ERR_SYNTAX, message: `SYNTAX_ERROR: pre-flight parse failed: ${err?.message ?? err}` };
      }
    }
    const hadBom = currentBytes.length >= 3 && currentBytes[0] === 0xef && currentBytes[1] === 0xbb && currentBytes[2] === 0xbf;
    return {
      ok: true,
      bytes: Buffer.from(hadBom && !text.startsWith('\uFEFF') ? `\uFEFF${text}` : text, 'utf-8'),
      syntaxChecked,
      ...(relocated ? { relocated } : {}),
    };
  };
  /** Request guards of delete/rename; `target` is the resolved rename destination. */
  const checkRemoval = (mode: 'delete' | 'rename', edit: any, resolved: string): { ok: true; target?: string } | EditRefusal => {
    const renameTo = String(edit?.renameTo || '').trim();
    if (mode === 'rename' && !renameTo) {
      return {
        ok: false,
        code: ERR_VALIDATION_FAILED,
        message: 'VALIDATION_FAILED: renameTo is required for mode=rename',
        data: { reason: 'rename_to_required' },
      };
    }
    const replacement = edit?.replacement ?? edit?.source;
    if (replacement !== undefined && String(replacement) !== '') {
      return {
        ok: false,
        code: ERR_VALIDATION_FAILED,
        message: `VALIDATION_FAILED: replacement must be omitted for mode=${mode}`,
        data: { reason: 'replacement_forbidden' },
      };
    }
    if (mode === 'delete') return { ok: true };
    let target: string;
    try {
      target = validateProjectPath(renameTo, rootDir);
    } catch (err: any) {
      return { ok: false, code: ERR_SECURITY, message: err.message };
    }
    if (target === resolved) {
      return {
        ok: false,
        code: ERR_CONFLICT,
        message: 'CONFLICT_DETECTED: rename target equals source path',
        data: { reason: 'target_exists' },
      };
    }
    return { ok: true, target };
  };
  const batchOptions = (edits: unknown[]) => ({
    rootDir,
    edits,
    resolvePath: (rel: string) => validateProjectPath(rel, rootDir),
    syntaxCheck: (text: string, _rel: string, absolute: string) => validateSource(absolute, text),
  });
  // Wire 1.7.0 `mutate.inlineVerify`: the dispatch path exists when a DevServer WS
  // Wire 1.8.0: the capability is advertised per handshake, and only while a page
  // is actually attached — a bridge that exists but has no page cannot answer the
  // probe, so advertising then would be a false claim. The conformance browser run
  // binds its tab before the handshake, which is what makes the case provable.
  const canInlineVerify = !readOnly && Boolean(channel);
  const advertisesInlineVerify = () => {
    try {
      return canInlineVerify && isBrowserConnected();
    } catch {
      return false;
    }
  };
  // applyEdit is the only path that needs the edit engine; warm it in the
  // background so the first mutation does not pay the bundle import.
  setTimeout(() => {
    void loadMcpTools().catch(() => {});
  }, 0);
  const traces: Array<OumvStreamTrace & Record<string, any>> = [];
  const MAX_TRACES = 128;
  let traceSeq = 0;

  let latestSnapshot: ReactBridgeSnapshot | null = null;
  let lastClientSeenAt = 0;

  const pendingObserve = new Map<
    string,
    { resolve: (val: any) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();
  const pendingVerify = new Map<
    string,
    { resolve: (val: any) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();

  const toIsoTimestamp = (value: unknown): string => {
    if (typeof value === 'string' || typeof value === 'number') {
      const parsed = typeof value === 'number' ? value : Date.parse(value);
      if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
    }
    return new Date().toISOString();
  };

  const recordTrace = (trace: Record<string, any>) => {
    if (!trace || typeof trace !== 'object') return;
    // Keep the raw browser fields (url/status/type) for L4 observe and add the
    // canonical stream fields (seq/timestamp/path/statusCode) for SSE and WS.
    const path = String(trace.path ?? trace.route ?? trace.target ?? trace.url ?? '');
    const statusCode = Number(trace.statusCode ?? trace.status ?? 200);
    const durationMs = Number(trace.durationMs ?? trace.duration ?? 0);
    traces.push({
      ...trace,
      seq: ++traceSeq,
      method: String(trace.method ?? trace.action ?? 'BROWSER'),
      path,
      route: String(trace.route ?? path),
      handler: String(trace.handler ?? profile.bridgeName),
      statusCode: Number.isFinite(statusCode) ? statusCode : 200,
      durationMs: Number.isFinite(durationMs) ? durationMs : 0,
      timestamp: toIsoTimestamp(trace.timestamp),
    });
    if (traces.length > MAX_TRACES) traces.shift();
  };

  /** Traces newer than `seq` (SSE `Last-Event-ID` / WS notification cursor). */
  const getTracesSince = (seq: number): OumvStreamTrace[] =>
    traces.filter((trace) => trace.seq > seq);

  // Mutations publish `state` on the same monotonic id space as traces, so SSE
  // `Last-Event-ID` and WS notifications replay both in order (spec §2.3/§2.4).
  const stateEvents: Array<{ seq: number; path: string; version: string; operation: string }> = [];
  const recordState = (path: string, version: string, operation: string) => {
    stateEvents.push({ seq: ++traceSeq, path, version, operation });
    if (stateEvents.length > MAX_TRACES) stateEvents.shift();
  };
  // §2.6 (wire 1.6.0): build/HMR failures the dev server already observes flow
  // on the push transports instead of dying in a swallowed catch block.
  const diagnosticEvents: Array<{ seq: number; diagnostic: Record<string, unknown> }> = [];
  const recordDiagnostic = (diagnostic: Record<string, unknown>) => {
    if (!diagnostic || typeof diagnostic !== 'object') return;
    const entry = {
      seq: ++traceSeq,
      diagnostic: {
        severity: String(diagnostic.severity ?? 'error'),
        source: String(diagnostic.source ?? 'hmr'),
        message: String(diagnostic.message ?? ''),
        ...(diagnostic.file ? { file: String(diagnostic.file) } : {}),
        ...(Number.isFinite(Number(diagnostic.line)) ? { line: Number(diagnostic.line) } : {}),
        ...(diagnostic.tool ? { tool: String(diagnostic.tool) } : {}),
        ts: Date.now(),
      },
    };
    diagnosticEvents.push(entry);
    if (diagnosticEvents.length > MAX_TRACES) diagnosticEvents.shift();
  };
  const getEventsSince = (seq: number) =>
    [
      ...traces
        .filter((trace) => trace.seq > seq)
        .map((trace) => ({ seq: trace.seq, type: 'trace' as const, data: trace as Record<string, unknown> })),
      ...stateEvents
        .filter((event) => event.seq > seq)
        .map((event) => ({
          seq: event.seq,
          type: 'state' as const,
          data: { path: event.path, version: event.version, operation: event.operation },
        })),
      ...diagnosticEvents
        .filter((event) => event.seq > seq)
        .map((event) => ({ seq: event.seq, type: 'diagnostic' as const, data: event.diagnostic })),
    ].sort((a, b) => a.seq - b.seq);

  if (channel) {
    channel.on(`${profile.wsPrefix}-snapshot`, (data: ReactBridgeSnapshot) => {
      if (data && typeof data === 'object') {
        latestSnapshot = data;
        lastClientSeenAt = Date.now();
      }
    });

    channel.on(`${profile.wsPrefix}-trace`, (data: Record<string, any>) => {
      if (data && typeof data === 'object') {
        lastClientSeenAt = Date.now();
        recordTrace(data);
      }
    });

    channel.on(`${profile.wsPrefix}-observe-res`, (data: any) => {
      const pending = data?.requestId ? pendingObserve.get(data.requestId) : null;
      if (pending) {
        clearTimeout(pending.timer);
        pendingObserve.delete(data.requestId);
        if (data.snapshot) {
          latestSnapshot = data.snapshot;
          lastClientSeenAt = Date.now();
        }
        pending.resolve(data);
      }
    });

    channel.on(`${profile.wsPrefix}-verify-res`, (data: any) => {
      const pending = data?.requestId ? pendingVerify.get(data.requestId) : null;
      if (pending) {
        clearTimeout(pending.timer);
        pendingVerify.delete(data.requestId);
        lastClientSeenAt = Date.now();
        pending.resolve(data);
      }
    });
  }

  const isBrowserConnected = () =>
    Boolean(latestSnapshot) || (lastClientSeenAt > 0 && Date.now() - lastClientSeenAt < 60_000);

  // §7.4: the last tab that answered is the only one a command may target;
  // without it every open tab executes the action and the first reply wins.
  const targetTabId = () => {
    const id = (latestSnapshot as Record<string, any> | null)?.tabId;
    return typeof id === 'string' && id ? id : undefined;
  };

  const requestFreshBrowserObserve = async (timeoutMs = 800): Promise<void> => {
    if (!channel || !isBrowserConnected()) return;
    const requestId = crypto.randomUUID();
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        pendingObserve.delete(requestId);
        resolve();
      }, timeoutMs);
      pendingObserve.set(requestId, {
        resolve: () => resolve(),
        reject: () => resolve(),
        timer,
      });
      channel.send(`${profile.wsPrefix}-observe`, { requestId, ...(targetTabId() ? { tabId: targetTabId() } : {}) });
    });
  };

  const requestBrowserVerify = async (
    target: string,
    action: string,
    payload?: unknown,
    timeoutMs = 4000
  ): Promise<any> => {
    if (!channel || !isBrowserConnected()) {
      return {
        status: 'failed',
        errorCode: ERR_RUNTIME_UNAVAILABLE,
        error: `No live browser tab connected to Vite DevServer. Open the app URL in a browser to verify ${profile.displayName} actions live.`,
      };
    }
    const requestId = crypto.randomUUID();
    return await new Promise<any>((resolve) => {
      const timer = setTimeout(() => {
        pendingVerify.delete(requestId);
        resolve({
          status: 'failed',
          errorCode: ERR_RUNTIME_UNAVAILABLE,
          error: 'Timed out waiting for live browser verification response.',
        });
      }, timeoutMs);
      pendingVerify.set(requestId, {
        resolve,
        reject: (err) =>
          resolve({ status: 'failed', errorCode: ERR_INTERNAL, error: err.message }),
        timer,
      });
      channel.send(`${profile.wsPrefix}-verify`, {
        requestId,
        target,
        action,
        payload,
        ...(targetTabId() ? { tabId: targetTabId() } : {}),
      });
    });
  };

  type VerifyOutcome =
    | { ok: true; result: Record<string, unknown> }
    | { ok: false; error: { code: number; message: string; data?: Record<string, unknown> } };

  const pickBrowserTelemetry = (raw: any): Record<string, unknown> | undefined => {
    if (!raw || typeof raw !== 'object') return undefined;
    const asNum = (v: any) => (Number.isFinite(Number(v)) ? Number(v) : 0);
    const errors = Array.isArray(raw.errors)
      ? raw.errors.slice(0, 10).map((e: any) => ({ message: String(e?.message || '').slice(0, 200), timestamp: asNum(e?.timestamp) }))
      : [];
    const networkErrors = Array.isArray(raw.networkErrors)
      ? raw.networkErrors.slice(0, 20).map((e: any) => ({ url: String(e?.url || '').slice(0, 300), method: String(e?.method || 'GET'), status: asNum(e?.status) }))
      : [];
    const ls = raw.layoutShift && typeof raw.layoutShift === 'object' ? raw.layoutShift : {};
    const aria = raw.aria && typeof raw.aria === 'object' ? raw.aria : {};
    const out: Record<string, unknown> = {
      errors,
      networkErrors,
      layoutShift: { count: asNum(ls.count), totalValue: asNum(ls.totalValue), maxValue: asNum(ls.maxValue) },
      aria: { landmarks: asNum(aria.landmarks), liveRegions: asNum(aria.liveRegions), invalidFields: asNum(aria.invalidFields), unlabeledInteractive: asNum(aria.unlabeledInteractive) },
    };
    while ((errors.length > 0 || networkErrors.length > 0) && JSON.stringify(out).length > 4096) {
      if (networkErrors.length > errors.length) networkErrors.pop();
      else errors.pop();
    }
    return out;
  };

  /** The bridge dispatches an event and sees no response or full state, so `expect` cannot be evaluated here. */
  const uncheckedExpect = (...expectations: unknown[]): { assertionStatus?: 'not_checked' } =>
    expectations.some((expect) => expect && typeof expect === 'object' && Object.keys(expect).length > 0)
      ? { assertionStatus: 'not_checked' }
      : {};

  /**
   * Wire 1.7.0: the oumv/verify implementation, shared by the `oumv/verify`
   * method and `applyEdit.verify`. A failure is an error value, never a thrown
   * exception, so an inline caller can report it beside a kept edit.
   */
  const verifyOutcome = async (params: any): Promise<VerifyOutcome> => {
    const target = String(params?.target || params?.componentId || '').trim();
    const action = String(params?.action || 'click').trim();
    const steps = Array.isArray(params?.steps) ? params.steps : [];
    if (!target && steps.length === 0) {
      return { ok: false, error: { code: ERR_INVALID_PARAMS, message: 'target is required for oumv/verify' } };
    }

    if (steps.length > 0) {
      const results: Array<{ target: string; action: string; statusCode: number; status: string; responseBody: unknown; assertionStatus?: string }> = [];
      let total = 0;
      let lastTelemetry: Record<string, unknown> | undefined;
      for (const step of steps) {
        const stepTarget = String(step?.target || '').trim();
        if (!stepTarget) {
          return { ok: false, error: { code: ERR_INVALID_PARAMS, message: 'every verify step needs a target' } };
        }
        const stepAction = String(step?.action || 'click').trim();
        const stepRes = await requestBrowserVerify(stepTarget, stepAction, step?.payload);
        if (stepRes.errorCode) {
          return { ok: false, error: { code: stepRes.errorCode, message: stepRes.error } };
        }
        const stepMs = Number(stepRes.durationMs ?? 0);
        total += stepMs;
        const stepTelemetry = pickBrowserTelemetry(stepRes.browserTelemetry);
        if (stepTelemetry) lastTelemetry = stepTelemetry;
        results.push({
          target: stepRes.target || stepTarget,
          action: stepAction,
          statusCode: stepRes.status === 'failed' ? 500 : 200,
          status: stepRes.status === 'failed' ? 'failed' : 'passed',
          responseBody: stepRes.diff ?? {},
          ...uncheckedExpect(step?.expect),
        });
      }
      const last = results[results.length - 1];
      // A multi-step scenario passes only when every step passed; reporting
      // `passed` for a scenario with a failed step claimed a verification that
      // never happened (Go/Vue already answer the failed status).
      const failedStep = results.find((step) => step.status !== 'passed');
      const unchecked = uncheckedExpect(params?.expect, ...steps.map((step: any) => step?.expect));
      return {
        ok: true,
        result: {
          status: failedStep ? 'failed' : 'passed',
          ...unchecked,
          target: target || last.target,
          statusCode: last.statusCode,
          steps: results,
          diff: { stepCount: results.length },
          timings: { t_action_ms: total, t_schema_ms: 0, t_propagation_ms: 0, t_dom_ms: 0, t_total_ms: total },
          durationMs: total,
          scope: {
            dispatch: 'browser',
            checked: [
              ...results.map((step) => `${step.target}:${step.action}`),
              'ordered browser-bridge dispatch',
            ],
            notExecuted: ['native OS events', 'real network', ...(unchecked.assertionStatus ? ['expect assertions'] : [])],
            notSupported: ['multi-tab coordination'],
          },
          ...(lastTelemetry ? { browserTelemetry: lastTelemetry } : {}),
        },
      };
    }

    const verifyRes = await requestBrowserVerify(target, action, params?.payload);
    if (verifyRes.errorCode) {
      return { ok: false, error: { code: verifyRes.errorCode, message: verifyRes.error } };
    }
    if (verifyRes.status === 'failed') {
      return {
        ok: false,
        error: { code: ERR_ACTION_NOT_FOUND, message: verifyRes.error || 'Verification failed' },
      };
    }
    const totalMs = Number(verifyRes.durationMs ?? 0);
    const actionMs = Number(verifyRes.latency?.actionMs ?? 0);
    const domMs = Number(Math.max(0, totalMs - actionMs).toFixed(2));
    const browserTelemetry = pickBrowserTelemetry(verifyRes.browserTelemetry);
    const unchecked = uncheckedExpect(params?.expect);
    return {
      ok: true,
      result: {
        status: 'passed',
        ...unchecked,
        target: verifyRes.target || target,
        componentId: params?.componentId || verifyRes.target || target,
        action: verifyRes.action || action,
        diff: verifyRes.diff || {},
        surfaceDiff: verifyRes.surfaceDiff || [],
        timings: {
          t_action_ms: actionMs,
          t_schema_ms: 0,
          t_propagation_ms: 0,
          t_dom_ms: domMs,
          t_total_ms: totalMs,
        },
        durationMs: totalMs,
        scope: {
          dispatch: 'browser',
          checked: [`${target}:${action}`, 'browser bridge dispatch (synthetic events)'],
          notExecuted: ['native OS events', 'real network', ...(unchecked.assertionStatus ? ['expect assertions'] : [])],
          notSupported: ['multi-tab coordination'],
        },
        latency: verifyRes.latency,
        ...(browserTelemetry ? { browserTelemetry } : {}),
        evidence: {
          provenance: 'runtime',
          sourceAdapter: profile.sourceAdapter,
          confidence: 'confirmed',
        },
      },
    };
  };

  /**
   * Wire 1.7.0 `applyEdit.verify`: after a successful write, run the caller's
   * oumv/verify request in the same call. The payload gains exactly one of
   * `verify` (the normal result) or `verifyError` ({code, message, data?}); the
   * edit is never rolled back because the probe failed or could not run.
   */
  const attachInlineVerify = async (
    editParams: any,
    payload: Record<string, unknown>
  ): Promise<Record<string, unknown>> => {
    if (editParams?.verify === undefined || editParams?.verify === null) return payload;
    if (!canInlineVerify) {
      return {
        ...payload,
        verifyError: {
          code: ERR_METHOD_NOT_FOUND,
          message:
            'METHOD_NOT_FOUND: oumv/verify is not available in this runtime; this controller has no in-process verify dispatcher',
          data: { reason: 'inline_verify_unavailable' },
        },
      };
    }
    if (typeof editParams.verify !== 'object' || Array.isArray(editParams.verify)) {
      return {
        ...payload,
        verifyError: {
          code: ERR_INVALID_PARAMS,
          message: 'INVALID_PARAMS: applyEdit.verify must be an oumv/verify request object',
          data: { reason: 'verify_invalid' },
        },
      };
    }
    const out = await (async () => {
      if (isBrowserConnected()) {
        const startTs = Number(latestSnapshot?.timestamp || 0);
        const deadline = Date.now() + 350;
        while (Date.now() < deadline) {
          if (Number(latestSnapshot?.timestamp || 0) > startTs) break;
          await new Promise((r) => setTimeout(r, 25));
        }
      }
      return verifyOutcome(editParams.verify);
    })();
    return out.ok ? { ...payload, verify: out.result } : { ...payload, verifyError: out.error };
  };

  const getMergedContracts = (): OumvContractRecord[] => {
    const byId = new Map<string, OumvContractRecord>();
    for (const c of listOUMVComponentContracts()) {
      byId.set(c.componentId, c);
    }
    for (const c of readSidecarContracts(rootDir, profile.sourceAdapter)) {
      byId.set(c.componentId, c);
    }
    for (const c of latestSnapshot?.contracts || []) {
      byId.set(c.componentId, c);
    }
    return Array.from(byId.values());
  };

  const rpcSuccess = (id: any, result: any) => ({
    statusCode: 200,
    body: { jsonrpc: '2.0', id: id ?? null, result },
  });

  const rpcError = (id: any, code: number, message: string, data?: any, statusCode = 200) => ({
    statusCode,
    body: {
      jsonrpc: '2.0',
      id: id ?? null,
      error: { code, message, ...(data !== undefined ? { data } : {}) },
    },
  });

  const sessions = new Map<string, number>();
  /** Wire 1.11.0: sessionId -> sha256 of the auth token it was issued to. */
  const sessionBindings = new Map<string, string>();

  /**
   * §3.2 (wire 1.8.0): per-session request budget -> {limit, windowStart, used}.
   * A refused call never reaches the method; handshake is never charged.
   */
  const rateBudgets = new Map<string, { limit: number; windowStart: number; used: number }>();

  /**
   * §3 idempotent retries (wire 1.6.0): scoped per controller instance so
   * multiple workspaces in one process never share cache entries.
   */
  const idempotencyCache = new Map<string, Record<string, unknown>>();
  /** §3 (wire 1.11.0): session:key -> sha256 of the request params it answered. */
  const idempotencyKeys = new Map<string, string>();

  /** Bounded session/rate/idempotency state (audit Low). */
  const MAX_SESSIONS = 512;
  const MAX_IDEMPOTENCY_ENTRIES = 256;

  function pruneSessions(): void {
    const now = Date.now();
    for (const [id, expiresAt] of sessions) {
      if (now > expiresAt) {
        sessions.delete(id);
        sessionBindings.delete(id);
        rateBudgets.delete(id);
      }
    }
  }

function realWorkspaceRoot(rootDir: string): string {
  try {
    return fs.realpathSync(rootDir);
  } catch {
    return path.resolve(rootDir);
  }
}

function rememberIdempotentResult(scope: string, payload: Record<string, unknown>): void {
  idempotencyCache.set(scope, payload);
  while (idempotencyCache.size > MAX_IDEMPOTENCY_ENTRIES) {
    const oldest = idempotencyCache.keys().next().value as string | undefined;
    if (!oldest) break;
    idempotencyCache.delete(oldest);
    idempotencyKeys.delete(oldest);
  }
}

/** §4.1 result versioning: skip-list for the workspace inventory walk. */
const DIGEST_SKIP_DIRS = new Set([
  'node_modules', 'dist', 'build', 'public', 'backups', 'graphify-out',
  '.git', '.tokensafe', '.oumv', '.claude', '.worktrees', '.bun-cache',
  'coverage', '.next', '.cache', '.turbo', '.output',
]);

  function globToRegExp(pattern: string): RegExp {
    const collapsed = pattern.replace(/\*+/g, '*');
    const escaped = collapsed.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
    return new RegExp(`^${escaped}$`, 'i');
  }

/** .gitignore rules split into bare basename matchers and relative-path matchers. */
function digestIgnoredPatterns(rootDir: string): {
  names: Set<string>;
  globs: RegExp[];
  relPaths: Set<string>;
  relGlobs: RegExp[];
} {
  const names = new Set<string>();
  const globs: RegExp[] = [];
  const relPaths = new Set<string>();
  const relGlobs: RegExp[] = [];
  try {
    const text = fs.readFileSync(path.join(rootDir, '.gitignore'), 'utf-8');
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('#') || line.startsWith('!')) continue;
      const anchored = line.startsWith('/');
      const cleaned = line.replace(/^\/+/, '').replace(/\/+$/, '');
      if (!cleaned) continue;
      const hasSlash = cleaned.includes('/') || anchored;
      if (hasSlash) {
        if (/[*?[\]]/.test(cleaned)) {
          relGlobs.push(globToRegExp(cleaned));
        } else {
          relPaths.add(cleaned);
        }
      } else if (/[*?[\]]/.test(cleaned)) {
        globs.push(globToRegExp(cleaned));
      } else {
        names.add(cleaned);
      }
    }
  } catch {}
  return { names, globs, relPaths, relGlobs };
}

/**
 * §4.1 result versioning (wire 1.6.0): a sha256 over the workspace inventory
 * (relative path, size, mtime). The walk is cached until the dev server's
 * watcher reports a change (or 500 ms pass, for a watcher that missed one):
 * recomputing a whole monorepo per observe put the walk on the event loop.
 */
  const DIGEST_CACHE_TTL_MS = 500;
  /** Instance-scoped workspace digest cache. */
  const digestCache = new Map<string, { at: number; token: string }>();

  /** Drops the cached digest for a workspace (called for every watcher event). */
  function invalidateWorkspaceDigest(dir: string): void {
    digestCache.delete(dir);
  }

  function workspaceDigest(dir: string): string {
    const cached = digestCache.get(dir);
    if (cached && Date.now() - cached.at < DIGEST_CACHE_TTL_MS) return cached.token;
    const ignored = digestIgnoredPatterns(dir);
    const entries: string[] = [];
    const isIgnoredRel = (rel: string): boolean => {
      if (ignored.relPaths.has(rel)) return true;
      for (const p of ignored.relPaths) {
        if (rel.startsWith(p + '/')) return true;
      }
      return ignored.relGlobs.some((rx) => rx.test(rel));
    };
    const walk = (cur: string): void => {
      let children: fs.Dirent[];
      try {
        children = fs.readdirSync(cur, { withFileTypes: true });
      } catch {
        return;
      }
      for (const child of children) {
        if (ignored.names.has(child.name) || ignored.globs.some((rx) => rx.test(child.name))) continue;
        const full = path.join(cur, child.name);
        if (child.isSymbolicLink()) continue;
        const rel = path.relative(dir, full).split(path.sep).join('/');
        if (isIgnoredRel(rel)) continue;
        if (child.isDirectory()) {
          if (!DIGEST_SKIP_DIRS.has(child.name)) walk(full);
          continue;
        }
        // Process-local artifacts are not source: a db journal or a log file
        // rewrites itself on every request and would make the token flap.
        if (/\.(db|db-wal|db-shm|sqlite3?|sqlite-wal|sqlite-shm|log)$/i.test(child.name)) continue;
        try {
          const stat = fs.lstatSync(full);
          if (!stat.isFile()) continue;
          entries.push(`${rel}:${stat.size}:${stat.mtimeMs}`);
        } catch {
          // an unreadable entry contributes nothing
        }
      }
    };
    walk(dir);
    entries.sort();
    const token = 'sha256:' + crypto.createHash('sha256').update(entries.join('\n')).digest('hex');
    digestCache.set(dir, { at: Date.now(), token });
    return token;
  }
  const SESSION_TTL_SECONDS = 3600;
  // §3.2 (wire 1.8.0): default per-session request budget. A client may ask for a
  // stricter one; it can never loosen it.
  const RATE_LIMIT_REQUESTS = 600;
  const RATE_WINDOW_SECONDS = 60;

  /** Canonical envelope for every method: extras belong inside `data`, never beside it. */
  const normalizeResult = (method: string, out: { statusCode: number; body: any }) => {
    const result = out?.body?.result;
    if (!result || typeof result !== 'object' || Array.isArray(result)) return out;
    if (method === 'oumv/observe') {
      // §4.1 `workspaceVersion`/`unchanged` are envelope fields: they stay beside
      // `data`, never folded into it (the freshness token must be addressable).
      const { level, format, data, tokenEstimate, evidence, workspaceVersion, unchanged, ...rest } =
        result as Record<string, any>;
      const mergedData: Record<string, any> = {
        ...(data && typeof data === 'object' ? data : {}),
        ...rest,
      };
      // Avoid embedding a duplicate JSON string inside data.payload when format === 'json'.
      if (format === 'json') {
        delete mergedData.payload;
      }
      const hasData = Object.keys(mergedData).length > 0;
      const computedTokenEstimate = hasData
        ? Math.ceil(JSON.stringify(mergedData).length / 4)
        : tokenEstimate;
      return {
        ...out,
        body: {
          ...out.body,
          result: {
            level,
            format,
            // Per-level `data` is the profile's extension point (schema: no
            // additionalProperties restriction there), so browser/static metadata
            // lives there instead of beside the envelope.
            // An empty payload is omitted: the §4.1 short envelope carries no data.
            ...(hasData ? { data: mergedData } : {}),
            // `payload` is the deprecated §4.6 alias for `data`; emitting both
            // doubled every observation without adding information.
            ...(computedTokenEstimate !== undefined ? { tokenEstimate: computedTokenEstimate } : {}),
            ...(evidence ? { evidence } : {}),
            ...(workspaceVersion !== undefined ? { workspaceVersion } : {}),
            ...(unchanged !== undefined ? { unchanged } : {}),
          },
        },
      };
    }
    if (method === 'oumv/understand') {
      const { query, target, impact, causality, workspaceVersion, unchanged, ...rest } =
        result as Record<string, any>;
      const narrowed: Record<string, any> = { query, target };
      if (impact) narrowed.impact = { ...impact, ...rest };
      else if (causality) narrowed.causality = { ...causality, ...rest };
      else if (rest && Object.keys(rest).length) narrowed.impact = { ...rest };
      // §4.1: the freshness token is an envelope field, mirroring observe.
      if (workspaceVersion !== undefined) narrowed.workspaceVersion = workspaceVersion;
      if (unchanged !== undefined) narrowed.unchanged = unchanged;
      return { ...out, body: { ...out.body, result: narrowed } };
    }
    if (method === 'oumv/getSource' && 'filePath' in (result as Record<string, any>)) {
      const { filePath, ...rest } = result as Record<string, any>;
      void filePath;
      return { ...out, body: { ...out.body, result: rest } };
    }
    return out;
  };

  const dispatchRpc = async (payload: any): Promise<{ statusCode: number; body: any }> => {
    const { id, method, params = {} } = payload || {};

    // §2.1 (revision v1.20): the id is a string, number or null; params is an object.
    if (id !== undefined && id !== null && typeof id !== 'string' && typeof id !== 'number') {
      return rpcError(null, -32600, 'INVALID_REQUEST: id must be a string, number or null');
    }
    if (
      payload &&
      Object.prototype.hasOwnProperty.call(payload, 'params') &&
      (payload.params === null || typeof payload.params !== 'object' || Array.isArray(payload.params))
    ) {
      return rpcError(id, -32602, 'INVALID_PARAMS: params must be an object');
    }

    // §2.2/§2.1: a body without a method is an invalid request, not an unknown method.
    if (!method || typeof method !== 'string') {
      return rpcError(id, -32600, 'INVALID_REQUEST: method is required');
    }

    // §8.5 (read-only deployment): the mutating methods are absent from the
    // registry, so the answer is -32601 before any sessionId validation — a
    // stale token must not turn absence into -32011 (or -32007).
    if (readOnly && isReadOnlyAbsentMethod(method)) {
      return rpcError(id, ERR_METHOD_NOT_FOUND, `Method not found: ${method}`);
    }

    // Wire 1.11.0: a metered runtime requires a handshake session on every call.
    if (method === 'oumv/disconnect') {
      const closing = String(params.sessionId || '');
      const bound = sessionBindings.get(closing);
      if (bound !== undefined && bound !== credentialBinding) {
        return rpcError(
          id,
          ERR_PERMISSION_DENIED,
          'PERMISSION_DENIED: session belongs to a different credential binding',
          { reason: 'session_binding_mismatch' }
        );
      }
      const closed = sessions.delete(closing);
      sessionBindings.delete(closing);
      rateBudgets.delete(closing);
      return rpcSuccess(id, { closed });
    }
    if (method !== 'oumv/handshake' && method !== 'handshake') {
      const sessionId = String(params.sessionId || '');
      if (!sessionId) {
        return rpcError(
          id,
          ERR_VALIDATION_FAILED,
          'VALIDATION_FAILED: sessionId is required by a runtime that meters calls — run oumv/handshake first',
          { reason: 'session_required' }
        );
      }
      const expiresAt = sessions.get(sessionId);
      if (!expiresAt || Date.now() > expiresAt) {
        sessions.delete(sessionId);
        sessionBindings.delete(sessionId);
        rateBudgets.delete(sessionId);
        return rpcError(
          id,
          ERR_VALIDATION_FAILED,
          'VALIDATION_FAILED: unknown or expired sessionId — re-run oumv/handshake',
          { reason: 'session_expired', sessionId: params.sessionId }
        );
      }
      if (sessionBindings.get(sessionId) !== credentialBinding) {
        // Do not evict the legitimate session on a credential binding mismatch.
        return rpcError(
          id,
          ERR_VALIDATION_FAILED,
          'VALIDATION_FAILED: session credential binding mismatch — re-run oumv/handshake',
          { reason: 'session_expired', sessionId: params.sessionId }
        );
      }
      // §3.2 (wire 1.8.0): the budget is charged after validation (an expired session
      // is -32011, never -32012) and before dispatch, so a refused call never runs.
      const budget = rateBudgets.get(String(params.sessionId));
      if (budget && budget.limit > 0) {
        const now = Date.now();
        if (now - budget.windowStart >= RATE_WINDOW_SECONDS * 1000) {
          budget.windowStart = now;
          budget.used = 0;
        }
        if (budget.used >= budget.limit) {
          return rpcError(
            id,
            ERR_RATE_LIMITED,
            'RATE_LIMITED: per-session request limit exhausted — retry after the hint',
            { reason: 'rate_limited', retryAfterMs: Math.max(budget.windowStart + RATE_WINDOW_SECONDS * 1000 - now, 1) }
          );
        }
        budget.used += 1;
      }
    }

    switch (method) {
      case 'oumv/handshake':
      case 'handshake': {
        // §11: serve our own MINOR and every earlier one; another MAJOR or malformed semver is -32006.
        const requestedVersion = String(params?.protocolVersion ?? '').trim();
        if (requestedVersion) {
          const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(requestedVersion);
          const major = match ? Number(match[1]) : Number.NaN;
          const minor = match ? Number(match[2]) : Number.NaN;
          if (!match || !Number.isInteger(major) || !Number.isInteger(minor) || major !== 1 || minor < 0 || minor > 11) {
            return rpcError(
              id,
              ERR_UNSUPPORTED,
              `UNSUPPORTED_CAPABILITY: protocol version ${requestedVersion} (this runtime serves 1.11.0)`,
            );
          }
        }
        pruneSessions();
        if (sessions.size >= MAX_SESSIONS) {
          return rpcError(
            id,
            ERR_RATE_LIMITED,
            'RATE_LIMITED: active session limit reached — disconnect an unused session and retry',
            { reason: 'session_limit_reached', retryAfterMs: 1000 }
          );
        }
        const sessionId = `sess-${crypto.randomBytes(8).toString('hex')}`;
        // Wire 1.5.0: honour a client-requested lifetime, clamped to [1, 86400].
        const rawTtl = Number(params?.sessionTtlSeconds);
        const grantedTtl =
          Number.isFinite(rawTtl) && rawTtl > 0 ? Math.min(Math.max(Math.floor(rawTtl), 1), 86400) : SESSION_TTL_SECONDS;
        sessions.set(sessionId, Date.now() + grantedTtl * 1000);
        sessionBindings.set(sessionId, credentialBinding);
        // Wire 1.8.0: the client may ask for a stricter budget; it can never loosen
        // the default, and the granted value is what it may rely on.
        const rawLimit = Number(params?.rateLimitRequests);
        const grantedLimit =
          Number.isFinite(rawLimit) && rawLimit > 0
            ? Math.min(Math.max(Math.floor(rawLimit), 1), RATE_LIMIT_REQUESTS)
            : RATE_LIMIT_REQUESTS;
        rateBudgets.set(sessionId, { limit: grantedLimit, windowStart: Date.now(), used: 0 });
        // §8.5 (read-only deployment, wire 1.6.0): the mutating methods are not
        // registered, so the handshake advertises `readOnly: true` and omits
        // `mutate`/`verify`. The shipped default profile stays read-write.
        const capabilities: Record<string, any> = {
          ...(readOnly ? { readOnly: true } : {}),
          observe: { levels: ['L0', 'L1', 'L2', 'L3', 'L4'], formats: ['yaml', 'json'] },
          understand: { causality: true, signalsGraph: false, impactAnalysis: true },
          ...(readOnly
            ? {}
            : {
                // Wire 1.6.0: preview advertises the §4.4 dry-run (same guard order, no write).
                // Wire 1.7.0: inlineVerify only when this controller can dispatch
                // an oumv/verify request in-process (a DevServer bridge exists);
                // a read-only deployment never advertises mutate at all.
                mutate: {
                  occ: true,
                  syntaxGuard: true,
                  ephemeralDispatch: true,
                  preview: true,
                  multiFile: true,
                  ...(advertisesInlineVerify() ? { inlineVerify: true } : {}),
                },
                verify: { multiMetric: true, surfaceDiff: true, build: true },
              }),
          // Wire 1.6.0: §14.1 symbol search over the static discovery index.
          index: { symbols: true },
          // Wire 1.5.0/1.6.0: TTL negotiation, best-effort cancel, idempotent retries.
          // §3 idempotency replays applyEdit/previewEdit results, so a read-only
          // deployment (no mutating methods) must not advertise it: the capability
          // case would otherwise call a method that answers -32601.
          sessions: { ttlSeconds: true, cancel: true, idempotency: !readOnly, rateLimit: true },
        };
        // §3.1: narrow the advertised set to the client's request; an empty
        // intersection stays empty instead of being widened back.
        const requested = params?.requestedCapabilities;
        if (requested && typeof requested === 'object') {
          if (Array.isArray(requested.observe?.levels)) {
            capabilities.observe.levels = capabilities.observe.levels.filter((level: string) => requested.observe.levels.includes(level));
          }
          if (Array.isArray(requested.observe?.formats)) {
            capabilities.observe.formats = capabilities.observe.formats.filter((format: string) => requested.observe.formats.includes(format));
          }
          const narrowBooleans = (targetObj: Record<string, any> | undefined, reqObj: unknown) => {
            if (!targetObj || !reqObj || typeof reqObj !== 'object') return;
            for (const key of Object.keys(targetObj)) {
              if (typeof targetObj[key] === 'boolean' && (reqObj as Record<string, any>)[key] === false) {
                targetObj[key] = false;
              }
            }
          };
          narrowBooleans(capabilities.understand, requested.understand);
          narrowBooleans(capabilities.mutate, requested.mutate);
          narrowBooleans(capabilities.verify, requested.verify);
          narrowBooleans(capabilities.index, requested.index);
          narrowBooleans(capabilities.sessions, requested.sessions);
        }
        return rpcSuccess(id, {
          protocolVersion: '1.11.0',
          negotiatedVersion: requestedVersion || '1.11.0',
          profile: 'frontend',
          sessionId,
          ttlSeconds: grantedTtl,
          rateLimit: { requests: grantedLimit, windowSeconds: RATE_WINDOW_SECONDS },
          runtimeInfo: {
            name: profile.runtimeName,
            version: runtimeVersion,
            framework: profile.runtimeLabel,
            workspaceRoot: realWorkspaceRoot(options.rootDir),
          },
          capabilities,
        });
      }

      case 'oumv/observe': {

        // §4.1 result versioning (wire 1.6.0): the ifVersion handshake runs before
        // any scan, so a fresh caller pays nothing and a stale one is told to refetch.
        const observeWorkspaceVersion = workspaceDigest(rootDir);
        const observeIfVersion = typeof params?.ifVersion === 'string' ? params.ifVersion.trim() : '';
        if (observeIfVersion) {
          if (observeIfVersion !== observeWorkspaceVersion) {
            return rpcError(
              id,
              ERR_STALE_RESOURCE_VERSION,
              `STALE_RESOURCE_VERSION: the workspace changed since the caller's snapshot (expected ${observeIfVersion}, current is ${observeWorkspaceVersion}) — refetch without ifVersion`,
              { reason: 'stale_version', current: observeWorkspaceVersion, expected: observeIfVersion }
            );
          }
          return rpcSuccess(id, {
            level: String(params?.level || 'L0').toUpperCase(),
            format: String(params?.format || 'json').toLowerCase(),
            unchanged: true,
            workspaceVersion: observeWorkspaceVersion,
          });
        }
        const observeRespond = (payload: any) => rpcSuccess(id, { ...payload, workspaceVersion: observeWorkspaceVersion });
        const level = String(params?.level || 'L0').toUpperCase();
        if (!['L0', 'L1', 'L2', 'L3', 'L4'].includes(level)) {
          return rpcError(id, ERR_UNSUPPORTED, `UNSUPPORTED_CAPABILITY: unknown observe level ${level}`);
        }
        const defaultFormat = level === 'L0' || level === 'L1' ? 'yaml' : 'json';
        const format = String(params?.format || defaultFormat).toLowerCase() as 'yaml' | 'json' | 'sexp';
        const target = String(params?.componentId || params?.target || '').trim();
        const rawPathParam = typeof params?.path === 'string' ? params.path.trim() : '';
        const normalizeRel = (p: string) =>
          path.posix.normalize(p.replace(/\\/g, '/')).replace(/^\.\//, '');
        const normalizePathFilter = (raw: string): string => {
          const trimmed = raw.trim();
          if (!trimmed) return '';
          const norm = (p: string) => p.replace(/\\/g, '/');
          if (path.isAbsolute(trimmed)) {
            const abs = norm(path.resolve(trimmed));
            const realAbs = norm(realWorkspaceRoot(trimmed));
            const rootNorm = norm(path.resolve(rootDir));
            const realRootNorm = norm(realWorkspaceRoot(rootDir));
            for (const [candidate, base] of [
              [abs, rootNorm],
              [abs, realRootNorm],
              [realAbs, rootNorm],
              [realAbs, realRootNorm],
            ] as const) {
              if (candidate === base || candidate.startsWith(base + '/')) {
                return normalizeRel(path.relative(base, candidate));
              }
            }
            return normalizeRel(abs);
          }
          return normalizeRel(trimmed);
        };
        const pathFilter = rawPathParam ? normalizePathFilter(rawPathParam) : '';
        const rawLimit = Number(params?.limit);
        const hasFilter = target.length > 0 || pathFilter.length > 0;
        const itemLimit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 100) : hasFilter ? 50 : 25;
        const staticLimit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 100) : hasFilter ? 50 : 15;
        const now = Date.now();

        if (isBrowserConnected() && (level === 'L0' || level === 'L1' || level === 'L2' || level === 'L4')) {
          await requestFreshBrowserObserve();
        }

        const snap = latestSnapshot;
        const staticRes = scanStatic(rootDir);
        const contracts = getMergedContracts();

        if (level === 'L0') {
          const pulse = snap
            ? {
                level: 'L0' as const,
                framework: profile.framework,
                browserConnected: true,
                route: snap.route,
                mountedCount: snap.mountedComponents.length,
                mounted: snap.mountedComponents.slice(0, 15).map((c) => c.name),
                elements: snap.elementCount,
                interactiveCount: snap.interactiveSurface.length,
                errors: snap.errorsCount,
                traces: traces.length,
                staticComponentsCount: staticRes.components.length,
                // An empty mounted list on a page with elements is a collector
                // miss, not an empty app: say so instead of implying L0 saw no
                // components (2026-12-16: elements=1102, mountedCount=0).
                ...(snap.mountedComponents.length === 0 && snap.elementCount > 0
                  ? {
                      note:
                        'browser bridge is connected and the page rendered ' +
                        snap.elementCount +
                        ' elements, but no React fiber was found under the mount node; ' +
                        'mounted is empty because the collector could not reach the root, ' +
                        'not because nothing is mounted (production build disables React dev hooks?)',
                    }
                  : {}),
                evidence: {
                  provenance: 'runtime' as const,
                  sourceAdapter: profile.sourceAdapter,
                  confidence: 'confirmed' as const,
                },
              }
            : {
                level: 'L0' as const,
                framework: profile.framework,
                browserConnected: false,
                route: '/',
                mounted: [] as string[],
                elements: 0,
                errors: 0,
                staticComponentsCount: staticRes.components.length,
                staticFilesScanned: staticRes.totalScannedFiles,
                note: profile.devServerNote,
                evidence: {
                  provenance: 'static' as const,
                  sourceAdapter: profile.sourceAdapter,
                  confidence: 'confirmed' as const,
                },
              };

          const payloadStr =
            format === 'yaml'
              ? `level: L0\nframework: ${profile.framework}\nbrowserConnected: ${pulse.browserConnected}\nroute: ${pulse.route}\nmounted: [${(pulse.mounted || []).join(', ')}]\nelements: ${pulse.elements}\nerrors: ${pulse.errors}\nstaticComponents: ${pulse.staticComponentsCount}\n`
              : undefined;

          return observeRespond({
            ...pulse,
            format,
            ...(payloadStr !== undefined ? { payload: payloadStr } : {}),
            timestamp: now,
            // Preserve result.data.evidence for existing Solid/L0 consumers without duplicating all pulse fields.
            data: { evidence: pulse.evidence },
          });
        }

        if (level === 'L1') {
          const filterLower = target.toLowerCase();
          const pathFilterLower = pathFilter.toLowerCase();
          const allMatchingStatic = staticRes.components.filter((c) => {
            const relNorm = normalizeRel(c.filePath);
            if (pathFilter) {
              const exactPathMatch = relNorm === pathFilter || relNorm.toLowerCase() === pathFilterLower;
              if (!exactPathMatch) return false;
              return (
                !filterLower ||
                c.name.toLowerCase().includes(filterLower) ||
                relNorm.toLowerCase().includes(filterLower)
              );
            }
            return (
              !filterLower ||
              c.name.toLowerCase().includes(filterLower) ||
              relNorm.toLowerCase().includes(filterLower)
            );
          });
          const staticPage = pageSlice(allMatchingStatic, params?.limit, params?.cursor);
          const staticComponents = allMatchingStatic.slice(0, staticLimit);
          const matchingRoutes = pathFilter
            ? staticRes.routes.filter((r) => {
                const relNorm = normalizeRel(r.filePath);
                return relNorm === pathFilter || relNorm.toLowerCase() === pathFilterLower;
              })
            : staticRes.routes;
          const allMounted = snap
            ? snap.mountedComponents.filter((c) => {
                if (pathFilter) {
                  if (!c.source?.fileName) return false;
                  const srcNorm = normalizePathFilter(c.source.fileName);
                  if (srcNorm !== pathFilter && srcNorm.toLowerCase() !== pathFilterLower) return false;
                }
                return !filterLower || c.name.toLowerCase().includes(filterLower);
              })
            : [];
          const matchingMountedNames = new Set(allMounted.map((c) => c.name));
          const allElements = snap
            ? snap.interactiveSurface.filter((el) => {
                if (pathFilter && !matchingMountedNames.has(el.component || '')) return false;
                return (
                  !filterLower ||
                  el.id.toLowerCase().includes(filterLower) ||
                  (el.label || '').toLowerCase().includes(filterLower) ||
                  (el.component || '').toLowerCase().includes(filterLower)
                );
              })
            : [];
          // §4.1 unified L1 items: one paginated list whether the framework calls
          // them components, elements or static matches (Vue/Solid parity).
          // Deduplicate static entries already represented as mounted components so
          // total agrees with deduplicated ResourceCollection counts.
          const mountedIds = new Set(allMounted.map((c) => c.id));
          const surfaceItems = [
            ...allMounted.map((c) => ({
              kind: 'mounted',
              id: c.id,
              name: c.name,
              ...(c.propsKeys?.length ? { props: c.propsKeys } : {}),
            })),
            ...allElements.map((el) => ({
              kind: 'element',
              id: el.id,
              tag: el.tag,
              ...(el.role ? { role: el.role } : {}),
              ...(el.label ? { label: el.label } : {}),
              ...(el.action ? { action: el.action } : {}),
            })),
            ...allMatchingStatic
              .filter((c) => !mountedIds.has(c.id))
              .map((c) => ({ kind: 'static', id: c.id, name: c.name, filePath: c.filePath })),
          ];
          const itemsPage = pageSlice(surfaceItems, params?.limit, params?.cursor);
          const staticByName = new Map(staticRes.components.map((c) => [c.name, c]));
          const contractIds = new Set(contracts.map((c) => c.componentId));
          const resources: OumvResourceReference[] = [];
          const seenResourceIds = new Set<string>();

          if (snap) {
            const elements = allElements.slice(0, itemLimit);
            const mounted = allMounted.slice(0, itemLimit);

            for (const comp of mounted) {
              const staticMatch = staticByName.get(comp.name);
              const resId = `frontend.component:${comp.name}`;
              if (!seenResourceIds.has(resId)) {
                seenResourceIds.add(resId);
                resources.push({
                  id: resId,
                  type: 'frontend.component',
                  name: comp.name,
                  sourceLocation: staticMatch
                    ? {
                        filePath: staticMatch.filePath,
                        lineStart: staticMatch.lineStart,
                        lineEnd: staticMatch.lineEnd,
                      }
                    : comp.source?.fileName
                      ? { filePath: comp.source.fileName, lineStart: comp.source.lineNumber }
                      : undefined,
                  evidence: {
                    provenance: contractIds.has(comp.name) ? 'contract' : 'runtime',
                    sourceAdapter: profile.sourceAdapter,
                    confidence: 'confirmed',
                    observedAt: now,
                  },
                  availableOperations: staticMatch
                    ? ['observe', 'understand', 'getSource', 'applyEdit']
                    : ['observe', 'understand'],
                });
              }
            }

            for (const el of elements) {
              const resId = `frontend.action:${el.id}`;
              if (!seenResourceIds.has(resId)) {
                seenResourceIds.add(resId);
                resources.push({
                  id: resId,
                  type: 'frontend.action',
                  name: el.label || el.id,
                  parentRef: el.component ? `frontend.component:${el.component}` : undefined,
                  evidence: {
                    provenance: 'runtime',
                    sourceAdapter: profile.sourceAdapter,
                    confidence: 'confirmed',
                    observedAt: now,
                  },
                  availableOperations: ['verify'],
                });
              }
            }

            for (const sc of staticComponents) {
              if (!seenResourceIds.has(sc.id)) {
                seenResourceIds.add(sc.id);
                resources.push({
                  id: sc.id,
                  type: 'frontend.component',
                  name: sc.name,
                  sourceLocation: {
                    filePath: sc.filePath,
                    lineStart: sc.lineStart,
                    lineEnd: sc.lineEnd,
                  },
                  evidence: {
                    provenance: contractIds.has(sc.name) ? 'contract' : 'static',
                    sourceAdapter: profile.sourceAdapter,
                    confidence: contractIds.has(sc.name) ? 'confirmed' : 'probable',
                    filePath: sc.filePath,
                    lineRange: [sc.lineStart, sc.lineEnd],
                  },
                  availableOperations: ['observe', 'understand', 'getSource', 'applyEdit'],
                });
              }
            }

            const provenanceSummary = summarizeProvenance(resources);
            const totalSurfaceItems = surfaceItems.length;
            const collection: OumvResourceCollection = {
              resources,
              total: totalSurfaceItems,
              provenanceSummary,
            };

            if (format === 'yaml') {
              const yamlLines = [
                `view: ${snap.route}`,
                `framework: ${profile.framework}`,
                `mountedComponents: [${mounted.map((c) => c.name).join(', ')}]`,
                `totals: { mounted: ${allMounted.length}, interactive: ${allElements.length}, staticComponents: ${allMatchingStatic.length} }`,
                `elements:`,
                ...elements.map(
                  (e) =>
                    `  - ${e.id} [role: ${e.role}${e.label ? `, label: ${JSON.stringify(e.label)}` : ''}${e.component ? `, component: ${e.component}` : ''}${e.disabled ? ', disabled: true' : ''}]`
                ),
              ];
              if (allElements.length > elements.length) {
                yamlLines.push(`  # +${allElements.length - elements.length} more (pass target="..." or limit=${allElements.length} to inspect)`);
              }
              const yamlPayload = yamlLines.join('\n');
              return observeRespond({
                level: 'L1',
                format: 'yaml',
                payload: yamlPayload,
                timestamp: now,
                framework: profile.framework,
                browserConnected: true,
                // Spec §4.1 L1: interactive elements are the frontend surface.
                elements: elements.map((e) => ({
                  id: e.id,
                  tag: e.tag,
                  ...(e.role ? { role: e.role } : {}),
                  ...(e.label ? { label: e.label } : {}),
                  ...(e.action ? { action: e.action } : {}),
                })),
                components: mounted.slice(0, 15).map((c) => ({ id: c.id, name: c.name })),
                data: {
                  route: snap.route,
                  total: collection.total,
                  provenanceSummary: collection.provenanceSummary,
                  items: itemsPage.page,
                  ...(itemsPage.hasMore !== undefined
                    ? { hasMore: itemsPage.hasMore }
                    : staticPage.hasMore !== undefined
                      ? { hasMore: staticPage.hasMore }
                      : {}),
                  ...(itemsPage.nextCursor || staticPage.nextCursor
                    ? { nextCursor: itemsPage.nextCursor ?? staticPage.nextCursor }
                    : {}),
                },
                evidence: {
                  provenance: 'runtime',
                  sourceAdapter: profile.sourceAdapter,
                  confidence: 'confirmed',
                },
              });
            }

            return observeRespond({
              level: 'L1',
              format,
              timestamp: now,
              framework: profile.framework,
              browserConnected: true,
              resources: collection.resources,
              data: {
                total: collection.total,
                provenanceSummary: collection.provenanceSummary,
                route: snap.route,
                items: itemsPage.page,
                ...(itemsPage.hasMore !== undefined
                  ? { hasMore: itemsPage.hasMore }
                  : staticPage.hasMore !== undefined
                    ? { hasMore: staticPage.hasMore }
                    : {}),
                ...(itemsPage.nextCursor || staticPage.nextCursor
                  ? { nextCursor: itemsPage.nextCursor ?? staticPage.nextCursor }
                  : {}),
              },
              components: mounted,
              elements,
              staticComponents,
              contractsCount: contracts.length,
              evidence: {
                provenance: 'runtime',
                sourceAdapter: profile.sourceAdapter,
                confidence: 'confirmed',
              },
            });
          }

          for (const sc of staticComponents) {
            if (!seenResourceIds.has(sc.id)) {
              seenResourceIds.add(sc.id);
              resources.push({
                id: sc.id,
                type: 'frontend.component',
                name: sc.name,
                sourceLocation: {
                  filePath: sc.filePath,
                  lineStart: sc.lineStart,
                  lineEnd: sc.lineEnd,
                },
                evidence: {
                  provenance: contractIds.has(sc.name) ? 'contract' : 'static',
                  sourceAdapter: profile.sourceAdapter,
                  confidence: contractIds.has(sc.name) ? 'confirmed' : 'probable',
                  filePath: sc.filePath,
                  lineRange: [sc.lineStart, sc.lineEnd],
                },
                availableOperations: ['observe', 'understand', 'getSource', 'applyEdit'],
              });
            }
          }
          for (const sr of matchingRoutes.slice(0, itemLimit)) {
            if (!seenResourceIds.has(sr.id)) {
              seenResourceIds.add(sr.id);
              resources.push({
                id: sr.id,
                type: 'frontend.route',
                name: sr.path,
                sourceLocation: { filePath: sr.filePath },
                evidence: {
                  provenance: 'static',
                  sourceAdapter: profile.sourceAdapter,
                  confidence: 'probable',
                  filePath: sr.filePath,
                },
                availableOperations: ['observe'],
              });
            }
          }

          const provenanceSummary = summarizeProvenance(resources);
          // §4.1 unified static L1 items (paged like the browser surface).
          const staticItems = allMatchingStatic.map((c) => ({
            kind: 'static',
            id: c.id,
            name: c.name,
            filePath: c.filePath,
          }));
          const staticItemsPage = pageSlice(staticItems, params?.limit, params?.cursor);
          const collection: OumvResourceCollection = {
            resources,
            total: staticItems.length,
            provenanceSummary,
          };

          if (format === 'yaml') {
            const offlineYamlLines = [
              `view: offline-static`,
              `framework: ${profile.framework}`,
              `totals: { staticComponents: ${allMatchingStatic.length}, routes: ${matchingRoutes.length} }`,
              `resources:`,
              ...resources.map(
                (r) =>
                  `  - ${r.id} [${r.type}${r.sourceLocation ? `, file: ${r.sourceLocation.filePath}` : ''}]`
              ),
            ];
            if (allMatchingStatic.length > staticComponents.length) {
              offlineYamlLines.push(`  # +${allMatchingStatic.length - staticComponents.length} more static components (pass target="..." to filter)`);
            }
            const yamlPayload = offlineYamlLines.join('\n');
            return observeRespond({
              level: 'L1',
              format: 'yaml',
              payload: yamlPayload,
              timestamp: now,
              framework: profile.framework,
              browserConnected: false,
              // No tab, no interactive surface: an empty list plus the note below.
              elements: [],
              components: (staticPage.hasMore !== undefined ? staticPage.page : staticComponents)
                .slice(0, 15)
                .map((c) => ({ id: c.id, name: c.name })),
              data: {
                total: collection.total,
                provenanceSummary: collection.provenanceSummary,
                items: staticItemsPage.page,
                ...(staticItemsPage.hasMore !== undefined ? { hasMore: staticItemsPage.hasMore } : {}),
                ...(staticItemsPage.nextCursor ? { nextCursor: staticItemsPage.nextCursor } : {}),
              },
              note: `No browser tab connected yet — returning compact static AST ${profile.displayName} surface.`,
              evidence: {
                provenance: 'static',
                sourceAdapter: profile.sourceAdapter,
                confidence: 'probable',
              },
            });
          }

          return observeRespond({
            level: 'L1',
            format,
            timestamp: now,
            framework: profile.framework,
            browserConnected: false,
            elements: [],
            resources: collection.resources,
            data: {
              total: collection.total,
              provenanceSummary: collection.provenanceSummary,
              items: staticItemsPage.page,
              ...(staticItemsPage.hasMore !== undefined ? { hasMore: staticItemsPage.hasMore } : {}),
              ...(staticItemsPage.nextCursor ? { nextCursor: staticItemsPage.nextCursor } : {}),
            },
            components: staticPage.hasMore !== undefined ? staticPage.page : staticComponents,
            routes: matchingRoutes,
            contractsCount: contracts.length,
            note: `No browser tab connected yet — returning static AST ${profile.displayName} component surface.`,
            evidence: {
              provenance: 'static',
              sourceAdapter: profile.sourceAdapter,
              confidence: 'probable',
            },
          });
        }

        if (level === 'L2') {
          const cleanName = target.replace(/^frontend\.component:/, '');
          const staticMatches = staticRes.components.filter(
            (c) => !cleanName || c.name === cleanName || c.id === target || c.filePath.includes(cleanName)
          );
          const liveComp = snap?.mountedComponents.find(
            (c) => c.name === cleanName || c.id === target
          );
          const regStore = snap?.registeredStores[cleanName] || snap?.registeredComponents[cleanName];
          const matchingContracts = contracts.filter(
            (c) => !cleanName || c.componentId === cleanName || c.componentName === cleanName
          );
          const l2Evidence = {
            provenance: (liveComp || regStore ? 'runtime' : matchingContracts.length > 0 ? 'contract' : 'static') as OumvEvidenceProvenance,
            sourceAdapter: profile.sourceAdapter,
            confidence: (liveComp || regStore || matchingContracts.length > 0 ? 'confirmed' : 'probable') as OumvEvidenceConfidence,
          };
          const l2Data = {
            target: target || 'all',
            componentId: cleanName || 'all',
            liveComponent: liveComp || null,
            registeredState: regStore || null,
            staticMatches: staticMatches.slice(0, 10),
            contracts: matchingContracts,
            evidence: l2Evidence,
          };
          const payloadStr =
            format === 'yaml'
              ? `level: L2\ntarget: ${l2Data.target}\nstaticMatches: ${l2Data.staticMatches.length}\ncontracts: ${matchingContracts.length}\n`
              : undefined;

          return observeRespond({
            level: 'L2',
            format,
            ...(payloadStr !== undefined ? { payload: payloadStr } : {}),
            timestamp: now,
            framework: profile.framework,
            // Preserve result.data.evidence for L2 contract consumers without duplicating all l2Data fields.
            data: { evidence: l2Data.evidence },
            ...l2Data,
          });
        }

        if (level === 'L3') {
          const primary = String(params?.target || params?.componentId || '').trim();
          const secondary = String(params?.componentId || params?.target || '').trim();
          if (!primary && !secondary) {
            return rpcError(id, ERR_INVALID_PARAMS, 'target (component name or filePath) is required for L3 observe');
          }

          let relPath = primary;
          let cleanName = primary.replace(/^frontend\.component:/, '');
          for (const candidate of [primary, secondary].filter(Boolean)) {
            const cname = candidate.replace(/^frontend\.component:/, '');
            const match = staticRes.components.find(
              (c) => c.name === cname || c.id === candidate || c.filePath === candidate
            );
            if (match) {
              relPath = match.filePath;
              cleanName = match.name;
              break;
            }
            try {
              const maybe = validateProjectPath(candidate, rootDir);
              if (fs.existsSync(maybe) && fs.statSync(maybe).isFile()) {
                relPath = candidate;
                cleanName = cname;
                break;
              }
            } catch {}
          }

          let resolved: string;
          try {
            resolved = validateProjectPath(relPath, rootDir);
          } catch (err: any) {
            return rpcError(id, ERR_SECURITY, err.message);
          }
          if (!fs.existsSync(resolved)) {
            return rpcError(id, ERR_RESOURCE_NOT_FOUND, `Resource not found: ${relPath}`);
          }
          const source = fs.readFileSync(resolved, 'utf-8');
          const version = 'sha256:' + crypto.createHash('sha256').update(source).digest('hex');
          const lines = source.split('\n');
          const numberedSource = lines.map((l, idx) => `${idx + 1} | ${l}`).join('\n');
          const matchingContracts = contracts.filter((c) => c.componentId === cleanName);
          const l3Data = {
            target: primary || secondary,
            filePath: path.relative(rootDir, resolved),
            path: path.relative(rootDir, resolved),
            version,
            startLine: 1,
            endLine: lines.length,
            source: numberedSource,
            contracts: matchingContracts,
            evidence: {
              provenance: 'static' as const,
              sourceAdapter: profile.sourceAdapter,
              confidence: 'confirmed' as const,
            },
          };
          const payloadStr =
            format === 'yaml'
              ? `// file: ${l3Data.filePath}\n// version: ${version}\n${numberedSource}`
              : undefined;

          return observeRespond({
            level: 'L3',
            format,
            ...(payloadStr !== undefined ? { payload: payloadStr } : {}),
            timestamp: now,
            // Preserve result.data.evidence for L3 contract consumers without duplicating all l3Data fields.
            data: { evidence: l3Data.evidence },
            ...l3Data,
          });
        }

        // L4: Traces
        const allFilteredTraces = target
          ? traces.filter((t) => JSON.stringify(t).toLowerCase().includes(target.toLowerCase()))
          : traces;
        const filteredTraces = allFilteredTraces.slice(-itemLimit);
        const l4Data = {
          browserConnected: isBrowserConnected(),
          traces: filteredTraces,
          errors: snap?.errors || [],
          // §2.6 (wire 1.6.0): the diagnostics the dev server already observed
          // (build/HMR failures) ride on L4 for pull-based consumers too.
          diagnostics: diagnosticEvents.map((event) => event.diagnostic).slice(-itemLimit),
          evidence: {
            provenance: 'runtime' as const,
            sourceAdapter: profile.sourceAdapter,
            confidence: (isBrowserConnected() ? 'confirmed' : 'unknown') as OumvEvidenceConfidence,
          },
        };
        const l4Payload =
          format === 'yaml'
            ? `level: L4\nbrowserConnected: ${l4Data.browserConnected}\ntraces: ${l4Data.traces.length}\nerrors: ${l4Data.errors.length}\ndiagnostics: ${l4Data.diagnostics.length}\n`
            : undefined;

        return observeRespond({
          level: 'L4',
          format,
          ...(l4Payload !== undefined ? { payload: l4Payload } : {}),
          timestamp: now,
          framework: profile.framework,
          // Preserve result.data.evidence for L4 contract consumers without duplicating all l4Data fields.
          data: { evidence: l4Data.evidence },
          ...l4Data,
        });
      }

      case 'oumv/understand': {

      // §4.1: understand honours the same freshness handshake as observe.
      const understandWorkspaceVersion = workspaceDigest(rootDir);
      const understandIfVersion = typeof params?.ifVersion === 'string' ? params.ifVersion.trim() : '';
      if (understandIfVersion) {
        if (understandIfVersion !== understandWorkspaceVersion) {
          return rpcError(
            id,
            ERR_STALE_RESOURCE_VERSION,
            `STALE_RESOURCE_VERSION: the workspace changed since the caller's snapshot (expected ${understandIfVersion}, current is ${understandWorkspaceVersion}) — refetch without ifVersion`,
            { reason: 'stale_version', current: understandWorkspaceVersion, expected: understandIfVersion }
          );
        }
        return rpcSuccess(id, {
          query: String(params?.query || 'causality'),
          unchanged: true,
          workspaceVersion: understandWorkspaceVersion,
        });
      }
      const understandRespond = (payload: any) => rpcSuccess(id, { ...payload, workspaceVersion: understandWorkspaceVersion });
        const query = String(params?.query || 'causality');
        const target = String(params?.target || params?.componentId || '').trim();
        const graph = buildImportGraph(rootDir, {
          skipDir: (dir) =>
            STATIC_SKIP_DIRS.has(path.basename(dir)) &&
            // `src/build` is source; only at the top level is it output.
            (path.basename(dir) === 'node_modules' || !path.relative(rootDir, dir).startsWith(`src${path.sep}`)),
          skipFile: (file) => isMinifiedJsFile(file),
        });
        const staticRes = scanStatic(rootDir);
        const contracts = getMergedContracts();

        if (query === 'impact') {
          const cleanName = target.replace(/^(?:frontend\.)?component:/, '');
          const targetPath = cleanName.split('#')[0].replace(/^\.\//, '');
          const matches = staticRes.components.filter(
            (c) => c.name === cleanName || c.id === target || c.filePath === targetPath
          );
          const isProjectFile = (() => {
            try {
              return Boolean(targetPath) && fs.statSync(path.join(rootDir, targetPath)).isFile();
            } catch {
              return false;
            }
          })();
          const targetFiles = matches.length > 0
            ? Array.from(new Set(matches.map((c) => c.filePath)))
            : isProjectFile ? [targetPath] : [];
          const found = targetFiles.length > 0;
          const targetFile = targetFiles[0] ?? targetPath;
          const { direct: directlyAffected, indirect: indirectlyAffected } = importersOfFiles(graph, targetFiles);

          // "Nobody imports it" is only a fact when every import was resolved.
          const incompleteReasons = [
            ...(found ? [] : [`'${target}' was not found in the scanned files`]),
            ...(graph.unresolved.length > 0
              ? [
                  `${graph.unresolved.length} import(s) could not be resolved (${graph.unresolved
                    .slice(0, 3)
                    .map((entry) => `${entry.file}: ${entry.specifier}`)
                    .join(', ')}${graph.unresolved.length > 3 ? ', ...' : ''})`,
                ]
              : []),
            ...(staticRes.routes.some((r) => targetFiles.includes(r.filePath))
              ? [`${targetFile} is a route file that the router loads by path`]
              : []),
            ...graph.gaps,
          ];
          const complete = incompleteReasons.length === 0;
          const affected = new Set([...targetFiles, ...directlyAffected, ...indirectlyAffected]);
          const safeComponents = complete
            ? Array.from(new Set(staticRes.components.filter((c) => !affected.has(c.filePath)).map((c) => c.name)))
            : [];
          const incompleteNote = `the analysis is incomplete: ${incompleteReasons.join('; ')}`;
          const recommendation =
            directlyAffected.length > 0
              ? `Modify with care: ${directlyAffected.length} direct importer(s) affected (${directlyAffected.join(', ')}).${
                  complete ? '' : ` There may be more; ${incompleteNote}.`
                }`
              : complete
                ? `Safe: no direct importers found for '${target}' in ${graph.scannedFiles} scanned file(s).`
                : `Unknown: no importer of '${target}' was found, but ${incompleteNote}. Check its usages before editing.`;
          const matchingContracts = contracts.filter((c) => c.componentId === cleanName);
          const impactObj = {
            target,
            filePath: targetFile || undefined,
            directlyAffected,
            indirectlyAffected,
            affectedSymbols: [
              ...directlyAffected.map((file) => ({ file, symbol: cleanName || '', reason: 'direct' })),
              ...indirectlyAffected.map((file) => ({ file, symbol: '', reason: 'indirect' })),
            ],
            breakingRisk:
              directlyAffected.length === 0
                ? complete ? 'low' : 'unknown'
                : directlyAffected.length <= 3 ? 'medium' : 'high',
            safeComponents,
            analysis: { complete, scannedFiles: graph.scannedFiles, ...(complete ? {} : { incompleteReasons }) },
            recommendation,
            contracts: matchingContracts,
            observed: found,
            evidence: {
              provenance: 'static' as const,
              sourceAdapter: profile.sourceAdapter,
              confidence: 'probable' as const,
            },
          };
          return understandRespond({
            query: 'impact',
            ...impactObj,
            impact: impactObj,
          });
        }

        if (query === 'dependencies') {
          const graphObj: Record<string, string[]> = {};
          const yamlLines = [`${profile.framework}_dependency_graph:`];
          for (const [file, deps] of graph.importersOf.entries()) {
            graphObj[file] = deps;
            yamlLines.push(`  - file: ${file}`);
            yamlLines.push(`    importedBy: [${deps.join(', ')}]`);
          }
          return understandRespond({
            query: 'dependencies',
            yaml: yamlLines.join('\n'),
            importers: graphObj,
            componentsCount: staticRes.components.length,
            evidence: {
              provenance: 'static',
              sourceAdapter: profile.sourceAdapter,
              confidence: 'probable',
            },
          });
        }

        // causality / why_state
        const matchingTraces = target
          ? traces.filter((t) => JSON.stringify(t).toLowerCase().includes(target.toLowerCase()))
          : traces;
        const latestTrace = matchingTraces[matchingTraces.length - 1];
        const disabledSurface = latestSnapshot?.interactiveSurface.find(
          (el) =>
            (el.id === target || el.label === target || el.component === target) && el.disabled
        );
        const runtimeErrors = latestSnapshot?.errors || [];

        if (!isBrowserConnected() || (!latestTrace && !disabledSurface && runtimeErrors.length === 0)) {
          const causalityObj = {
            target,
            observed: false,
            rootCause: 'unknown',
            traceChain: [] as string[],
            note: isBrowserConnected()
              ? 'Browser connected, but no failing fetch, error, or store trace observed for this target yet.'
              : 'No browser tab connected yet — cannot report runtime causality without observed browser events.',
            evidence: {
              provenance: 'runtime' as const,
              sourceAdapter: profile.sourceAdapter,
              confidence: 'unknown' as const,
            },
          };
          return understandRespond({
            query,
            ...causalityObj,
            causality: causalityObj,
          });
        }

        const traceChain: string[] = [];
        if (latestTrace) {
          traceChain.push(`${latestTrace.type}:${latestTrace.url || latestTrace.target || target}`);
        }
        if (disabledSurface) {
          traceChain.push(`dom:disabled:${disabledSurface.id}`);
        }
        const causalityObj = {
          target,
          observed: true,
          rootCause: latestTrace?.error
            ? String(latestTrace.error)
            : disabledSurface
              ? `Element '${disabledSurface.id}' is disabled`
              : `Observed ${latestTrace?.type || 'runtime'} event`,
          traceChain,
          lastTrace: latestTrace || null,
          disabledElement: disabledSurface || null,
          recentErrors: runtimeErrors.slice(-5),
          evidence: {
            provenance: 'runtime' as const,
            sourceAdapter: profile.sourceAdapter,
            confidence: 'confirmed' as const,
          },
        };
        return understandRespond({
          query,
          ...causalityObj,
          causality: causalityObj,
        });
      }

      case 'oumv/getSource': {
        const relPath = String(params?.path || params?.filePath || '');
        const symbol = String(params?.symbol || '').trim();
        let resolved: string;
        try {
          resolved = validateProjectPath(relPath, rootDir);
        } catch (err: any) {
          return rpcError(id, ERR_SECURITY, err.message);
        }
        if (!fs.existsSync(resolved)) {
          return rpcError(id, ERR_RESOURCE_NOT_FOUND, `File not found: ${relPath}`);
        }
        const MAX_SOURCE_BYTES = 8 * 1024 * 1024;
        const stat = fs.statSync(resolved);
        if (!stat.isFile()) {
          return rpcError(id, ERR_VALIDATION_FAILED, `VALIDATION_FAILED: target is not a regular file: ${relPath}`, {
            reason: 'not_a_file',
          });
        }
        if (stat.size > MAX_SOURCE_BYTES) {
          return rpcError(id, ERR_VALIDATION_FAILED, `VALIDATION_FAILED: file exceeds ${MAX_SOURCE_BYTES} bytes: ${relPath}`, {
            reason: 'file_too_large',
          });
        }
        const rawBytes = fs.readFileSync(resolved);
        let fullSource: string;
        try {
          fullSource = decodeUtf8Fatal(rawBytes);
        } catch {
          return rpcError(id, ERR_VALIDATION_FAILED, `VALIDATION_FAILED: file is not valid UTF-8: ${relPath}`, {
            reason: 'invalid_utf8',
          });
        }
        const version = computeContentVersion(rawBytes);

        const ifVersion = String(params?.ifVersion || '').trim();
        if (ifVersion && ifVersion === version) {
          return rpcSuccess(id, { path: path.relative(rootDir, resolved), version, unchanged: true });
        }

        if (symbol) {
          const sliced = extractSymbol(fullSource, symbol);
          if (sliced) {
            return rpcSuccess(id, {
              symbol,
              path: path.relative(rootDir, resolved),
              filePath: path.relative(rootDir, resolved),
              version,
              source: sliced.source,
              startLine: sliced.startLine,
              endLine: sliced.endLine,
            });
          }
          // §4.3: an unknown symbol is -32009, never the whole file under a label.
          const available = listSymbolNames(fullSource, 25);
          const hint = available.length ? ` (available: ${available.join(', ')})` : '';
          return rpcError(
            id,
            ERR_RESOURCE_NOT_FOUND,
            `RESOURCE_NOT_FOUND: symbol ${symbol} not found${hint}`,
            available.length ? { availableSymbols: available } : undefined
          );
        }

        const allLines = fullSource.split('\n');
        const windowStart = Math.max(1, Number(params?.startLine) || 1);
        let windowEnd = Number(params?.endLine) || allLines.length;
        windowEnd = Math.min(Math.max(windowEnd, windowStart), allLines.length);
        return rpcSuccess(id, {
          symbol: undefined,
          path: path.relative(rootDir, resolved),
          filePath: path.relative(rootDir, resolved),
          version,
          source: allLines.slice(windowStart - 1, windowEnd).join('\n'),
          startLine: windowStart,
          endLine: windowEnd,
        });
      }

      case 'oumv/previewEdit': {
        // §4.4 (wire 1.6.0): applyEdit's guard order as a dry-run, no bytes written.
        if (isMutateDisabled(rootDir)) {
          return rpcError(
            id,
            ERR_PERMISSION_DENIED,
            'Workspace policy explicitly prohibits mutations (.tokensafe/oumv.json: permissions.mutate=false)'
          );
        }
        const isBatch = Array.isArray(params?.edits) && params.edits.length > 0;
        const editItems: any[] = isBatch ? params.edits : [params];
        if (editItems.length > 16) {
          return rpcError(id, ERR_VALIDATION_FAILED, 'VALIDATION_FAILED: batch must hold 1..16 items', {
            reason: 'batch_size',
          });
        }
        const previews: any[] = [];
        for (const item of editItems) {
          const relPath = String(item?.path || item?.filePath || '');
          const mode = String(item?.mode || 'replace').toLowerCase();
          const rawMode = item?.mode === undefined || item?.mode === null ? '' : String(item.mode).trim();
          const scopedField = String(item?.symbol ?? '').trim()
            ? 'symbol'
            : Array.isArray(item?.hunks) && item.hunks.length > 0
              ? 'hunks'
              : String(item?.renameTo ?? '').trim()
                ? 'renameTo'
                : '';
          if (scopedField && (rawMode === '' || mode === 'replace')) {
            return rpcError(id, ERR_INVALID_PARAMS, `INVALID_PARAMS: mode is required when ${scopedField} is present`, {
              reason: `mode_required_with_${scopedField === 'renameTo' ? 'rename_to' : scopedField}`,
              path: relPath,
            });
          }
          const expectedVersion = item?.expectedVersion;
          if (!relPath) {
            return rpcError(id, ERR_INVALID_PARAMS, 'path is required');
          }
          // A batch is staged as a whole below, by the code that applies it.
          if (isBatch) continue;
          if (!['replace', 'create', 'symbol', 'delete', 'rename', 'patch'].includes(mode)) {
            return rpcError(id, -32006, `UNSUPPORTED_CAPABILITY: unknown preview mode ${JSON.stringify(mode)}`);
          }
          let resolved: string;
          try {
            resolved = validateProjectPath(relPath, rootDir);
          } catch (err: any) {
            return rpcError(id, ERR_SECURITY, err.message);
          }
          const exists = fs.existsSync(resolved);
          if (exists && mode !== 'create' && !fs.statSync(resolved).isFile()) {
            return rpcError(id, ERR_VALIDATION_FAILED, `VALIDATION_FAILED: target is not a regular file: ${relPath}`, {
              reason: 'not_a_file',
            });
          }
          if (mode === 'create') {
            if (expectedVersion) {
              return rpcError(id, ERR_VALIDATION_FAILED, 'VALIDATION_FAILED: expectedVersion must be omitted for mode=create', {
                reason: 'create_forbids_version',
                path: relPath,
              });
            }
            if (exists) {
              return rpcError(id, ERR_CONFLICT, 'CONFLICT_DETECTED: file already exists; use mode=replace with its version', {
                reason: 'file_exists',
                path: relPath,
              });
            }
          } else if (!exists) {
            return rpcError(id, ERR_RESOURCE_NOT_FOUND, `File not found: ${relPath}`);
          }
          const currentBytes = exists ? fs.readFileSync(resolved) : Buffer.alloc(0);
          const currentVersion = exists ? computeContentVersion(currentBytes) : '';
          if (mode !== 'create') {
            if (!expectedVersion || typeof expectedVersion !== 'string') {
              return rpcError(id, ERR_VALIDATION_FAILED, 'VALIDATION_FAILED: expectedVersion is required to preview an edit of an existing file', {
                reason: 'expected_version_required',
                path: relPath,
                current: currentVersion,
              });
            }
            if (expectedVersion !== currentVersion) {
              return rpcError(id, ERR_CONFLICT, `CONFLICT_DETECTED: version mismatch: expected ${expectedVersion}, current is ${currentVersion}`, {
                reason: 'version_mismatch',
                path: relPath,
              });
            }
          }
          if (mode === 'delete' || mode === 'rename') {
            const move = checkRemoval(mode, item, resolved);
            if (!move.ok) return rpcError(id, move.code, move.message, move.data);
            if (move.target && fs.existsSync(move.target)) {
              return rpcError(id, ERR_CONFLICT, 'CONFLICT_DETECTED: rename target already exists', { reason: 'target_exists' });
            }
            previews.push({
              path: relPath,
              mode,
              unchanged: false,
              currentVersion,
              syntaxCheck: { status: 'skipped' },
              wouldApply: true,
            });
            continue;
          }
          const rendered = renderEdit(mode, item, resolved, relPath, currentBytes);
          if (!rendered.ok) return rpcError(id, rendered.code, rendered.message, rendered.data);
          previews.push({
            path: relPath,
            mode,
            unchanged: exists && rendered.bytes.equals(currentBytes),
            ...(exists ? { currentVersion } : {}),
            newVersion: computeContentVersion(rendered.bytes),
            syntaxCheck: { status: rendered.syntaxChecked ? 'passed' : 'skipped', tool: '@babel/parser' },
            wouldApply: true,
          });
        }
        if (isBatch) {
          const batch = previewEditBatch(batchOptions(editItems));
          if (!batch.ok) return rpcError(id, batch.code, batch.message, batch.data);
          for (const staged of batch.edits) {
            previews.push({ ...staged, syntaxCheck: { status: 'passed', tool: '@babel/parser' }, wouldApply: true });
          }
        }
        return rpcSuccess(id, { status: 'PREVIEW', applied: false, previews });
      }

      case 'oumv/index': {
        // §14.1 repo-wide symbol search: the static discovery index IS the
        // frontend's symbol table (components + routes), so an agent can find
        // what to read instead of crawling files.
        const query = String(params?.query ?? '').trim();
        if (!query) return rpcError(id, ERR_INVALID_PARAMS, 'INVALID_PARAMS: query is required');
        const lowerQuery = query.toLowerCase();
        const kinds = Array.isArray(params?.kinds)
          ? params.kinds.map((kind: unknown) => String(kind).toLowerCase())
          : [];
        const wants = (kind: string) => kinds.length === 0 || kinds.includes(kind);
        const scope = String(params?.scope ?? '').trim().replace(/\\/g, '/');
        const inScope = (file: string) => !scope || file.replace(/\\/g, '/').startsWith(scope);
        const limit = Math.max(1, Math.min(Number(params?.limit) || 50, 200));

        const staticRes = scanStatic(rootDir);
        type Candidate = {
          resourceId: string;
          name: string;
          kind: string;
          file: string;
          lines: [number, number];
          signature?: string;
          qualified?: string;
        };
        const candidates: Candidate[] = [];
        if (wants('component')) {
          for (const component of staticRes.components) {
            if (!inScope(component.filePath)) continue;
            candidates.push({
              resourceId: component.id,
              name: component.name,
              kind: 'component',
              file: component.filePath,
              lines: [component.lineStart, component.lineEnd],
              ...(component.propsInterface ? { signature: `${component.name}(${component.propsInterface})` } : {}),
            });
          }
        }
        if (wants('route')) {
          for (const route of staticRes.routes) {
            if (!inScope(route.filePath)) continue;
            candidates.push({
              resourceId: route.id,
              name: route.path,
              kind: 'route',
              file: route.filePath,
              lines: [1, 1],
              ...(route.componentName ? { qualified: route.componentName } : {}),
            });
          }
        }

        const rank = (candidate: Candidate): number => {
          const name = candidate.name.toLowerCase();
          if (name === lowerQuery) return 0;
          if (name.startsWith(lowerQuery)) return 1;
          const tail = name.split('.').pop() ?? name;
          if (tail === lowerQuery) return 2;
          const qualifiedTail = (candidate.qualified ?? '').toLowerCase();
          if (qualifiedTail && qualifiedTail.endsWith(`.${lowerQuery}`)) return 2;
          if (name.includes(lowerQuery) || qualifiedTail.includes(lowerQuery)) return 3;
          return -1;
        };

        const scored = candidates
          .map((candidate) => ({ candidate, tier: rank(candidate) }))
          .filter((entry) => entry.tier >= 0)
          .sort((a, b) => a.tier - b.tier || b.candidate.lines[1] - a.candidate.lines[1]);
        const matches = scored.slice(0, limit).map(({ candidate, tier }) => ({
          resourceId: candidate.resourceId,
          name: candidate.name,
          kind: candidate.kind,
          file: candidate.file,
          lines: candidate.lines,
          ...(candidate.signature ? { signature: candidate.signature } : {}),
          match: (['exact', 'prefix', 'qualified-suffix', 'substring'] as const)[tier],
        }));
        return rpcSuccess(id, {
          matches,
          truncated: scored.length > matches.length,
          totalMatches: scored.length,
        });
      }

      case 'oumv/cancel': {
        // §3 best-effort: requests here are answered within one dispatch, so
        // nothing is observably in-flight — the contract says that is a result.
        if (params?.target === 'last') return rpcSuccess(id, { cancelled: false, finished: true });
        return rpcSuccess(id, { cancelled: false, requestId: params?.requestId });
      }

      case 'oumv/build': {
        // §14.3 `oumv/build`: run the project's build and answer the compiler's
        // verdict. The output goes to a temp directory, so certifying the capability
        // never dirties the project; a timeout is a failure, never a hanging call.
        const timeoutMs = Math.min(Math.max(Number(params?.timeoutMs) || 120_000, 1_000), 600_000);
        // §14.3: a client-supplied command wins when allowlisted; without one,
        // run what the project declared — policy `commands.build` first, then
        // `scripts.build` through its package manager. Nothing declared is an
        // honest skip, never our own `vite build` in place of the project build.
        const requested = typeof params?.command === 'string' ? params.command.trim() : '';
        if (requested && !buildCommandAllowed(rootDir, requested)) {
          return rpcError(id, ERR_SECURITY, `SECURITY_VIOLATION: build command is not allowlisted: ${requested}`, {
            reason: 'build_command_not_allowed',
            command: requested,
          });
        }
        const selected = requested
          ? { command: requested, source: 'client' as const }
          : projectBuildCommand(rootDir);
        if (!selected) {
          return rpcSuccess(id, {
            status: 'skipped',
            command: 'none',
            diagnostics: [],
            skipReason:
              'no build command is declared in this project; set commands.build (string or argv) in .tokensafe/oumv.json',
            commandSource: 'none',
          });
        }
        const command = selected.command;
        let argv: string[];
        try {
          argv = tokenizeCommand(command);
        } catch (err: any) {
          return rpcError(id, ERR_INVALID_PARAMS, err?.message ?? 'invalid build command');
        }
        if (argv.length === 0) {
          return rpcError(id, ERR_INVALID_PARAMS, 'build command is empty');
        }
        const started = Date.now();
        const MAX_BUILD_OUTPUT_BYTES = 512 * 1024;
        const outcome = await new Promise<{ code: number | null; output: string; timedOut: boolean; truncated: boolean }>((settle) => {
          const chunks: Buffer[] = [];
          let byteCount = 0;
          let truncated = false;
          let done = false;
          const appendChunk = (chunk: unknown) => {
            if (truncated) return;
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf-8');
            if (byteCount + buf.length > MAX_BUILD_OUTPUT_BYTES) {
              truncated = true;
              const remaining = Math.max(0, MAX_BUILD_OUTPUT_BYTES - byteCount);
              if (remaining > 0) {
                chunks.push(buf.subarray(0, remaining));
                byteCount += remaining;
              }
            } else {
              chunks.push(buf);
              byteCount += buf.length;
            }
          };
          const buildEnv: NodeJS.ProcessEnv = { ...process.env, CI: '1', FORCE_COLOR: '0' };
          delete buildEnv.TOKENSAFE_OUMV_AUTH_TOKEN;
          delete buildEnv.OUMV_TOKEN;
          const child = spawn(argv[0], argv.slice(1), {
            cwd: rootDir,
            shell: false,
            detached: process.platform !== 'win32',
            env: buildEnv,
          });
          const decodeOutput = () => Buffer.concat(chunks).toString('utf-8');
          const killTree = () => {
            try {
              if (process.platform !== 'win32' && child.pid) {
                process.kill(-child.pid, 'SIGKILL');
                return;
              }
            } catch {}
            try {
              child.kill('SIGKILL');
            } catch {}
          };
          const timer = setTimeout(() => {
            if (done) return;
            done = true;
            killTree();
            settle({ code: null, output: decodeOutput(), timedOut: true, truncated });
          }, timeoutMs);
          child.stdout?.on('data', appendChunk);
          child.stderr?.on('data', appendChunk);
          child.on('error', (error) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            settle({ code: 127, output: `${decodeOutput()}${String(error)}`, timedOut: false, truncated });
          });
          child.on('close', (code) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            settle({ code, output: decodeOutput(), timedOut: false, truncated });
          });
        });
        const diagnostics: Array<Record<string, unknown>> = [];
        if (outcome.timedOut) {
          diagnostics.push({ severity: 'error', source: 'build', reason: 'timeout', message: `build exceeded ${timeoutMs} ms`, tool: command });
        } else if (outcome.code !== 0) {
          const tail = outcome.output
            .split('\n')
            .map((line) => line.trim())
            .filter(Boolean)
            .slice(-5)
            .join(' ')
            .slice(0, 600);
          diagnostics.push({
            severity: 'error',
            source: 'build',
            message: tail || `build exited with ${outcome.code}`,
            tool: command,
          });
        }
        return rpcSuccess(id, {
          status: outcome.timedOut || outcome.code !== 0 ? 'failed' : 'passed',
          command,
          commandSource: selected.source,
          diagnostics,
          durationMs: Date.now() - started,
          ...(outcome.truncated ? { truncated: true } : {}),
        });
      }

      case 'oumv/applyEdit':
      case 'oumv/mutate': {
        // Policy gate runs BEFORE idempotency replay so disabling mutate takes effect immediately.
        if (isMutateDisabled(rootDir)) {
          return rpcError(
            id,
            ERR_PERMISSION_DENIED,
            'Workspace policy explicitly prohibits mutations (.tokensafe/oumv.json: permissions.mutate=false)'
          );
        }
        // §3 idempotent retries (wire 1.6.0): a keyed mutation that already ran
        // replays its first final result instead of re-applying (and re-conflicting).
        const editIdempotencyKey = typeof params?.idempotencyKey === 'string' ? params.idempotencyKey.trim() : '';
        const editIdempotencyScope = `${String(params?.sessionId ?? 'anon')}:${editIdempotencyKey}`;
        const editFingerprint = idempotencyFingerprint(params || {});
        if (editIdempotencyKey) {
          const replay = resolveIdempotentReplay(idempotencyKeys, idempotencyCache, editIdempotencyScope, editFingerprint);
          if (replay.kind === 'conflict') {
            return rpcError(id, -32001, 'CONFLICT_DETECTED: idempotencyKey reused with different params', {
              reason: 'idempotency_key_reused',
            });
          }
          if (replay.kind === 'hit') {
            return rpcSuccess(id, replay.result);
          }
        }
        const editRespond = (payload: Record<string, unknown>) => {
          if (editIdempotencyKey) {
            idempotencyKeys.set(editIdempotencyScope, editFingerprint);
            rememberIdempotentResult(editIdempotencyScope, payload);
          }
          // Our own write must not wait for the watcher event: the next observe
          // has to see the post-edit inventory (revision v1.32 certification).
          invalidateWorkspaceDigest(rootDir);
          invalidateStaticScanCache(rootDir);
          return rpcSuccess(id, payload);
        };

        // §4.3 batch (wire 1.4.0 `mutate.multiFile`): all-or-nothing over 1..16
        // replace/create/patch items, every one validated before the first write.
        if (Array.isArray(params?.edits) && params.edits.length > 0) {
          // Wire 1.7.0: inline verify is single-edit only. Refuse the ambiguous
          // envelope before any write instead of silently dropping the verdict.
          if (params?.verify !== undefined && params?.verify !== null) {
            return rpcError(
              id,
              ERR_VALIDATION_FAILED,
              'VALIDATION_FAILED: verify is not supported on an applyEdit batch; send a single edit or call verify separately',
              { reason: 'verify_not_batchable' }
            );
          }
          const batch = await applyEditBatchAsync(batchOptions(params.edits));
          if (!batch.ok) return rpcError(id, batch.code, batch.message, batch.data);
          return editRespond(batch.result);
        }

        const relPath = String(params?.path || params?.filePath || '');
        const newSource = params?.replacement ?? params?.source;
        const expectedVersion = params?.expectedVersion;
        const mode = String(params?.mode || 'replace').toLowerCase();
        const rawMode = params?.mode === undefined || params?.mode === null ? '' : String(params.mode).trim();
        const scopedField = String(params?.symbol ?? '').trim()
          ? 'symbol'
          : Array.isArray(params?.hunks) && params.hunks.length > 0
            ? 'hunks'
            : String(params?.renameTo ?? '').trim()
              ? 'renameTo'
              : '';
        if (scopedField && (rawMode === '' || mode === 'replace')) {
          return rpcError(id, ERR_INVALID_PARAMS, `INVALID_PARAMS: mode is required when ${scopedField} is present`, {
            reason: `mode_required_with_${scopedField === 'renameTo' ? 'rename_to' : scopedField}`,
            path: relPath,
          });
        }

        if (!relPath) {
          return rpcError(id, ERR_INVALID_PARAMS, 'path is required');
        }
        if (!['replace', 'create', 'symbol', 'delete', 'rename', 'patch'].includes(mode)) {
          return rpcError(id, -32006, `UNSUPPORTED_CAPABILITY: unknown applyEdit mode ${JSON.stringify(mode)}`);
        }

        let resolved: string;
        try {
          resolved = validateProjectPath(relPath, rootDir);
        } catch (err: any) {
          return rpcError(id, ERR_SECURITY, err.message);
        }

        // create mode (spec §4.3): new file, no expectedVersion, never an overwrite.
        if (mode === 'create') {
          if (expectedVersion) {
            return rpcError(
              id,
              ERR_VALIDATION_FAILED,
              'VALIDATION_FAILED: expectedVersion must be omitted for mode=create',
              { reason: 'create_forbids_version' }
            );
          }
          const rendered = renderEdit(mode, params, resolved, relPath, Buffer.alloc(0));
          if (!rendered.ok) return rpcError(id, rendered.code, rendered.message, rendered.data);
          const createOutcome = await withFileLock(resolved, () => {
            if (fs.existsSync(resolved)) {
              return { ok: false as const, error: rpcError(id, ERR_CONFLICT, 'CONFLICT_DETECTED: file already exists; use mode=replace with its version', { reason: 'file_exists' }) };
            }
            writeFileAtomic(resolved, rendered.bytes);
            return { ok: true as const, version: computeContentVersion(rendered.bytes) };
          });
          if (!createOutcome.ok) return createOutcome.error;
          return editRespond(
            await attachInlineVerify(params, {
              status: 'APPLIED',
              path: path.relative(rootDir, resolved),
              newVersion: createOutcome.version,
              syntaxCheck: { status: 'passed', tool: '@babel/parser' },
              created: true,
            })
          );
        }

        // patch mode (spec §4.3, wire 1.3.0): splice exact snippets under OCC,
        // with no bytes written when a hunk fails.
        if (mode === 'patch') {
          const hunks: any[] = Array.isArray(params?.hunks) ? params.hunks : [];
          if (hunks.length === 0) {
            return rpcError(id, ERR_VALIDATION_FAILED, 'VALIDATION_FAILED: hunks is required for mode=patch', {
              reason: 'hunks_required',
            });
          }
          const patchOutcome = await withFileLock(resolved, () => {
            if (!fs.existsSync(resolved)) {
              return { ok: false as const, error: rpcError(id, ERR_RESOURCE_NOT_FOUND, `File not found: ${relPath}`) };
            }
            const stat = fs.statSync(resolved);
            if (!stat.isFile()) {
              return { ok: false as const, error: rpcError(id, ERR_VALIDATION_FAILED, `VALIDATION_FAILED: target is not a regular file: ${relPath}`, { reason: 'not_a_file' }) };
            }
            const currentBytes = fs.readFileSync(resolved);
            const currentVersion = computeContentVersion(currentBytes);
            // OCC check runs BEFORE hunk/Babel parsing so stale edits fail fast.
            if (!expectedVersion || typeof expectedVersion !== 'string') {
              return {
                ok: false as const,
                error: rpcError(id, ERR_VALIDATION_FAILED, 'VALIDATION_FAILED: expectedVersion is required to edit an existing file', {
                  reason: 'expected_version_required',
                }),
              };
            }
            if (expectedVersion !== currentVersion) {
              return {
                ok: false as const,
                error: rpcError(id, ERR_CONFLICT, 'CONFLICT_DETECTED: version mismatch on patch', {
                  expectedVersion,
                  actualVersion: currentVersion,
                }),
              };
            }
            const rendered = renderEdit(mode, params, resolved, relPath, currentBytes);
            if (!rendered.ok) return { ok: false as const, error: rpcError(id, rendered.code, rendered.message, rendered.data) };
            writeFileAtomic(resolved, rendered.bytes, stat.mode & 0o777);
            return { ok: true as const, version: computeContentVersion(rendered.bytes), relocated: rendered.relocated };
          });
          if (!patchOutcome.ok) return patchOutcome.error;
          return editRespond(
            await attachInlineVerify(params, {
              status: 'APPLIED',
              path: path.relative(rootDir, resolved),
              newVersion: patchOutcome.version,
              syntaxCheck: { status: 'passed', tool: '@babel/parser' },
              hunksApplied: hunks.length,
              ...(patchOutcome.relocated ? { relocated: patchOutcome.relocated } : {}),
            })
          );
        }

        if (mode === 'delete') {
          const removal = checkRemoval(mode, params, resolved);
          if (!removal.ok) return rpcError(id, removal.code, removal.message, removal.data);
          const deleteOutcome = await withFileLock(resolved, () => {
            if (!fs.existsSync(resolved)) {
              return { ok: false as const, error: rpcError(id, ERR_RESOURCE_NOT_FOUND, `File not found: ${relPath}`) };
            }
            if (!fs.statSync(resolved).isFile()) {
              return { ok: false as const, error: rpcError(id, ERR_VALIDATION_FAILED, `VALIDATION_FAILED: target is not a regular file: ${relPath}`, { reason: 'not_a_file' }) };
            }
            if (!expectedVersion || typeof expectedVersion !== 'string') {
              return {
                ok: false as const,
                error: rpcError(id, ERR_VALIDATION_FAILED, 'VALIDATION_FAILED: expectedVersion is required to delete a file', {
                  reason: 'expected_version_required',
                }),
              };
            }
            const currentVersion = computeContentVersion(fs.readFileSync(resolved));
            if (expectedVersion !== currentVersion) {
              return {
                ok: false as const,
                error: rpcError(id, ERR_CONFLICT, 'CONFLICT_DETECTED: version mismatch on delete', {
                  expectedVersion,
                  actualVersion: currentVersion,
                }),
              };
            }
            fs.unlinkSync(resolved);
            return { ok: true as const };
          });
          if (!deleteOutcome.ok) return deleteOutcome.error;
          return editRespond(
            await attachInlineVerify(params, {
              status: 'APPLIED',
              path: path.relative(rootDir, resolved),
              syntaxCheck: { status: 'skipped' },
              deleted: true,
            })
          );
        }

        if (mode === 'rename') {
          const renameTo = String(params?.renameTo || '').trim();
          const removal = checkRemoval(mode, params, resolved);
          if (!removal.ok) return rpcError(id, removal.code, removal.message, removal.data);
          const target = removal.target!;
          const [firstLock, secondLock] = [resolved, target].sort();
          const renameOutcome = await withFileLock(firstLock, () =>
            withFileLock(secondLock, () => {
              if (!fs.existsSync(resolved)) {
                return { ok: false as const, error: rpcError(id, ERR_RESOURCE_NOT_FOUND, `File not found: ${relPath}`) };
              }
              if (!fs.statSync(resolved).isFile()) {
                return { ok: false as const, error: rpcError(id, ERR_VALIDATION_FAILED, `VALIDATION_FAILED: rename source must be a regular file: ${relPath}`, { reason: 'not_a_file' }) };
              }
              if (fs.existsSync(target)) {
                return { ok: false as const, error: rpcError(id, ERR_CONFLICT, 'CONFLICT_DETECTED: rename target already exists', { reason: 'target_exists' }) };
              }
              if (!expectedVersion || typeof expectedVersion !== 'string') {
                return {
                  ok: false as const,
                  error: rpcError(id, ERR_VALIDATION_FAILED, 'VALIDATION_FAILED: expectedVersion is required to rename a file', {
                    reason: 'expected_version_required',
                  }),
                };
              }
              const currentVersion = computeContentVersion(fs.readFileSync(resolved));
              if (expectedVersion !== currentVersion) {
                return {
                  ok: false as const,
                  error: rpcError(id, ERR_CONFLICT, 'CONFLICT_DETECTED: version mismatch on rename', {
                    expectedVersion,
                    actualVersion: currentVersion,
                  }),
                };
              }
              fs.mkdirSync(path.dirname(target), { recursive: true });
              fs.renameSync(resolved, target);
              return { ok: true as const };
            })
          );
          if (!renameOutcome.ok) return renameOutcome.error;
          return editRespond(
            await attachInlineVerify(params, {
              status: 'APPLIED',
              path: path.relative(rootDir, resolved),
              newPath: renameTo.split(path.sep).join('/'),
              syntaxCheck: { status: 'skipped' },
            })
          );
        }

        if (!fs.existsSync(resolved)) {
          return rpcError(id, ERR_RESOURCE_NOT_FOUND, `File not found: ${relPath}`);
        }

        if (!expectedVersion || typeof expectedVersion !== 'string') {
          return rpcError(
            id,
            ERR_VALIDATION_FAILED,
            'VALIDATION_FAILED: expectedVersion (sha256 OCC token) is required for oumv/applyEdit'
          );
        }

        if (mode === 'symbol') {
          const symbol = String(params?.symbol || '').trim();
          const symbolOutcome = await withFileLock(resolved, () => {
            if (!fs.existsSync(resolved)) {
              return { ok: false as const, error: rpcError(id, ERR_RESOURCE_NOT_FOUND, `File not found: ${relPath}`) };
            }
            const stat = fs.statSync(resolved);
            if (!stat.isFile()) {
              return { ok: false as const, error: rpcError(id, ERR_VALIDATION_FAILED, `VALIDATION_FAILED: target is not a regular file: ${relPath}`, { reason: 'not_a_file' }) };
            }
            const currentBytes = fs.readFileSync(resolved);
            const currentVersion = computeContentVersion(currentBytes);
            // OCC check runs BEFORE symbol/Babel parsing so stale edits fail fast.
            if (expectedVersion !== currentVersion) {
              return {
                ok: false as const,
                error: rpcError(id, ERR_CONFLICT, 'CONFLICT_DETECTED: version mismatch on symbol edit', {
                  expectedVersion,
                  actualVersion: currentVersion,
                }),
              };
            }
            const rendered = renderEdit(mode, params, resolved, relPath, currentBytes);
            if (!rendered.ok) return { ok: false as const, error: rpcError(id, rendered.code, rendered.message, rendered.data) };
            let backupPath: string | undefined;
            try {
              const backupDir = ensureBackupDir(getOutOfRepoBackupDir(rootDir));
              const unique = `${Date.now()}-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
              const target = path.join(backupDir, `${unique}-${path.basename(resolved)}`);
              writeFileAtomic(target, currentBytes, 0o600);
              backupPath = target;
            } catch {
              backupPath = undefined;
            }
            writeFileAtomic(resolved, rendered.bytes, stat.mode & 0o777);
            return { ok: true as const, version: computeContentVersion(rendered.bytes), backupPath };
          });
          if (!symbolOutcome.ok) return symbolOutcome.error;
          return editRespond(
            await attachInlineVerify(params, {
              status: 'APPLIED',
              path: path.relative(rootDir, resolved),
              symbol,
              newVersion: symbolOutcome.version,
              syntaxCheck: { status: 'passed', tool: '@babel/parser' },
              ...(symbolOutcome.backupPath ? { backupPath: symbolOutcome.backupPath } : {}),
            })
          );
        }

        try {
          const res = await withFileLock(resolved, async () => {
            if (!fs.existsSync(resolved)) {
              throw new Error(`File not found: ${resolved}`);
            }
            const stat = fs.statSync(resolved);
            if (!stat.isFile()) {
              throw new Error(`Target is not a regular file: ${resolved}`);
            }
            const existingMode = stat.mode & 0o777;
            const currentBytes = fs.readFileSync(resolved);
            const currentVersion = computeContentVersion(currentBytes);
            if (expectedVersion && currentVersion !== expectedVersion) {
              throw new Error(
                `CONFLICT_DETECTED: File was modified concurrently. Expected version '${expectedVersion}', but disk version is '${currentVersion}'. Re-inspect before retrying.`
              );
            }
            const rendered = renderEdit(mode, params, resolved, relPath, currentBytes);
            if (!rendered.ok) throw Object.assign(new Error(rendered.message), rendered);
            let backupPath: string | undefined;
            const backupDir = ensureBackupDir(getOutOfRepoBackupDir(rootDir));
            const unique = `${Date.now()}.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
            backupPath = path.join(backupDir, `${path.basename(resolved)}.${unique}.bak`);
            writeFileAtomic(backupPath, currentBytes, 0o600);
            const payloadBytes = rendered.bytes;
            writeFileAtomic(resolved, payloadBytes, existingMode);
            const writtenBytes = fs.readFileSync(resolved);
            if (!writtenBytes.equals(payloadBytes)) {
              throw new Error('ATOMIC_WRITE_VERIFICATION_FAILED: Written content does not match payload.');
            }
            return {
              success: true,
              filePath: resolved,
              version: computeContentVersion(payloadBytes),
              backupPath,
              message: `Successfully applied edit to ${path.basename(resolved)}`,
            };
          });

          // HMR invalidation is a nicety: embedded/headless controllers (fixture
          // runs, certification) have a server without a module graph.
          if (server?.moduleGraph) {
            const mod = server.moduleGraph.getModuleById(resolved);
            if (mod) {
              server.moduleGraph.invalidateModule(mod);
              await server.reloadModule(mod);
            }
          }

          return editRespond(
            await attachInlineVerify(params, {
              success: true,
              status: 'APPLIED',
              path: path.relative(rootDir, res.filePath),
              filePath: path.relative(rootDir, res.filePath),
              newVersion: res.version,
              version: res.version,
              backupPath: res.backupPath,
              message: res.message,
            })
          );
        } catch (err: any) {
          if (err instanceof PathJailError) {
            return rpcError(id, err.code, err.message, { reason: err.reason });
          }
          if ([ERR_CONFLICT, ERR_SYNTAX, ERR_SECURITY, ERR_INVALID_PARAMS].includes(err?.code)) {
            return rpcError(id, err.code, String(err.message), err.data);
          }
          const msg = String(err?.message || err);
          if (msg.startsWith('CONFLICT_DETECTED')) {
            let diffData: Record<string, unknown> | undefined;
            try {
              const actualBytes = fs.readFileSync(resolved);
              const actualText = decodeUtf8Fatal(actualBytes);
              diffData = {
                expectedVersion,
                actualVersion: computeContentVersion(actualBytes),
                ...computeOccConflictDiff(String(newSource ?? ''), actualText),
              };
            } catch {}
            return rpcError(id, ERR_CONFLICT, msg, diffData);
          }
          if (msg.startsWith('SYNTAX_ERROR') || msg.startsWith('TYPESCRIPT_DIAGNOSTIC_ERROR')) {
            return rpcError(id, ERR_SYNTAX, msg);
          }
          if (msg.startsWith('SECURITY_VIOLATION')) {
            return rpcError(id, ERR_SECURITY, msg);
          }
          return rpcError(id, ERR_INTERNAL, msg);
        }
      }

      case 'oumv/verify': {
        const out = await verifyOutcome(params);
        if (!out.ok) return rpcError(id, out.error.code, out.error.message, out.error.data);
        return rpcSuccess(id, out.result);
      }

      default:
        return rpcError(id, ERR_METHOD_NOT_FOUND, `Method not found: ${method}`);
    }
  };

  // The replay cache is filled only after the edit finished, so a retry that arrives
  // meanwhile waits for the first request instead of running the edit again.
  const keyedEdits = new Map<string, Promise<unknown>>();
  const dispatchInKeyOrder: typeof dispatchRpc = async (payload) => {
    const isEdit = payload?.method === 'oumv/applyEdit' || payload?.method === 'oumv/mutate';
    const key = isEdit && typeof payload.params?.idempotencyKey === 'string' ? payload.params.idempotencyKey.trim() : '';
    if (!key) return dispatchRpc(payload);
    const scope = `${String(payload.params.sessionId ?? 'anon')}:${key}`;
    const run = (keyedEdits.get(scope) ?? Promise.resolve()).then(() => dispatchRpc(payload));
    const settled = run.catch(() => undefined);
    keyedEdits.set(scope, settled);
    try {
      return await run;
    } finally {
      if (keyedEdits.get(scope) === settled) keyedEdits.delete(scope);
    }
  };

  const handleSingleRpc = async (payload: any): Promise<{ statusCode: number; body: any }> => {
    const out = await dispatchInKeyOrder(payload);
    // §2.1 (wire 1.6.0): echo params.requestId so agents can correlate replies.
    const requestId = payload?.params?.requestId;
    if (requestId && out && typeof out.body === 'object' && out.body !== null && !Array.isArray(out.body)) {
      out.body = { requestId, ...out.body };
    }
    return normalizeResult(String(payload?.method ?? ''), out);
  };

  const handleRpcPayload = async (payload: any): Promise<{ statusCode: number; body: any }> => {
    // Spec §2.2: batch arrays are accepted over HTTP bodies and WS frames.
    if (Array.isArray(payload)) {
      const responses: any[] = [];
      for (const item of payload) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
          responses.push({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32600, message: 'INVALID_REQUEST: batch entries must be JSON-RPC objects' },
          });
          continue;
        }
        const isNotification = item.id === undefined;
        const out = await handleRpcPayload(item);
        // §2.2: a notification never gets an entry, even when the method errors.
        if (isNotification) continue;
        responses.push(out.body);
      }
      if (responses.length === 0) {
        return {
          statusCode: 200,
          body: { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'INVALID_REQUEST: empty batch' } },
        };
      }
      return { statusCode: 200, body: responses };
    }

    return handleSingleRpcWithState(payload);
  };

  // One hook for every editing method: the result is already persisted when the
  // handler returns APPLIED, so the event never announces a mutation that failed.
  const handleSingleRpcWithState = async (payload: any) => {
    const out = await handleSingleRpc(payload);
    const result = out.body?.result;
    if (!Array.isArray(payload) && payload?.method === 'oumv/applyEdit' && result?.status === 'APPLIED') {
      recordState(
        String(result.path ?? payload.params?.path ?? ''),
        String(result.newVersion ?? ''),
        String(payload.params?.mode ?? 'replace').toLowerCase()
      );
    }
    return out;
  };

  let adapterSessionId: string | undefined;
  const callAdapterMethod = async (method: string, params: any = {}) => {
    let requestParams = params;
    // Wire 1.11.0: the adapter convenience represents a real client, so it
    // handshakes once and carries that session on every later call.
    if (method !== 'oumv/handshake' && method !== 'oumv/disconnect' && !requestParams?.sessionId) {
      if (!adapterSessionId) {
        const session = await handleSingleRpc({ id: 'session', method: 'oumv/handshake', params: {} });
        adapterSessionId = session.body?.result?.sessionId;
      }
      requestParams = { ...params, ...(adapterSessionId ? { sessionId: adapterSessionId } : {}) };
    }
    const out = await handleRpcPayload({ id: 1, method, params: requestParams });
    if (out.body?.error) {
      const err: any = new Error(`[${out.body.error.code}] ${out.body.error.message}`);
      err.code = out.body.error.code;
      throw err;
    }
    return out.body?.result;
  };

  const asOumvAdapter = () => ({
    name: profile.runtimeName,
    version: runtimeVersion,
    handshake: (params?: any) => callAdapterMethod('oumv/handshake', params),
    observe: (params: any) => callAdapterMethod('oumv/observe', params),
    understand: (params: any) => callAdapterMethod('oumv/understand', params),
    getSource: (params: any) => callAdapterMethod('oumv/getSource', params),
    applyEdit: (params: any) => callAdapterMethod('oumv/applyEdit', params),
    verify: (params: any) => callAdapterMethod('oumv/verify', params),
  });

  return {
    handleRpcPayload,
    asOumvAdapter,
    isBrowserConnected,
    getLatestSnapshot: () => latestSnapshot,
    getTraces: () => traces.slice(),
    getTracesSince,
    getEventsSince,
    // §2.6: the plugin forwards build/HMR failures the dev server already observes.
    recordDiagnostic,
    reactVersion: runtimeVersion,
    ...(profile.framework === 'vue' ? { vueVersion: runtimeVersion } : {}),
    ...(profile.framework === 'solid' ? { solidVersion: runtimeVersion } : {}),
    ...(profile.framework === 'angular' ? { angularVersion: runtimeVersion } : {}),
    ...(profile.framework === 'react' ? {} : { [`${profile.framework}Version`]: runtimeVersion }),
  };
}
