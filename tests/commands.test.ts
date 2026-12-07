/**
 * The command surface this release added: `service <action>`, `pair`, and the three ways to place a
 * bridge (`--standalone`, `--no-service`, `--server`).
 *
 * The parser is asserted here because it is the single entry to every mode; the end-to-end behaviour
 * (a real service process, real ports, `pair`'s output) lives in `scripts/e2e-commands.mjs`, which
 * runs in the gate on all three platforms. These tests are the fast half: they say what each word
 * MEANS and what it refuses, without starting anything.
 */
import { describe, expect, it } from 'vitest';

import { parseArgs } from '../src/index.js';

describe('service: start | stop | status | restart', () => {
  for (const action of ['start', 'stop', 'status', 'restart'] as const) {
    it(`parses \`service ${action}\` as that action, with no agent and no TUI`, () => {
      const args = parseArgs(['service', action]);
      expect(args.bridgeCommand).toBe('service');
      expect(args.serviceAction).toBe(action);
      expect(args.serveCommand).toBe(false);
      // `service` is a server command: it must not demand an `-- <agent>`.
      expect(args.agentCommand).toBeUndefined();
    });
  }

  it('refuses `service` without an action, and names the ones it has', () => {
    expect(() => parseArgs(['service'])).toThrow(/needs an action/i);
  });

  it('refuses an unknown action rather than guessing one', () => {
    expect(() => parseArgs(['service', 'bogus'])).toThrow(/needs an action|start, stop|action/i);
  });
});

describe('pair', () => {
  it('parses as its own command, without an agent', () => {
    const args = parseArgs(['pair']);
    expect(args.bridgeCommand).toBe('pair');
    expect(args.agentCommand).toBeUndefined();
    // The full form filters by agent: `pair -- <agent>`.
    expect(parseArgs(['pair', '--', 'qwen', '--acp']).agentCommand).toBe('qwen');
  });

  it('builds the links against `--url <base>` when given one', () => {
    const args = parseArgs(['pair', '--url', 'https://bridge.example/']);
    expect(args.bridgeCommand).toBe('pair');
    expect(args.pairUrl).toBe('https://bridge.example/');
  });

  it('refuses `--remote` instead of accepting it and doing nothing', () => {
    // Measured before this test: `pair --remote` was consumed by an earlier branch in the parser and
    // then printed ordinary links, while a later (unreachable) branch already carried the refusal
    // sentence. A flag that is offered and silently ignored is the failure mode this repo bans.
    expect(() => parseArgs(['pair', '--remote'])).toThrow(/tunnel provider|not supported/i);
  });

  it('refuses `--yes` for the same reason', () => {
    expect(() => parseArgs(['pair', '--yes'])).toThrow(/tunnel provider|not supported/i);
  });
});

describe('where the bridge lives', () => {
  it('defaults to the resident service', () => {
    const args = parseArgs(['--', 'qwen', '--acp']);
    expect(args.noService).toBe(false);
    expect(args.standalone).toBe(false);
    expect(args.serverUrl).toBeUndefined();
  });

  it('reads `--no-service` (run without the shared service)', () => {
    expect(parseArgs(['--no-service', '--', 'qwen', '--acp']).noService).toBe(true);
  });

  it('reads `--standalone` (a private bridge owned by this process)', () => {
    expect(parseArgs(['--standalone', '--', 'qwen', '--acp']).standalone).toBe(true);
  });

  it('reads `--server <url>` (attach to a bridge already running)', () => {
    expect(parseArgs(['--server', 'http://127.0.0.1:4096', '--', 'qwen', '--acp']).serverUrl).toBe(
      'http://127.0.0.1:4096',
    );
  });
});
