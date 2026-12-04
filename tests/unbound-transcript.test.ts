/**
 * Two regressions the owner's Linux host showed after `service restart` (2026-12-04, the
 * deploy of `cbc8976`), each with the measurement that produced it.
 *
 * ★ 1. AN UNBOUND TAB SHOWED ANOTHER SESSION'S TRANSCRIPT AND NEVER STOPPED SPINNING.
 *
 * Measured: the launcher resolved `ses_dc825… → df2f4c56-…` correctly; only the loaded
 * conversation ran `asking the agent to load` (3179 replayed updates); for the other two the log
 * had nothing but `retrying the remembered session … on this request`; `GET /api/session/<their
 * id>` answered `acpSessionId: undefined`; and yet the tab drew the loaded conversation's history with an
 * endless turn indicator and a footer naming `Bin.Js Fish`.
 *
 * The mechanism is the update listener, not the routes: one `AcpClient` is POOLED per agent
 * program (`BridgeServer.pools`), and `attachTranslator` filtered updates with
 * `if (record.acpSessionId && sessionId !== record.acpSessionId) return;` — so a record with NO
 * binding accepted EVERY update on the shared connection. The loaded conversation's `session/load` replay was
 * muted only for that conversation's own translator; the unbound record's translator took all 3179,
 * `apply()` turned the first text chunk into `beginTurn(record)` (an assistant row, a
 * `session.step.started`, a `session.execution.started`, `record.busy = true`), and nothing ever
 * called `endTurn` for it — a replay has no turn framing and no prompt ran — so the spinner stayed
 * up for the life of the process.
 *
 * The fix is a per-record ownership test: a BOUND record takes only its own agent session id; an
 * UNBOUND one takes nothing at all, except during its own `session/new` window (notifications for
 * the fresh id arrive before the response — that window is what the old guard existed for).
 *
 * ★ 2. THE FOOTER NAMED THE AGENT AFTER THE RESOLVED BINARY (`bin.js fish`), NOT THE TYPED
 * COMMAND (`dsh fish`).
 *
 * `launchName()` built the display name from `options.command` — the EXECUTABLE
 * (`…/@deepseek-ai/dsh/lib/bin.js`) — so every surface that falls back to it (`/api/agent`'s
 * primary agent, `record.backendName`, the translator's default agent name, the `agent` field of
 * projected messages) read `bin.js fish`, and a map written by one spelling was compared against
 * the other. The identity is the command the user typed; the resolved path is only what gets
 * spawned.
 */
import { get as httpGet, type IncomingMessage } from 'node:http';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

import { agentsToRestore } from '../src/index.js';
import { agentBindingKey } from '../src/session-map.js';
import { BridgeServer } from '../src/server.js';
import { removeDirSync } from './remove-dir.js';

const FAKE_AGENT = fileURLToPath(new URL('./fake-acp-agent.mjs', import.meta.url));
const MAP_ENV = 'OPENCODE_ACP_CLIENT_SESSION_MAP';

const servers: BridgeServer[] = [];
const tempDirs: string[] = [];
let previousMap: string | undefined;

interface HubEvent {
  id?: string;
  type: string;
  data: unknown;
  location?: unknown;
}

/** Read `/api/event` over a real socket (the same shape the client uses). */
function subscribe(url: string): {
  events: HubEvent[];
  ready: Promise<void>;
  close: () => void;
} {
  const events: HubEvent[] = [];
  let buffer = '';
  let response: IncomingMessage | undefined;
  let markReady: () => void = () => {};
  const ready = new Promise<void>((resolve) => {
    markReady = resolve;
  });
  const request = httpGet(`${url}/api/event`, (incoming) => {
    response = incoming;
    markReady();
    incoming.setEncoding('utf8');
    incoming.on('data', (chunk: string) => {
      buffer += chunk;
      let index = buffer.indexOf('\n\n');
      while (index >= 0) {
        const frame = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        const line = frame.split('\n').find((row) => row.startsWith('data: '));
        if (line) {
          try {
            events.push(JSON.parse(line.slice(6)) as HubEvent);
          } catch {
            /* a partial frame is not an event */
          }
        }
        index = buffer.indexOf('\n\n');
      }
    });
  });
  request.on('error', () => {});
  return {
    events,
    ready,
    close() {
      response?.destroy();
      request.destroy();
    },
  };
}

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function useTempMap(directory: string): string {
  previousMap = process.env[MAP_ENV];
  const mapPath = join(directory, 'sessions.json');
  process.env[MAP_ENV] = mapPath;
  return mapPath;
}

async function waitForLine(logs: readonly string[], match: RegExp, timeoutMs = 10_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const line = logs.find((entry) => match.test(entry));
    if (line) return line;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`no log line matched ${match}\nlog:\n${logs.join('\n')}`);
}

afterEach(async () => {
  while (servers.length) await servers.pop()?.close();
  if (previousMap === undefined) delete process.env[MAP_ENV];
  else process.env[MAP_ENV] = previousMap;
  previousMap = undefined;
  for (const dir of tempDirs.splice(0)) removeDirSync(dir);
});

describe('an unbound tab on a shared agent connection', () => {
  /**
   * The owner's host, in one process: one conversation that restores and one that does not, on
   * the SAME agent program — one pooled `AcpClient`, two records listening to it. Returns what the
   * unbound tab answered and every turn-shaped event it emitted.
   */
  async function runScenario(): Promise<{ body: string; turnEvents: HubEvent[]; running: string[] }> {
    const dir = tempDir('oac-unbound-');
    const mapPath = useTempMap(dir);
    const binding = { command: process.execPath, args: [FAKE_AGENT] };
    writeFileSync(
      mapPath,
      JSON.stringify({
        ses_meta: {
          acpSessionId: 'meta-agent',
          directory: dir,
          title: 'the loaded conversation',
          agent: binding,
          createdAt: 1,
          updatedAt: 1,
        },
        ses_other: {
          acpSessionId: 'other-agent',
          directory: dir,
          title: 'the other conversation',
          agent: binding,
          createdAt: 2,
          updatedAt: 2,
        },
      }),
    );

    const logs: string[] = [];
    const server = new BridgeServer({
      command: process.execPath,
      args: [FAKE_AGENT],
      directory: dir,
      port: 0,
      env: {
        FAKE_ACP_MODELS: '1',
        // One id fails its load; every other id loads and replays a chunk over the SAME
        // connection. A global failure switch cannot produce "one good, one unbound".
        FAKE_ACP_LOAD_FAILS_FOR_SESSION: 'other-agent',
        FAKE_ACP_REPLAY_ON_LOAD: '1',
      },
      onLog: (line) => logs.push(line),
    });
    servers.push(server);
    const { host, port } = await server.listen();
    const base = `http://${host}:${port}`;

    const stream = subscribe(base);
    await stream.ready;
    try {
      // 1. The unbound tab first: this attaches the pooled agent (and its listener) and then
      //    fails its load, leaving the record unbound — exactly the state on the host.
      expect((await fetch(`${base}/api/session/ses_other/message?limit=5`)).status).toBe(200);
      await waitForLine(logs, /history: load of 'other-agent' failed:/);
      const unbound = (await (await fetch(`${base}/api/session/ses_other`)).json()) as {
        data: { acpSessionId?: string };
      };
      expect(unbound.data.acpSessionId).toBeUndefined();

      // 2. The healthy conversation loads; its replay travels over the same pooled agent.
      //    The replay is sent BEFORE the load response, so once `load answered` is logged every
      //    replayed frame has already been handed to every listener — no sleep needed.
      expect((await fetch(`${base}/api/session/ses_meta/message?limit=5`)).status).toBe(200);
      await waitForLine(logs, /history: load answered/);

      // 3. The unbound tab answers its own transcript.
      const listed = (await (await fetch(`${base}/api/session/ses_other/message?limit=5`)).json()) as {
        data: Array<{ type?: string; text?: string; description?: string }>;
      };
      // `ensureMessage` → `beginTurn` is what a leaked chunk triggered: an assistant row,
      // `session.step.started`, `session.execution.started`, `session.turn.wait`, `session.status
      // busy` — and no `endTurn` would ever close them.
      const turnEvents = stream.events.filter((event) => {
        if ((event.data as { sessionID?: string } | undefined)?.sessionID !== 'ses_other') return false;
        if (['session.step.started', 'session.execution.started', 'session.turn.wait'].includes(event.type)) {
          return true;
        }
        return event.type === 'session.status' && (event.data as { status?: string }).status === 'busy';
      });
      // `/api/session/active` is the client's own "which sessions are running" map (a key set:
      // idle must be absent). The leak's `beginTurn` put the unbound tab in here with no turn
      // behind it — the permanent spinner, observed from the surface the TUI actually polls.
      const active = (await (await fetch(`${base}/api/session/active`)).json()) as {
        data?: Record<string, unknown>;
      };
      return {
        body: JSON.stringify(listed.data),
        turnEvents,
        running: Object.keys(active.data ?? {}),
      };
    } finally {
      stream.close();
    }
  }

  it('answers with its own transcript only, and never carries the other session’s replay', async () => {
    const { body } = await runScenario();
    expect(body).toContain('Cannot restore');
    expect(body).not.toContain('replayed-from-agent');
  });

  it('leaves no turn running for the unbound tab', async () => {
    const { turnEvents } = await runScenario();
    // A turn started by another session's replay has no `endTurn` behind it, so the client's
    // indicator never settles — the endless spinner the owner reported.
    expect(turnEvents).toEqual([]);
  });

  it('is absent from the running set the client hydrates its spinner from', async () => {
    const { running } = await runScenario();
    // `/api/session/active` is a map of the sessions that are RUNNING; idle ones must be absent
    // or the TUI shows a permanent spinner with "esc interrupt". The leaked `beginTurn` put the
    // unbound tab in it with no prompt behind it.
    expect(running).not.toContain('ses_other');
  });
});

describe('the agent identity behind a restored endpoint', () => {
  it('names the agent by the command the user typed, not the resolved binary path', async () => {
    const dir = tempDir('oac-identity-');
    // The shape on the host: the agent is registered by the executable its command resolves to.
    // `dsh` → `…/@deepseek-ai/dsh/lib/bin.js`. Nothing is spawned here (the path deliberately does
    // not exist; `ensureAgent`'s failure is caught), so only the NAME is under test.
    const resolved = join(dir, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
    const server = new BridgeServer({
      command: resolved,
      typedCommand: 'dsh',
      args: ['fish'],
      directory: dir,
      port: 0,
      env: { FAKE_ACP_AGENT_NAME: 'unknown' },
      onLog: () => {},
    });
    servers.push(server);
    const { host, port } = await server.listen();
    const base = `http://${host}:${port}`;

    const catalog = (await (await fetch(`${base}/api/agent`)).json()) as {
      data: Array<{ id?: string; name?: string }>;
    };
    // `displayAgentCommand` used to strip the executable to its basename: `bin.js fish`. The user
    // typed `dsh fish`, and that is the identity the footer, the map and the foreign-session guard
    // all compare.
    expect(catalog.data[0]?.name).toBe('dsh fish');
    expect(catalog.data[0]?.id).toBe('dsh fish');
  });

  it('keeps the typed command in the restore request and in the session map it writes', async () => {
    const dir = tempDir('oac-identity-map-');
    const mapPath = useTempMap(dir);

    // a) A `service restart` restores the agent under the command the user typed. The record on
    //    the host carries `command: …/lib/bin.js, args: ['fish'], typed: 'dsh'`; rebuilding the
    //    request from `command` re-registers the same program as a SECOND agent.
    const restored = agentsToRestore([
      {
        agent: 'dsh fish',
        command: '/home/x/.nvm/versions/node/v24/lib/node_modules/@deepseek-ai/dsh/lib/bin.js',
        args: ['fish'],
        typed: 'dsh',
        directory: dir,
        pid: process.pid,
        alive: true,
      },
    ]);
    expect(restored).toHaveLength(1);
    expect(restored[0]).toMatchObject({ agent: 'dsh fish', command: 'dsh', args: ['fish'] });
    // b) ...which is what makes the map's own comparison accept a row written under that identity.
    expect(agentBindingKey(restored[0]!)).toBe(agentBindingKey({ command: 'dsh', args: ['fish'] }));

    // c) The same rule on the writing side: a session created by a bridge launched as `dsh` must
    //    record `dsh`, never the node executable that actually runs it.
    const logs: string[] = [];
    const server = new BridgeServer({
      command: process.execPath,
      typedCommand: 'dsh',
      args: [FAKE_AGENT],
      directory: dir,
      port: 0,
      env: { FAKE_ACP_MODELS: '1', FAKE_ACP_AGENT_NAME: 'unknown' },
      onLog: (line) => logs.push(line),
    });
    servers.push(server);
    const { host, port } = await server.listen();
    const base = `http://${host}:${port}`;

    const created = (await (
      await fetch(`${base}/api/session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      })
    ).json()) as { data: { id: string } };
    const visibleId = created.data.id;
    await fetch(`${base}/api/session/${visibleId}/prompt`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'go' }),
    });
    // The map is written by the first prompt's `session/new`; poll the file rather than a log
    // line (`createAgentSession` records the pairing without one).
    const deadline = Date.now() + 10_000;
    let entry: { command: string; args: string[] } | undefined;
    while (Date.now() < deadline && entry === undefined) {
      try {
        const rows = JSON.parse(readFileSync(mapPath, 'utf8')) as Record<
          string,
          { agent?: { command: string; args: string[] } }
        >;
        entry = rows[visibleId]?.agent;
      } catch {
        /* the file may not exist yet */
      }
      if (entry === undefined) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(entry?.command).toBe('dsh');
    expect(entry?.args).toEqual([FAKE_AGENT]);
    expect(agentBindingKey(entry!)).toBe(agentBindingKey({ command: 'dsh', args: [FAKE_AGENT] }));
  });
});
