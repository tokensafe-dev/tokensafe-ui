/**
 * Local parity shim for `oumv@2df8bce` (`runtime-core`).
 *
 * `@tokensafe-ui/vite` currently pins `tokensafe-oumv@^1.20.0` from npm, which
 * predates `oumv@2df8bce` (canonical sensitive-paths policy, cross-language
 * `O_EXCL` JSON lockfile protocol with `.reclaim` guard, `writeFileAtomic` full
 * write loop + random suffix + mode preservation, OCC conflict diff, descriptor
 * PID-ownership + `.git/info/exclude`).
 *
 * Once `tokensafe-oumv` is bumped on npm past `2df8bce`, this module can be
 * deleted and callers switched back to `tokensafe-oumv/runtime-core`.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// ---------------------------------------------------------------------------
// 1. Canonical §12 sensitive-path policy & realpath jail
//    Matches oumv/fixtures/sensitive-paths.json (policyVersion: 1)
// ---------------------------------------------------------------------------

export const ENV_ALLOWLIST = new Set(['.env.example', '.env.sample', '.env.template']);
export const EXACT_SENSITIVE_NAMES = new Set([
  '.npmrc',
  '.pypirc',
  '.netrc',
  'credentials.json',
  'service_account.json',
  'secrets.json',
  'secrets.yaml',
  'secrets.yml',
]);
export const PRIVATE_KEY_PREFIXES = ['id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519'] as const;
export const SENSITIVE_EXTENSIONS = ['.pem', '.key', '.p12', '.pfx', '.jks', '.keystore'] as const;
const KEYS_DIR_PATTERN = /(^|[\\/])\.tokensafe[\\/]keys([\\/]|$)/i;
const VCS_INTERNAL_PATTERN = /(^|[\\/])\.git([\\/]|$)/i;

export type PathJailReason = 'path_traversal' | 'sensitive_path' | 'invalid_params';

/** Structured workspace path-jail violation mapping to OUMV `-32003` or `-32602`. */
export class PathJailError extends Error {
  readonly code: -32003 | -32602;
  readonly reason: PathJailReason;

  constructor(code: -32003 | -32602, reason: PathJailReason, message: string) {
    super(message);
    this.name = 'PathJailError';
    this.code = code;
    this.reason = reason;
  }
}

function isSensitiveBasename(resolvedPath: string): boolean {
  const normalized = resolvedPath.replace(/\\/g, '/').replace(/\/+$/, '');
  const base = (normalized.split('/').pop() ?? '').toLowerCase();
  if (!base) return false;
  if (EXACT_SENSITIVE_NAMES.has(base)) return true;
  if (base === '.env' || base.startsWith('.env.')) {
    return !ENV_ALLOWLIST.has(base);
  }
  if (PRIVATE_KEY_PREFIXES.some((prefix) => base.startsWith(prefix))) return true;
  if (SENSITIVE_EXTENSIONS.some((ext) => base.endsWith(ext))) return true;
  return false;
}

/** Return `'sensitive_path'` when `resolvedPath` hits credentials, private keys, or VCS internals. */
export function isSensitivePath(resolvedPath: string): 'sensitive_path' | null {
  if (VCS_INTERNAL_PATTERN.test(resolvedPath)) return 'sensitive_path';
  if (KEYS_DIR_PATTERN.test(resolvedPath)) return 'sensitive_path';
  if (isSensitiveBasename(resolvedPath)) return 'sensitive_path';
  return null;
}

/**
 * Resolve symlinks segment-by-segment, including dangling symlinks and loop detection.
 * Fails closed (`PathJailError`) on any `lstatSync` error instead of dropping trailing segments.
 */
export function realpathSegments(resolved: string, seen: Set<string> = new Set()): string {
  const root = path.parse(resolved).root;
  const segments = path.relative(root, resolved).split(path.sep).filter(Boolean);
  let current = root;

  for (let index = 0; index < segments.length; index += 1) {
    const candidate = path.join(current, segments[index]);
    let info: fs.Stats | undefined;
    try {
      info = fs.lstatSync(candidate, { throwIfNoEntry: false });
    } catch (error: any) {
      throw new PathJailError(
        -32003,
        'path_traversal',
        `SECURITY_VIOLATION: cannot resolve ${JSON.stringify(resolved)}: ${error?.message ?? error}`
      );
    }
    if (!info) {
      return path.join(candidate, ...segments.slice(index + 1));
    }
    if (!info.isSymbolicLink()) {
      current = candidate;
      continue;
    }
    try {
      current = fs.realpathSync(candidate);
    } catch (error: any) {
      if (error?.code !== 'ENOENT') {
        throw new PathJailError(
          -32003,
          'path_traversal',
          `SECURITY_VIOLATION: cannot resolve symlink ${JSON.stringify(candidate)}: ${error?.message ?? error}`
        );
      }
      if (seen.has(candidate)) {
        throw new PathJailError(
          -32003,
          'path_traversal',
          `SECURITY_VIOLATION: symlink loop blocked: ${JSON.stringify(candidate)}`
        );
      }
      seen.add(candidate);
      const raw = fs.readlinkSync(candidate);
      const target = path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(path.dirname(candidate), raw);
      current = realpathSegments(target, seen);
    }
  }
  return path.resolve(current);
}

/**
 * Resolve `inputPath` strictly inside `workspaceDir` (§7.2): follows existing and
 * dangling symlinks segment-by-segment and blocks traversal and canonical sensitive paths.
 */
export function resolveWorkspacePath(inputPath: string, workspaceDir: string): string {
  if (!String(inputPath ?? '').trim()) {
    throw new PathJailError(-32602, 'invalid_params', 'INVALID_PARAMS: path is required');
  }

  let canonicalRoot = path.resolve(workspaceDir);
  try {
    if (fs.existsSync(canonicalRoot)) canonicalRoot = fs.realpathSync(canonicalRoot);
  } catch {
    // Keep lexical workspace root if realpath fails before creation.
  }

  const resolvedLexical = path.isAbsolute(inputPath)
    ? path.resolve(inputPath)
    : path.resolve(canonicalRoot, inputPath);
  const resolved = realpathSegments(resolvedLexical);

  const rootWithSep = canonicalRoot.endsWith(path.sep) ? canonicalRoot : canonicalRoot + path.sep;
  if (resolved !== canonicalRoot && !resolved.startsWith(rootWithSep)) {
    throw new PathJailError(
      -32003,
      'path_traversal',
      `Security Violation: Path traversal blocked. Target '${inputPath}' escapes workspace root '${workspaceDir}'.`
    );
  }

  if (isSensitiveBasename(resolved) || KEYS_DIR_PATTERN.test(resolved)) {
    throw new PathJailError(
      -32003,
      'sensitive_path',
      `SECURITY_VIOLATION: access to a credential file is blocked: ${JSON.stringify(inputPath)}`
    );
  }
  if (VCS_INTERNAL_PATTERN.test(resolved)) {
    throw new PathJailError(
      -32003,
      'sensitive_path',
      `SECURITY_VIOLATION: access to a credential file is blocked (VCS internals): ${JSON.stringify(inputPath)}`
    );
  }
  return resolved;
}

// ---------------------------------------------------------------------------
// 2. Atomic filesystem & TokenSafe home helpers (fs-atomic.ts parity)
// ---------------------------------------------------------------------------

/** Resolve the per-user TokenSafe state directory (`TOKENSAFE_HOME` or `~/.tokensafe`). */
export function getTokensafeHomeDir(
  env: Record<string, string | undefined> = process.env,
  fallbackHome?: string
): string {
  const configured = String(env.TOKENSAFE_HOME ?? '').trim();
  if (configured) return path.resolve(configured);
  if (fallbackHome && String(fallbackHome).trim()) return path.resolve(fallbackHome);
  return path.join(os.homedir(), '.tokensafe');
}

/** Resolve symlinks on an existing workspace root so descriptors match across paths. */
export function getCanonicalWorkspaceRoot(rootDir: string): string {
  const abs = path.resolve(rootDir);
  try {
    return fs.existsSync(abs) ? fs.realpathSync(abs) : abs;
  } catch {
    return abs;
  }
}

/**
 * Canonicalize any file path (existing or not-yet-created) by walking up to the
 * nearest existing ancestor and calling `realpathSync`, matching Python's
 * `os.path.realpath(os.path.abspath(path))` for cross-language lock keys.
 */
export function getCanonicalPath(filePath: string): string {
  const abs = path.resolve(filePath);
  const tail: string[] = [];
  let cursor = abs;
  while (true) {
    try {
      const real = fs.realpathSync(cursor);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) return abs;
      tail.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

/** Stable 16-hex identifier for a canonical workspace path. */
export function getWorkspaceRuntimeId(rootDir: string): string {
  const canonical = getCanonicalWorkspaceRoot(rootDir);
  return crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 16);
}

/** Out-of-repo backup directory for a workspace under `TOKENSAFE_HOME`. */
export function getOutOfRepoBackupDir(
  rootDir: string,
  env: Record<string, string | undefined> = process.env
): string {
  return path.join(getTokensafeHomeDir(env), 'backups', getWorkspaceRuntimeId(rootDir));
}

/** Ensure a backup directory exists with restrictive `0o700` permissions. */
export function ensureBackupDir(dir: string): string {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // Best-effort on platforms without full POSIX modes.
  }
  return dir;
}

/**
 * Atomically write bytes or UTF-8 text via same-directory exclusive temp file (`O_EXCL`),
 * full write loop, `fsync`, mode preservation, and rename.
 */
export function writeFileAtomic(filePath: string, data: string | Buffer, mode?: number): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  let fileMode = mode;
  if (fileMode === undefined) {
    try {
      fileMode = fs.statSync(filePath).mode & 0o777;
    } catch {
      fileMode = 0o644;
    }
  }
  const suffix = crypto.randomBytes(6).toString('hex');
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${suffix}.tmp`);
  try {
    const fd = fs.openSync(tmpPath, 'wx', fileMode);
    try {
      const buf = typeof data === 'string' ? Buffer.from(data, 'utf-8') : data;
      let offset = 0;
      while (offset < buf.length) {
        const written = fs.writeSync(fd, buf, offset, buf.length - offset, offset);
        if (written <= 0) throw new Error(`Short write while writing ${tmpPath}`);
        offset += written;
      }
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    try {
      fs.chmodSync(tmpPath, fileMode);
    } catch {
      // Best-effort permission sync on platforms without full POSIX modes.
    }
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // Ignore cleanup errors for partial temp files.
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// 3. Canonical cross-language O_EXCL JSON lockfile (file-lock.ts parity)
// ---------------------------------------------------------------------------

const RECLAIM_STALE_MS = 5_000;
const EMPTY_LOCK_GRACE_MS = 2_000;
const SYNC_SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

interface LockMetadata {
  pid?: unknown;
  startedAt?: unknown;
  token?: unknown;
}

export interface FileLockOptions {
  timeoutMs?: number;
  staleMs?: number;
  pollIntervalMs?: number;
  env?: Record<string, string | undefined>;
  fallbackHome?: string;
}

/** Check whether a PID currently refers to a living OS process (POSIX; conservative on Windows). */
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (process.platform === 'win32') return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === 'EPERM';
  }
}

/**
 * Canonical cross-language lock path (`$TOKENSAFE_HOME/locks/<sha256(realpath(abs))[:16]>.lock`).
 * Identical to `oumv/packages/runtime-core/src/file-lock.ts` and Python's `lock_path_for`.
 */
export function lockPathForFile(
  filePath: string,
  options: Pick<FileLockOptions, 'env' | 'fallbackHome'> = {}
): string {
  const canonical = getCanonicalPath(filePath);
  const key = crypto.createHash('sha256').update(canonical, 'utf-8').digest('hex').slice(0, 16);
  return path.join(getTokensafeHomeDir(options.env, options.fallbackHome), 'locks', `${key}.lock`);
}

function readLockMetadata(lockPath: string): LockMetadata | null {
  try {
    const raw = fs.readFileSync(lockPath, 'utf-8').trim();
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as LockMetadata) : null;
  } catch {
    return null;
  }
}

function isLockStale(lockPath: string, staleMs: number): boolean {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(lockPath);
  } catch {
    return false;
  }
  const info = readLockMetadata(lockPath);
  if (info) {
    const pid = Number(info.pid);
    if (Number.isInteger(pid) && pid > 0 && process.platform !== 'win32' && !isPidAlive(pid)) {
      return true;
    }
    const startedAt = Number(info.startedAt);
    if (Number.isFinite(startedAt) && startedAt > 0 && Date.now() - startedAt > staleMs) {
      return true;
    }
    return false;
  }
  const graceMs = Math.max(staleMs, EMPTY_LOCK_GRACE_MS);
  return Date.now() - stat.mtimeMs > graceMs;
}

function releaseIfOwner(lockPath: string, token: string): void {
  try {
    const info = readLockMetadata(lockPath);
    if (!info || info.token === token) {
      fs.rmSync(lockPath, { force: true });
    }
  } catch {
    // Ignore cleanup errors if the lock file was already removed.
  }
}

function tryAcquireReclaimGuard(reclaimPath: string): number | null {
  try {
    return fs.openSync(reclaimPath, 'wx', 0o600);
  } catch (err: any) {
    if (err?.code !== 'EEXIST') return null;
    try {
      const stat = fs.statSync(reclaimPath);
      if (Date.now() - stat.mtimeMs > RECLAIM_STALE_MS) {
        fs.rmSync(reclaimPath, { force: true });
        return fs.openSync(reclaimPath, 'wx', 0o600);
      }
    } catch {
      return null;
    }
    return null;
  }
}

function tryReclaimStaleLock(lockPath: string, staleMs: number): boolean {
  if (!isLockStale(lockPath, staleMs)) return false;
  const reclaimPath = `${lockPath}.reclaim`;
  const guardFd = tryAcquireReclaimGuard(reclaimPath);
  if (guardFd === null) return false;
  try {
    if (!fs.existsSync(lockPath)) return true;
    if (!isLockStale(lockPath, staleMs)) return false;
    fs.rmSync(lockPath, { force: true });
    return true;
  } catch {
    return false;
  } finally {
    try {
      fs.closeSync(guardFd);
    } catch {}
    try {
      fs.rmSync(reclaimPath, { force: true });
    } catch {}
  }
}

function sleepSync(ms: number): void {
  try {
    Atomics.wait(SYNC_SLEEP_BUF, 0, 0, Math.max(1, Math.floor(ms)));
  } catch {
    const waitUntil = Date.now() + ms;
    while (Date.now() < waitUntil) {
      // Busy-wait fallback only when Atomics.wait is disallowed.
    }
  }
}

function ensureLockDir(lockPath: string): void {
  const dir = path.dirname(lockPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {}
}

/**
 * Acquire an exclusive cross-language advisory lock file (`O_EXCL` + JSON owner token
 * + `.reclaim` guard) asynchronously without blocking the event loop.
 */
export async function acquireFileLock(
  workspaceDir: string,
  file: string,
  options: FileLockOptions = {}
): Promise<() => void> {
  const timeoutMs = options.timeoutMs ?? 5000;
  const staleMs = options.staleMs ?? 60_000;
  const pollIntervalMs = Math.max(1, options.pollIntervalMs ?? 10);
  const resolvedTarget = path.isAbsolute(file) ? file : path.resolve(workspaceDir, file);
  const lockPath = lockPathForFile(resolvedTarget, options);
  ensureLockDir(lockPath);
  const token = crypto.randomBytes(16).toString('hex');
  const deadline = Date.now() + timeoutMs;

  let acquired = false;
  while (!acquired) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      try {
        fs.writeSync(fd, JSON.stringify({ pid: process.pid, startedAt: Date.now(), token }));
      } catch {
        // Metadata write is advisory; O_EXCL already established ownership.
      } finally {
        try {
          fs.closeSync(fd);
        } catch {}
      }
      acquired = true;
    } catch (err: any) {
      if (err?.code !== 'EEXIST') throw err;
      if (tryReclaimStaleLock(lockPath, staleMs)) continue;
      if (Date.now() >= deadline) {
        throw new Error(`Timed out acquiring file lock for ${file}`);
      }
      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
    }
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    releaseIfOwner(lockPath, token);
  };
}

/**
 * Synchronous exclusive cross-language file lock using the exact same canonical
 * `$TOKENSAFE_HOME/locks/<sha256(realpath(abs))[:16]>.lock` path, JSON payload,
 * `.reclaim` guard, and owner-token release as `acquireFileLock`.
 */
export function withFileLockSync<T>(
  filePath: string,
  fn: () => T,
  options: FileLockOptions = {}
): T {
  const timeoutMs = options.timeoutMs ?? 5000;
  const staleMs = options.staleMs ?? 60_000;
  const pollIntervalMs = Math.max(1, options.pollIntervalMs ?? 5);
  const lockPath = lockPathForFile(filePath, options);
  ensureLockDir(lockPath);
  const token = crypto.randomBytes(16).toString('hex');
  const deadline = Date.now() + timeoutMs;

  let acquired = false;
  while (!acquired) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      try {
        fs.writeSync(fd, JSON.stringify({ pid: process.pid, startedAt: Date.now(), token }));
      } finally {
        try {
          fs.closeSync(fd);
        } catch {}
      }
      acquired = true;
    } catch (err: any) {
      if (err?.code !== 'EEXIST') throw err;
      if (tryReclaimStaleLock(lockPath, staleMs)) continue;
      if (Date.now() >= deadline) {
        throw new Error(`Timed out acquiring file lock for ${filePath}`);
      }
      sleepSync(pollIntervalMs);
    }
  }

  try {
    return fn();
  } finally {
    releaseIfOwner(lockPath, token);
  }
}

/**
 * Synchronous exclusive lock for registry descriptor updates.
 * Reclaims stale PID or >10s locks under a `.reclaim` guard and throws on timeout.
 */
export function withDescriptorLockSync<T>(targetPath: string, fn: () => T, timeoutMs = 2000): T {
  const lockPath = `${targetPath}.lock`;
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const token = crypto.randomBytes(16).toString('hex');
  const deadline = Date.now() + timeoutMs;
  let acquired = false;
  while (!acquired) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      try {
        fs.writeSync(fd, JSON.stringify({ pid: process.pid, startedAt: Date.now(), token }));
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
    } catch (err: any) {
      if (err?.code !== 'EEXIST') throw err;
      if (tryReclaimStaleLock(lockPath, 10_000)) continue;
      if (Date.now() >= deadline) {
        throw new Error(`Timed out acquiring descriptor lock for ${targetPath}`);
      }
      sleepSync(5);
    }
  }
  try {
    return fn();
  } finally {
    if (acquired) {
      releaseIfOwner(lockPath, token);
    }
  }
}

// ---------------------------------------------------------------------------
// 4. OCC hashing, compact conflict diff, and fatal UTF-8 decoding (occ.ts parity)
// ---------------------------------------------------------------------------

/** Canonical OCC version hash over exact file bytes (`sha256:<hex>`). */
export function computeContentVersion(data: string | Buffer): string {
  return 'sha256:' + crypto.createHash('sha256').update(data).digest('hex');
}

export interface OccConflictDiff {
  changedLines: number[];
  compactDiff: string;
}

/**
 * Build a compact 1-based line diff summary for OCC `-32001` error payloads,
 * capped at `maxLines` lines and 2048 characters.
 */
export function computeOccConflictDiff(
  expectedText: string,
  actualText: string,
  maxLines = 20
): OccConflictDiff {
  const expectedLines = expectedText.split(/\r?\n/);
  const actualLines = actualText.split(/\r?\n/);
  const limit = Math.max(expectedLines.length, actualLines.length);
  const changedLines: number[] = [];
  const diffLines: string[] = [];

  for (let i = 0; i < limit; i += 1) {
    const exp = expectedLines[i];
    const act = actualLines[i];
    if (exp === act) continue;
    const lineNo = i + 1;
    changedLines.push(lineNo);
    if (diffLines.length < maxLines) {
      if (exp !== undefined && act !== undefined) {
        diffLines.push(`L${lineNo}: -${exp.slice(0, 120)} | +${act.slice(0, 120)}`);
      } else if (exp === undefined && act !== undefined) {
        diffLines.push(`L${lineNo}: +${act.slice(0, 120)}`);
      } else if (exp !== undefined) {
        diffLines.push(`L${lineNo}: -${exp.slice(0, 120)}`);
      }
    }
  }

  let compactDiff = diffLines.join('\n');
  if (compactDiff.length > 2048) {
    compactDiff = compactDiff.slice(0, 2033) + '\n...(truncated)';
  }
  return { changedLines, compactDiff };
}

const FATAL_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

/** Decode raw bytes as strict UTF-8, throwing on invalid byte sequences. */
export function decodeUtf8Fatal(bytes: Buffer | Uint8Array): string {
  return FATAL_UTF8_DECODER.decode(bytes);
}

// ---------------------------------------------------------------------------
// 5. Runtime descriptor helpers (descriptor.ts parity)
// ---------------------------------------------------------------------------

export type RuntimeDescriptorProfile = 'frontend' | 'backend';

export interface DescriptorOptions {
  env?: Record<string, string | undefined>;
  fallbackHome?: string;
}

/** Global per-workspace runtime descriptor file under `$TOKENSAFE_HOME/runtimes/<id>.json`. */
export function getGlobalRuntimeDescriptorPath(rootDir: string, options: DescriptorOptions = {}): string {
  return path.join(
    getTokensafeHomeDir(options.env, options.fallbackHome),
    'runtimes',
    `${getWorkspaceRuntimeId(rootDir)}.json`
  );
}

/** Global per-workspace contracts descriptor path under `$TOKENSAFE_HOME/contracts/<id>.json`. */
export function getGlobalContractsPath(rootDir: string, options: DescriptorOptions = {}): string {
  return path.join(
    getTokensafeHomeDir(options.env, options.fallbackHome),
    'contracts',
    `${getWorkspaceRuntimeId(rootDir)}.json`
  );
}

function tokensafeIgnoredByFile(filePath: string): boolean | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const content = fs.readFileSync(filePath, 'utf-8');
    let matched: boolean | null = null;
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.replace(/#.*$/, '').trim();
      if (!line) continue;
      if (/^!\/?\.tokensafe\/?(?:\*\*|\*)?$/.test(line)) {
        matched = false;
      } else if (/^\/?\.tokensafe(?:\/(?:\*\*|\*)?)?$/.test(line)) {
        matched = true;
      }
    }
    return matched;
  } catch {
    return null;
  }
}

export function isTokensafeIgnoredInRepo(rootDir: string): boolean {
  const gitignore = tokensafeIgnoredByFile(path.join(rootDir, '.gitignore'));
  if (gitignore !== null) return gitignore;
  const exclude = tokensafeIgnoredByFile(path.join(rootDir, '.git', 'info', 'exclude'));
  return exclude === true;
}

function updateJsonDescriptorFile(
  filePath: string,
  updater: (existing: Record<string, any>) => Record<string, any> | null
): void {
  try {
    withDescriptorLockSync(filePath, () => {
      let existing: Record<string, any> = {};
      if (fs.existsSync(filePath)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
          if (parsed && typeof parsed === 'object') existing = parsed;
        } catch {
          existing = {};
        }
      }
      const next = updater(existing);
      if (next === null) {
        if (fs.existsSync(filePath)) {
          fs.rmSync(filePath, { force: true });
        }
        return;
      }
      writeFileAtomic(filePath, JSON.stringify(next, null, 2) + '\n', 0o600);
    });
  } catch {
    // Descriptor registration failures are non-fatal for dev server startup.
  }
}

/** Write or update one profile section (`frontend` or `backend`) with 0600 atomic I/O and PID ownership. */
export function writeWorkspaceRuntimeDescriptor(
  rootDir: string,
  section: RuntimeDescriptorProfile,
  entry: Record<string, unknown>,
  options: DescriptorOptions = {}
): string {
  const canonicalRoot = getCanonicalWorkspaceRoot(rootDir);
  const globalFile = getGlobalRuntimeDescriptorPath(rootDir, options);
  const token =
    typeof entry.authToken === 'string' && entry.authToken
      ? entry.authToken
      : typeof entry.sessionToken === 'string' && entry.sessionToken
        ? entry.sessionToken
        : undefined;
  const enrichedEntry: Record<string, unknown> = {
    ...entry,
    pid: process.pid,
    ...(token ? { authToken: token, sessionToken: token } : {}),
  };
  const updater = (existing: Record<string, any>) => ({
    ...existing,
    workspaceRoot: canonicalRoot,
    pid: process.pid,
    updatedAt: Date.now(),
    [section]: enrichedEntry,
  });

  updateJsonDescriptorFile(globalFile, updater);

  if (isTokensafeIgnoredInRepo(rootDir)) {
    const localFile = path.join(rootDir, '.tokensafe', 'runtime.json');
    updateJsonDescriptorFile(localFile, updater);
  }
  return globalFile;
}

/** Clear only this process's profile section while keeping any sibling profile alive. */
export function clearWorkspaceRuntimeDescriptor(
  rootDir: string,
  section: RuntimeDescriptorProfile,
  options: DescriptorOptions = {}
): void {
  const other: RuntimeDescriptorProfile = section === 'frontend' ? 'backend' : 'frontend';
  const updater = (existing: Record<string, any>) => {
    if (!existing || typeof existing !== 'object' || Object.keys(existing).length === 0) return null;
    const sectionPid = existing[section]?.pid;
    if (sectionPid !== undefined) {
      if (sectionPid !== process.pid) return existing;
    } else if (existing.pid && existing.pid !== process.pid) {
      return existing;
    }
    const copy = { ...existing };
    delete copy[section];
    if (!copy.frontend && !copy.backend) {
      return null;
    }
    if (copy[other]?.pid) {
      copy.pid = copy[other].pid;
    }
    copy.updatedAt = Date.now();
    return copy;
  };

  updateJsonDescriptorFile(getGlobalRuntimeDescriptorPath(rootDir, options), updater);
  const localFile = path.join(rootDir, '.tokensafe', 'runtime.json');
  if (fs.existsSync(localFile)) {
    updateJsonDescriptorFile(localFile, updater);
  }
}
