/**
 * `OPENCODE_ACP_CLIENT_TRACE` records BOTH directions.
 *
 * It used to log only `[recv]` — what the agent said — and nothing about what we asked. A
 * disagreement with an agent then looked like "the agent refuses a perfectly good request",
 * when the request itself carried a field the schema spells differently. `[send]` is the other
 * half of every such debugging session, so it is asserted here rather than assumed.
 */
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import { AcpClient, launchSpec } from '../src/acp/client.js';

const FAKE_AGENT = fileURLToPath(new URL('./fake-acp-agent.mjs', import.meta.url));

const clients: AcpClient[] = [];

function makeClient(lines: string[]): AcpClient {
  const client = new AcpClient({
    command: process.execPath,
    args: [FAKE_AGENT],
    env: { FAKE_ACP_SCENARIO: 'rich-turn' },
  });
  // `on('log')` is the real subscription — the same one `src/server.ts` uses to prefix the
  // bridge's log with `[acp]`. (`AcpClientOptions.onLog` exists but nothing consumes it.)
  client.on('log', (line) => lines.push(line));
  clients.push(client);
  return client;
}

afterEach(async () => {
  while (clients.length) await clients.pop()?.dispose();
  delete process.env['OPENCODE_ACP_CLIENT_TRACE'];
});

describe('the ACP trace', () => {
  it('records the frames we send as well as the ones we receive', async () => {
    process.env['OPENCODE_ACP_CLIENT_TRACE'] = '1';
    const lines: string[] = [];
    const client = makeClient(lines);
    await client.initialize();
    await client.newSession(process.cwd());

    const sent = lines.filter((line) => line.startsWith('[send] '));
    const received = lines.filter((line) => line.startsWith('[recv] '));

    // Both directions, and both non-empty: the outbound half is the point of this test.
    expect(sent.length).toBeGreaterThan(0);
    expect(received.length).toBeGreaterThan(0);

    // The frames are the real ones, parseable JSON-RPC, naming the method we called.
    const parsed = sent.map((line) => JSON.parse(line.slice('[send] '.length)) as Record<string, unknown>);
    expect(parsed.map((frame) => frame['method'])).toEqual(
      expect.arrayContaining(['initialize', 'session/new']),
    );
    for (const frame of parsed) {
      expect(frame['jsonrpc']).toBe('2.0');
    }
  });

  it('honours the `onLog` option, which used to be silently ignored', async () => {
    // The option was declared and passed by two call sites but never consumed, so the ACP
    // frames of the session-discovery client went nowhere. This pins the wiring.
    process.env['OPENCODE_ACP_CLIENT_TRACE'] = '1';
    const seen: string[] = [];
    const client = new AcpClient({
      command: process.execPath,
      args: [FAKE_AGENT],
      env: { FAKE_ACP_SCENARIO: 'rich-turn' },
      onLog: (line) => seen.push(line),
    });
    clients.push(client);
    await client.initialize();

    expect(seen.length).toBeGreaterThan(0);
    expect(seen.some((line) => line.startsWith('[send] '))).toBe(true);
  });

  it('stays silent when the switch is off', async () => {
    delete process.env['OPENCODE_ACP_CLIENT_TRACE'];
    const lines: string[] = [];
    const client = makeClient(lines);
    await client.initialize();

    expect(lines.filter((line) => line.startsWith('[send] '))).toEqual([]);
    expect(lines.filter((line) => line.startsWith('[recv] '))).toEqual([]);
  });

  it('truncates a long frame instead of dumping megabytes into the log', async () => {
    process.env['OPENCODE_ACP_CLIENT_TRACE'] = '1';
    const lines: string[] = [];
    const client = makeClient(lines);
    const session = await client.newSession(process.cwd());
    // A prompt large enough to exceed the 4000-character cap on its own.
    await client
      .prompt(session.sessionId, [{ type: 'text', text: 'x'.repeat(10_000) }])
      .catch(() => undefined);

    const sent = lines.filter((line) => line.startsWith('[send] '));
    expect(sent.length).toBeGreaterThan(0);
    expect(Math.max(...sent.map((line) => line.length))).toBeLessThan(4_100);
  });

  it('forwards opencode/session/child_update notifications to child listeners instead of dropping them', async () => {
    delete process.env['OPENCODE_ACP_CLIENT_TRACE'];
    const logs: string[] = [];
    const childEvents: Array<{ rootSessionId: string; childSessionId?: string }> = [];
    const client = new AcpClient({
      command: process.execPath,
      args: [FAKE_AGENT],
      env: { FAKE_ACP_SUBAGENT: 'invoke', FAKE_ACP_CAPS_CHILD_UPDATES: '1' },
      onLog: (line) => logs.push(line),
    });
    clients.push(client);
    client.on('child', (rootSessionId, event) => {
      childEvents.push({ rootSessionId, childSessionId: event.childSessionId });
    });
    const session = await client.newSession(process.cwd());
    await client.prompt(session.sessionId, [{ type: 'text', text: 'delegate' }]);

    expect(childEvents.length).toBeGreaterThan(0);
    expect(childEvents.every((e) => e.rootSessionId === session.sessionId && e.childSessionId === 'child-1')).toBe(
      true,
    );
    expect(logs.some((line) => line.includes('opencode/session/child_update has no handler'))).toBe(false);
  });
});

describe('launching an agent on Windows', () => {
  // ★ A script is not an executable there: Windows has no shebang dispatch, so spawning
  // `tests/agent.mjs` directly fails with `spawn EFTYPE`. Measured by the entry e2e driven from
  // Git Bash, whose `/c/oac/tests/fake-opencode-tui.mjs` took the whole bridge down.
  //
  // The platform decides the answer, so each expectation is asserted ON the platform it is about;
  // on POSIX the pass-through is the contract (a script with a shebang and +x runs itself).
  it('routes a script file through its interpreter instead of execing it', () => {
    const spec = launchSpec('/c/oac/tests/agent.mjs', ['--flag']);
    if (process.platform === 'win32') {
      // `process.execPath` is this node; a `.mjs` must be handed to it, never exec'd.
      expect(spec.file).toBe(process.execPath);
      expect(spec.args).toEqual(['/c/oac/tests/agent.mjs', '--flag']);
      expect(spec.verbatim).toBe(false);
    } else {
      expect(spec.file).toBe('/c/oac/tests/agent.mjs');
      expect(spec.args).toEqual(['--flag']);
    }
  });

  it('leaves a real executable alone', () => {
    // A path with an extension that is not a known script (a real image) is spawned as given —
    // on Windows too, where `.exe` is one of those extensions.
    const binary = process.platform === 'win32' ? 'C:\\tools\\opencode.exe' : '/usr/bin/opencode';
    const spec = launchSpec(binary, ['--version']);
    expect(spec.file).toBe(binary);
    expect(spec.args).toEqual(['--version']);
    expect(spec.verbatim).toBe(false);
  });
});
