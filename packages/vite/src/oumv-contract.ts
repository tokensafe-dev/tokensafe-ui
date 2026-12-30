import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  PathJailError,
  isPidAlive,
  isSensitivePath as _baseIsSensitivePath,
  lockPathForFile,
  resolveWorkspacePath as _baseResolveWorkspacePath,
  type FileLockOptions,
} from 'tokensafe-oumv/runtime-core';

export function isSensitivePath(filePath: string): boolean {
  if (_baseIsSensitivePath(filePath)) return true;
  const base = path.basename(String(filePath || '')).toLowerCase();
  if (!base) return false;
  if (base.endsWith('.example') || base.endsWith('.sample') || base.endsWith('.template')) return false;
  if (base.includes('.example.') || base.includes('.sample.') || base.includes('.template.')) return false;
  return base.endsWith('.env');
}

export function resolveWorkspacePath(inputPath: string, workspaceDir: string): string {
  const resolved = _baseResolveWorkspacePath(inputPath, workspaceDir);
  if (isSensitivePath(resolved) || isSensitivePath(inputPath)) {
    throw new PathJailError(-32003, 'sensitive_path', `SECURITY_VIOLATION: access to a credential file is blocked: "${inputPath}"`);
  }
  return resolved;
}

export {
  PathJailError,
  acquireFileLock,
  clearWorkspaceRuntimeDescriptor,
  computeContentVersion,
  computeOccConflictDiff,
  getCanonicalPath,
  getCanonicalWorkspaceRoot,
  getGlobalContractsPath,
  getGlobalRuntimeDescriptorPath,
  getOutOfRepoBackupDir,
  getTokensafeHomeDir,
  getWorkspaceRuntimeId,
  isPidAlive,
  isSensitivePath as baseIsSensitivePath,
  isTokensafeIgnoredInRepo,
  lockPathForFile,
  resolveWorkspacePath as baseResolveWorkspacePath,
  splitSourceTarget,
  withDescriptorLockSync,
  writeFileAtomic,
  writeWorkspaceRuntimeDescriptor,
  type DescriptorOptions,
  type FileLockOptions,
  type OccConflictDiff,
  type PathJailReason,
  type RuntimeDescriptorProfile,
} from 'tokensafe-oumv/runtime-core';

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

const RECLAIM_STALE_MS = 5_000;
const EMPTY_LOCK_GRACE_MS = 2_000;
const SYNC_SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));
const FATAL_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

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
        `SECURITY_VIOLATION: cannot resolve ${JSON.stringify(resolved)}: ${error?.message ?? error}`,
      );
    }
    if (!info) return path.join(candidate, ...segments.slice(index + 1));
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
          `SECURITY_VIOLATION: cannot resolve symlink ${JSON.stringify(candidate)}: ${error?.message ?? error}`,
        );
      }
      if (seen.has(candidate)) {
        throw new PathJailError(-32003, 'path_traversal', `SECURITY_VIOLATION: symlink loop blocked: ${JSON.stringify(candidate)}`);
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
 * Secret Leak Interceptor.
 * Prevents writing files containing unmasked credentials or private keys.
 * Kept inline here (zero-dep) so `@tokensafe-ui/vite` never statically imports
 * `@tokensafe-ui/mcp`'s barrel (which pulls in SolidJS via core/observer).
 */
export function checkSecretLeak(content: string): { hasLeak: boolean; reason?: string } {
  // Check for private key headers
  if (/BEGIN (?:RSA |OPENSSH |EC |PGP |DSA )?PRIVATE KEY/.test(content)) {
    return {
      hasLeak: true,
      reason: 'Hardcoded private key detected in source payload',
    };
  }

  // Check for common API token prefixes
  const secretPatterns = [
    /ghp_[a-zA-Z0-9]{36}/,          // GitHub personal access token
    /gho_[a-zA-Z0-9]{36}/,          // GitHub OAuth token
    /ghu_[a-zA-Z0-9]{36}/,          // GitHub user-to-server token
    /ghs_[a-zA-Z0-9]{36}/,          // GitHub server-to-server token
    /github_pat_[a-zA-Z0-9_]{22,}/, // GitHub fine-grained personal access token
    /glpat-[a-zA-Z0-9_-]{20,}/,     // GitLab personal access token
    /AKIA[0-9A-Z]{16}/,             // AWS access key ID
    /sk_live_[0-9a-zA-Z]{24,}/,     // Stripe live secret key
    /sk_test_[0-9a-zA-Z]{24,}/,     // Stripe test secret key
    /sk-[a-zA-Z0-9]{32,}/,          // OpenAI / API secret keys
    /xox[baprs]-[0-9a-zA-Z]{10,}/,  // Slack tokens
    /AIza[0-9A-Za-z-_]{35}/,        // Google API keys
  ];

  for (const pattern of secretPatterns) {
    if (pattern.test(content)) {
      return {
        hasLeak: true,
        reason: `Potential secret or API token matching pattern '${pattern.source}' detected`,
      };
    }
  }

  return { hasLeak: false };
}

export function ensureBackupDir(dir: string): string {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // Best-effort on platforms without full POSIX modes.
  }
  return dir;
}

export function decodeUtf8Fatal(bytes: Buffer | Uint8Array): string {
  return FATAL_UTF8_DECODER.decode(bytes);
}

function readLockMetadata(lockPath: string): { pid?: unknown; startedAt?: unknown; token?: unknown } | null {
  try {
    const raw = fs.readFileSync(lockPath, 'utf-8').trim();
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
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
    if (Number.isInteger(pid) && pid > 0 && process.platform !== 'win32' && !isPidAlive(pid)) return true;
    const startedAt = Number(info.startedAt);
    if (Number.isFinite(startedAt) && startedAt > 0 && Date.now() - startedAt > staleMs) return true;
    return false;
  }
  return Date.now() - stat.mtimeMs > Math.max(staleMs, EMPTY_LOCK_GRACE_MS);
}

function tryReclaimStaleLock(lockPath: string, staleMs: number): boolean {
  if (!isLockStale(lockPath, staleMs)) return false;
  const reclaimPath = `${lockPath}.reclaim`;
  let guardFd: number | null = null;
  try {
    guardFd = fs.openSync(reclaimPath, 'wx', 0o600);
  } catch (err: any) {
    if (err?.code === 'EEXIST') {
      try {
        if (Date.now() - fs.statSync(reclaimPath).mtimeMs > RECLAIM_STALE_MS) {
          fs.rmSync(reclaimPath, { force: true });
          guardFd = fs.openSync(reclaimPath, 'wx', 0o600);
        }
      } catch {
        return false;
      }
    }
    if (guardFd === null) return false;
  }
  try {
    if (!fs.existsSync(lockPath)) return true;
    if (!isLockStale(lockPath, staleMs)) return false;
    fs.rmSync(lockPath, { force: true });
    return true;
  } catch {
    return false;
  } finally {
    try { fs.closeSync(guardFd); } catch {}
    try { fs.rmSync(reclaimPath, { force: true }); } catch {}
  }
}

function releaseIfOwner(lockPath: string, token: string): void {
  try {
    const info = readLockMetadata(lockPath);
    if (!info || info.token === token) fs.rmSync(lockPath, { force: true });
  } catch {}
}

function sleepSync(ms: number): void {
  try {
    Atomics.wait(SYNC_SLEEP_BUF, 0, 0, Math.max(1, Math.floor(ms)));
  } catch {
    const waitUntil = Date.now() + ms;
    while (Date.now() < waitUntil) {}
  }
}

function sleepAsync(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(1, Math.floor(ms))));
}

export async function withFileLock<T>(
  filePath: string,
  fn: () => T | Promise<T>,
  options: FileLockOptions = {}
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 5000;
  const staleMs = options.staleMs ?? 60_000;
  const pollIntervalMs = Math.max(1, options.pollIntervalMs ?? 5);
  const lockPath = lockPathForFile(filePath, options);
  fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  const token = crypto.randomBytes(16).toString('hex');
  const deadline = Date.now() + timeoutMs;
  while (true) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      try {
        fs.writeSync(fd, JSON.stringify({ pid: process.pid, startedAt: Date.now(), token }));
      } finally {
        fs.closeSync(fd);
      }
      break;
    } catch (err: any) {
      if (err?.code !== 'EEXIST') throw err;
      if (tryReclaimStaleLock(lockPath, staleMs)) continue;
      if (Date.now() >= deadline) throw new Error(`Timed out acquiring file lock for ${filePath}`);
      await sleepAsync(pollIntervalMs);
    }
  }
  try {
    return await fn();
  } finally {
    releaseIfOwner(lockPath, token);
  }
}

export function withFileLockSync<T>(filePath: string, fn: () => T, options: FileLockOptions = {}): T {
  const timeoutMs = options.timeoutMs ?? 5000;
  const staleMs = options.staleMs ?? 60_000;
  const pollIntervalMs = Math.max(1, options.pollIntervalMs ?? 5);
  const lockPath = lockPathForFile(filePath, options);
  fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  const token = crypto.randomBytes(16).toString('hex');
  const deadline = Date.now() + timeoutMs;
  while (true) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      try {
        fs.writeSync(fd, JSON.stringify({ pid: process.pid, startedAt: Date.now(), token }));
      } finally {
        fs.closeSync(fd);
      }
      break;
    } catch (err: any) {
      if (err?.code !== 'EEXIST') throw err;
      if (tryReclaimStaleLock(lockPath, staleMs)) continue;
      if (Date.now() >= deadline) throw new Error(`Timed out acquiring file lock for ${filePath}`);
      sleepSync(pollIntervalMs);
    }
  }
  try {
    return fn();
  } finally {
    releaseIfOwner(lockPath, token);
  }
}
