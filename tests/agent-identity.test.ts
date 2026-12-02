import { describe, expect, it } from 'vitest';
import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { agentIdentity, agentSlug, deriveAgentName, resolveCommand } from '../src/agent-identity.js';

/**
 * The identity decides whether a second launch attaches to a running daemon or starts another.
 * Getting it wrong costs a duplicate 150 MB process — measured — so the cases below are the ones
 * that made the literal `{command, args}` comparison wrong in the first place.
 */
describe('resolving the agent command', () => {
  it('turns a bare name into the absolute path a shell would run', () => {
    const directory = mkdtempSync(join(tmpdir(), 'oac-identity-'));
    try {
      // ★ Windows cannot execute an extensionless file, so `resolveCommand` there looks for the
      // names in PATHEXT (`fake-agent.CMD`, …) and would never find a file literally called
      // `fake-agent`. That is the resolver being right about the platform, not a bug: a bare
      // `fake-agent` on Windows is not something a shell can run either. The fixture has to be a
      // name the platform can actually start — measured: this test failed on the Windows VM with
      // `expected 'fake-agent' to be 'C:\…\fake-agent'` while macOS and Linux passed.
      const name = process.platform === 'win32' ? 'fake-agent.cmd' : 'fake-agent';
      const program = join(directory, name);
      writeFileSync(program, '#!/bin/sh\n');
      chmodSync(program, 0o755);
      const env = { PATH: directory } as NodeJS.ProcessEnv;
      // ★ The whole reason this exists: `qwen --acp` and `/opt/homebrew/bin/qwen --acp` are one
      // agent, and the session map's literal comparison made them two bridges.
      // The resolver realpaths everything, and on macOS `mkdtemp` hands back `/var/…` whose real
      // home is `/private/var/…` — the expectation has to be the real path too, or this test would
      // be asserting against the platform's symlink layout rather than the resolver's behaviour.
      const real = realpathSync(program);
      expect(resolveCommand(name, env)).toBe(real);
      expect(resolveCommand(program, env)).toBe(real);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('collapses a symlink and its target to one path', () => {
    const directory = mkdtempSync(join(tmpdir(), 'oac-identity-'));
    try {
      const target = join(directory, 'real-agent');
      const link = join(directory, 'linked-agent');
      writeFileSync(target, '#!/bin/sh\n');
      chmodSync(target, 0o755);
      symlinkSync(target, link);
      // A user who installed through a shim and one who calls the binary directly must not end up
      // with two daemons.
      expect(resolveCommand(link, { PATH: '' } as NodeJS.ProcessEnv)).toBe(realpathSync(target));
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('leaves a name it cannot find alone', () => {
    // A missing program is a legitimate launch (the error belongs to the agent preflight, not to
    // identity), and inventing a path would make the same mistake look different each run.
    expect(resolveCommand('definitely-not-installed-xyz', { PATH: '' } as NodeJS.ProcessEnv)).toBe(
      'definitely-not-installed-xyz',
    );
  });

  it('keeps args exactly as typed', () => {
    // Args are arguments to one program; rewriting them would be guessing.
    const identity = agentIdentity('/bin/echo', ['--acp', '-y', 'thing']);
    expect(identity.args).toEqual(['--acp', '-y', 'thing']);
  });
});

describe('naming the agent', () => {
  it('is the command the user typed, not a shape derived from it', () => {
    // ★ The whole point: one launch, one name. Deriving it from the RESOLVED path gave one program
    // two identities (`dsh` vs `…/@deepseek-ai/dsh/lib/bin.js` → `dsh` vs `bin.js`), and that is
    // how `-s` came to refuse a session with "it belongs to 'bin.js fish', this bridge drives
    // 'dsh --profile fish'" and exit without a TUI.
    expect(deriveAgentName({ command: 'dsh', args: ['fish'] })).toBe('dsh fish');
    expect(deriveAgentName({ command: 'qwen', args: ['--acp'] })).toBe('qwen --acp');
    expect(deriveAgentName({ command: '/usr/local/bin/qwen', args: ['--acp'] })).toBe(
      '/usr/local/bin/qwen --acp',
    );
  });

  it('treats a different spelling as a different agent, which is the honest answer', () => {
    // `dsh fish` and `dsh --profile fish` mean the same thing to dsh, but nothing at the ACP layer
    // says so, and guessing would be an agent-specific rule in a project that must not have any.
    expect(deriveAgentName({ command: 'dsh', args: ['fish'] })).not.toBe(
      deriveAgentName({ command: 'dsh', args: ['--profile', 'fish'] }),
    );
    expect(deriveAgentName({ command: 'dsh', args: ['fish'] })).not.toBe(
      deriveAgentName({ command: '/usr/bin/dsh', args: ['fish'] }),
    );
  });

  it('normalises whitespace between tokens and leaves a value alone', () => {
    // Between tokens: a double space is a typo and one space is the same command.
    expect(deriveAgentName({ command: '  dsh  ', args: ['  fish '] })).toBe('dsh fish');
    // INSIDE an argument: that argument is one argv element, and its interior spaces are part of
    // the value. Collapsing them would rename the agent the day someone padded a value.
    expect(deriveAgentName({ command: 'qwen', args: ['--name', 'hello    world'] })).toBe(
      'qwen --name hello    world',
    );
  });

  it('keeps a directory-safe slug beside the name', () => {
    const slugOf = (command: string, args: string[]): string =>
      agentSlug(agentIdentity(command, args, { env: {} }));
    expect(slugOf('dsh', ['fish'])).toBe('dsh-fish');
    expect(slugOf('dsh', ['--profile', 'fish'])).toBe('dsh-profile-fish');
    expect(slugOf('/usr/bin/dsh', ['fish'])).toBe('usr-bin-dsh-fish');
    // One dash per separator, never a run of them.
    expect(slugOf('qwen', ['--acp'])).toBe('qwen-acp');
    expect(slugOf('qwen', ['--acp'])).not.toContain('--');
  });
});
