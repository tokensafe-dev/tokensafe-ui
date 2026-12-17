/**
 * Patch-hunk matcher for `oumv/applyEdit` mode=patch (spec §4.3, wire 1.7.0).
 *
 * One implementation shared by the single-file and batch paths, mirroring the Go
 * runtime's `applyHunks`/`hunkWindow`/`nearestLineMatches`: a hunk may carry a
 * 1-based inclusive `startLine`/`endLine` window, and a `-32009` miss now carries
 * machine-actionable `error.data` — `occurrences` + `suggestedWindow` when the
 * target exists elsewhere in the file, otherwise the `nearest` resembling lines
 * and the window that would contain them.
 */

export interface PatchHunkInput {
  target: string;
  replacement: string;
  /** 1-based inclusive first line of the search window. */
  startLine?: number | string;
  /** 1-based inclusive last line of the search window. Clamped to EOF. */
  endLine?: number | string;
  replaceAll?: boolean;
}

/** One target match: absolute 1-based line plus that line's trimmed text. */
export interface PatchOccurrence {
  line: number;
  text: string;
}

export interface PatchRelocation {
  hunk: number;
  declaredStart?: number;
  declaredEnd?: number;
  actualLine: number;
}

export type PatchHunksOutcome =
  | { ok: true; text: string; relocated?: PatchRelocation[] }
  | { ok: false; code: number; message: string; data: Record<string, unknown> };

export const ERR_RESOURCE_NOT_FOUND = -32009;
export const ERR_VALIDATION_FAILED = -32011;

const MAX_OCCURRENCES = 5;
const MAX_NEAREST = 5;
const PROBE_MIN_LENGTH = 6;
const MAX_LINE_TEXT = 200;

const lineCount = (text: string): number => text.split('\n').length;

const newlineCount = (target: string): number => (target.match(/\n/g) || []).length;

const clampLine = (line: number, total: number): number => Math.min(Math.max(line, 1), total);

/** 1-based start offset of `line` in `text`, or text.length past the last line. */
function lineStartOffset(text: string, line: number): number {
  let offset = 0;
  for (let current = 1; current < line; current += 1) {
    const index = text.indexOf('\n', offset);
    if (index < 0) return text.length;
    offset = index + 1;
  }
  return offset;
}

/** End offset of `line` (before its newline), clamped to the text length. */
function lineEndOffset(text: string, line: number): number {
  const nextStart = lineStartOffset(text, line + 1);
  if (nextStart >= text.length) return text.endsWith('\n') ? text.length - 1 : text.length;
  return nextStart - 1;
}

interface HunkWindow {
  start: number;
  end: number;
}

/**
 * Byte range a hunk searches. An `endLine` past EOF is clamped (clients read N
 * lines and routinely overshoot); an inverted range is `-32011`.
 */
function hunkWindow(text: string, hunk: PatchHunkInput): HunkWindow | { error: string } {
  const rawStart = Number(hunk.startLine);
  const rawEnd = Number(hunk.endLine);
  const hasStart = Number.isFinite(rawStart) && rawStart > 0;
  const hasEnd = Number.isFinite(rawEnd) && rawEnd > 0;
  if (!hasStart && !hasEnd) return { start: 0, end: text.length };
  const total = lineCount(text);
  const startLine = hasStart ? clampLine(Math.floor(rawStart), total) : 1;
  const endLine = !hasEnd || Math.floor(rawEnd) > total ? total : Math.floor(rawEnd);
  if (endLine < startLine) return { error: 'inverted_line_range' };
  const start = lineStartOffset(text, startLine);
  let end = lineEndOffset(text, endLine);
  if (end < start) end = start;
  return { start, end };
}

/**
 * Up to five occurrences of `target` in `region`, with absolute line numbers
 * shifted by `lineOffset`. `text` is the matched line's trimmed content.
 */
export function occurrenceDetails(region: string, target: string, lineOffset = 0): PatchOccurrence[] {
  if (!target) return [];
  const out: PatchOccurrence[] = [];
  let offset = 0;
  while (out.length < MAX_OCCURRENCES) {
    const index = region.indexOf(target, offset);
    if (index < 0) break;
    const pos = index;
    const line = lineOffset + 1 + newlineCount(region.slice(0, pos));
    const lineStart = region.lastIndexOf('\n', pos - 1) + 1;
    const lineEndIndex = region.indexOf('\n', pos);
    const lineEnd = lineEndIndex < 0 ? region.length : lineEndIndex;
    let text = region.slice(lineStart, lineEnd).trim();
    if (text.length > MAX_LINE_TEXT) text = text.slice(0, MAX_LINE_TEXT);
    out.push({ line, text });
    offset = pos + Math.max(1, target.length);
  }
  return out;
}

/** Number of leading characters two strings share. */
function commonPrefixLen(a: string, b: string): number {
  const limit = Math.min(a.length, b.length);
  let index = 0;
  while (index < limit && a[index] === b[index]) index += 1;
  return index;
}

/**
 * `occurrences` and a bracketing window for a target that exists in the file but
 * outside the requested window. Present on a `-32009` miss (wire 1.7.0).
 */
function occurrencesOutsideWindow(
  text: string,
  target: string
): { occurrences: PatchOccurrence[]; suggestedWindow: { startLine: number; endLine: number } } | null {
  const occurrences = occurrenceDetails(text, target, 0);
  if (occurrences.length === 0) return null;
  const total = lineCount(text);
  return {
    occurrences,
    suggestedWindow: {
      startLine: clampLine(occurrences[0].line - 3, total),
      endLine: clampLine(occurrences[0].line + newlineCount(target) + 2, total),
    },
  };
}

/**
 * Finds up to five lines that resemble the hunk target when the target itself
 * does not occur anywhere in the file (wire 1.7.0). The probe is up to three of
 * the longest non-empty trimmed target lines (comments excluded): an exact line
 * wins (4), then substring containment (3), then a shared prefix of at least six
 * characters (2). The window brackets the best match so a retry is one call.
 */
export function nearestLineMatches(
  text: string,
  target: string
): { nearest: PatchOccurrence[]; suggestedWindow: { startLine: number; endLine: number } } | null {
  const probes = target
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length >= PROBE_MIN_LENGTH && !line.startsWith('//'))
    .sort((a, b) => b.length - a.length)
    .slice(0, 3);
  if (probes.length === 0) return null;

  const matches: Array<PatchOccurrence & { score: number }> = [];
  text.split('\n').forEach((line, index) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let score = 0;
    for (const probe of probes) {
      let current = 0;
      if (trimmed === probe) current = 4;
      else if (trimmed.includes(probe) || probe.includes(trimmed)) current = 3;
      else if (commonPrefixLen(trimmed, probe) >= PROBE_MIN_LENGTH) current = 2;
      if (current > score) score = current;
    }
    if (score === 0) return;
    matches.push({ line: index + 1, text: trimmed, score });
  });
  if (matches.length === 0) return null;

  matches.sort((a, b) => (a.score !== b.score ? b.score - a.score : a.line - b.line));
  const nearest = matches.slice(0, MAX_NEAREST).map((match) => ({
    line: match.line,
    text: match.text.length > MAX_LINE_TEXT ? match.text.slice(0, MAX_LINE_TEXT) : match.text,
  }));
  const total = lineCount(text);
  return {
    nearest,
    suggestedWindow: {
      startLine: clampLine(nearest[0].line - 3, total),
      endLine: clampLine(nearest[0].line + newlineCount(target) + 2, total),
    },
  };
}

/**
 * Applies hunks in order. The first failing hunk returns `-32009`/`-32011` with
 * `error.data` and no text, so a caller never writes a partially patched file.
 */
export function applyPatchHunks(text: string, hunks: PatchHunkInput[]): PatchHunksOutcome {
  let current = text;
  const relocated: PatchRelocation[] = [];
  for (let index = 0; index < hunks.length; index += 1) {
    const hunk = hunks[index] ?? ({} as PatchHunkInput);
    const target = String(hunk.target ?? '');
    const replacement = String(hunk.replacement ?? '');
    if (!target) {
      return {
        ok: false,
        code: ERR_VALIDATION_FAILED,
        message: `VALIDATION_FAILED: hunk ${index} has an empty target`,
        data: { reason: 'target_required', hunk: index },
      };
    }
    const window = hunkWindow(current, hunk);
    if ('error' in window) {
      return {
        ok: false,
        code: ERR_VALIDATION_FAILED,
        message: 'VALIDATION_FAILED: endLine precedes startLine',
        data: { reason: window.error, hunk: index },
      };
    }
    const region = current.slice(window.start, window.end);
    const count = region.split(target).length - 1;

    if (count === 0) {
      // A target absent from the declared window but present EXACTLY ONCE in
      // the file is applied at that occurrence and the move is reported in
      // `relocated`: a mis-measured window used to burn a -32009 round trip
      // (order-stock-validator: three -32009 in a row). Multiple occurrences
      // stay ambiguous and keep the actionable -32009 below.
      const outsideAll = occurrenceDetails(current, target, 0);
      if (outsideAll.length === 1) {
        const at = current.indexOf(target);
        current = current.slice(0, at) + replacement + current.slice(at + target.length);
        const declaredStart = Number(hunk.startLine);
        const declaredEnd = Number(hunk.endLine);
        relocated.push({
          hunk: index,
          ...(Number.isFinite(declaredStart) && declaredStart > 0 ? { declaredStart } : {}),
          ...(Number.isFinite(declaredEnd) && declaredEnd > 0 ? { declaredEnd } : {}),
          actualLine: outsideAll[0].line,
        });
        continue;
      }
      const data: Record<string, unknown> = { reason: 'target_not_found', hunk: index };
      // Wire 1.7.0: a miss is actionable. If the target exists in the file but
      // outside the requested window, say where it is; otherwise name the nearest
      // resembling lines and the window that would contain them.
      const outside = occurrencesOutsideWindow(current, target);
      if (outside) {
        data.occurrences = outside.occurrences;
        data.suggestedWindow = outside.suggestedWindow;
      } else {
        const nearest = nearestLineMatches(current, target);
        if (nearest) {
          data.nearest = nearest.nearest;
          data.suggestedWindow = nearest.suggestedWindow;
        }
      }
      return {
        ok: false,
        code: ERR_RESOURCE_NOT_FOUND,
        message: `RESOURCE_NOT_FOUND: hunk ${index} target does not occur in the file`,
        data,
      };
    }

    if (count > 1 && !hunk.replaceAll) {
      const lineOffset = Number(hunk.startLine) > 0 ? Math.floor(Number(hunk.startLine)) - 1 : 0;
      const occurrences = occurrenceDetails(region, target, lineOffset);
      return {
        ok: false,
        code: ERR_VALIDATION_FAILED,
        message: `VALIDATION_FAILED: hunk ${index} target occurs ${count} times; narrow it with startLine/endLine or set replaceAll`,
        data: {
          reason: 'target_not_unique',
          hunk: index,
          count,
          occurrences,
          lines: occurrences.map((occurrence) => occurrence.line),
          suggestedHunks: occurrences.map((occurrence) => ({
            target,
            replacement,
            startLine: Math.max(1, occurrence.line - 3),
            endLine: occurrence.line + newlineCount(target) + 2,
          })),
        },
      };
    }

    const patchedRegion = hunk.replaceAll
      ? region.split(target).join(replacement)
      : (() => {
          // Slice splice, not String.replace: `$&`/`$1` in a replacement are
          // literal code, never regex substitution patterns.
          const at = region.indexOf(target);
          return region.slice(0, at) + replacement + region.slice(at + target.length);
        })();
    current = current.slice(0, window.start) + patchedRegion + current.slice(window.end);
  }
  return relocated.length > 0 ? { ok: true, text: current, relocated } : { ok: true, text: current };
}
