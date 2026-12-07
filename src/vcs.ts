/**
 * The `vcs` surface: real `git` data for the web/desktop panels.
 *
 * The TUI has no git panel, so nothing here was reachable before the web UI existed. The published
 * spec describes five routes (`/api/vcs/status|diff|branch|base|init`), and the web bundle calls
 * `vcs.status` and `vcs.diff` — so this is a real feature gap, not a lab surface.
 *
 * Every function answers `undefined` when the directory is not a git work tree: the route then
 * answers the spec's `LocationNotFoundError`, rather than inventing an empty change list (a client
 * that shows "no changes" for "this is not a repository" is lying).
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export type VcsChangeStatus = 'added' | 'deleted' | 'modified';

export interface VcsFileStatus {
  file: string;
  additions: number;
  deletions: number;
  status: VcsChangeStatus;
}

export interface VcsFileDiff extends VcsFileStatus {
  patch: string;
  more?: true;
}

export interface VcsBase {
  name: string;
  ref: string;
  source: 'reflog' | 'default';
}

function git(directory: string, args: string[]): { ok: boolean; out: string } {
  const result = spawnSync('git', ['-C', directory, ...args], {
    encoding: 'utf8',
    timeout: 15_000,
    // A global `core.pager` must not turn a diff into a pager session.
    env: { ...process.env, GIT_PAGER: 'cat', GIT_TERMINAL_PROMPT: '0' },
  });
  return { ok: result.status === 0, out: result.stdout ?? '' };
}

/** Is this directory (or any parent) a git work tree? */
export function isGitWorkTree(directory: string): boolean {
  const probe = git(directory, ['rev-parse', '--is-inside-work-tree']);
  return probe.ok && probe.out.trim() === 'true';
}

/** Status rows for the working tree, with per-file line counts. */
export function vcsStatus(directory: string): VcsFileStatus[] | undefined {
  if (!isGitWorkTree(directory)) return undefined;
  // `-z` because a path may contain anything but NUL; `--untracked-files=all` so a new directory
  // walks to its files (`untracked=files` is the default the spec describes).
  const raw = git(directory, ['status', '--porcelain', '-z', '--untracked-files=all']);
  if (!raw.ok) return undefined;
  const changes = parseStatus(raw.out);
  const counts = numstat(directory);
  return changes.map((change) => {
    const counted = counts.get(change.file);
    if (counted) return { ...change, additions: counted.additions, deletions: counted.deletions };
    // An untracked file has no numstat row; its additions are its line count.
    const additions = change.status === 'added' ? countLines(join(directory, change.file)) : 0;
    return { ...change, additions, deletions: 0 };
  });
}

/** Diff rows for the given mode; `undefined` when this is not a repository. */
export function vcsDiff(
  directory: string,
  options: { mode?: string; base?: string; context?: number; untracked?: string } = {},
): VcsFileDiff[] | undefined {
  if (!isGitWorkTree(directory)) return undefined;
  const mode = options.mode ?? 'working';
  const base = options.base;
  const context = Number.isFinite(options.context) ? String(options.context) : undefined;
  // `working` = everything not committed yet (staged + unstaged) against HEAD; `committed`/`branch`
  // = the commits against the base. A HEAD-less repository (fresh `git init`) has no `HEAD` to diff
  // against, so use the empty tree, which is what `git diff --cached` means there.
  const args =
    mode === 'working'
      ? ['diff', '--no-color', ...(context ? [`-U${context}`] : []), ...(hasHead(directory) ? ['HEAD'] : ['--cached'])]
      : ['diff', '--no-color', ...(context ? [`-U${context}`] : []), `${base ?? 'HEAD'}...HEAD`];
  const raw = git(directory, args);
  if (!raw.ok) return undefined;
  const diffs = splitPatch(raw.out);
  const statuses = new Map((vcsStatus(directory) ?? []).map((row) => [row.file, row.status]));
  return diffs.map((diff) => ({
    ...diff,
    // The patch's own counts are authoritative for a diff; the status list only names the change.
    status: statuses.get(diff.file) ?? (diff.deletions === 0 ? 'added' : 'modified'),
  }));
}

/** Branch names, `search`-filtered and `limit`-capped, in git's own order. */
export function vcsBranches(directory: string, search?: string, limit?: number): string[] | undefined {
  if (!isGitWorkTree(directory)) return undefined;
  const raw = git(directory, ['branch', '-a', '--format=%(refname:short)']);
  if (!raw.ok) return undefined;
  const needle = (search ?? '').toLowerCase();
  const names = raw.out
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && line !== 'HEAD')
    .filter((line) => (needle ? line.toLowerCase().includes(needle) : true));
  const cap = Number.isFinite(limit) && limit && limit > 0 ? Math.min(limit, 500) : names.length;
  return names.slice(0, cap);
}

/** The base branch the panel compares against; `null` when nothing better than HEAD is known. */
export function vcsBase(directory: string): VcsBase | null | undefined {
  if (!isGitWorkTree(directory)) return undefined;
  // What the remote's HEAD points at is the strongest signal (a fresh clone sets it).
  const remote = git(directory, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']);
  if (remote.ok && remote.out.trim()) {
    const ref = remote.out.trim();
    return { name: ref.replace(/^origin\//, ''), ref, source: 'default' };
  }
  // Otherwise the reflog names where this branch started.
  const reflog = git(directory, ['reflog', 'show', '--format=%gs', 'HEAD']);
  if (reflog.ok) {
    const created = /^branch: Created from (.+)$/m.exec(reflog.out);
    if (created?.[1]) {
      const ref = created[1].trim();
      return { name: ref.replace(/^origin\//, ''), ref, source: 'reflog' };
    }
  }
  for (const candidate of ['main', 'master']) {
    if (git(directory, ['rev-parse', '--verify', '--quiet', `refs/heads/${candidate}`]).ok) {
      return { name: candidate, ref: candidate, source: 'default' };
    }
  }
  return null;
}

/** The spec's `VcsInitNotSupportedError`: we will not run `git init` in a user's directory. */
export function vcsInitNotSupported(providerID: string): {
  _tag: 'VcsInitNotSupportedError';
  providerID: string;
  message: string;
} {
  return {
    _tag: 'VcsInitNotSupportedError',
    providerID,
    message: 'creating a repository is not supported by this bridge; run `git init` yourself',
  };
}

// ---------------------------------------------------------------- internals

function hasHead(directory: string): boolean {
  return git(directory, ['rev-parse', '--verify', '--quiet', 'HEAD']).ok;
}

/** `git status --porcelain -z` → rows (`R` entries carry two paths, old then new). */
function parseStatus(raw: string): Array<{ file: string; status: VcsChangeStatus }> {
  const parts = raw.split('\u0000');
  const rows: Array<{ file: string; status: VcsChangeStatus }> = [];
  for (let i = 0; i < parts.length; i += 1) {
    const entry = parts[i];
    if (!entry || entry.length < 3) continue;
    const code = entry.slice(0, 2);
    const path = entry.slice(3);
    if (code.startsWith('R') || code.startsWith('C')) {
      // The next NUL-separated field is the original path; the row is about the NEW one.
      i += 1;
    }
    const status: VcsChangeStatus = code.includes('D')
      ? 'deleted'
      : code.includes('A') || code === '??'
        ? 'added'
        : 'modified';
    rows.push({ file: path, status });
  }
  return rows;
}

/** `git diff --numstat HEAD` → per-file additions/deletions (binary files report `-`). */
function numstat(directory: string): Map<string, { additions: number; deletions: number }> {
  const counts = new Map<string, { additions: number; deletions: number }>();
  const args = hasHead(directory) ? ['diff', '--numstat', 'HEAD'] : ['diff', '--numstat', '--cached'];
  const raw = git(directory, args);
  if (!raw.ok) return counts;
  for (const line of raw.out.split('\n')) {
    const match = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line);
    if (!match) continue;
    counts.set(match[3]!, {
      additions: match[1] === '-' ? 0 : Number(match[1]),
      deletions: match[2] === '-' ? 0 : Number(match[2]),
    });
  }
  return counts;
}

function countLines(file: string): number {
  try {
    const text = readFileSync(file, 'utf8');
    if (text.length === 0) return 0;
    return text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
  } catch {
    return 0;
  }
}

/** Split a unified diff into per-file entries, keeping each file's own patch text. */
function splitPatch(patch: string): Array<{ file: string; patch: string; additions: number; deletions: number }> {
  const files: Array<{ file: string; patch: string; additions: number; deletions: number }> = [];
  let current: { file: string; lines: string[]; additions: number; deletions: number } | undefined;
  for (const line of patch.split('\n')) {
    const header = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
    if (header) {
      if (current) files.push({ file: current.file, patch: current.lines.join('\n'), additions: current.additions, deletions: current.deletions });
      current = { file: header[2]!, lines: [line], additions: 0, deletions: 0 };
      continue;
    }
    if (!current) continue;
    current.lines.push(line);
    if (line.startsWith('+') && !line.startsWith('+++')) current.additions += 1;
    else if (line.startsWith('-') && !line.startsWith('---')) current.deletions += 1;
  }
  if (current) files.push({ file: current.file, patch: current.lines.join('\n'), additions: current.additions, deletions: current.deletions });
  return files;
}
