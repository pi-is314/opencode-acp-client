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

import { inferServerUrl, parseArgs, parseServerUrl, parseServiceConfigInvocation } from '../src/index.js';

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
    // ★ Trailng slashes are stripped, mirroring opencode's `parseServerURL` for `--url`.
    expect(args.pairUrl).toBe('https://bridge.example');
  });

  it('accepts `--remote` (the tunnel provider exists) and records it', () => {
    // ★ This flipped once, wrongly: `--remote` was consumed into a dead flag and a later
    // unreachable branch repeated the refusal, so a "cleanup" deleted the setter and turned a
    // documented feature (`docs/UPSTREAM-DELTAS.md`: `--remote` is ADDED) into a refusal. The
    // authority is the register, not the stale sentence.
    expect(parseArgs(['pair', '--remote']).pairRemote).toBe(true);
    expect(parseArgs(['pair']).pairRemote).toBe(false);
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

describe('the server URL rules (mirrored from opencode v2.4.6)', () => {
  it('infers http for loopback bare hosts and https for everything else', () => {
    for (const loopback of ['127.0.0.1:4096', 'localhost:4096', 'foo.localhost:1', '[::1]:4096', '127.1.2.3:9']) {
      expect(inferServerUrl(loopback), loopback).toBe(`http://${loopback}`);
    }
    // Remote gets HTTPS on purpose: the service password travels in this URL.
    expect(inferServerUrl('bridge.example:8443')).toBe('https://bridge.example:8443');
  });

  it('keeps an explicit http(s) scheme as typed and refuses anything else', () => {
    expect(inferServerUrl('http://127.0.0.1:4096/')).toBe('http://127.0.0.1:4096/');
    expect(inferServerUrl('https://bridge.example')).toBe('https://bridge.example');
    expect(() => inferServerUrl('ftp://bridge.example')).toThrow(/http\(s\) server URL/);
    expect(() => inferServerUrl('http://')).toThrow(/http\(s\) server URL/);
  });

  it('`--server` stores the inferred URL, and a bad scheme names the flag', () => {
    expect(parseArgs(['--server', '127.0.0.1:4096']).serverUrl).toBe('http://127.0.0.1:4096');
    expect(parseArgs(['--server', 'bridge.example']).serverUrl).toBe('https://bridge.example');
    expect(() => parseArgs(['--server', 'ftp://bridge.example'])).toThrow(/--server ftp:\/\/bridge\.example/);
  });

  it('`--url` accepts only a clean http(s) URL and strips trailing slashes', () => {
    expect(parseServerUrl('https://bridge.example/')).toBe('https://bridge.example');
    expect(parseServerUrl('http://127.0.0.1:4096')).toBe('http://127.0.0.1:4096');
    for (const bad of [
      'ftp://bridge.example',
      'https://user:pass@bridge.example',
      'https://bridge.example/?a=1',
      'https://bridge.example/#frag',
      'not a url',
    ]) {
      expect(() => parseServerUrl(bad), bad).toThrow(/HTTP\(S\) server URL without credentials/);
    }
  });

  it('`pair --url` uses that rule, so a printed link cannot carry credentials', () => {
    expect(parseArgs(['pair', '--url', 'https://bridge.example/']).pairUrl).toBe('https://bridge.example');
    expect(() => parseArgs(['pair', '--url', 'https://user:pass@bridge.example'])).toThrow(/--url https:\/\/user:pass/);
  });
});

describe('service get | set | unset (upstream v2.4.6 forms)', () => {
  it('accepts `get env NAME`, and refuses a second word on any other key', () => {
    expect(parseServiceConfigInvocation(['service', 'get', 'env', 'FOO'])).toEqual({
      action: 'get',
      key: 'env',
      name: 'FOO',
    });
    expect(() => parseServiceConfigInvocation(['service', 'get', 'port', '1'])).toThrow(
      /Usage: .*service get port/,
    );
  });

  it('takes `set env KEY VALUE` positionally, and keeps --env-value as an alias', () => {
    const positional = parseServiceConfigInvocation(['service', 'set', 'env', 'FOO', 'bar']);
    expect(positional).toMatchObject({ action: 'set', key: 'env', name: 'FOO', envValue: 'bar' });
    const flagged = parseServiceConfigInvocation(['service', 'set', 'env', 'FOO', '--env-value', 'bar']);
    expect(flagged).toMatchObject({ action: 'set', key: 'env', name: 'FOO', envValue: 'bar' });
    expect(() => parseServiceConfigInvocation(['service', 'set', 'env', 'FOO'])).toThrow(
      /Usage: .*service set env/,
    );
  });

  it('refuses a second word on `unset` for every key but env', () => {
    expect(parseServiceConfigInvocation(['service', 'unset', 'env', 'FOO'])).toMatchObject({
      action: 'unset',
      key: 'env',
      name: 'FOO',
    });
    expect(() => parseServiceConfigInvocation(['service', 'unset', 'port', '1'])).toThrow(
      /Usage: .*service unset port/,
    );
  });
});
