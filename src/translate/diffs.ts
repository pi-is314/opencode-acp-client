/**
 * Synthesize OpenCode v2 `metadata.files` unified diffs from ACP tool payloads.
 *
 * OpenCode's `<Edit>` card (`packages/tui/src/routes/session/index.tsx`) only draws a colored
 * `<PatchDiff>` when `state.metadata.files` holds entries satisfying `parseApplyPatchFiles`:
 * `{ type, relativePath, filePath, patch, additions, deletions }`. ACP agents either emit
 * standard `{ type: "diff", path, oldText, newText }` content blocks or pass old/new pairs
 * (`Target`/`Replacement`, `old_string`/`new_string`, `oldText`/`newText`) in `rawInput`
 * without constructing OpenCode-shaped metadata. This module turns either into valid diffs.
 */
import { isAbsolute, relative } from 'node:path';
import type { SessionUpdate } from '../acp/types.js';

export interface PatchFileEntry {
  type: 'update' | 'add' | 'delete';
  relativePath: string;
  filePath: string;
  patch: string;
  additions: number;
  deletions: number;
}

export interface DiffResult {
  patch: string;
  additions: number;
  deletions: number;
}

/** 0 = none, 1 = agent `rawOutput.metadata.files`, 2 = ACP `diff` block, 3 = `rawInput` pair. */
export type MetadataFileSource = 0 | 1 | 2 | 3;

const CONTEXT_LINES = 3;
const MAX_LCS_CELLS = 200_000;

export const PATH_KEYS = ['path', 'file_path', 'filepath', 'filename'] as const;
const EDIT_PAIR_KEYS: ReadonlyArray<readonly [oldKey: string, newKey: string]> = [
  ['target', 'replacement'],
  ['old_string', 'new_string'],
  ['oldtext', 'newtext'],
  ['old_str', 'new_str'],
];

/**
 * Value of the first key in `names` (in priority order) that matches a property of `record`
 * ignoring case. Iterating `names` first ensures higher-priority names (e.g. `content`)
 * always beat lower-priority aliases (e.g. `text`) regardless of object key order.
 */
export function valueByKeyName(record: Record<string, unknown>, names: readonly string[]): unknown {
  const entries = Object.entries(record);
  for (const name of names) {
    for (const [key, value] of entries) {
      if (key.toLowerCase() === name) return value;
    }
  }
  return undefined;
}

function splitLines(text: string): string[] {
  if (text.length === 0) return [];
  const normalized = text.replace(/\r\n/g, '\n');
  return (normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized).split('\n');
}

interface DiffOp {
  kind: 'equal' | 'delete' | 'insert';
  line: string;
  oldIdx: number;
  newIdx: number;
}

function computeLineOps(oldLines: readonly string[], newLines: readonly string[]): DiffOp[] {
  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const ops: DiffOp[] = [];
  for (let i = 0; i < prefix; i++) {
    ops.push({ kind: 'equal', line: oldLines[i]!, oldIdx: i, newIdx: i });
  }

  const midOld = oldLines.slice(prefix, oldLines.length - suffix);
  const midNew = newLines.slice(prefix, newLines.length - suffix);
  const m = midOld.length;
  const n = midNew.length;

  if (m > 0 || n > 0) {
    if (m * n <= MAX_LCS_CELLS) {
      const stride = n + 1;
      const dp = new Uint32Array((m + 1) * stride);
      for (let i = m - 1; i >= 0; i--) {
        for (let j = n - 1; j >= 0; j--) {
          dp[i * stride + j] =
            midOld[i] === midNew[j]
              ? 1 + dp[(i + 1) * stride + j + 1]!
              : Math.max(dp[(i + 1) * stride + j]!, dp[i * stride + j + 1]!);
        }
      }
      let i = 0;
      let j = 0;
      while (i < m || j < n) {
        if (i < m && j < n && midOld[i] === midNew[j]) {
          ops.push({ kind: 'equal', line: midOld[i]!, oldIdx: prefix + i, newIdx: prefix + j });
          i++;
          j++;
        } else if (i < m && (j === n || dp[(i + 1) * stride + j]! >= dp[i * stride + j + 1]!)) {
          ops.push({ kind: 'delete', line: midOld[i]!, oldIdx: prefix + i, newIdx: prefix + j });
          i++;
        } else {
          ops.push({ kind: 'insert', line: midNew[j]!, oldIdx: prefix + i, newIdx: prefix + j });
          j++;
        }
      }
    } else {
      for (let i = 0; i < m; i++) {
        ops.push({ kind: 'delete', line: midOld[i]!, oldIdx: prefix + i, newIdx: prefix });
      }
      for (let j = 0; j < n; j++) {
        ops.push({ kind: 'insert', line: midNew[j]!, oldIdx: prefix + m, newIdx: prefix + j });
      }
    }
  }

  for (let k = 0; k < suffix; k++) {
    const oi = oldLines.length - suffix + k;
    const ni = newLines.length - suffix + k;
    ops.push({ kind: 'equal', line: oldLines[oi]!, oldIdx: oi, newIdx: ni });
  }
  return ops;
}

/**
 * Format a unified diff string (`---`/`+++` headers and `@@` hunks) plus line counts.
 * Returns `undefined` when there are no changed lines to render.
 */
export function unifiedDiff(
  relativePath: string,
  oldText: string | null | undefined,
  newText: string,
  kind?: 'update' | 'add' | 'delete',
): DiffResult | undefined {
  if (oldText === null || oldText === undefined) {
    const newLines = splitLines(newText);
    if (newLines.length === 0) return undefined;
    const patch = [
      '--- /dev/null',
      `+++ b/${relativePath}`,
      `@@ -0,0 +1,${newLines.length} @@`,
      ...newLines.map((line) => `+${line}`),
    ].join('\n');
    return { patch, additions: newLines.length, deletions: 0 };
  }

  if (oldText === newText) return undefined;
  const oldLines = splitLines(oldText);
  const newLines = splitLines(newText);
  const ops = computeLineOps(oldLines, newLines);

  const changeIndices: number[] = [];
  for (let i = 0; i < ops.length; i++) {
    if (ops[i]!.kind !== 'equal') changeIndices.push(i);
  }
  if (changeIndices.length === 0) return undefined;

  const ranges: Array<{ start: number; end: number }> = [];
  for (const idx of changeIndices) {
    const start = Math.max(0, idx - CONTEXT_LINES);
    const end = Math.min(ops.length - 1, idx + CONTEXT_LINES);
    const prev = ranges[ranges.length - 1];
    if (prev && start <= prev.end + 1) {
      prev.end = end;
    } else {
      ranges.push({ start, end });
    }
  }

  let additions = 0;
  let deletions = 0;
  const hunkBlocks: string[] = [];

  for (const range of ranges) {
    let oldCount = 0;
    let newCount = 0;
    let firstOldIdx: number | undefined;
    let firstNewIdx: number | undefined;
    const lines: string[] = [];

    for (let i = range.start; i <= range.end; i++) {
      const op = ops[i]!;
      if (op.kind === 'equal') {
        if (firstOldIdx === undefined) firstOldIdx = op.oldIdx;
        if (firstNewIdx === undefined) firstNewIdx = op.newIdx;
        oldCount++;
        newCount++;
        lines.push(` ${op.line}`);
      } else if (op.kind === 'delete') {
        if (firstOldIdx === undefined) firstOldIdx = op.oldIdx;
        oldCount++;
        deletions++;
        lines.push(`-${op.line}`);
      } else {
        if (firstNewIdx === undefined) firstNewIdx = op.newIdx;
        newCount++;
        additions++;
        lines.push(`+${op.line}`);
      }
    }

    const oldStart = oldCount > 0 ? firstOldIdx! + 1 : ops[range.start]!.oldIdx;
    const newStart = newCount > 0 ? firstNewIdx! + 1 : ops[range.start]!.newIdx;
    hunkBlocks.push([`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`, ...lines].join('\n'));
  }

  const headerTo = kind === 'delete' ? '+++ /dev/null' : `+++ b/${relativePath}`;
  const patch = [`--- a/${relativePath}`, headerTo, ...hunkBlocks].join('\n');
  return { patch, additions, deletions };
}

/** Compute a display path relative to `directory` when `filePath` is inside it. */
export function relativeDisplayPath(filePath: string, directory?: string): string {
  if (!filePath) return '';
  if (directory && isAbsolute(filePath) && isAbsolute(directory)) {
    const rel = relative(directory, filePath);
    if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
      return rel.replace(/\\/g, '/');
    }
  }
  return filePath;
}

/** Build one `PatchFileEntry` from a diff kind, path, and old/new text, or `undefined` if unchanged. */
export function buildPatchEntry(
  type: 'update' | 'add' | 'delete',
  filePath: string,
  oldText: string | null | undefined,
  newText: string,
  directory?: string,
): PatchFileEntry | undefined {
  const relativePath = relativeDisplayPath(filePath, directory);
  const diff = unifiedDiff(relativePath, oldText, newText, type);
  if (!diff) return undefined;
  return {
    type,
    relativePath,
    filePath,
    patch: diff.patch,
    additions: diff.additions,
    deletions: diff.deletions,
  };
}

function agentMetadata(update: SessionUpdate): Record<string, unknown> {
  const raw = update['rawOutput'];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const meta = (raw as { metadata?: unknown }).metadata;
  return meta && typeof meta === 'object' && !Array.isArray(meta) ? (meta as Record<string, unknown>) : {};
}

function extractInputEdit(input: unknown): { filePath: string; oldText: string; newText: string } | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const record = input as Record<string, unknown>;
  const pathValue = valueByKeyName(record, PATH_KEYS);
  if (typeof pathValue !== 'string' || pathValue.length === 0) return undefined;

  for (const [oldKey, newKey] of EDIT_PAIR_KEYS) {
    const oldVal = valueByKeyName(record, [oldKey]);
    const newVal = valueByKeyName(record, [newKey]);
    if (typeof oldVal === 'string' && typeof newVal === 'string') {
      return { filePath: pathValue, oldText: oldVal, newText: newVal };
    }
  }
  return undefined;
}

export interface SynthesizeDiffOptions {
  update: SessionUpdate;
  toolName?: string;
  input?: unknown;
  directory?: string;
}

function synthesizeFromUpdate(options: SynthesizeDiffOptions): {
  files: PatchFileEntry[] | undefined;
  source: MetadataFileSource;
} {
  const { update, toolName, input, directory } = options;
  const rawMeta = agentMetadata(update);
  if (Array.isArray(rawMeta['files']) && rawMeta['files'].length > 0) {
    return { files: undefined, source: 1 };
  }

  const updateKind = typeof update['kind'] === 'string' ? update['kind'].toLowerCase() : '';
  const content = update['content'];
  if (Array.isArray(content)) {
    const entries: PatchFileEntry[] = [];
    for (const block of content) {
      if (!block || typeof block !== 'object' || Array.isArray(block)) continue;
      const b = block as { type?: unknown; path?: unknown; oldText?: unknown; newText?: unknown };
      if (b.type !== 'diff') continue;
      if (typeof b.path !== 'string' || b.path.length === 0 || typeof b.newText !== 'string') continue;
      const oldText = typeof b.oldText === 'string' ? b.oldText : null;
      const type: 'update' | 'add' | 'delete' =
        oldText === null ? 'add' : updateKind === 'delete' && b.newText === '' ? 'delete' : 'update';
      const entry = buildPatchEntry(type, b.path, oldText, b.newText, directory);
      if (entry) entries.push(entry);
    }
    if (entries.length > 0) return { files: entries, source: 2 };
  }

  const normalizedTool = toolName?.toLowerCase();
  if (normalizedTool !== undefined && !['edit', 'patch', 'apply_patch'].includes(normalizedTool)) {
    return { files: undefined, source: 0 };
  }
  const pair = extractInputEdit(input);
  if (!pair) return { files: undefined, source: 0 };
  const entry = buildPatchEntry('update', pair.filePath, pair.oldText, pair.newText, directory);
  return entry ? { files: [entry], source: 3 } : { files: undefined, source: 0 };
}

/**
 * Synthesize `metadata.files` for OpenCode v2 `<Edit>` rendering.
 *
 * Returns `undefined` when `rawOutput.metadata.files` already has entries so the agent's
 * own metadata is preserved untouched.
 */
export function synthesizeMetadataFiles(options: SynthesizeDiffOptions): PatchFileEntry[] | undefined {
  return synthesizeFromUpdate(options).files;
}

/**
 * Resolve `metadata` across multi-frame `tool_call` -> `tool_call_update` sequences without
 * inverting priority: agent `rawOutput.metadata.files` (1) > ACP `diff` blocks (2) >
 * `rawInput` edit pairs (3). Lower-priority frames never overwrite higher-priority `files`
 * retained from an earlier frame.
 */
export function resolveToolMetadata(
  update: SessionUpdate,
  prevMetadata: Record<string, unknown>,
  prevSource: MetadataFileSource,
  options?: Omit<SynthesizeDiffOptions, 'update'>,
): { metadata: Record<string, unknown>; fileSource: MetadataFileSource } {
  const rawMeta = agentMetadata(update);
  const { files, source } = synthesizeFromUpdate({ update, ...options });
  const merged: Record<string, unknown> = { ...prevMetadata, ...rawMeta };

  if (source === 1) {
    return { metadata: merged, fileSource: 1 };
  }
  if (source > 0 && files && (prevSource === 0 || source <= prevSource)) {
    return { metadata: { ...merged, files }, fileSource: source };
  }
  if (prevSource > 0 && prevMetadata['files'] !== undefined) {
    return { metadata: { ...merged, files: prevMetadata['files'] }, fileSource: prevSource };
  }
  return { metadata: merged, fileSource: prevSource };
}
