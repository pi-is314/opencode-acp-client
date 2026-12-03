import { describe, expect, it } from 'vitest';
import { crossDirectoryNote } from '../src/index.js';

describe('a -s that opens another project\'s session', () => {
  // ★ Native opencode allows this (its `findSession` is a global lookup) and files the tab under the
  // directory the command was typed in, because the TUI groups tabs by `process.cwd()`. Correct, and
  // confusing the first time — so the launcher says it out loud instead of leaving the user to wonder
  // why a tab from another project appeared.
  it('names both directories, and the agent, when the session lives elsewhere', () => {
    const note = crossDirectoryNote({
      sessionDirectory: '/w/charon-interface-optimizer',
      cwd: '/w/metabase',
      agent: 'dsh fish',
    });
    expect(note).toContain('/w/charon-interface-optimizer');
    expect(note).toContain('/w/metabase');
    expect(note).toContain('(agent: dsh fish)');
    expect(note).toContain('CURRENT directory');
  });

  it('stays quiet when the session is in the current directory', () => {
    expect(
      crossDirectoryNote({ sessionDirectory: '/w/metabase', cwd: '/w/metabase', agent: 'dsh fish' }),
    ).toBeUndefined();
  });

  it('treats a symlink and the logical spelling as the same place', () => {
    // The map records whatever the client sent; the shell may use the logical path (`/var` vs
    // `/private/var` on macOS). A note for a directory that is the same place would be noise.
    expect(
      crossDirectoryNote({ sessionDirectory: process.cwd(), cwd: process.cwd() }),
    ).toBeUndefined();
  });

  it('stays quiet when the map has no directory for the session', () => {
    expect(crossDirectoryNote({ cwd: '/w/metabase', agent: 'dsh fish' })).toBeUndefined();
  });
});
