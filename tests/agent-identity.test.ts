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
      const program = join(directory, 'fake-agent');
      writeFileSync(program, '#!/bin/sh\n');
      chmodSync(program, 0o755);
      const env = { PATH: directory } as NodeJS.ProcessEnv;
      // ★ The whole reason this exists: `qwen --acp` and `/opt/homebrew/bin/qwen --acp` are one
      // agent, and the session map's literal comparison made them two bridges.
      // The resolver realpaths everything, and on macOS `mkdtemp` hands back `/var/…` whose real
      // home is `/private/var/…` — the expectation has to be the real path too, or this test would
      // be asserting against the platform's symlink layout rather than the resolver's behaviour.
      const real = realpathSync(program);
      expect(resolveCommand('fake-agent', env)).toBe(real);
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
  it('prefixes the program and folds in the args', () => {
    expect(deriveAgentName({ command: '/usr/local/bin/qwen', args: ['--acp'] })).toBe('qwen-acp');
    expect(deriveAgentName({ command: '/usr/bin/npx', args: [] })).toBe('npx');
  });

  it('does not build a name out of a path argument', () => {
    // Measured: `node /Users/…/fake-agent.mjs` derived a 48-character name that was mostly a home
    // directory. A path is where a program lives, not which agent it is.
    expect(deriveAgentName({ command: '/usr/bin/node', args: ['/home/me/agent.mjs'] })).toBe('node');
    expect(deriveAgentName({ command: '/usr/bin/npx', args: ['-y', '@scope/agent-acp'] })).toBe('npx-y');
  });

  it('drops an executable extension that says nothing about the agent', () => {
    expect(deriveAgentName({ command: 'C:\\tools\\qwen.exe', args: [] })).toBe('qwen');
  });

  it('walks up past a generic entry file to the package that owns it', () => {
    // ★ Measured on the owner's machine: `oc-acp-client -- dsh --profile fish` announced a bridge
    // for `bin-profile-fish`, because dsh's entry point is `…/@deepseek-ai/dsh/lib/bin.js` and the
    // name was taken from the FILE. "bin" identifies a file layout, not an agent — and every tool
    // shaped that way (`cli.js`, `index.js`, `main.js`) would have collided on the same names.
    expect(
      deriveAgentName({
        command: '/Users/x/.nvm/versions/node/v24/lib/node_modules/@deepseek-ai/dsh/lib/bin.js',
        args: ['--profile', 'fish'],
      }),
    ).toBe('dsh-profile-fish');
    expect(deriveAgentName({ command: '/opt/tool/lib/index.js', args: ['--acp'] })).toBe('tool-acp');
    expect(deriveAgentName({ command: '/opt/tool/dist/cli.mjs', args: [] })).toBe('tool');
    // The scope prefix is packaging, not a name.
    expect(deriveAgentName({ command: '/opt/node_modules/@scope/app/bin/main.js', args: [] })).toBe('app');
  });

  it('keeps a bare generic name when there is nothing above it', () => {
    // A relative `bin.js` has no directory to fall back to; inventing one would be worse than
    // keeping the honest (if uninformative) name the user typed.
    expect(deriveAgentName({ command: 'bin.js', args: [] })).toBe('bin');
    expect(deriveAgentName({ command: '/opt/lib/cli.js', args: [] })).toBe('cli');
  });

  it('produces a name a directory can hold', () => {
    const name = deriveAgentName({
      command: '/bin/agent',
      args: ['--url', 'http://x/y', 'a b'],
    });
    expect(name).not.toMatch(/[\\/:*?"<>|]/);
  });

  it('prefers an explicit name, which is how a wrapper and its target are declared one agent', () => {
    const named = agentIdentity('/bin/echo', ['--acp'], { name: 'qwen' });
    expect(named.name).toBe('qwen');
    const other = agentIdentity('/other/npx', ['qwen', '--acp'], { name: 'qwen' });
    // No string normalisation could conclude these are the same; `--name` is the user saying so.
    expect(other.name).toBe(named.name);
  });

  it('sanitises a slug for the state directory without losing the name', () => {
    const identity = agentIdentity('/bin/echo', [], { name: 'my agent/one' });
    expect(identity.name).toBe('my agent/one');
    expect(agentSlug(identity)).toBe('my-agent-one');
  });
});
