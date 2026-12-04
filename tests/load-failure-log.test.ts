/**
 * What a `session/load` failure leaves behind — in the LOG, and in the record.
 *
 * Measured on the owner's Linux host (the incident these tests are written from): after
 * `service restart`, two tabs came back as new conversations while their real agent sessions
 * sat on disk under the right directories and `sessions.json` mapped them correctly. The log
 * went straight from `asking the agent to load '<id>'` to `new agent session …` with **no error
 * line at all**, so "the agent refused", "the id was wrong" and "the workspace was locked" were
 * indistinguishable from the outside. A second, silent direction was a remembered id asked to
 * load into a directory the pairing was never written for.
 *
 * The rescue that answered those failures is gone (owner's decision): a failed load NEVER
 * creates a session — native `opencode --session <unknown-id>` keeps the id and the first
 * prompt materialises it. What must hold instead:
 *   1. the failure is logged ONCE, with both ids, the directory and the agent's own words
 *      (`error.data.details` included), and no retry follows;
 *   2. the record stays REMEMBERED BUT UNBOUND (`acpSessionId` cleared, title untouched, the
 *      map's pairing not rewritten) and the transcript explains it;
 *   3. a load is refused outright when the map says the session was recorded for another
 *      directory — before the agent is even asked — with the same unbound result.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

import { BridgeServer } from '../src/server.js';
import { removeDirSync } from './remove-dir.js';

const FAKE_AGENT = fileURLToPath(new URL('./fake-acp-agent.mjs', import.meta.url));
const MAP_ENV = 'OPENCODE_ACP_CLIENT_SESSION_MAP';

const servers: BridgeServer[] = [];
const logs: string[] = [];
const tempDirs: string[] = [];
let previousMap: string | undefined;

/** Poll the bridge log for a line, instead of sleeping a guessed number of milliseconds. */
async function waitForLine(match: RegExp, timeoutMs = 10_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const line = logs.find((entry) => match.test(entry));
    if (line) return line;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`no log line matched ${match}\nlog:\n${logs.join('\n')}`);
}

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** A map file of our own: the bridge writes exactly one file, and tests must not touch the owner's. */
function useTempMap(): string {
  previousMap = process.env[MAP_ENV];
  const mapPath = join(tempDir('oac-map-'), 'sessions.json');
  process.env[MAP_ENV] = mapPath;
  return mapPath;
}

/** Poll an async condition, instead of sleeping a guessed number of milliseconds. */
async function waitFor(check: () => Promise<boolean>, what: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for ${what}\nlog:\n${logs.join('\n')}`);
}

function savedPairing(mapPath: string, visible: string): string | undefined {
  try {
    const rows = JSON.parse(readFileSync(mapPath, 'utf8')) as Record<string, { acpSessionId?: string }>;
    return rows[visible]?.acpSessionId;
  } catch {
    return undefined;
  }
}

afterEach(async () => {
  while (servers.length) await servers.pop()?.close();
  logs.length = 0;
  if (previousMap === undefined) delete process.env[MAP_ENV];
  else process.env[MAP_ENV] = previousMap;
  previousMap = undefined;
  // `removeDirSync`, not `rmSync`: on Windows a temp dir stays locked for a moment after
  // the agent child exits, and an immediate removal answers EBUSY after the assertions
  // already passed.
  for (const dir of tempDirs.splice(0)) removeDirSync(dir);
});

describe('a session/load that fails', () => {
  it('logs one final failure with both ids, the directory and the agent’s own words — then creates nothing', async () => {
    const mapPath = useTempMap();
    const server = new BridgeServer({
      command: process.execPath,
      args: [FAKE_AGENT],
      directory: process.cwd(),
      port: 0,
      env: {
        FAKE_ACP_MODELS: '1',
        FAKE_ACP_LOAD_FAILS: '1',
        // dsh's shape: `message` is an opaque "Internal error" and the sentence that explains
        // the failure rides in `error.data.details`. A log without the details half cannot tell
        // a corrupt store from a lock.
        FAKE_ACP_LOAD_FAILS_DETAILS:
          'stored log is corrupt: first frame is not exactly one header line (raw log: /w/s/df2f4c56.log)',
      },
      resumeSession: 'agent-side-before-restart',
      resumeVisibleSessionId: 'ses_visible_before_restart',
      onLog: (line) => logs.push(line),
    });
    servers.push(server);
    const { host, port } = await server.listen();
    const url = `http://${host}:${port}`;
    await fetch(`${url}/api/session`).catch(() => undefined);

    // ONE attempt: the 2 s retry is gone, so there is no "after retry" line to wait for.
    const final = await waitForLine(/history: load of 'agent-side-before-restart' failed:/);
    expect(final).toContain(`'agent-side-before-restart'`); // the agent-side id we asked for
    expect(final).toContain(`visible id 'ses_visible_before_restart'`); // the id the client shows
    expect(final).toContain(process.cwd()); // the directory we asked to load it in
    expect(final).toContain('session/load failed: unknown session agent-side-before-restart'); // `message`
    expect(final).toContain('stored log is corrupt: first frame is not exactly one header line'); // `data.details`
    expect(final).toContain('no new session created');
    expect(logs.some((line) => line.includes('retrying once'))).toBe(false);

    // Exactly one attempt, and nothing created afterwards.
    expect(logs.filter((line) => line.includes("asking the agent to load 'agent-side-before-restart'"))).toHaveLength(1);
    expect(logs.filter((line) => line.includes("history: load of 'agent-side-before-restart' failed:"))).toHaveLength(1);
    expect(logs.some((line) => line.includes('new agent session'))).toBe(false);

    // Remembered but UNBOUND: the record still answers, its title is untouched, and any later
    // prompt is what creates the agent session.
    const info = (await (await fetch(`${url}/api/session/ses_visible_before_restart`)).json()) as {
      data: { title?: string; acpSessionId?: string };
    };
    expect(info.data.acpSessionId).toBeUndefined();
    expect(info.data.title).toBe(basename(process.cwd()));

    // The transcript explains it (a `system` notice, which the TUI draws as `◈ …`), so the
    // user is not left with a silent blank tab.
    const listed = (await (
      await fetch(`${url}/api/session/ses_visible_before_restart/message`)
    ).json()) as { data: Array<{ type: string; description?: string; text?: string }> };
    const notice = listed.data.find((message) => message.type === 'system');
    expect(notice?.description).toBe(
      "Cannot restore: this agent has no session 'agent-side-before-restart'. Sending a message starts a new conversation here.",
    );

    // And the map's pairing was NOT moved to anything: the next run can still try the real id.
    expect(savedPairing(mapPath, 'ses_visible_before_restart')).toBeUndefined();
  });
});

describe('a transient “Internal error” (another process still holds it)', () => {
  it('does not retry and does not create a session, even after the lock is released', async () => {
    const dir = tempDir('oac-transient-');
    const lock = join(dir, 'session.load.lock');
    const mapPath = useTempMap();
    writeFileSync(lock, 'another process still holds this session');
    const server = new BridgeServer({
      command: process.execPath,
      args: [FAKE_AGENT],
      directory: process.cwd(),
      port: 0,
      env: {
        FAKE_ACP_MODELS: '1',
        // The RELEASABLE lock, with dsh's opaque message: the failure ends the moment the
        // holder exits, which is exactly the case the old 2 s retry existed for.
        FAKE_ACP_LOAD_FAILS_FILE: lock,
        FAKE_ACP_LOAD_FAILS_MESSAGE: 'Internal error',
      },
      resumeSession: 'held-by-another-process',
      resumeVisibleSessionId: 'ses_held_by_another',
      onLog: (line) => logs.push(line),
    });
    servers.push(server);
    const { host, port } = await server.listen();
    const url = `http://${host}:${port}`;
    await fetch(`${url}/api/session`).catch(() => undefined);

    const failure = await waitForLine(/history: load of 'held-by-another-process' failed: Internal error/);
    expect(failure).toContain('no new session created');
    // No retry happened (the old behaviour was a second attempt after 2 s) and nothing was created.
    expect(logs.filter((line) => line.includes("asking the agent to load 'held-by-another-process'"))).toHaveLength(1);
    expect(logs.some((line) => line.includes('new agent session'))).toBe(false);

    const listed = (await (
      await fetch(`${url}/api/session/ses_held_by_another/message`)
    ).json()) as { data: Array<{ type: string; description?: string }> };
    const notice = listed.data.find((message) => message.type === 'system');
    expect(notice?.description).toContain(
      'Cannot restore: the session is held by another process (the agent said: Internal error)',
    );
    expect(notice?.description).toContain('Try again later');

    // Release the transient lock. Nothing re-runs the load by itself: one attempt, then the
    // notice, and the record stays unbound (the owner's decision: no retry, no create).
    rmSync(lock, { force: true });
    const after = (await (await fetch(`${url}/api/session/ses_held_by_another`)).json()) as {
      data: { acpSessionId?: string; title?: string };
    };
    expect(after.data.acpSessionId).toBeUndefined();
    expect(after.data.title).not.toMatch(/\[new conversation\]/);
    expect(logs.some((line) => line.includes('new agent session'))).toBe(false);
    expect(logs.filter((line) => line.includes("asking the agent to load 'held-by-another-process'"))).toHaveLength(1);
    expect(savedPairing(mapPath, 'ses_held_by_another')).toBeUndefined();
  });
});

describe('a palette warm-up after a failed restore', () => {
  it('may attach the agent but never creates a session; the first prompt creates one', async () => {
    // The TUI opens the command palette at startup, and `GET /api/command` ensures an agent
    // for the location. For a record left unbound by a failed restore, that must attach the
    // agent WITHOUT creating a session — otherwise the palette itself would bind a new
    // conversation and hide the real one. The first prompt is the only creator.
    const mapPath = useTempMap();
    const server = new BridgeServer({
      command: process.execPath,
      args: [FAKE_AGENT],
      directory: process.cwd(),
      port: 0,
      env: { FAKE_ACP_MODELS: '1', FAKE_ACP_LOAD_FAILS: '1' },
      resumeSession: 'warmup-after-failure',
      resumeVisibleSessionId: 'ses_warmup',
      onLog: (line) => logs.push(line),
    });
    servers.push(server);
    const { host, port } = await server.listen();
    const url = `http://${host}:${port}`;
    await fetch(`${url}/api/session`).catch(() => undefined);
    await waitForLine(/history: load of 'warmup-after-failure' failed:/);

    const palette = await fetch(`${url}/api/command`);
    expect(palette.status).toBe(200);
    // Attaching an agent is fine; creating a conversation is not.
    expect(logs.some((line) => line.includes('new agent session'))).toBe(false);
    const before = (await (await fetch(`${url}/api/session/ses_warmup`)).json()) as {
      data: { acpSessionId?: string };
    };
    expect(before.data.acpSessionId).toBeUndefined();

    // The first prompt is what creates the session, writes the pairing and runs the turn.
    await fetch(`${url}/api/session/ses_warmup/prompt`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'go' }),
    });
    await waitFor(async () => {
      const info = (await (await fetch(`${url}/api/session/ses_warmup`)).json()) as {
        data: { acpSessionId?: string };
      };
      return typeof info.data.acpSessionId === 'string';
    }, 'the first prompt to create the agent session');
    await waitFor(async () => {
      const listed = (await (await fetch(`${url}/api/session/ses_warmup/message`)).json()) as {
        data: unknown[];
      };
      return JSON.stringify(listed.data).includes('you said: go');
    }, 'the turn to render');

    expect(savedPairing(mapPath, 'ses_warmup')).toBeTruthy();
    expect(savedPairing(mapPath, 'ses_warmup')).not.toBe('warmup-after-failure');
  });
});

describe('a remembered id that belongs to another directory', () => {
  it('refuses the load before asking the agent, and leaves the tab unbound instead of creating one', async () => {
    const owner = tempDir('oac-load-owner-');
    const launch = tempDir('oac-load-launch-');
    const mapPath = useTempMap();
    // The map says this pairing lives in `owner`; this bridge was launched in `launch`. Loading
    // `owner`'s agent id with `launch` as the cwd is exactly the cross-wiring that came back as
    // a new conversation — the agent either refuses or opens something empty.
    writeFileSync(
      mapPath,
      JSON.stringify({
        ses_cross_directory: {
          acpSessionId: 'agent-lives-elsewhere',
          directory: owner,
          title: 'the real conversation',
          updatedAt: Date.now(),
        },
      }),
      'utf8',
    );
    const server = new BridgeServer({
      command: process.execPath,
      args: [FAKE_AGENT],
      directory: launch,
      port: 0,
      // The agent WOULD load it successfully if asked: that makes "no load happened" an
      // assertion about the guard, not about the fixture.
      env: { FAKE_ACP_MODELS: '1', FAKE_ACP_CAPS_LOAD_SESSION: '1' },
      resumeSession: 'agent-lives-elsewhere',
      resumeVisibleSessionId: 'ses_cross_directory',
      onLog: (line) => logs.push(line),
    });
    servers.push(server);
    const { host, port } = await server.listen();
    const url = `http://${host}:${port}`;
    await fetch(`${url}/api/session`).catch(() => undefined);

    const refusal = await waitForLine(/history: refusing to load 'agent-lives-elsewhere'/);
    expect(refusal).toContain(`(lives in '${owner}')`);
    expect(refusal).toContain(`into '${launch}'`);
    expect(refusal).toContain('no new session created');

    // Refused MEANS refused: the agent was never asked, and nothing was created under the
    // visible id (the rescue that used to do that is what hid the real conversation).
    expect(logs.some((line) => line.includes("asking the agent to load 'agent-lives-elsewhere'"))).toBe(false);
    expect(logs.some((line) => line.includes('new agent session'))).toBe(false);

    const info = (await (await fetch(`${url}/api/session/ses_cross_directory`)).json()) as {
      data: { title?: string; acpSessionId?: string };
    };
    expect(info.data.acpSessionId).toBeUndefined();
    // The title is the map's remembered name, untouched — no `[new conversation]` marker.
    expect(info.data.title).toBe('the real conversation');

    const listed = (await (
      await fetch(`${url}/api/session/ses_cross_directory/message`)
    ).json()) as { data: Array<{ type: string; description?: string }> };
    const notice = listed.data.find((message) => message.type === 'system');
    expect(notice?.description).toBe(
      `Cannot restore: this session was recorded in ${owner}, but this tab works in ${launch}. ` +
        'Sending a message starts a new conversation here.',
    );

    // The map still points at the real conversation.
    expect(savedPairing(mapPath, 'ses_cross_directory')).toBe('agent-lives-elsewhere');
  });

  it('still loads when the two spellings are the same place (canonical, not string, compare)', async () => {
    // The map stores whatever the client sent — a trailing `/.`, a symlinked workspace, macOS's
    // `/var` vs `/private/var`. A refusal for one directory spelled two ways would be a worse
    // bug than the one the guard exists for, so the comparison is `canonicalPath` on both sides.
    const dir = tempDir('oac-load-same-place-');
    const mapPath = useTempMap();
    writeFileSync(
      mapPath,
      JSON.stringify({
        ses_same_place: {
          acpSessionId: 'agent-here',
          directory: `${dir}/.`,
          updatedAt: Date.now(),
        },
      }),
      'utf8',
    );
    const server = new BridgeServer({
      command: process.execPath,
      args: [FAKE_AGENT],
      directory: dir,
      port: 0,
      env: { FAKE_ACP_MODELS: '1', FAKE_ACP_CAPS_LOAD_SESSION: '1' },
      resumeSession: 'agent-here',
      resumeVisibleSessionId: 'ses_same_place',
      onLog: (line) => logs.push(line),
    });
    servers.push(server);
    const { host, port } = await server.listen();
    await fetch(`http://${host}:${port}/api/session`).catch(() => undefined);

    await waitForLine(/history: load answered/);
    expect(logs.some((line) => line.includes("refusing to load 'agent-here'"))).toBe(false);
    expect(logs.some((line) => line.includes("asking the agent to load 'agent-here'"))).toBe(true);

    const info = (await (
      await fetch(`http://${host}:${port}/api/session/ses_same_place`)
    ).json()) as { data: { title?: string } };
    expect(info.data.title).not.toMatch(/^\[new conversation\] /);
  });
});

describe('an unbound tab is retried, not abandoned', () => {
  // ★ "Try again later" has to be true. A failed restore clears the binding, and the map still
  // knows the conversation, so the NEXT read of that tab must attempt it again — one attempt,
  // never a create. Without this the tab stayed unbound for the life of the process, turning a
  // transient "held by another writer" into a permanently blank conversation.
  it('retries the remembered id on the next read, and loads it once the holder is gone', async () => {
    const mapPath = useTempMap();
    const holder = join(tempDir('oac-lock-'), 'held.lock');
    writeFileSync(holder, 'held');
    const dir = tempDir('oac-tab-');
    writeFileSync(
      mapPath,
      JSON.stringify({
        ses_held: {
          acpSessionId: 'agent-held',
          directory: dir,
          title: 'the conversation we want',
          agent: { command: process.execPath, args: [FAKE_AGENT] },
          createdAt: 1,
          updatedAt: 1,
        },
      }),
    );
    const server = new BridgeServer({
      command: process.execPath,
      args: [FAKE_AGENT],
      directory: dir,
      port: 0,
      env: {
        FAKE_ACP_MODELS: '1',
        FAKE_ACP_LOAD_FAILS_FILE: holder,
        FAKE_ACP_LOAD_FAILS_MESSAGE: 'Internal error',
      },
      onLog: (line) => logs.push(line),
    });
    servers.push(server);
    const { host, port } = await server.listen();
    const url = `http://${host}:${port}`;

    await fetch(`${url}/api/session/ses_held/message?limit=5`).catch(() => undefined);
    await waitForLine(/history: load of 'agent-held' failed:/);
    expect(logs.some((line) => line.includes('new agent session'))).toBe(false);
    const unbound = (await (await fetch(`${url}/api/session/ses_held`)).json()) as {
      data: { acpSessionId?: string; title?: string };
    };
    expect(unbound.data.acpSessionId).toBeUndefined();
    expect(unbound.data.title).toBe('the conversation we want');

    // The holder goes away; the user reads the tab again.
    rmSync(holder, { force: true });
    await fetch(`${url}/api/session/ses_held/message?limit=5`).catch(() => undefined);
    await waitForLine(/retrying the remembered session 'agent-held'/);
    await waitForLine(/history: load answered/);
    expect(logs.some((line) => line.includes('new agent session'))).toBe(false);
    const loaded = (await (await fetch(`${url}/api/session/ses_held`)).json()) as { data: { acpSessionId?: string } };
    expect(loaded.data.acpSessionId).toBe('agent-held');
  });
});
