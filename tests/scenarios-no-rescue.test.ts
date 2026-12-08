/**
 * Scenario assertions for this branch's session semantics: **a failed load or resume never creates
 * a session.**
 *
 * These describes used to live in `tests/scenarios.test.ts`, which main split into four domain
 * files (`scenarios-turns|sessions|models|tools.test.ts`, PR #34). That split was taken from a tree
 * without these behaviours, so the branch's own tests were moved here verbatim rather than dropped
 * with the monolith: they are the contract for the no-rescue/lazy-create design (a refused or
 * failed restore leaves the tab remembered but unbound, quotes the agent, and creates nothing until
 * the user's first prompt).
 *
 * Same harness, same real stack: the bridge spawns the fake agent over stdio and the assertions read
 * the HTTP surface the TUI reads.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';

import { BridgeServer } from '../src/server.js';
import {
  createScenarioHarness,
  FAKE_AGENT,
  messages,
  runTurn,
  until,
  waitForCondition,
} from './helpers/scenario-harness.js';

async function expectUnboundRestore(
  url: string,
  session: string,
  expectedNotice: string | RegExp,
): Promise<void> {
  const info = (await (await fetch(`${url}/api/session/${session}`)).json()) as {
    data: { id: string; title?: string; acpSessionId?: string };
  };
  expect(info.data.id).toBe(session);
  expect(info.data.acpSessionId).toBeUndefined();
  expect(info.data.title ?? '').not.toMatch(/\[new conversation\]/);
  // A `system` notice is what the TUI renders as `◈ …`; without it the tab is a silent blank.
  const listed = (await (
    await fetch(`${url}/api/session/${session}/message`)
  ).json()) as { data: Array<{ type: string; description?: string }> };
  const notice = listed.data.find((message) => message.type === 'system');
  if (typeof expectedNotice === 'string') expect(notice?.description).toBe(expectedNotice);
  else expect(notice?.description ?? '').toMatch(expectedNotice);
}

const { servers, logs, deferredRemovals, start, startLaunched, cleanup, cleanupScripts } = createScenarioHarness();

afterAll(() => {
  cleanupScripts();
});

afterEach(async () => {
  await cleanup();
});

describe('resuming on an agent that advertises neither load nor resume', () => {
  it('leaves the tab unbound with a notice, and the first prompt creates the session', async () => {
    // ACP forbids `session/resume` without `sessionCapabilities.resume` and
    // `session/load` without `loadSession`. We used to call resume regardless; a
    // strict agent answered method-not-found, the rejection escaped the session
    // startup, and the user got a session that did not exist with no explanation.
    // Then a later revision rescued the tab with a NEW session — which hid the real
    // conversation. Now: say what the agent cannot do, keep the tab, create nothing.
    const server = new BridgeServer({
      command: process.execPath,
      args: [FAKE_AGENT],
      directory: process.cwd(),
      port: 0,
      env: { FAKE_ACP_MODELS: '1', FAKE_ACP_CAPS_LOAD_SESSION: '0' },
      resumeSession: 'a-session-this-agent-never-had',
      onLog: (line) => logs.push(line),
    });
    servers.push(server);
    const { host, port } = await server.listen();
    const url = `http://${host}:${port}`;
    // Touch the session so the resume path runs.
    await fetch(`${url}/api/session`).catch(() => undefined);
    await until(
      "the refusal line in the bridge log",
      () => logs.some((line) => /cannot resume 'a-session-this-agent-never-had'/.test(line)),
      20_000,
    );

    const log = logs.join('\n');
    expect(log).toMatch(/cannot resume 'a-session-this-agent-never-had'/);
    expect(log).toMatch(/neither session\/load nor sessionCapabilities\.resume/);
    expect(log).toMatch(/no new session created/);
    // And no forbidden call went out: the fake agent answers -32601 to both, which
    // would show up as a failed request.
    expect(log).not.toMatch(/session\/resume\('a-session-this-agent-never-had'\) failed/);
    // No rescue: nothing was created behind the tab.
    expect(logs.some((line) => line.includes('new agent session'))).toBe(false);

    await expectUnboundRestore(
      url,
      'a-session-this-agent-never-had',
      'Cannot restore: this agent does not support reopening an existing session. ' +
        'Sending a message starts a new conversation here.',
    );

    // ★ The first prompt is what materialises the session, and the turn works. The title is
    // whatever it was (the directory name here); creation does not rename it.
    await runTurn(url, 'a-session-this-agent-never-had', 'hello after restore');
    const after = (await (
      await fetch(`${url}/api/session/a-session-this-agent-never-had`)
    ).json()) as { data: { id: string; acpSessionId?: string; title?: string } };
    expect(after.data.id).toBe('a-session-this-agent-never-had');
    expect(after.data.acpSessionId).toBeTruthy();
    expect(after.data.acpSessionId).not.toBe('a-session-this-agent-never-had');
    const replies = await messages(url, 'a-session-this-agent-never-had');
    expect(JSON.stringify(replies)).toContain('you said: hello after restore');
  });
});

describe('a restore whose load is refused', () => {
  it('keeps the tab unbound, quotes the agent, and creates nothing', async () => {
    // Measured with dsh: `session/load` answers "Internal error" while another process still
    // holds the session, then succeeds once it exits. A failed load must NOT trade the real
    // conversation for a fresh one: the record stays remembered but unbound, the transcript
    // says which failure class this is, and the first prompt is what creates a session.
    const server = new BridgeServer({
      command: process.execPath,
      args: [FAKE_AGENT],
      directory: process.cwd(),
      port: 0,
      env: { FAKE_ACP_MODELS: '1', FAKE_ACP_LOAD_FAILS: '1' },
      resumeSession: 'held-by-another-process',
      onLog: (line) => logs.push(line),
    });
    servers.push(server);
    const { host, port } = await server.listen();
    const url = `http://${host}:${port}`;
    await fetch(`${url}/api/session`).catch(() => undefined);
    // NO fixed sleep: the old test waited 3.2 s for a 2 s retry that no longer exists.
    await until(
      "the failed load to be logged",
      () => logs.some((line) => line.includes("history: load of 'held-by-another-process' failed:")),
      20_000,
    );

    const log = logs.join('\n');
    expect(log).toMatch(/history: load of 'held-by-another-process' failed:/);
    expect(log).toMatch(/no new session created/);
    expect(logs.some((line) => line.includes('new agent session'))).toBe(false);

    await expectUnboundRestore(
      url,
      'held-by-another-process',
      // The fixture answers `unknown session <id>` — the id was never the agent's, so the
      // notice says exactly that instead of guessing at a lock.
      "Cannot restore: this agent has no session 'held-by-another-process'. " +
        'Sending a message starts a new conversation here.',
    );
  });
});

describe('a restore whose resume is refused', () => {
  it('does not create a conversation to cover the refusal', async () => {
    // The other failure shape: the agent advertises `resume`, the call still fails (the
    // usual real cause is another process holding the session). There is no rescue: the tab
    // stays unbound and the notice explains the class of failure.
    const server = new BridgeServer({
      command: process.execPath,
      args: [FAKE_AGENT],
      directory: process.cwd(),
      port: 0,
      env: { FAKE_ACP_MODELS: '1', FAKE_ACP_RESUME_FAILS: '1' },
      resumeSession: 'held-by-another-process',
      onLog: (line) => logs.push(line),
    });
    servers.push(server);
    const { host, port } = await server.listen();
    const url = `http://${host}:${port}`;
    await fetch(`${url}/api/session`).catch(() => undefined);
    await until(
      "the refused resume to be logged",
      () => logs.some((line) => line.includes("session/resume('held-by-another-process') failed:")),
      20_000,
    );

    expect(logs.some((line) => line.includes('new agent session'))).toBe(false);
    await expectUnboundRestore(
      url,
      'held-by-another-process',
      "Cannot restore: this agent has no session 'held-by-another-process'. " +
        'Sending a message starts a new conversation here.',
    );
  });
});

describe('an agent that promises a resume and then fails it', () => {
  it('leaves the tab unbound until the first prompt creates a working session', async () => {
    const server = new BridgeServer({
      command: process.execPath,
      args: [FAKE_AGENT],
      directory: process.cwd(),
      port: 0,
      env: { FAKE_ACP_MODELS: '1', FAKE_ACP_RESUME_FAILS: '1' },
      resumeSession: 'resume-promised-but-broken',
      onLog: (line) => logs.push(line),
    });
    servers.push(server);
    const { host, port } = await server.listen();
    const url = `http://${host}:${port}`;
    await fetch(`${url}/api/session`).catch(() => undefined);
    await until(
      "the refused resume to be logged",
      () => logs.some((line) => line.includes("session/resume('resume-promised-but-broken') failed:")),
      20_000,
    );

    // The tab survives under the id the client asked for, but it is NOT a new conversation
    // wearing the old name: nothing was created and the title was not rewritten.
    expect(logs.some((line) => line.includes('new agent session'))).toBe(false);
    await expectUnboundRestore(
      url,
      'resume-promised-but-broken',
      "Cannot restore: this agent has no session 'resume-promised-but-broken'. " +
        'Sending a message starts a new conversation here.',
    );

    // ★ The first prompt creates it — that is the whole contract — and the turn works.
    await runTurn(url, 'resume-promised-but-broken', 'continue after a broken resume');
    const after = (await (
      await fetch(`${url}/api/session/resume-promised-but-broken`)
    ).json()) as { data: { id: string; acpSessionId?: string } };
    expect(after.data.id).toBe('resume-promised-but-broken');
    expect(after.data.acpSessionId).toBeTruthy();
    expect(after.data.acpSessionId).not.toBe('resume-promised-but-broken');
    const replies = await messages(url, 'resume-promised-but-broken');
    expect(JSON.stringify(replies)).toContain('you said: continue after a broken resume');
  });
});

describe('an agent that promises a load and then fails it', () => {
  it('leaves the tab unbound until the first prompt creates a working session', async () => {
    const server = new BridgeServer({
      command: process.execPath,
      args: [FAKE_AGENT],
      directory: process.cwd(),
      port: 0,
      // Advertises loadSession, then answers session/load with an error.
      env: { FAKE_ACP_MODELS: '1', FAKE_ACP_LOAD_FAILS: '1' },
      resumeSession: 'promised-but-broken',
      onLog: (line) => logs.push(line),
    });
    servers.push(server);
    const { host, port } = await server.listen();
    // `GET /api/session` is the route that calls `ensureSession()`, and that is what
    // runs the resume path in server mode. A `POST` create does not, which is why an
    // earlier version of this test saw no `[bridge]` line at all.
    const url = `http://${host}:${port}`;
    await fetch(`${url}/api/session`).catch(() => undefined);
    await until(
      "the failed load to be logged",
      () => logs.some((line) => line.includes("history: load of 'promised-but-broken' failed:")),
      20_000,
    );
    expect(logs.some((line) => line.includes('failed after retry'))).toBe(false);
    expect(logs.some((line) => line.includes('new agent session'))).toBe(false);

    await expectUnboundRestore(
      url,
      'promised-but-broken',
      "Cannot restore: this agent has no session 'promised-but-broken'. " +
        'Sending a message starts a new conversation here.',
    );

    // Before the rescue removal there was no working session at all; now there is one, and it
    // is created by the first prompt rather than by the failed load.
    await runTurn(url, 'promised-but-broken', 'first prompt after a failed load');
    const after = (await (await fetch(`${url}/api/session/promised-but-broken`)).json()) as {
      data: { id: string; acpSessionId?: string };
    };
    expect(after.data.id).toBe('promised-but-broken');
    expect(after.data.acpSessionId).toBeTruthy();
    const replies = await messages(url, 'promised-but-broken');
    expect(JSON.stringify(replies)).toContain('you said: first prompt after a failed load');
  });
});

describe('hydrating several remembered tabs at once', () => {
  it('loads every remembered tab, one at a time, and never answers an empty transcript', async () => {
    // The client hydrates every remembered tab's messages ~300ms after connect. Native
    // opencode can afford that in parallel (one process, SQLite reads); here each load is a whole
    // agent process doing session/load, and a single-writer backend refuses the second. So the
    // loads are SERIALIZED — but each tab still gets its own real transcript.
    //
    // ★ Answering a not-yet-loaded tab with `200 []` is not a cheaper version of this. The client
    // caches any 200 permanently (`session.message:<id>` = true), so an empty answer blanks that
    // tab for the life of the TUI, restart included. That was the old "lazy" contract and it was
    // a data-loss bug; this test used to assert it.
    const dir = mkdtempSync(join(tmpdir(), 'oac-lazy-tabs-'));
    const mapPath = join(dir, 'sessions.json');
    writeFileSync(
      mapPath,
      JSON.stringify({
        ses_tab_first: {
          acpSessionId: 'agent-first',
          directory: dir,
          agent: { command: process.execPath, args: [FAKE_AGENT] },
          updatedAt: Date.now(),
        },
        ses_tab_background: {
          acpSessionId: 'agent-background',
          directory: dir,
          agent: { command: process.execPath, args: [FAKE_AGENT] },
          updatedAt: Date.now(),
        },
      }),
    );
    const previous = process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
    process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = mapPath;
    try {
      const logs: string[] = [];
      const server = new BridgeServer({
        command: process.execPath,
        args: [FAKE_AGENT],
        directory: dir,
        port: 0,
        env: {
          FAKE_ACP_MODELS: '1',
          FAKE_ACP_CAPS_LOAD_SESSION: '1',
          FAKE_ACP_REPLAY_ON_LOAD: '1',
          FAKE_ACP_DELAY_SESSION_LOAD_MS: '700',
        },
        onLog: (line) => logs.push(line),
      });
      servers.push(server);
      const { host, port } = await server.listen();
      const base = `http://${host}:${port}`;

      // The client syncs each tab's METADATA first (cheap: adoption only), then the
      // transcripts. Only the bare session read adopts; a subroute of an unknown session
      // is a 404 by design.
      await fetch(`${base}/api/session/ses_tab_first`);
      await fetch(`${base}/api/session/ses_tab_background`);

      // The visible tab's read starts the one load…
      const first = fetch(`${base}/api/session/ses_tab_first/message`);
      await new Promise((resolve) => setTimeout(resolve, 150));
      // …and the background tab's read, arriving mid-load, must not start another.
      const background = (await (await fetch(`${base}/api/session/ses_tab_background/message`)).json()) as {
        data: unknown[];
      };
      const visible = (await (await first).json()) as { data: unknown[] };

      // Both tabs, and neither may be empty: the background read waited for the visible tab's
      // load to finish and then loaded its own.
      expect(visible.data.length).toBeGreaterThan(0);
      expect(background.data.length).toBeGreaterThan(0);
      expect(logs.join('\n')).not.toMatch(/answered without loading/);
    } finally {
      if (previous === undefined) delete process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
      else process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = previous;
      deferredRemovals.push(dir);
    }
  });

  it('gives the tab that lost the startup race its own transcript too', async () => {
    // The burst can invert: an off-screen tab's read arrives first and takes the load. The tab the
    // user is looking at must NOT be answered empty and left that way — it waits for the slot and
    // then loads. (`200 []` would be cached by the client forever, which is what used to make the
    // tab on screen look permanently blank.)
    const dir = mkdtempSync(join(tmpdir(), 'oac-lazy-focus-'));
    const mapPath = join(dir, 'sessions.json');
    const entry = (agent: string) => ({
      acpSessionId: agent,
      directory: dir,
      agent: { command: process.execPath, args: [FAKE_AGENT] },
      updatedAt: Date.now(),
    });
    writeFileSync(
      mapPath,
      JSON.stringify({ ses_on_screen: entry('agent-screen'), ses_off_screen: entry('agent-off') }),
    );
    const previous = process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
    process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = mapPath;
    try {
      const logs: string[] = [];
      const server = new BridgeServer({
        command: process.execPath,
        args: [FAKE_AGENT],
        directory: dir,
        port: 0,
        env: {
          FAKE_ACP_MODELS: '1',
          FAKE_ACP_CAPS_LOAD_SESSION: '1',
          FAKE_ACP_REPLAY_ON_LOAD: '1',
          FAKE_ACP_DELAY_SESSION_LOAD_MS: '700',
        },
        onLog: (line) => logs.push(line),
      });
      servers.push(server);
      const { host, port } = await server.listen();
      const base = `http://${host}:${port}`;
      // Adopt both (cheap metadata reads), then let the OFF-SCREEN tab win the load.
      await fetch(`${base}/api/session/ses_on_screen`);
      await fetch(`${base}/api/session/ses_off_screen`);
      const off = fetch(`${base}/api/session/ses_off_screen/message`);
      await new Promise((resolve) => setTimeout(resolve, 150));
      const onScreen = (await (await fetch(`${base}/api/session/ses_on_screen/message`)).json()) as {
        data: unknown[];
      };
      await (await off).json();
      // The race went the wrong way, and it must not matter: this read queued behind the
      // off-screen load and came back with a real transcript.
      expect(onScreen.data.length).toBeGreaterThan(0);
      expect(logs.join('\n')).not.toMatch(/answered without loading/);

      // Reading it again (what the client does when it mounts the tab) stays consistent.
      await fetch(`${base}/api/session/ses_on_screen`);
      const after = await (async () => {
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline) {
          const listed = (await (await fetch(`${base}/api/session/ses_on_screen/message`)).json()) as {
            data: unknown[];
          };
          if (listed.data.length > 0) return listed;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        return { data: [] as unknown[] };
      })();
      expect(after.data.length).toBeGreaterThan(0);
      // No focus-chasing log: the tab was loaded by its own read, not rescued afterwards.
      expect(logs.join('\n')).not.toMatch(/is the tab on screen/);
    } finally {
      if (previous === undefined) delete process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
      else process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = previous;
      deferredRemovals.push(dir);
    }
  });
});

describe('restored from main while resolving the Windows merge', () => {
  it('announces the model catalog after a resume, not just the current model', async () => {
    const server = new BridgeServer({
      command: process.execPath,
      args: [FAKE_AGENT],
      directory: process.cwd(),
      port: 0,
      env: { FAKE_ACP_MODELS: '1', FAKE_ACP_CAPS_RESUME: '1' },
      resumeSession: 'resume-me',
      onLog: (line) => logs.push(line),
    });
    servers.push(server);
    const { host, port } = await server.listen();
    const url = `http://${host}:${port}`;

    // Subscribed BEFORE anything else, exactly as a client is: the startup fetch of the catalog
    // is what leaves it with the placeholder.
    const frames: string[] = [];
    const request = (await import('node:http')).request(`${url}/api/event`, (response) => {
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => frames.push(chunk));
    });
    request.end();
    await new Promise((resolve) => setTimeout(resolve, 250));

    await fetch(`${url}/api/session`).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 800));

    const seen = frames.join('');
    expect(seen).toContain('"type":"model.updated"');
    // And the catalog it points at is real once the client looks again.
    const models = (await (await fetch(`${url}/api/model`)).json()) as {
      data: Array<{ providerID?: string }>;
    };
    expect(models.data.some((model) => model.providerID !== 'acp')).toBe(true);
  })

  it('does not adopt a titled agent session the map has never paired', async () => {
    // The list is still REQUESTED — a resumed session needs it to find its agent id — but
    // nothing is adopted. See the `--continue` block above for why.
    const url = await start('rich-turn', {
      FAKE_ACP_CAPS_LIST_SESSIONS: '1',
      FAKE_ACP_CAPS_LOAD_SESSION: '1',
    });
    await new Promise((resolve) => setTimeout(resolve, 400));
    const listed = (await (await fetch(`${url}/api/session`)).json()) as {
      data: Array<{ id: string; title?: string; acpSessionId?: string }>;
    };
    // The title is the fixture's own: `session/list` offered it with that name, and the
    // bridge used to adopt it under a `ses_acp_…` alias.
    expect(listed.data.find((session) => session.title === 'Imported old conversation')).toBeUndefined();
  })

  it('leaves a session the map has never paired out of the list the TUI reads', async () => {
    // ★ This used to assert the opposite, and that was the bug.
    //
    // `GET /api/session` — which the TUI issues at startup — ran session discovery and gave
    // every titled session an alias, so `-c` would find the agent's conversations. With an
    // agent that keeps private ones, it adopted those too: measured against
    // a third-party dsh ACP profile, 21 of 22 listed sessions were the agent's own, titled
    // "You are a careful implementer.". They became tabs, `-c` restored them, and cleaning
    // the map did not hold — the next launch wrote them back.
    //
    // `-c` now works off the map alone: the id it needs was recorded when that conversation
    // was actually used.
    const url = await start('rich-turn', {
      FAKE_ACP_CAPS_LIST_SESSIONS: '1',
      FAKE_ACP_CAPS_LOAD_SESSION: '1',
      FAKE_ACP_REPLAY_ON_LOAD: '1',
    });
    // ★ No sleep and no race: the assertion is that discovery never ADOPTS, so the only thing worth
    // waiting for is the discovery having run at all. Give it a window and then assert on the list
    // it produced — a fixed delay would have made this pass by asking before the bridge was ready,
    // which is the same class of mistake in the other direction.
    const listed = await waitForCondition(async () => {
      const body = (await (await fetch(`${url}/api/session`)).json()) as {
        data: Array<{ id: string; title?: string }>;
      };
      return body;
    }, 5_000);
    expect(listed?.data.some((row) => row.id === 'ses_acp_listedagentsession1')).toBe(false);
    expect(listed?.data.some((row) => row.title === 'Imported old conversation')).toBe(false);
  })

  it('does not leak an earlier map entry into a restored OPENCODE_ACP_CLIENT_SESSION_MAP when eager session/new flushes late', async () => {
    const dirA = mkdtempSync(join(tmpdir(), 'oac-map-leak-a-'));
    const dirB = mkdtempSync(join(tmpdir(), 'oac-map-leak-b-'));
    const mapA = join(dirA, 'sessions.json');
    const mapB = join(dirB, 'sessions.json');
    writeFileSync(
      mapA,
      JSON.stringify({
        ses_old_listed: {
          acpSessionId: 'listed-agent-session-1',
          directory: process.cwd(),
          title: 'Imported old conversation',
          createdAt: Date.parse('2026-01-09T08:00:00Z'),
          updatedAt: Date.parse('2026-01-10T08:00:00Z'),
        },
      }),
      'utf8',
    );
    const previous = process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
    process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = mapA;
    try {
      const url1 = await start('rich-turn', {
        FAKE_ACP_CAPS_LIST_SESSIONS: '1',
        FAKE_ACP_CAPS_LOAD_SESSION: '1',
        FAKE_ACP_DELAY_SESSION_NEW_MS: '300',
      });
      await fetch(`${url1}/api/session`);

      // Simulate `finally` restoring OPENCODE_ACP_CLIENT_SESSION_MAP while the first bridge's
      // fire-and-forget `ensureAgent` (session/new) is still in flight and about to flush.
      process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = mapB;
      await servers[servers.length - 1]!.waitForCatalog(5_000);

      const url2 = await start('rich-turn', {
        FAKE_ACP_CAPS_LIST_SESSIONS: '1',
        FAKE_ACP_CAPS_LOAD_SESSION: '1',
      });
      const listed = (await (await fetch(`${url2}/api/session`)).json()) as {
        data: Array<{ id: string; title?: string }>;
      };
      expect(listed.data.find((session) => session.title === 'Imported old conversation')).toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
      else process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = previous;
      deferredRemovals.push(dirA, dirB);
    }
  });

  it('switches the effort option even when the model is unchanged', async () => {
    const server = new BridgeServer({
      command: process.execPath,
      args: [FAKE_AGENT],
      directory: process.cwd(),
      port: 0,
      env: { FAKE_ACP_MODELS: '1', FAKE_ACP_EFFORT: '1' },
      onLog: (line) => logs.push(line),
    });
    servers.push(server);
    const { host, port } = await server.listen();
    const url = `http://${host}:${port}`;
    const created = (await (
      await fetch(`${url}/api/session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ location: { directory: process.cwd() } }),
      })
    ).json()) as { data: { id: string } };
    const session = created.data.id;
    await fetch(`${url}/api/session/${session}/message`).catch(() => undefined);

    const response = await fetch(`${url}/api/session/${session}/model`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: { providerID: 'fake', id: 'model-1', variant: 'max' } }),
    });
    expect(response.status).toBe(204);
    const all = logs.join('\n');
    // The agent itself confirmed it — not just "we sent something".
    expect(all).toMatch(/\[fake\] set effort=max/);
    expect(all).toMatch(/\[bridge\] effort -> max/);

    // A repeat of the same pick is a no-op at the agent.
    logs.length = 0;
    await fetch(`${url}/api/session/${session}/model`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: { providerID: 'fake', id: 'model-1', variant: 'max' } }),
    });
    expect(logs.join('\n')).not.toMatch(/\[fake\] set effort=/);
  })

  it('does not schedule a default effort when a mid-turn re-post omits the variant', async () => {
    // ★ Measured on a dsh session: the transcript read `Switched variant to high`, then
    // `… to default`, then `… to high` around the first prompt. The client re-posts agent + model
    // before EVERY prompt, and while a turn runs the bridge takes a short path that REMEMBERS the
    // requested variant for later. That path coerced an omitted variant to the literal `'default'`
    // — an effort reset the user never asked for, applied as soon as the turn ended.
    //
    // The agent hangs on purpose so the turn is genuinely running when the re-post arrives; that
    // is the only state in which this branch is reachable.
    const server = new BridgeServer({
      command: process.execPath,
      args: [FAKE_AGENT],
      directory: process.cwd(),
      port: 0,
      env: { FAKE_ACP_MODELS: '1', FAKE_ACP_EFFORT: '1', FAKE_ACP_HANG: '1' },
      onLog: (line) => logs.push(line),
    });
    servers.push(server);
    const { host, port } = await server.listen();
    const url = `http://${host}:${port}`;
    const created = (await (
      await fetch(`${url}/api/session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ location: { directory: process.cwd() } }),
      })
    ).json()) as { data: { id: string } };
    const session = created.data.id;
    await fetch(`${url}/api/session/${session}/message`).catch(() => undefined);

    // Put the session on `high` first, so a reset to `default` is observable.
    await fetch(`${url}/api/session/${session}/model`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: { providerID: 'fake', id: 'model-1', variant: 'high' } }),
    });
    expect(logs.join('\n')).toMatch(/\[fake\] set effort=high/);

    // A prompt that never finishes, so the next model post lands mid-turn.
    void fetch(`${url}/api/session/${session}/prompt`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ parts: [{ type: 'text', text: 'hang' }] }),
    }).catch(() => undefined);
    await new Promise((done) => setTimeout(done, 600));

    logs.length = 0;
    // The shape the client actually sends: the same model, no `variant` field at all.
    const response = await fetch(`${url}/api/session/${session}/model`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: { providerID: 'fake', id: 'model-1' } }),
    });
    expect([204, 200]).toContain(response.status);
    // Resume the hung turn so the session can be torn down cleanly.
    await fetch(`${url}/api/session/${session}/interrupt`, { method: 'POST' }).catch(() => undefined);
    await new Promise((done) => setTimeout(done, 400));

    // ★ The assertion: an omitted variant is "no opinion", not "back to default". Nothing may be
    // recorded for later application, and nothing may reach the agent.
    expect(logs.join('\n')).not.toMatch(/set effort=default|-> default/);
  })
});
