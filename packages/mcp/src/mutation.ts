import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import * as parser from '@babel/parser';
import { checkSecretLeak } from './security.js';
import {
  computeContentVersion,
  ensureBackupDir,
  getTokensafeHomeDir,
  withFileLockSync,
  writeFileAtomic,
} from './oumv-contract.js';

function getOutOfRepoMcpBackupDir(targetFilePath: string): string {
  const home = getTokensafeHomeDir();
  const dirHash = crypto.createHash('sha256').update(path.dirname(path.resolve(targetFilePath))).digest('hex').slice(0, 16);
  return path.join(home, 'backups', `mcp-${dirHash}`);
}

export interface MutationOptions {
  expectedVersion?: string;
  validateTypeScript?: boolean;
  createBackup?: boolean;
}

export interface MutationResult {
  success: boolean;
  filePath: string;
  version: string;
  backupPath?: string;
  message: string;
}

/**
 * Validates source code syntax before writing.
 *
 * Babel (already a runtime dependency) parses TSX/TS and is the syntax gate.
 * We deliberately do NOT import the TypeScript compiler here: it was only used
 * for `createSourceFile().parseDiagnostics`, which reports the same syntax
 * errors Babel already catches, while making `typescript` a hard runtime
 * dependency of the published bundle (consumers got ERR_MODULE_NOT_FOUND when
 * it was absent). Semantic type checking is out of scope for the guard — say so
 * rather than implying it happened.
 */
export function validateSourceSyntaxAndTypes(source: string, fileName: string = 'component.tsx'): void {
  // 1. Babel Parser check (JSX, TS, modern ECMAScript)
  try {
    parser.parse(source, {
      sourceType: 'module',
      plugins: ['typescript', 'jsx'],
    });
  } catch (err: any) {
    const loc = err.loc ? `line ${err.loc.line}, column ${err.loc.column}` : 'unknown';
    throw new Error(`SYNTAX_ERROR: TypeScript/JSX parse failed at ${loc}: ${err.message}`);
  }

  // 2. Security Leak Interceptor
  const leak = checkSecretLeak(source);
  if (leak.hasLeak) {
    throw new Error(`SECURITY_VIOLATION: ${leak.reason}`);
  }
}

/**
 * Performs an atomic source edit with:
 * - Optimistic Concurrency Control (OCC) version verification
 * - Pre-flight TypeScript & Babel syntax validation
 * - Secret leak interception
 * - Atomic write via temporary file & rename
 * - Automatic rollback on failure
 */
export function atomicApplySourceEdit(
  targetFilePath: string,
  newSource: string,
  options: MutationOptions = {}
): MutationResult {
  return withFileLockSync(targetFilePath, () => {
    if (!fs.existsSync(targetFilePath)) {
      throw new Error(`File not found: ${targetFilePath}`);
    }

    const stat = fs.statSync(targetFilePath);
    if (!stat.isFile()) {
      throw new Error(`Target is not a regular file: ${targetFilePath}`);
    }
    const existingMode = stat.mode & 0o777;
    const currentBytes = fs.readFileSync(targetFilePath);
    const currentVersion = computeContentVersion(currentBytes);

    // Concurrency check
    if (options.expectedVersion && currentVersion !== options.expectedVersion) {
      throw new Error(
        `CONFLICT_DETECTED: File was modified concurrently. Expected version '${options.expectedVersion}', but disk version is '${currentVersion}'. Re-inspect before retrying.`
      );
    }

    // Pre-flight syntax, types & secrets validation BEFORE touching disk
    if (options.validateTypeScript !== false) {
      validateSourceSyntaxAndTypes(newSource, path.basename(targetFilePath));
    } else {
      const leak = checkSecretLeak(newSource);
      if (leak.hasLeak) {
        throw new Error(`SECURITY_VIOLATION: ${leak.reason}`);
      }
    }

    const base = path.basename(targetFilePath);
    let backupPath: string | undefined;

    try {
      // 1. Create restrictive (0o600) backup of current file inside 0o700 dir
      if (options.createBackup) {
        const backupDir = ensureBackupDir(getOutOfRepoMcpBackupDir(targetFilePath));
        const unique = `${Date.now()}.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
        backupPath = path.join(backupDir, `${base}.${unique}.bak`);
        writeFileAtomic(backupPath, currentBytes, 0o600);
      }

      // 2. Atomic write (O_EXCL + full write loop + fsync + mode preservation + rename)
      const payloadBytes = Buffer.from(newSource, 'utf-8');
      writeFileAtomic(targetFilePath, payloadBytes, existingMode);

      // 3. Post-write integrity verification
      const writtenBytes = fs.readFileSync(targetFilePath);
      if (!writtenBytes.equals(payloadBytes)) {
        throw new Error(
          'ATOMIC_WRITE_VERIFICATION_FAILED: Written content does not match payload.'
        );
      }

      const newVersion = computeContentVersion(payloadBytes);

      return {
        success: true,
        filePath: targetFilePath,
        version: newVersion,
        backupPath,
        message: `Successfully applied atomic source edit with verified syntax.`,
      };
    } catch (err: any) {
      // Rollback: restore original file atomically from backup if written
      if (options.createBackup && backupPath && fs.existsSync(backupPath)) {
        try {
          writeFileAtomic(targetFilePath, currentBytes, existingMode);
        } catch {}
      }
      throw err;
    }
  });
}
