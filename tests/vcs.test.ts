/**
 * The `vcs` surface: real `git` data for the web/desktop panel.
 *
 * These are the shapes the published spec describes (`Vcs.FileStatus`, `FileDiff.Info`,
 * `Vcs.BranchList`, `Vcs.Base`), produced from a throwaway repository so the assertions are about
 * what `git` actually reports — not about a mock of it. A directory that is not a work tree must
 * answer "not a repository" rather than an empty change list: "no changes" for "no repository" is
 * how a panel lies to its user.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { isGitWorkTree, vcsBase, vcsBranches, vcsDiff, vcsInitNotSupported, vcsStatus } from '../src/vcs.js';

const dirs: string[] = [];

function git(directory: string, args: string[]): void {
  const result = spawnSync('git', ['-C', directory, ...args], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
}

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'oac-vcs-'));
  dirs.push(dir);
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test']);
  writeFileSync(join(dir, 'tracked.txt'), 'one\ntwo\n', 'utf8');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-q', '-m', 'first']);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
});

describe('the vcs surface reads a real repository', () => {
  it('reports a modified tracked file and an untracked one with line counts', () => {
    const dir = repo();
    expect(isGitWorkTree(dir)).toBe(true);
    writeFileSync(join(dir, 'tracked.txt'), 'one\nchanged\nextra\n', 'utf8');
    writeFileSync(join(dir, 'new file.txt'), 'a\nb\n', 'utf8');

    const rows = vcsStatus(dir);
    expect(rows).toBeDefined();
    const modified = rows!.find((row) => row.file === 'tracked.txt');
    expect(modified).toBeDefined();
    expect(modified!.status).toBe('modified');
    // one line replaced, one added — git's own numstat, not a guess
    expect(modified!.additions).toBe(2);
    expect(modified!.deletions).toBe(1);

    const untracked = rows!.find((row) => row.file === 'new file.txt');
    expect(untracked).toBeDefined();
    expect(untracked!.status).toBe('added');
    expect(untracked!.additions).toBe(2);
    expect(untracked!.deletions).toBe(0);
  });

  it('reports a deletion as `deleted`', () => {
    const dir = repo();
    rmSync(join(dir, 'tracked.txt'));
    const row = vcsStatus(dir)!.find((entry) => entry.file === 'tracked.txt');
    expect(row?.status).toBe('deleted');
    expect(row?.deletions).toBe(2);
  });

  it('serves per-file patches whose own counts match the patch text', () => {
    const dir = repo();
    writeFileSync(join(dir, 'tracked.txt'), 'one\nchanged\n', 'utf8');
    const diffs = vcsDiff(dir);
    expect(diffs).toHaveLength(1);
    const diff = diffs![0]!;
    expect(diff.file).toBe('tracked.txt');
    expect(diff.patch).toContain('-two');
    expect(diff.patch).toContain('+changed');
    expect(diff.additions).toBe(1);
    expect(diff.deletions).toBe(1);
    expect(diff.status).toBe('modified');
  });

  it('lists branches, with search and limit', () => {
    const dir = repo();
    git(dir, ['branch', 'feature/one']);
    git(dir, ['branch', 'feature/two']);
    const all = vcsBranches(dir);
    expect(all).toEqual(expect.arrayContaining(['main', 'feature/one', 'feature/two']));
    expect(vcsBranches(dir, 'feature')).toEqual(['feature/one', 'feature/two']);
    expect(vcsBranches(dir, 'feature', 1)).toHaveLength(1);
  });

  it('names the base branch from the repository itself', () => {
    const dir = repo();
    const base = vcsBase(dir);
    expect(base).toEqual({ name: 'main', ref: 'main', source: 'default' });
  });

  it('answers `not a repository` instead of an empty change list', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oac-vcs-plain-'));
    dirs.push(dir);
    expect(isGitWorkTree(dir)).toBe(false);
    expect(vcsStatus(dir)).toBeUndefined();
    expect(vcsDiff(dir)).toBeUndefined();
    expect(vcsBranches(dir)).toBeUndefined();
    expect(vcsBase(dir)).toBeUndefined();
  });

  it('refuses to create a repository, with the spec\'s error shape', () => {
    expect(vcsInitNotSupported('git')).toEqual({
      _tag: 'VcsInitNotSupportedError',
      providerID: 'git',
      message: expect.stringContaining('git init'),
    });
  });
});
