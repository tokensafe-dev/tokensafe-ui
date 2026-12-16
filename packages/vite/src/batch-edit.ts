import {
  applyEditBatch as coreApplyEditBatch,
  MAX_BATCH_ITEMS,
  type BatchEditOutcome,
  type BatchEditRecord,
  type BatchHunk,
  type BatchItem,
} from 'tokensafe-oumv/runtime-core';
import { applyPatchHunks, type PatchHunkInput } from './patch-hunks.js';

export { MAX_BATCH_ITEMS, type BatchEditOutcome, type BatchEditRecord, type BatchHunk, type BatchItem };

export interface BatchEditOptions {
  rootDir: string;
  edits: unknown[];
  /** Path jail: throws on a traversal/credential path, returns the absolute path. */
  resolvePath: (relPath: string) => string;
  /** Syntax pre-flight for one file's resulting text; throws on a broken parse. */
  syntaxCheck: (text: string, relPath: string, absolute: string) => void;
}

export function applyEditBatch(options: BatchEditOptions): BatchEditOutcome {
  return coreApplyEditBatch({
    ...options,
    applyPatchHunks: (source, hunks) => applyPatchHunks(source, hunks as PatchHunkInput[]),
  });
}
