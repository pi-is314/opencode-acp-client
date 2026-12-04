import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { get as httpGet, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { SessionMap } from '../src/session-map.js';
import { listSessions } from '../src/sessions-command.js';

import { BridgeServer } from '../src/server.js';

const FAKE_AGENT = fileURLToPath(new URL('./fake-acp-agent.mjs', import.meta.url));
const servers: BridgeServer[] = [];
const tempDirs: string[] = [];
const originalMapEnv = process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];

interface StreamEvent {
  id: string;
  type: string;
  data: unknown;
}

function subscribe(url: string): {
  events: StreamEvent[];
  ready: Promise<void>;
  until: (predicate: (events: StreamEvent[]) => boolean, timeoutMs?: number) => Promise<StreamEvent[]>;
  close: () => void;
} {
  const events: StreamEvent[] = [];
  const waiters: Array<() => void> = [];
  let buffer = '';
  let response: IncomingMessage | undefined;
  let markReady: () => void = () => {};
  const ready = new Promise<void>((resolve) => {
    markReady = resolve;
  });

  const request = httpGet(`${url}/api/event`, {}, (incoming) => {
    response = incoming;
    markReady();
    incoming.setEncoding('utf8');
    incoming.on('data', (chunk: string) => {
      buffer += chunk;
      let index = buffer.indexOf('\n\n');
      while (index >= 0) {
        const frame = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        const line = frame.split('\n').find((l) => l.startsWith('data: '));
        if (line) {
          try {
            events.push(JSON.parse(line.slice(6)) as StreamEvent);
          } catch {
            /* split frame */
          }
        }
        for (const wake of waiters.splice(0)) wake();
        index = buffer.indexOf('\n\n');
      }
    });
  });
  request.on('error', () => {});

  return {
    events,
    ready,
    async until(predicate, timeoutMs = 10_000) {
      const deadline = Date.now() + timeoutMs;
      while (!predicate(events) && Date.now() < deadline) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 25);
          waiters.push(() => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
      return events;
    },
    close() {
      response?.destroy();
      request.destroy();
    },
  };
}

async function createSession(url: string): Promise<string> {
  const response = await fetch(`${url}/api/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  expect(response.status).toBe(200);
  return ((await response.json()) as { data: { id: string } }).data.id;
}

async function promptAndWaitReply(url: string, sessionId: string, text: string): Promise<string> {
  const before = (await (await fetch(`${url}/api/session/${sessionId}/message`)).json()) as {
    data: Array<{ type?: string }>;
  };
  const prevAssistants = before.data.filter((m) => m.type === 'assistant').length;
  const resp = await fetch(`${url}/api/session/${sessionId}/prompt`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text }),
  });
  expect(resp.status).toBe(200);

  for (let i = 0; i < 100; i += 1) {
    const body = (await (await fetch(`${url}/api/session/${sessionId}/message`)).json()) as {
      data: Array<{ type?: string; content?: Array<{ type?: string; text?: string }> }>;
    };
    const assistants = body.data.filter((m) => m.type === 'assistant');
    if (assistants.length > prevAssistants) {
      const latest = assistants[0];
      const textPart = latest?.content?.find((c) => c.type === 'text')?.text;
      if (textPart) return textPart;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('timed out waiting for assistant reply');
}

function isolatedMapEnv(extra: Record<string, string> = {}, existingMapPath?: string): {
  env: Record<string, string>;
  mapPath: string;
} {
  let mapPath = existingMapPath;
  if (!mapPath) {
    const dir = mkdtempSync(join(tmpdir(), 'oac-modes-'));
    tempDirs.push(dir);
    mapPath = join(dir, 'sessions.json');
  }
  process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = mapPath;
  return {
    mapPath,
    env: {
      OPENCODE_ACP_CLIENT_SESSION_MAP: mapPath,
      ...extra,
    },
  };
}

async function start(
  env: Record<string, string> = {},
  options: {
    resumeSession?: string;
    resumeVisibleSessionId?: string;
    mapPath?: string;
    warmCatalog?: boolean;
  } = {},
): Promise<{ url: string; server: BridgeServer; mapPath: string }> {
  const { env: mergedEnv, mapPath } = isolatedMapEnv(env, options.mapPath);
  const server = new BridgeServer({
    command: process.execPath,
    args: [FAKE_AGENT],
    directory: process.cwd(),
    port: 0,
    env: mergedEnv,
    ...(options.resumeSession ? { resumeSession: options.resumeSession } : {}),
    ...(options.resumeVisibleSessionId ? { resumeVisibleSessionId: options.resumeVisibleSessionId } : {}),
    onLog: () => {},
  });
  servers.push(server);
  const { host, port } = await server.listen();
  if (options.warmCatalog !== false) await server.waitForCatalog();
  return { url: `http://${host}:${port}`, server, mapPath };
}

afterEach(async () => {
  while (servers.length) await servers.pop()?.close();
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  if (originalMapEnv !== undefined) process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = originalMapEnv;
  else delete process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
});

describe('ACP category: mode projection onto /api/agent', () => {
  it('keeps the single primary agent fallback when the agent exposes no mode config option', async () => {
    const { url } = await start({ FAKE_ACP_MODELS: '1' });
    const response = await fetch(`${url}/api/agent`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      data: Array<{ id: string; mode: string; hidden: boolean; color?: string }>;
    };
    expect(body.data).toHaveLength(1);
    expect(body.data[0]?.mode).toBe('primary');
    expect(body.data[0]?.hidden).toBe(false);
    expect(body.data[0]?.color).toBeUndefined();
  });

  it('projects ACP mode options onto GET /api/agent and GET /api/agent/:agentID', async () => {
    const { url } = await start({ FAKE_ACP_MODELS: '1', FAKE_ACP_MODES: '1' });

    const listResp = await fetch(`${url}/api/agent`);
    expect(listResp.status).toBe(200);
    const listBody = (await listResp.json()) as {
      data: Array<{
        id: string;
        name: string;
        description?: string;
        mode: string;
        hidden: boolean;
        color?: string;
        request: unknown;
        permissions: unknown[];
      }>;
    };
    expect(listBody.data.map((entry) => entry.id)).toEqual(['default', 'accept-edits', 'auto', 'plan']);
    for (const entry of listBody.data) {
      expect(entry.color).toBeUndefined();
    }
    const auto = listBody.data.find((entry) => entry.id === 'auto');
    expect(auto).toMatchObject({
      id: 'auto',
      name: 'Auto',
      description: 'Approve edits and safe commands; ask before irreversible actions.',
      mode: 'primary',
      hidden: false,
      request: { settings: {}, headers: {}, body: {} },
      permissions: [],
    });

    const singleResp = await fetch(`${url}/api/agent/auto`);
    expect(singleResp.status).toBe(200);
    const singleBody = (await singleResp.json()) as { data: { id: string; name: string } };
    expect(singleBody.data).toMatchObject({ id: 'auto', name: 'Auto' });

    const missingResp = await fetch(`${url}/api/agent/unknown`);
    expect(missingResp.status).toBe(404);
  });
});

describe('POST /api/session/:id/agent mode switching', () => {
  it('switches the ACP mode, emits session.agent.selected, and avoids duplicate no-op events', async () => {
    const { url } = await start({
      FAKE_ACP_MODELS: '1',
      FAKE_ACP_MODES: '1',
      FAKE_ACP_MODE_IN_REPLY: '1',
    });
    const sessionId = await createSession(url);
    const stream = subscribe(url);
    await stream.ready;

    try {
      const switchResp = await fetch(`${url}/api/session/${sessionId}/agent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ agent: 'auto' }),
      });
      expect(switchResp.status).toBe(204);

      await stream.until((evts) => evts.some((e) => e.type === 'session.agent.selected'));
      const selectedEvents = stream.events.filter((e) => e.type === 'session.agent.selected');
      expect(selectedEvents).toHaveLength(1);
      expect(selectedEvents[0]?.data).toEqual({
        sessionID: sessionId,
        agent: 'auto',
        previous: 'default',
      });
      // Must NOT emit agent.updated on live switch (keeps Tab list order stable).
      expect(stream.events.some((e) => e.type === 'agent.updated')).toBe(false);

      const sessionResp = await fetch(`${url}/api/session/${sessionId}`);
      expect(sessionResp.status).toBe(200);
      const sessionBody = (await sessionResp.json()) as { data: { agent?: string } };
      expect(sessionBody.data.agent).toBe('auto');

      const reply = await promptAndWaitReply(url, sessionId, 'check mode');
      expect(reply).toContain('[mode=auto]');

      // Re-posting the already active mode must be a silent 204 no-op.
      const noopResp = await fetch(`${url}/api/session/${sessionId}/agent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ agent: 'auto' }),
      });
      expect(noopResp.status).toBe(204);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(stream.events.filter((e) => e.type === 'session.agent.selected')).toHaveLength(1);
    } finally {
      stream.close();
    }
  });

  it('returns 400 when switching to an unknown mode or when the agent refuses', async () => {
    const { url } = await start({
      FAKE_ACP_MODELS: '1',
      FAKE_ACP_MODES: '1',
    });
    const sessionId = await createSession(url);

    const badResp = await fetch(`${url}/api/session/${sessionId}/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agent: 'nonexistent-mode' }),
    });
    expect(badResp.status).toBe(400);
    const badBody = (await badResp.json()) as { _tag?: string; message?: string };
    expect(badBody._tag).toBe('InvalidRequestError');

    const refused = await start({
      FAKE_ACP_MODELS: '1',
      FAKE_ACP_MODES: '1',
      FAKE_ACP_SET_CONFIG_FAILS: '1',
    });
    const refusedSession = await createSession(refused.url);
    const refuseResp = await fetch(`${refused.url}/api/session/${refusedSession}/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agent: 'auto' }),
    });
    expect(refuseResp.status).toBe(400);
    const refuseBody = (await refuseResp.json()) as { _tag?: string; message?: string };
    expect(refuseBody._tag).toBe('InvalidRequestError');
    expect(refuseBody.message).toContain('refused');
  });

  it('keeps answering 204 when the agent exposes no mode config option', async () => {
    const { url } = await start({ FAKE_ACP_MODELS: '1' });
    const sessionId = await createSession(url);
    const resp = await fetch(`${url}/api/session/${sessionId}/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agent: 'fake-acp' }),
    });
    expect(resp.status).toBe(204);
  });
});

describe('an agent that advertises modes BOTH ways (qwen 0.26.7)', () => {
  // ★ Measured on qwen 0.26.7: `session/new` answers
  //     modes: { currentModeId: "auto", availableModes: [plan, default, auto-edit, auto, yolo] }
  //   AND a config option `{ category: "mode", id: "mode" }`.
  // The bridge used to discard `modes` the moment it saw that config option, so a switch went out
  // as `session/set_config_option { configId: "mode" }` — which qwen NEVER answers. The request
  // hung, `session/prompt` was never sent, and the turn produced no messages at all: on screen the
  // user picked a mode and the session froze.
  const both = { FAKE_ACP_MODELS: '1', FAKE_ACP_LEGACY_MODES: 'both' } as const;

  it('lists the modes once, not twice', async () => {
    const { url } = await start({ ...both });
    const listResp = await fetch(`${url}/api/agent`);
    expect(listResp.status).toBe(200);
    const body = (await listResp.json()) as { data: Array<{ id: string }> };
    // One entry per mode: the config option and `modes` describe the same five agents, and a
    // picker with each of them twice is its own bug.
    expect(body.data.map((entry) => entry.id)).toEqual([
      'default',
      'accept-edits',
      'auto',
      'plan',
    ]);
  });

  it('switches through session/set_mode, so a config option the agent never answers cannot hang it', async () => {
    // The fixture is told to swallow `set_config_option` for `mode`, exactly as qwen does. If the
    // bridge still prefers the config option, this call never returns and the test times out —
    // which is the failure the user reported, reproduced deterministically.
    const { url } = await start({
      ...both,
      FAKE_ACP_MODE_CONFIG_UNANSWERED: '1',
      FAKE_ACP_MODE_IN_REPLY: '1',
    });
    const sessionId = await createSession(url);

    const switchResp = await fetch(`${url}/api/session/${sessionId}/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agent: 'plan' }),
    });
    expect(switchResp.status).toBe(204);

    // The switch really reached the agent: the next turn reports the mode it is in.
    const reply = await promptAndWaitReply(url, sessionId, 'did the mode take?');
    expect(reply).toContain('[mode=plan]');
  });
});

describe('agent-driven config_option_update for mode', () => {
  it('updates session.agent and emits session.agent.selected without writing sticky mode', async () => {
    const { url, mapPath } = await start({
      FAKE_ACP_MODELS: '1',
      FAKE_ACP_MODES: '1',
      FAKE_ACP_MODE_UPDATE: 'plan',
      FAKE_ACP_MODE_IN_REPLY: '1',
    });
    const sessionId = await createSession(url);
    const stream = subscribe(url);
    await stream.ready;

    try {
      const switchResp = await fetch(`${url}/api/session/${sessionId}/agent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ agent: 'auto' }),
      });
      expect(switchResp.status).toBe(204);

      const reply = await promptAndWaitReply(url, sessionId, 'trigger agent mode update');
      expect(reply).toContain('[mode=plan]');

      await stream.until(
        (evts) =>
          evts.filter((e) => e.type === 'session.agent.selected').length >= 2,
      );
      const selected = stream.events.filter((e) => e.type === 'session.agent.selected');
      expect(selected[1]?.data).toEqual({
        sessionID: sessionId,
        agent: 'plan',
        previous: 'auto',
      });

      const sessionBody = (await (await fetch(`${url}/api/session/${sessionId}`)).json()) as {
        data: { agent?: string };
      };
      expect(sessionBody.data.agent).toBe('plan');

      if (existsSync(mapPath)) {
        const disk = JSON.parse(readFileSync(mapPath, 'utf8')) as Record<
          string,
          { mode?: string } | undefined
        >;
        expect(disk[sessionId]?.mode).not.toBe('plan');
      }
    } finally {
      stream.close();
    }
  });
});

describe('sticky mode across restarts, resume, and /cd', () => {
  it('keeps canonical /api/agent order and default mode for fresh sessions after restart, while restoring sticky mode on resumed/adopted sessions', async () => {
    const first = await start({
      FAKE_ACP_MODELS: '1',
      FAKE_ACP_MODES: '1',
      FAKE_ACP_CAPS_LOAD_SESSION: '1',
      FAKE_ACP_MODE_IN_REPLY: '1',
    });
    const sessionId = await createSession(first.url);
    const switchResp = await fetch(`${first.url}/api/session/${sessionId}/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agent: 'auto' }),
    });
    expect(switchResp.status).toBe(204);
    await first.server.close();

    // Fresh BridgeServer + fresh fake agent (starts in 'default'), sharing only the session map.
    const second = await start(
      {
        FAKE_ACP_MODELS: '1',
        FAKE_ACP_MODES: '1',
        FAKE_ACP_CAPS_LOAD_SESSION: '1',
        FAKE_ACP_MODE_IN_REPLY: '1',
      },
      { mapPath: first.mapPath },
    );

    const agentsResp = await fetch(`${second.url}/api/agent`);
    expect(agentsResp.status).toBe(200);
    const agentsBody = (await agentsResp.json()) as { data: Array<{ id: string; color?: string }> };
    expect(agentsBody.data.map((entry) => entry.id)).toEqual(['default', 'accept-edits', 'auto', 'plan']);
    for (const entry of agentsBody.data) {
      expect(entry.color).toBeUndefined();
    }

    // Fresh Home-screen session starts in canonical default mode.
    const freshSession = await createSession(second.url);
    const freshResp = await fetch(`${second.url}/api/session/${freshSession}`);
    const freshBody = (await freshResp.json()) as { data: { agent?: string } };
    expect(freshBody.data.agent).toBe('default');
    const freshReply = await promptAndWaitReply(second.url, freshSession, 'fresh home session');
    expect(freshReply).toContain('[mode=default]');

    // Adopting the saved session immediately hydrates its sticky mode and restores it on prompt.
    const adoptedResp = await fetch(`${second.url}/api/session/${sessionId}`);
    expect(adoptedResp.status).toBe(200);
    const adoptedBody = (await adoptedResp.json()) as { data: { agent?: string } };
    expect(adoptedBody.data.agent).toBe('auto');

    const reply = await promptAndWaitReply(second.url, sessionId, 'after restart');
    expect(reply).toContain('[mode=auto]');
  });

  it('restores sticky mode when resuming via session/load or session/resume', async () => {
    for (const capEnv of [
      { FAKE_ACP_CAPS_LOAD_SESSION: '1' },
      { FAKE_ACP_CAPS_RESUME: '1' },
    ]) {
      const first = await start({
        FAKE_ACP_MODELS: '1',
        FAKE_ACP_MODES: '1',
        FAKE_ACP_MODE_IN_REPLY: '1',
        ...capEnv,
      });
      const sessionId = await createSession(first.url);
      expect(
        (
          await fetch(`${first.url}/api/session/${sessionId}/agent`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ agent: 'auto' }),
          })
        ).status,
      ).toBe(204);
      const firstSession = (await (await fetch(`${first.url}/api/session/${sessionId}`)).json()) as {
        data: { acpSessionId?: string };
      };
      await first.server.close();

      const second = await start(
        {
          FAKE_ACP_MODELS: '1',
          FAKE_ACP_MODES: '1',
          FAKE_ACP_MODE_IN_REPLY: '1',
          ...capEnv,
        },
        {
          mapPath: first.mapPath,
          resumeSession: firstSession.data.acpSessionId,
          resumeVisibleSessionId: sessionId,
        },
      );

      const resumedReply = await promptAndWaitReply(second.url, sessionId, 'after resume');
      expect(resumedReply).toContain('[mode=auto]');
      await second.server.close();
    }
  });

  it('preserves active mode after /cd (POST /api/session/:id/move)', async () => {
    const { url } = await start({
      FAKE_ACP_MODELS: '1',
      FAKE_ACP_MODES: '1',
      FAKE_ACP_CAPS_LOAD_SESSION: '1',
      FAKE_ACP_MODE_IN_REPLY: '1',
      FAKE_ACP_CWD_IN_REPLY: '1',
    });
    const sessionId = await createSession(url);
    expect(
      (
        await fetch(`${url}/api/session/${sessionId}/agent`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ agent: 'auto' }),
        })
      ).status,
    ).toBe(204);

    const movedDir = mkdtempSync(join(tmpdir(), 'oac-modes-cd-'));
    tempDirs.push(movedDir);
    const moveResp = await fetch(`${url}/api/session/${sessionId}/move`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ directory: movedDir }),
    });
    expect(moveResp.status).toBe(204);

    const reply = await promptAndWaitReply(url, sessionId, 'after cd');
    expect(reply).toContain('[mode=auto]');
    expect(reply).toContain(`(cwd: ${movedDir})`);
  });

  it('applies and persists agent selected in POST /api/session (home-screen Shift+Tab flow)', async () => {
    const first = await start({
      FAKE_ACP_MODELS: '1',
      FAKE_ACP_MODES: '1',
      FAKE_ACP_MODE_IN_REPLY: '1',
    });

    // Opencode TUI on the home screen sets agent in POST /api/session instead of /session/:id/agent.
    const createResp = await fetch(`${first.url}/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agent: 'auto' }),
    });
    expect(createResp.status).toBe(200);
    const created = (await createResp.json()) as { data: { id: string; agent?: string } };
    expect(created.data.agent).toBe('auto');

    const reply = await promptAndWaitReply(first.url, created.data.id, 'from home screen');
    expect(reply).toContain('[mode=auto]');
    await first.server.close();

    // Restart over the same session map: Home-screen catalog stays canonical, while the
    // saved session preserves its sticky 'auto' mode when restored/adopted.
    const second = await start(
      {
        FAKE_ACP_MODELS: '1',
        FAKE_ACP_MODES: '1',
        FAKE_ACP_CAPS_LOAD_SESSION: '1',
        FAKE_ACP_MODE_IN_REPLY: '1',
      },
      { mapPath: first.mapPath },
    );
    const agentsBody = (await (await fetch(`${second.url}/api/agent`)).json()) as {
      data: Array<{ id: string }>;
    };
    expect(agentsBody.data.map((entry) => entry.id)).toEqual(['default', 'accept-edits', 'auto', 'plan']);

    const restoredSession = (await (await fetch(`${second.url}/api/session/${created.data.id}`)).json()) as {
      data: { agent?: string };
    };
    expect(restoredSession.data.agent).toBe('auto');
    const restoredReply = await promptAndWaitReply(second.url, created.data.id, 'resumed home session');
    expect(restoredReply).toContain('[mode=auto]');
  });
});

describe('ACP v1 SessionModeState (modes + session/set_mode + current_mode_update)', () => {
  it('projects legacy SessionModeState onto /api/agent without hardcoded colors', async () => {
    const { url } = await start({ FAKE_ACP_MODELS: '1', FAKE_ACP_LEGACY_MODES: '1' });
    const listResp = await fetch(`${url}/api/agent`);
    expect(listResp.status).toBe(200);
    const listBody = (await listResp.json()) as {
      data: Array<{ id: string; name: string; description?: string; color?: string }>;
    };
    expect(listBody.data.map((entry) => entry.id)).toEqual(['code', 'architect', 'ask']);
    for (const entry of listBody.data) {
      expect(entry.color).toBeUndefined();
    }
    expect(listBody.data[1]).toMatchObject({
      id: 'architect',
      name: 'Architect',
      description: 'Design and plan changes.',
    });
  });

  it('switches legacy modes via session/set_mode, handles agent rejections, and emits session.agent.selected', async () => {
    const { url } = await start({
      FAKE_ACP_MODELS: '1',
      FAKE_ACP_LEGACY_MODES: '1',
      FAKE_ACP_MODE_IN_REPLY: '1',
    });
    const sessionId = await createSession(url);
    const stream = subscribe(url);
    await stream.ready;

    try {
      const switchResp = await fetch(`${url}/api/session/${sessionId}/agent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ agent: 'architect' }),
      });
      expect(switchResp.status).toBe(204);

      await stream.until((evts) => evts.some((e) => e.type === 'session.agent.selected'));
      const selected = stream.events.filter((e) => e.type === 'session.agent.selected');
      expect(selected).toHaveLength(1);
      expect(selected[0]?.data).toEqual({
        sessionID: sessionId,
        agent: 'architect',
        previous: 'code',
      });

      const reply = await promptAndWaitReply(url, sessionId, 'legacy switch');
      expect(reply).toContain('[mode=architect]');

      const badResp = await fetch(`${url}/api/session/${sessionId}/agent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ agent: 'invalid-legacy-mode' }),
      });
      expect(badResp.status).toBe(400);
    } finally {
      stream.close();
    }

    const refused = await start({
      FAKE_ACP_MODELS: '1',
      FAKE_ACP_LEGACY_MODES: '1',
      FAKE_ACP_SET_CONFIG_FAILS: '1',
    });
    const refusedSession = await createSession(refused.url);
    const refuseResp = await fetch(`${refused.url}/api/session/${refusedSession}/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agent: 'architect' }),
    });
    expect(refuseResp.status).toBe(400);
  });

  it('reflects agent-pushed current_mode_update without overwriting saved sticky mode', async () => {
    const { url, mapPath } = await start({
      FAKE_ACP_MODELS: '1',
      FAKE_ACP_LEGACY_MODES: '1',
      FAKE_ACP_CURRENT_MODE_UPDATE: 'ask',
      FAKE_ACP_MODE_IN_REPLY: '1',
    });
    const sessionId = await createSession(url);
    const stream = subscribe(url);
    await stream.ready;

    try {
      expect(
        (
          await fetch(`${url}/api/session/${sessionId}/agent`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ agent: 'architect' }),
          })
        ).status,
      ).toBe(204);

      const reply = await promptAndWaitReply(url, sessionId, 'trigger current_mode_update');
      expect(reply).toContain('[mode=ask]');

      await stream.until((evts) => evts.filter((e) => e.type === 'session.agent.selected').length >= 2);
      const selected = stream.events.filter((e) => e.type === 'session.agent.selected');
      expect(selected[1]?.data).toEqual({
        sessionID: sessionId,
        agent: 'ask',
        previous: 'architect',
      });

      const sessionBody = (await (await fetch(`${url}/api/session/${sessionId}`)).json()) as {
        data: { agent?: string };
      };
      expect(sessionBody.data.agent).toBe('ask');

      const disk = JSON.parse(readFileSync(mapPath, 'utf8')) as Record<string, { mode?: string } | undefined>;
      expect(disk[sessionId]?.mode).toBe('architect');
    } finally {
      stream.close();
    }
  });

  it('restores sticky legacy mode across session/load and session/resume', async () => {
    for (const capEnv of [
      { FAKE_ACP_CAPS_LOAD_SESSION: '1' },
      { FAKE_ACP_CAPS_RESUME: '1' },
    ]) {
      const first = await start({
        FAKE_ACP_MODELS: '1',
        FAKE_ACP_LEGACY_MODES: '1',
        FAKE_ACP_MODE_IN_REPLY: '1',
        ...capEnv,
      });
      const sessionId = await createSession(first.url);
      expect(
        (
          await fetch(`${first.url}/api/session/${sessionId}/agent`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ agent: 'architect' }),
          })
        ).status,
      ).toBe(204);
      const firstSession = (await (await fetch(`${first.url}/api/session/${sessionId}`)).json()) as {
        data: { acpSessionId?: string };
      };
      await first.server.close();

      const second = await start(
        {
          FAKE_ACP_MODELS: '1',
          FAKE_ACP_LEGACY_MODES: '1',
          FAKE_ACP_MODE_IN_REPLY: '1',
          ...capEnv,
        },
        {
          mapPath: first.mapPath,
          resumeSession: firstSession.data.acpSessionId,
          resumeVisibleSessionId: sessionId,
        },
      );

      const resumedReply = await promptAndWaitReply(second.url, sessionId, 'after legacy resume');
      expect(resumedReply).toContain('[mode=architect]');
      await second.server.close();
    }
  });

  it('prefers configOptions category:mode without duplicates when an agent advertises both surfaces', async () => {
    const { url } = await start({
      FAKE_ACP_MODELS: '1',
      FAKE_ACP_MODES: '1',
      FAKE_ACP_LEGACY_MODES: '1',
      FAKE_ACP_MODE_IN_REPLY: '1',
    });
    const listResp = await fetch(`${url}/api/agent`);
    expect(listResp.status).toBe(200);
    const listBody = (await listResp.json()) as { data: Array<{ id: string }> };
    expect(listBody.data.map((entry) => entry.id)).toEqual(['default', 'accept-edits', 'auto', 'plan']);

    const sessionId = await createSession(url);
    expect(
      (
        await fetch(`${url}/api/session/${sessionId}/agent`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ agent: 'auto' }),
        })
      ).status,
    ).toBe(204);
    const reply = await promptAndWaitReply(url, sessionId, 'dual surface');
    expect(reply).toContain('[mode=auto]');
  });
});

describe('an eager shell that is never used must not be remembered', () => {
  // ★ `eagerCatalog` warms the agent at startup so `/api/agent` and `/api/model` answer before any
  // prompt. That path creates an ACP session, and it used to write the pairing to the map
  // unconditionally — so
  //     oc-acp-client -- qwen --acp     (then Ctrl-C, nothing typed)
  //     oc-acp-client ls                -> showed the empty session
  // reported by the owner against 0.3.0. A session the user never adopted or typed into is not a
  // conversation, and `ls` must not grow one every time the client starts.
  const startEager = async () => {
    // ★ The fake agent must advertise a catalogue, or `waitForCatalog()` below can never return
    // early: it waits for `agentConfigReady`, i.e. a non-empty `configOptions` from `session/new`
    // (src/server.ts's `waitForCatalog` → `AcpClient.hasCatalog()`), and with none it burns the
    // whole 12 s deadline — 60% of this file's 20 s `testTimeout`. Measured on the Windows VM with
    // per-step timing: `waitForCatalog` returned after **12 046 ms** and the rest of the test took
    // 150 ms, so under any load the tail crossed 20 s and the test timed out while doing nothing
    // wrong. With `FAKE_ACP_MODELS: '1'` (what every other test in this file passes) the same call
    // returns in **244 ms**.
    const { env: mergedEnv, mapPath } = isolatedMapEnv({ FAKE_ACP_MODELS: '1' });
    const server = new BridgeServer({
      command: process.execPath,
      args: [FAKE_AGENT],
      directory: process.cwd(),
      port: 0,
      env: mergedEnv,
      eagerCatalog: true,
      onLog: () => {},
    });
    servers.push(server);
    const { host, port } = await server.listen();
    await server.waitForCatalog();
    return { url: `http://${host}:${port}`, mapPath };
  };

  // The map's shape is `{ <visibleId>: { acpSessionId, directory, … } }` — a flat object keyed by
  // the id the client was shown, not a wrapper with a `sessions` array.
  const mapEntries = (
    mapPath: string,
  ): Array<{ provisional?: boolean; createdAt?: number; updatedAt?: number }> => {
    try {
      const parsed = JSON.parse(readFileSync(mapPath, 'utf8')) as Record<
        string,
        { provisional?: boolean; createdAt?: number; updatedAt?: number }
      >;
      return parsed && typeof parsed === 'object' ? Object.values(parsed) : [];
    } catch {
      return [];
    }
  };
  const mapRows = (mapPath: string): unknown[] => mapEntries(mapPath);

  it('omits a shell warmed at startup and then abandoned from `ls`', async () => {
    const { url, mapPath } = await startEager();
    // The catalog really did warm — an agent session exists and the map has a row for it …
    const agents = await fetch(url + '/api/agent');
    expect(((await agents.json()) as { data: unknown[] }).data.length).toBeGreaterThan(0);
    expect(mapEntries(mapPath).length).toBeGreaterThan(0);
    // … but the command the user actually runs does not present it as a conversation, because
    // `updatedAt` never moved past `createdAt` (only an accepted prompt moves it).
    const previous = process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
    process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = mapPath;
    try {
      expect(listSessions(new SessionMap(() => undefined))).toHaveLength(0);
    } finally {
      if (previous === undefined) delete process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
      else process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = previous;
    }
  });

  it('still remembers a session that is actually used', async () => {
    const { url, mapPath } = await startEager();
    const sessionId = await createSession(url);
    await promptAndWaitReply(url, sessionId, 'this one counts');
    // ★ Assert what "used" MEANS, not that a row exists.
    //
    // `startEager()` already writes a row for the warmed agent — the sibling test above asserts
    // exactly that — so `length > 0` passes even if `noteUsed` were deleted entirely. What only an
    // accepted prompt does is move `updatedAt` past `createdAt` (`listSessions` ranks by it), so
    // that is the difference to check.
    //
    // The write happens on the prompt path (`noteUsed`), and the reply can settle a beat before the
    // flush lands — poll rather than assume an ordering the bridge does not promise.
    const used = (): boolean =>
      mapEntries(mapPath).some(
        (row) => typeof row.updatedAt === 'number' && typeof row.createdAt === 'number' && row.updatedAt > row.createdAt,
      );
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && !used()) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(used()).toBe(true);
  });
});

describe('waitForCatalog stops when the handshake has answered', () => {
  // ★ The 12 s deadline is a safety net for an agent that never answers, not a wait for a fact that
  // is already settled. ACP puts the complete config state in the `session/new` reply, so "answered
  // with no options" is final. Measured before this: handshake at 601 ms, warning at 12 585 ms, TUI
  // launched at 12 709 ms — 11.7 s in front of a blank terminal for an agent that has no picker.
  it('returns promptly when session/new advertises no config options', async () => {
    const { url, server } = await start({}, { warmCatalog: false });
    const started = Date.now();
    await server.waitForCatalog();
    const elapsed = Date.now() - started;
    expect(elapsed).toBeLessThan(2_000); // was ~12 000 before the early exit
    // And it still tells the truth about the catalogue: the placeholder, not an invented model.
    const body = (await (await fetch(`${url}/api/model`)).json()) as {
      data: Array<{ providerID: string; id: string }>;
    };
    expect(body.data.map((model) => `${model.providerID}/${model.id}`)).toEqual(['acp/default']);
  });

  // ★ The test that separates this change from "just do not wait": a reply that is merely SLOW must
  // still be waited for, or the TUI paints its first frame against placeholders and loses the model
  // picker on every real agent that takes a moment.
  it('still waits for an empty reply that is merely slow', async () => {
    const { server } = await start({ FAKE_ACP_DELAY_SESSION_NEW_MS: '1500' }, { warmCatalog: false });
    const started = Date.now();
    await server.waitForCatalog();
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(1_400); // waited for the reply
    expect(elapsed).toBeLessThan(5_000); // and did not sit out the deadline
  });

  it('still waits for a slow reply that carries models', async () => {
    const { server } = await start(
      { FAKE_ACP_MODELS: '1', FAKE_ACP_DELAY_SESSION_NEW_MS: '2500' },
      { warmCatalog: false },
    );
    const started = Date.now();
    await server.waitForCatalog();
    expect(Date.now() - started).toBeGreaterThanOrEqual(2_400);
  });
});

describe('cold-start /api/agent without waitForCatalog (no-tui startup race)', () => {
  it('warms the agent on cold GET /api/agent and GET /api/agent/:agentID when no session exists yet', async () => {
    const { url } = await start(
      { FAKE_ACP_MODELS: '1', FAKE_ACP_MODES: '1' },
      { warmCatalog: false },
    );

    const listResp = await fetch(`${url}/api/agent`);
    expect(listResp.status).toBe(200);
    const listBody = (await listResp.json()) as { data: Array<{ id: string }> };
    expect(listBody.data.map((entry) => entry.id)).toEqual(['default', 'accept-edits', 'auto', 'plan']);

    // Also verify cold GET /api/agent/:agentID on a second fresh cold bridge.
    const second = await start(
      { FAKE_ACP_MODELS: '1', FAKE_ACP_MODES: '1' },
      { warmCatalog: false },
    );
    const singleResp = await fetch(`${second.url}/api/agent/auto`);
    expect(singleResp.status).toBe(200);
    const singleBody = (await singleResp.json()) as { data: { id: string; name: string } };
    expect(singleBody.data).toMatchObject({ id: 'auto', name: 'Auto' });
  });

  it('deduplicates concurrent startup /api/agent, /api/model, and /api/session into one pre-created shell', async () => {
    const { url } = await start(
      { FAKE_ACP_MODELS: '1', FAKE_ACP_MODES: '1', FAKE_ACP_DELAY_SESSION_NEW_MS: '150' },
      { warmCatalog: false },
    );

    const [agentResp, modelResp, sessionResp] = await Promise.all([
      fetch(`${url}/api/agent`),
      fetch(`${url}/api/model`),
      fetch(`${url}/api/session`),
    ]);
    expect(agentResp.status).toBe(200);
    expect(modelResp.status).toBe(200);
    expect(sessionResp.status).toBe(200);

    const agents = (await agentResp.json()) as { data: Array<{ id: string }> };
    const models = (await modelResp.json()) as { data: Array<{ providerID?: string; id?: string }> };
    const sessions = (await sessionResp.json()) as { data: Array<{ id: string }> };

    expect(agents.data.map((entry) => entry.id)).toEqual(['default', 'accept-edits', 'auto', 'plan']);
    expect(models.data.some((m) => m.providerID === 'fake')).toBe(true);
    expect(sessions.data).toHaveLength(1);
  });

  it('falls back cleanly to the single primary agent on cold start when the agent exposes no modes', async () => {
    const { url } = await start({ FAKE_ACP_MODELS: '1' }, { warmCatalog: false });

    for (let i = 0; i < 2; i += 1) {
      const resp = await fetch(`${url}/api/agent`);
      expect(resp.status).toBe(200);
      const body = (await resp.json()) as { data: Array<{ id: string; mode: string }> };
      expect(body.data).toHaveLength(1);
      expect(body.data[0]?.mode).toBe('primary');
    }
  });
});

describe('composer (agent, model, variant) invariant on <ENTER>', () => {
  it('syncs requested combo on warm-shell and cold POST /api/session without flip banners or variant injection (!shell-style)', async () => {
    const { url } = await start({
      FAKE_ACP_MODELS: 'bare',
      FAKE_ACP_MODES: '1',
      FAKE_ACP_ECHO_CONFIG_UPDATE: '1',
      FAKE_ACP_COMBO_IN_REPLY: '1',
    });
    const stream = subscribe(url);
    await stream.ready;

    try {
      // 1. First Home <ENTER> (warm-shell adoption): no follow-up POST /model.
      const warmResp = await fetch(`${url}/api/session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          agent: 'auto',
          model: { providerID: 'acp', id: 'bare-2', variant: 'medium' },
        }),
      });
      expect(warmResp.status).toBe(200);
      const warm = (await warmResp.json()) as {
        data: { id: string; agent?: string; model?: { providerID?: string; id?: string; variant?: string } };
      };
      expect(warm.data.agent).toBe('auto');
      expect(warm.data.model).toEqual({ providerID: 'acp', id: 'bare-2', variant: 'medium' });

      // Simulate Home !shell <ENTER> (never posts /agent or /model afterwards).
      const shellResp = await fetch(`${url}/api/session/${warm.data.id}/shell`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ command: 'echo ok' }),
      });
      expect(shellResp.status).toBe(204);

      const warmAfterShell = (await (await fetch(`${url}/api/session/${warm.data.id}`)).json()) as {
        data: { agent?: string; model?: { providerID?: string; id?: string; variant?: string } };
      };
      expect(warmAfterShell.data.agent).toBe('auto');
      expect(warmAfterShell.data.model).toEqual({ providerID: 'acp', id: 'bare-2', variant: 'medium' });

      const warmReply = await promptAndWaitReply(url, warm.data.id, 'warm check');
      expect(warmReply).toContain('[mode=auto model=bare-2 effort=medium]');

      // 2. Second Home <ENTER> (cold newSession): no variant requested, no follow-up POST /model.
      const coldResp = await fetch(`${url}/api/session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          agent: 'plan',
          model: { providerID: 'acp', id: 'bare-2' },
        }),
      });
      expect(coldResp.status).toBe(200);
      const cold = (await coldResp.json()) as {
        data: { id: string; agent?: string; model?: { providerID?: string; id?: string; variant?: string } };
      };
      expect(cold.data.agent).toBe('plan');
      expect(cold.data.model).toEqual({ providerID: 'acp', id: 'bare-2' });
      expect('variant' in (cold.data.model ?? {})).toBe(false);

      const coldShellResp = await fetch(`${url}/api/session/${cold.data.id}/shell`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ command: 'echo cold' }),
      });
      expect(coldShellResp.status).toBe(204);

      const coldReply = await promptAndWaitReply(url, cold.data.id, 'cold check');
      expect(coldReply).toContain('[mode=plan model=bare-2 effort=high]');

      await new Promise((resolve) => setTimeout(resolve, 50));
      const switchEvents = stream.events.filter(
        (e) => e.type === 'session.agent.selected' || e.type === 'session.model.selected',
      );
      expect(switchEvents).toEqual([]);
    } finally {
      stream.close();
    }
  });

  it('preserves cleared variant (low -> undefined) across muted and unmuted config_option_update echoes and resets backend effort', async () => {
    const { url } = await start({
      FAKE_ACP_MODELS: 'bare',
      FAKE_ACP_MODES: '1',
      FAKE_ACP_ECHO_CONFIG_UPDATE: '1',
      FAKE_ACP_MODE_UPDATE: 'plan',
      FAKE_ACP_COMBO_IN_REPLY: '1',
    });
    const sessionResp = await fetch(`${url}/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        agent: 'default',
        model: { providerID: 'acp', id: 'bare-1', variant: 'low' },
      }),
    });
    expect(sessionResp.status).toBe(200);
    const sessionId = ((await sessionResp.json()) as { data: { id: string } }).data.id;

    const firstReply = await promptAndWaitReply(url, sessionId, 'with low variant');
    expect(firstReply).toContain('[mode=plan model=bare-1 effort=low]');

    const stream = subscribe(url);
    await stream.ready;

    try {
      // Clear variant back to undefined (no variant) on a backend whose thought_level has no 'off'/'default'.
      const clearResp = await fetch(`${url}/api/session/${sessionId}/model`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: { providerID: 'acp', id: 'bare-1' } }),
      });
      expect(clearResp.status).toBe(204);

      const afterClear = (await (await fetch(`${url}/api/session/${sessionId}`)).json()) as {
        data: { model?: { providerID?: string; id?: string; variant?: string } };
      };
      expect(afterClear.data.model).toEqual({ providerID: 'acp', id: 'bare-1' });

      // Subsequent mode switch triggers muted config_option_update echoing thought_level: 'high'.
      const modeResp = await fetch(`${url}/api/session/${sessionId}/agent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ agent: 'auto' }),
      });
      expect(modeResp.status).toBe(204);

      const afterMode = (await (await fetch(`${url}/api/session/${sessionId}`)).json()) as {
        data: { agent?: string; model?: { providerID?: string; id?: string; variant?: string } };
      };
      expect(afterMode.data.agent).toBe('auto');
      expect(afterMode.data.model).toEqual({ providerID: 'acp', id: 'bare-1' });

      // Prompt triggers an unmuted agent config_option_update (FAKE_ACP_MODE_UPDATE=plan)
      // with unchanged thought_level: 'high'; backend must run with reset effort=high and
      // variant must remain undefined.
      const secondReply = await promptAndWaitReply(url, sessionId, 'after clearing variant');
      expect(secondReply).toContain('[mode=plan model=bare-1 effort=high]');

      const afterUnmutedUpdate = (await (await fetch(`${url}/api/session/${sessionId}`)).json()) as {
        data: { agent?: string; model?: { providerID?: string; id?: string; variant?: string } };
      };
      expect(afterUnmutedUpdate.data.agent).toBe('plan');
      expect(afterUnmutedUpdate.data.model).toEqual({ providerID: 'acp', id: 'bare-1' });

      await new Promise((resolve) => setTimeout(resolve, 50));
      const modelEvents = stream.events.filter((e) => e.type === 'session.model.selected');
      expect(modelEvents).toHaveLength(1);
      expect((modelEvents[0]?.data as { model?: { variant?: string } }).model?.variant).toBeUndefined();
    } finally {
      stream.close();
    }
  });

  it('defers mode/model/variant switches while busy and flushes them before queued Turn 2 (FAKE_ACP_GATE)', async () => {
    const gateDir = mkdtempSync(join(tmpdir(), 'oac-gate-'));
    tempDirs.push(gateDir);
    const gatePath = join(gateDir, 'gate');
    const { url } = await start({
      FAKE_ACP_MODELS: 'bare',
      FAKE_ACP_MODES: '1',
      FAKE_ACP_TOOL: '1',
      FAKE_ACP_GATE: gatePath,
      FAKE_ACP_ECHO_CONFIG_UPDATE: '1',
      FAKE_ACP_COMBO_IN_REPLY: '1',
    });

    const createResp = await fetch(`${url}/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        agent: 'default',
        model: { providerID: 'acp', id: 'bare-1', variant: 'low' },
      }),
    });
    expect(createResp.status).toBe(200);
    const sessionId = ((await createResp.json()) as { data: { id: string } }).data.id;

    const stream = subscribe(url);
    await stream.ready;

    try {
      const turn1Resp = await fetch(`${url}/api/session/${sessionId}/prompt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'turn 1' }),
      });
      expect(turn1Resp.status).toBe(200);

      // Release before-tool so Turn 1 opens the tool and pauses on before-complete mid-turn.
      writeFileSync(`${gatePath}.before-tool`, '');
      await stream.until((evts) => evts.some((e) => e.type === 'session.tool.input.started'));

      // Invalid mode/variant switches while busy must still fail fast with 400.
      const badMode = await fetch(`${url}/api/session/${sessionId}/agent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ agent: 'nonexistent-mode' }),
      });
      expect(badMode.status).toBe(400);

      const badVariant = await fetch(`${url}/api/session/${sessionId}/model`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: { providerID: 'acp', id: 'bare-2', variant: 'bogus' } }),
      });
      expect(badVariant.status).toBe(400);

      // Valid mid-turn switches + queued prompt must succeed with 204/200 without hitting agent mid-turn.
      const modeSwitch = await fetch(`${url}/api/session/${sessionId}/agent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ agent: 'auto' }),
      });
      expect(modeSwitch.status).toBe(204);

      const modelSwitch = await fetch(`${url}/api/session/${sessionId}/model`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: { providerID: 'acp', id: 'bare-2', variant: 'medium' } }),
      });
      expect(modelSwitch.status).toBe(204);

      const turn2Resp = await fetch(`${url}/api/session/${sessionId}/prompt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'turn 2', delivery: 'steer' }),
      });
      expect(turn2Resp.status).toBe(200);

      const midSession = (await (await fetch(`${url}/api/session/${sessionId}`)).json()) as {
        data: { agent?: string; model?: { providerID?: string; id?: string; variant?: string } };
      };
      expect(midSession.data.agent).toBe('auto');
      expect(midSession.data.model).toEqual({ providerID: 'acp', id: 'bare-2', variant: 'medium' });

      // Release Turn 1 and wait for both turns to complete.
      writeFileSync(`${gatePath}.before-complete`, '');
      let assistants: Array<{ type?: string; content?: Array<{ type?: string; text?: string }> }> = [];
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        const msgBody = (await (await fetch(`${url}/api/session/${sessionId}/message`)).json()) as {
          data: Array<{ type?: string; content?: Array<{ type?: string; text?: string }> }>;
        };
        assistants = msgBody.data.filter((m) => m.type === 'assistant');
        const texts = assistants.map((a) => a.content?.find((c) => c.type === 'text')?.text ?? '');
        if (assistants.length >= 2 && texts[0] && texts[1]) break;
        await new Promise((resolve) => setTimeout(resolve, 40));
      }

      expect(assistants.length).toBeGreaterThanOrEqual(2);
      const turn2Text = assistants[0]?.content?.find((c) => c.type === 'text')?.text ?? '';
      const turn1Text = assistants[1]?.content?.find((c) => c.type === 'text')?.text ?? '';
      expect(turn1Text).toContain('[mode=default model=bare-1 effort=low]');
      expect(turn2Text).toContain('[mode=auto model=bare-2 effort=medium]');

      const agentSelected = stream.events.filter((e) => e.type === 'session.agent.selected');
      const modelSelected = stream.events.filter((e) => e.type === 'session.model.selected');
      expect(agentSelected).toHaveLength(1);
      expect(modelSelected).toHaveLength(1);
    } finally {
      writeFileSync(`${gatePath}.before-tool`, '');
      writeFileSync(`${gatePath}.before-complete`, '');
      stream.close();
    }
  });
});
