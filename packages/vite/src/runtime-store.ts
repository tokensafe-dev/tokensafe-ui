import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

export function getTokensafeHomeDir(): string {
  return process.env.TOKENSAFE_HOME
    ? path.resolve(process.env.TOKENSAFE_HOME)
    : path.join(os.homedir(), '.tokensafe');
}

export function getCanonicalWorkspaceRoot(rootDir: string): string {
  const abs = path.resolve(rootDir);
  try {
    return fs.realpathSync(abs);
  } catch {
    return abs;
  }
}

export function getWorkspaceRuntimeId(rootDir: string): string {
  const canonical = getCanonicalWorkspaceRoot(rootDir);
  return crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 16);
}

export function getOutOfRepoBackupDir(rootDir: string): string {
  return path.join(getTokensafeHomeDir(), 'backups', getWorkspaceRuntimeId(rootDir));
}

export function writeFileAtomic(filePath: string, data: string | Buffer, mode?: number): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  let fileMode = mode;
  if (fileMode === undefined) {
    try {
      fileMode = fs.statSync(filePath).mode & 0o777;
    } catch {
      fileMode = 0o644;
    }
  }
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  try {
    const fd = fs.openSync(tmpPath, 'wx', fileMode);
    try {
      const buf = typeof data === 'string' ? Buffer.from(data, 'utf-8') : data;
      fs.writeSync(fd, buf, 0, buf.length, 0);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    try {
      fs.chmodSync(tmpPath, fileMode);
    } catch {}
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {}
    throw err;
  }
}

export function getGlobalRuntimeDescriptorPath(rootDir: string): string {
  return path.join(getTokensafeHomeDir(), 'runtimes', `${getWorkspaceRuntimeId(rootDir)}.json`);
}

export function getGlobalContractsPath(rootDir: string): string {
  return path.join(getTokensafeHomeDir(), 'contracts', `${getWorkspaceRuntimeId(rootDir)}.json`);
}

export function isTokensafeIgnoredInRepo(rootDir: string): boolean {
  // Only mirror locally when .gitignore explicitly ignores .tokensafe/ — the mere
  // presence of `.tokensafe/` (which may contain tracked `.tokensafe/oumv.json`)
  // must never cause a session token to be written inside the git tree.
  try {
    const gitignorePath = path.join(rootDir, '.gitignore');
    if (fs.existsSync(gitignorePath)) {
      const content = fs.readFileSync(gitignorePath, 'utf-8');
      return content
        .split(/\r?\n/)
        .some((line) => /^\s*\/?\.tokensafe\/?\s*(#.*)?$/.test(line));
    }
  } catch {}
  return false;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === 'EPERM';
  }
}

function withDescriptorLock<T>(targetPath: string, fn: () => T): T {
  const lockPath = `${targetPath}.lock`;
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + 2000;
  let acquired = false;
  while (!acquired) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      try {
        fs.writeSync(fd, JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
    } catch (err: any) {
      if (err?.code !== 'EEXIST') throw err;
      try {
        const raw = fs.readFileSync(lockPath, 'utf-8');
        const info = JSON.parse(raw);
        const age = Date.now() - Number(info?.startedAt || 0);
        if ((Number(info?.pid) && !isPidAlive(Number(info.pid))) || age > 10_000) {
          fs.rmSync(lockPath, { force: true });
          continue;
        }
      } catch {
        try {
          const stat = fs.statSync(lockPath);
          if (Date.now() - stat.mtimeMs > 10_000) {
            fs.rmSync(lockPath, { force: true });
            continue;
          }
        } catch {}
      }
      if (Date.now() >= deadline) {
        break;
      }
      const waitUntil = Date.now() + 10;
      while (Date.now() < waitUntil) {
        /* brief spin for 10ms */
      }
    }
  }
  try {
    return fn();
  } finally {
    if (acquired) {
      try {
        fs.rmSync(lockPath, { force: true });
      } catch {}
    }
  }
}

function writeJsonDescriptorFile(
  filePath: string,
  updater: (existing: Record<string, any>) => Record<string, any> | null
): void {
  try {
    withDescriptorLock(filePath, () => {
      let existing: Record<string, any> = {};
      if (fs.existsSync(filePath)) {
        try {
          existing = JSON.parse(fs.readFileSync(filePath, 'utf-8')) || {};
        } catch {}
      }
      const next = updater(existing);
      if (next === null) {
        if (fs.existsSync(filePath)) {
          fs.rmSync(filePath, { force: true });
        }
        return;
      }
      writeFileAtomic(filePath, JSON.stringify(next, null, 2), 0o600);
    });
  } catch {}
}

export function writeWorkspaceRuntimeDescriptor(
  rootDir: string,
  section: 'frontend' | 'backend',
  entry: Record<string, unknown>
): void {
  const canonicalRoot = getCanonicalWorkspaceRoot(rootDir);
  const globalFile = getGlobalRuntimeDescriptorPath(rootDir);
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

  writeJsonDescriptorFile(globalFile, updater);

  // Zero repo footprint: only write inside <rootDir>/.tokensafe if .gitignore ignores it
  if (isTokensafeIgnoredInRepo(rootDir)) {
    const localFile = path.join(rootDir, '.tokensafe', 'runtime.json');
    writeJsonDescriptorFile(localFile, updater);
  }
}

export function clearWorkspaceRuntimeDescriptor(rootDir: string, section: 'frontend' | 'backend'): void {
  const other = section === 'frontend' ? 'backend' : 'frontend';
  const updater = (existing: Record<string, any>) => {
    if (!existing || typeof existing !== 'object') return null;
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

  writeJsonDescriptorFile(getGlobalRuntimeDescriptorPath(rootDir), updater);
  const localFile = path.join(rootDir, '.tokensafe', 'runtime.json');
  if (fs.existsSync(localFile)) {
    writeJsonDescriptorFile(localFile, updater);
  }
}
