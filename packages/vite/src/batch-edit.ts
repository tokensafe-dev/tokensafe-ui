import fs from 'node:fs';
import path from 'node:path';
import {
  checkSecretLeak,
  computeContentVersion,
  computeOccConflictDiff,
  decodeUtf8Fatal,
  withFileLock,
  withFileLockSync,
  writeFileAtomic,
} from './oumv-contract.js';
import { applyPatchHunks, type PatchHunkInput } from './patch-hunks.js';

export const MAX_BATCH_ITEMS = 16;

const ERR_CONFLICT = -32001;
const ERR_SYNTAX = -32002;
const ERR_SECURITY = -32003;
const ERR_UNSUPPORTED = -32006;
const ERR_RESOURCE_NOT_FOUND = -32009;
const ERR_VALIDATION_FAILED = -32011;
const ERR_INVALID_PARAMS = -32602;
const ERR_INTERNAL = -32603;

export interface BatchHunk {
  target: string;
  replacement: string;
  startLine?: number | string;
  endLine?: number | string;
  replaceAll?: boolean;
}

export interface BatchItem {
  path: string;
  filePath?: string;
  mode?: string;
  expectedVersion?: string;
  replacement?: string;
  source?: string;
  hunks?: BatchHunk[];
  symbol?: string;
  renameTo?: string;
}

export interface BatchEditRecord {
  path: string;
  newVersion: string;
  created?: boolean;
  hunksApplied?: number;
}

export type BatchEditOutcome =
  | { ok: true; result: { status: 'APPLIED'; edits: BatchEditRecord[] } }
  | { ok: false; code: number; message: string; data?: Record<string, unknown> };

export interface BatchEditOptions {
  rootDir: string;
  edits: unknown[];
  /** Path jail: throws on a traversal/credential path, returns the absolute path. */
  resolvePath: (relPath: string) => string;
  /** Syntax pre-flight for one file's resulting text; throws on a broken parse. */
  syntaxCheck: (text: string, relPath: string, absolute: string) => void;
}

interface StagedItem {
  relPath: string;
  absolute: string;
  mode: 'replace' | 'create' | 'patch';
  text: string;
  existed: boolean;
  previous: Buffer | null;
  previousMode?: number;
  hunksApplied?: number;
}

/**
 * Local parity implementation of `oumv@2df8bce`'s `applyEditBatch` with
 * canonical sorted cross-language file locks, `checkSecretLeak` on every item,
 * OCC conflict diffs on `-32001`, fatal UTF-8 decoding, and reverse-order rollback.
 */
type PreparedBatchTarget = { item: BatchItem; relPath: string; absolute: string; mode: 'replace' | 'create' | 'patch'; index: number };

function prepareBatchTargets(options: BatchEditOptions):
  | { ok: true; targets: PreparedBatchTarget[] }
  | { ok: false; outcome: BatchEditOutcome } {
  const { edits, resolvePath } = options;
  if (!Array.isArray(edits) || edits.length === 0) {
    return { ok: false, outcome: { ok: false, code: ERR_INVALID_PARAMS, message: 'edits must be a non-empty array' } };
  }
  if (edits.length > MAX_BATCH_ITEMS) {
    return {
      ok: false,
      outcome: {
        ok: false,
        code: ERR_VALIDATION_FAILED,
        message: `VALIDATION_FAILED: batch exceeds ${MAX_BATCH_ITEMS} edits`,
        data: { reason: 'batch_too_large', maxItems: MAX_BATCH_ITEMS },
      },
    };
  }

  // First pass: validate & resolve paths so we can lock all targets in sorted order.
  const targets: PreparedBatchTarget[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < edits.length; i += 1) {
    const raw = edits[i];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, outcome: { ok: false, code: ERR_INVALID_PARAMS, message: `edits[${i}] must be an object` } };
    }
    const item = raw as BatchItem;
    const relPath = String(item.path || item.filePath || '').trim();
    if (!relPath) {
      return { ok: false, outcome: { ok: false, code: ERR_INVALID_PARAMS, message: `edits[${i}].path is required` } };
    }
    const mode = String(item.mode || 'replace').toLowerCase();
    if (mode !== 'replace' && mode !== 'create' && mode !== 'patch') {
      return {
        ok: false,
        outcome: {
          ok: false,
          code: ERR_UNSUPPORTED,
          message: `UNSUPPORTED_CAPABILITY: batch mode ${JSON.stringify(mode)} is not supported`,
        },
      };
    }
    const scoped = item.symbol ? 'symbol' : item.hunks?.length ? 'hunks' : item.renameTo ? 'renameTo' : '';
    if (scoped && mode === 'replace') {
      return {
        ok: false,
        outcome: {
          ok: false,
          code: ERR_INVALID_PARAMS,
          message: `INVALID_PARAMS: mode is required when ${scoped} is present`,
          data: { reason: `mode_required_with_${scoped === 'renameTo' ? 'rename_to' : scoped}`, editIndex: i, path: relPath },
        },
      };
    }
    let absolute: string;
    try {
      absolute = resolvePath(relPath);
    } catch (err: any) {
      return { ok: false, outcome: { ok: false, code: ERR_SECURITY, message: err?.message ?? String(err) } };
    }
    if (seen.has(absolute)) {
      return {
        ok: false,
        outcome: {
          ok: false,
          code: ERR_VALIDATION_FAILED,
          message: `VALIDATION_FAILED: duplicate path ${relPath} in batch`,
          data: { reason: 'duplicate_path', path: relPath },
        },
      };
    }
    seen.add(absolute);
    targets.push({ item, relPath, absolute, mode, index: i });
  }

  return { ok: true, targets };
}

function stageBatch(
  targets: PreparedBatchTarget[],
  syntaxCheck: (text: string, relPath: string, absolute: string) => void
): { ok: true; staged: StagedItem[] } | Extract<BatchEditOutcome, { ok: false }> {
    const staged: StagedItem[] = [];
    for (const entry of targets) {
      const { item, relPath, absolute, mode, index: editIndex } = entry;
      const exists = fs.existsSync(absolute);
      if (mode === 'create') {
        const text = item.replacement ?? item.source;
        if (typeof text !== 'string' || text.length === 0) {
          return { ok: false, code: ERR_INVALID_PARAMS, message: `replacement is required for create ${relPath}`, data: { editIndex, path: relPath } };
        }
        if (item.expectedVersion) {
          return {
            ok: false,
            code: ERR_VALIDATION_FAILED,
            message: 'VALIDATION_FAILED: expectedVersion must be omitted for mode=create',
            data: { reason: 'create_forbids_version', editIndex, path: relPath },
          };
        }
        if (exists) {
          return {
            ok: false,
            code: ERR_CONFLICT,
            message: `CONFLICT_DETECTED: ${relPath} already exists`,
            data: { reason: 'file_exists', editIndex, path: relPath },
          };
        }
        const leak = checkSecretLeak(text);
        if (leak.hasLeak) {
          return {
            ok: false,
            code: ERR_SECURITY,
            message: `SECURITY_VIOLATION: ${leak.reason}`,
            data: { reason: 'secret_leak', editIndex, path: relPath },
          };
        }
        try {
          syntaxCheck(text, relPath, absolute);
        } catch (err: any) {
          return { ok: false, code: ERR_SYNTAX, message: `SYNTAX_ERROR: ${err?.message ?? err}`, data: { editIndex, path: relPath } };
        }
        staged.push({ relPath, absolute, mode, text, existed: false, previous: null });
        continue;
      }

      if (!exists) {
        return { ok: false, code: ERR_RESOURCE_NOT_FOUND, message: `File not found: ${relPath}`, data: { editIndex, path: relPath } };
      }
      if (!item.expectedVersion || typeof item.expectedVersion !== 'string') {
        return {
          ok: false,
          code: ERR_VALIDATION_FAILED,
          message: `VALIDATION_FAILED: expectedVersion is required for ${relPath}`,
          data: { reason: 'expected_version_required', editIndex, path: relPath },
        };
      }
      const stat = fs.statSync(absolute);
      const previous = fs.readFileSync(absolute);
      let currentText: string;
      try {
        currentText = decodeUtf8Fatal(previous);
      } catch {
        return {
          ok: false,
          code: ERR_VALIDATION_FAILED,
          message: `VALIDATION_FAILED: ${relPath} is not valid UTF-8`,
          data: { reason: 'invalid_utf8', editIndex, path: relPath },
        };
      }
      const currentVersion = computeContentVersion(previous);
      let nextText: string;
      let hunksApplied: number | undefined;
      if (mode === 'patch') {
        const hunks = Array.isArray(item.hunks) ? item.hunks : [];
        if (hunks.length === 0) {
          return {
            ok: false,
            code: ERR_VALIDATION_FAILED,
            message: `VALIDATION_FAILED: hunks is required for patch ${relPath}`,
            data: { reason: 'hunks_required', editIndex, path: relPath },
          };
        }
        if (item.expectedVersion !== currentVersion) {
          const preview = applyPatchHunks(currentText, hunks as PatchHunkInput[]);
          const diff = preview.ok && preview.text !== currentText
            ? computeOccConflictDiff(preview.text, currentText)
            : undefined;
          return {
            ok: false,
            code: ERR_CONFLICT,
            message: `CONFLICT_DETECTED: version mismatch on ${relPath}`,
            data: { editIndex, path: relPath, expectedVersion: item.expectedVersion, actualVersion: currentVersion, ...(diff ?? {}) },
          };
        }
        const patched = applyPatchHunks(currentText, hunks as PatchHunkInput[]);
        if (!patched.ok) {
          return { ok: false, code: patched.code, message: patched.message, data: { ...patched.data, editIndex, path: relPath } };
        }
        nextText = patched.text;
        hunksApplied = hunks.length;
      } else {
        const rawText = item.replacement ?? item.source;
        if (typeof rawText !== 'string') {
          return { ok: false, code: ERR_INVALID_PARAMS, message: `replacement is required for replace ${relPath}`, data: { editIndex, path: relPath } };
        }
        if (item.expectedVersion !== currentVersion) {
          const diff = computeOccConflictDiff(rawText, currentText);
          return {
            ok: false,
            code: ERR_CONFLICT,
            message: `CONFLICT_DETECTED: version mismatch on ${relPath}`,
            data: { editIndex, path: relPath, expectedVersion: item.expectedVersion, actualVersion: currentVersion, ...diff },
          };
        }
        nextText = rawText;
      }

      const leak = checkSecretLeak(nextText);
      if (leak.hasLeak) {
        return {
          ok: false,
          code: ERR_SECURITY,
          message: `SECURITY_VIOLATION: ${leak.reason}`,
          data: { reason: 'secret_leak', editIndex, path: relPath },
        };
      }
      try {
        syntaxCheck(nextText, relPath, absolute);
      } catch (err: any) {
        return { ok: false, code: ERR_SYNTAX, message: `SYNTAX_ERROR: ${err?.message ?? err}`, data: { editIndex, path: relPath } };
      }
      staged.push({
        relPath,
        absolute,
        mode,
        text: nextText,
        existed: true,
        previous,
        previousMode: stat.mode & 0o777,
        ...(hunksApplied !== undefined ? { hunksApplied } : {}),
      });
    }

    return { ok: true, staged };
}

function stagedBytes(item: StagedItem): Buffer {
  const { previous } = item;
  const hadBom = Boolean(
    item.existed && previous && previous.length >= 3 && previous[0] === 0xef && previous[1] === 0xbb && previous[2] === 0xbf
  );
  return Buffer.from(hadBom && !item.text.startsWith('\uFEFF') ? `\uFEFF${item.text}` : item.text, 'utf-8');
}

function executeBatchCore(
  rootDir: string,
  targets: PreparedBatchTarget[],
  syntaxCheck: (text: string, relPath: string, absolute: string) => void
): BatchEditOutcome {
    const stage = stageBatch(targets, syntaxCheck);
    if (!stage.ok) return stage;
    const { staged } = stage;
    const written: StagedItem[] = [];
    const results: BatchEditRecord[] = [];
    try {
      for (const item of staged) {
        const buf = stagedBytes(item);
        writeFileAtomic(item.absolute, buf, item.previousMode);
        written.push(item);
        results.push({
          path: path.relative(rootDir, item.absolute).split(path.sep).join('/'),
          newVersion: computeContentVersion(buf),
          ...(item.mode === 'create' ? { created: true } : {}),
          ...(item.hunksApplied !== undefined ? { hunksApplied: item.hunksApplied } : {}),
        });
      }
    } catch (err: any) {
      for (let i = written.length - 1; i >= 0; i -= 1) {
        const item = written[i];
        try {
          if (item.existed && item.previous !== null) {
            writeFileAtomic(item.absolute, item.previous, item.previousMode);
          } else if (!item.existed) {
            fs.rmSync(item.absolute, { force: true });
          }
        } catch {}
      }
      return { ok: false, code: ERR_INTERNAL, message: `INTERNAL_ERROR: batch write failed: ${err?.message ?? err}` };
    }

    return { ok: true, result: { status: 'APPLIED', edits: results } };
}

export interface BatchPreviewRecord {
  path: string;
  mode: StagedItem['mode'];
  unchanged: boolean;
  currentVersion?: string;
  newVersion: string;
}

/** Stages the batch exactly as an apply would and reports the result without writing it. */
export function previewEditBatch(
  options: BatchEditOptions
): { ok: true; edits: BatchPreviewRecord[] } | Extract<BatchEditOutcome, { ok: false }> {
  const prepared = prepareBatchTargets(options);
  if (!prepared.ok) return prepared.outcome as Extract<BatchEditOutcome, { ok: false }>;
  const stage = stageBatch(prepared.targets, options.syntaxCheck);
  if (!stage.ok) return stage;
  return {
    ok: true,
    edits: stage.staged.map((item) => {
      const bytes = stagedBytes(item);
      return {
        path: item.relPath,
        mode: item.mode,
        unchanged: item.previous !== null && bytes.equals(item.previous),
        ...(item.previous ? { currentVersion: computeContentVersion(item.previous) } : {}),
        newVersion: computeContentVersion(bytes),
      };
    }),
  };
}

export function applyEditBatch(options: BatchEditOptions): BatchEditOutcome {
  const prepared = prepareBatchTargets(options);
  if (!prepared.ok) return prepared.outcome;
  const lockOrder = [...prepared.targets.map((t) => t.absolute)].sort();
  const runLocked = (idx: number): BatchEditOutcome => {
    if (idx < lockOrder.length) {
      return withFileLockSync(lockOrder[idx], () => runLocked(idx + 1));
    }
    return executeBatchCore(options.rootDir, prepared.targets, options.syntaxCheck);
  };
  return runLocked(0);
}

/** Non-blocking async variant using promise-based cross-process file locks. */
export async function applyEditBatchAsync(options: BatchEditOptions): Promise<BatchEditOutcome> {
  const prepared = prepareBatchTargets(options);
  if (!prepared.ok) return prepared.outcome;
  const lockOrder = [...prepared.targets.map((t) => t.absolute)].sort();
  const runLocked = async (idx: number): Promise<BatchEditOutcome> => {
    if (idx < lockOrder.length) {
      return withFileLock(lockOrder[idx], () => runLocked(idx + 1));
    }
    return executeBatchCore(options.rootDir, prepared.targets, options.syntaxCheck);
  };
  return runLocked(0);
}
