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
    pairSwitchWindowMs?: number;
  } = {},
): Promise<{ url: string; server: BridgeServer; mapPath: string; logs: string[] }> {
  const { env: mergedEnv, mapPath } = isolatedMapEnv(env, options.mapPath);
  const logs: string[] = [];
  const server = new BridgeServer({
    command: process.execPath,
    args: [FAKE_AGENT],
    directory: process.cwd(),
    port: 0,
    env: mergedEnv,
    ...(options.resumeSession ? { resumeSession: options.resumeSession } : {}),
    ...(options.resumeVisibleSessionId ? { resumeVisibleSessionId: options.resumeVisibleSessionId } : {}),
    ...(options.pairSwitchWindowMs !== undefined ? { pairSwitchWindowMs: options.pairSwitchWindowMs } : {}),
    onLog: (line) => logs.push(line),
  });
  servers.push(server);
  const { host, port } = await server.listen();
  if (options.warmCatalog !== false) await server.waitForCatalog();
  return { url: `http://${host}:${port}`, server, mapPath, logs };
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

  it(
    'continues switching through session/set_mode after a config_option_update or model change',
    async () => {
      // Regression: `applyConfigOptions()` used to clear `state.standardModes = undefined` whenever
      // `options` contained a `mode` entry — so as soon as `POST /api/session` reconciled `model`
      // (or `POST /model` / an echoed `config_option_update` landed), subsequent mode switches
      // silently fell back from `session/set_mode` to `session/set_config_option`, hanging agents
      // like qwen that never answer `set_config_option` for `mode`.
      const { url } = await start({
        ...both,
        FAKE_ACP_ECHO_CONFIG_UPDATE: '1',
        FAKE_ACP_MID_TURN_CONFIG: 'mode-only-allow',
        FAKE_ACP_MODE_CONFIG_UNANSWERED: '1',
        FAKE_ACP_MODE_IN_REPLY: '1',
      });
      const createResp = await fetch(`${url}/api/session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          agent: 'default',
          model: { providerID: 'fake', id: 'model-2' },
        }),
      });
      expect(createResp.status).toBe(200);
      const created = (await createResp.json()) as { data: { id: string } };
      const sessionId = created.data.id;

      const switchResp = await fetch(`${url}/api/session/${sessionId}/agent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ agent: 'auto' }),
      });
      expect(switchResp.status).toBe(204);

      const reply = await promptAndWaitReply(url, sessionId, 'did set_mode survive model config update?');
      expect(reply).toContain('[mode=auto]');
    },
    4_000,
  );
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
    const { server } = await start({ FAKE_ACP_DELAY_SESSION_NEW_MS: '500' }, { warmCatalog: false });
    const started = Date.now();
    await server.waitForCatalog();
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(450); // waited for the reply
    expect(elapsed).toBeLessThan(3_000); // and did not sit out the deadline
  });

  it('still waits for a slow reply that carries models', async () => {
    const { server } = await start(
      { FAKE_ACP_MODELS: '1', FAKE_ACP_DELAY_SESSION_NEW_MS: '500' },
      { warmCatalog: false },
    );
    const started = Date.now();
    await server.waitForCatalog();
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(450);
    expect(elapsed).toBeLessThan(3_000);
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
      const switchOffset = stream.events.length;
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

      // Held on default (honest active backend mode) + bare-1 until switch-time form and Turn 1 settle.
      const heldSession = (await (await fetch(`${url}/api/session/${sessionId}`)).json()) as {
        data: { agent?: string; model?: { providerID?: string; id?: string; variant?: string } };
      };
      expect(heldSession.data.agent).toBe('default');
      expect(heldSession.data.model).toEqual({ providerID: 'acp', id: 'bare-1', variant: 'low' });

      await stream.until((evts) => evts.slice(switchOffset).some((e) => e.type === 'form.created'));
      const switchForm = (
        stream.events.slice(switchOffset).find((e) => e.type === 'form.created')!.data as {
          form: { id: string };
        }
      ).form;
      expect(
        (
          await fetch(`${url}/api/session/${sessionId}/form/${switchForm.id}/reply`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ answer: { decision: 'switch' } }),
          })
        ).status,
      ).toBe(204);
      await stream.until((evts) => evts.slice(switchOffset).some((e) => e.type === 'session.model.selected'));

      const turn2Resp = await fetch(`${url}/api/session/${sessionId}/prompt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'turn 2', delivery: 'steer' }),
      });
      expect(turn2Resp.status).toBe(200);

      const midSession = (await (await fetch(`${url}/api/session/${sessionId}`)).json()) as {
        data: { agent?: string; model?: { providerID?: string; id?: string; variant?: string } };
      };
      expect(midSession.data.agent).toBe('default');
      expect(midSession.data.model).toEqual({ providerID: 'acp', id: 'bare-2', variant: 'medium' });

      // Release Turn 1 and wait for both turns to complete without a duplicate form.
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
      expect(agentSelected.map((e) => (e.data as { agent: string }).agent)).toEqual([
        'auto',
        'default',
        'auto',
      ]);
      expect(modelSelected).toHaveLength(1);
    } finally {
      writeFileSync(`${gatePath}.before-tool`, '');
      writeFileSync(`${gatePath}.before-complete`, '');
      stream.close();
    }
  });
});

describe('in-session mode + model switch confirmation (FormPrompt)', () => {
  async function setAgent(url: string, sessionId: string, agent: string): Promise<void> {
    const resp = await fetch(`${url}/api/session/${sessionId}/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agent }),
    });
    expect(resp.status).toBe(204);
  }

  async function setModel(
    url: string,
    sessionId: string,
    id: string,
    variant?: string,
  ): Promise<void> {
    const resp = await fetch(`${url}/api/session/${sessionId}/model`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: { providerID: 'acp', id, ...(variant ? { variant } : {}) } }),
    });
    expect(resp.status).toBe(204);
  }

  async function assistantReplies(url: string, sessionId: string): Promise<string[]> {
    const body = (await (await fetch(`${url}/api/session/${sessionId}/message`)).json()) as {
      data: Array<{ type?: string; content?: Array<{ type?: string; text?: string }> }>;
    };
    return body.data
      .filter((m) => m.type === 'assistant')
      .map((m) =>
        (m.content ?? [])
          .filter((c) => c.type === 'text')
          .map((c) => c.text ?? '')
          .join('\n'),
      )
      .filter(Boolean);
  }

  it('pauses before agent.prompt() with Continue/Abort FormPrompt on Abort and Continue', async () => {
    const { url, logs } = await start(
      {
        FAKE_ACP_MODELS: 'bare',
        FAKE_ACP_MODES: '1',
        FAKE_ACP_ECHO_CONFIG_UPDATE: '1',
        FAKE_ACP_COMBO_IN_REPLY: '1',
      },
      { pairSwitchWindowMs: 25 },
    );
    const sessionResp = await fetch(`${url}/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        agent: 'default',
        model: { providerID: 'acp', id: 'bare-1' },
      }),
    });
    expect(sessionResp.status).toBe(200);
    const sessionId = ((await sessionResp.json()) as { data: { id: string } }).data.id;

    // Seed 1 completed turn on (default, bare-1).
    const turn1Reply = await promptAndWaitReply(url, sessionId, 'turn 1 baseline');
    expect(turn1Reply).toContain('[mode=default model=bare-1');

    const stream = subscribe(url);
    await stream.ready;

    try {
      // Switch BOTH mode (default -> auto) and model (bare-1 -> bare-2 high) outside pairing window.
      await setAgent(url, sessionId, 'auto');
      await new Promise((resolve) => setTimeout(resolve, 40));
      await setModel(url, sessionId, 'bare-2', 'high');

      const prompt2 = await fetch(`${url}/api/session/${sessionId}/prompt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'turn 2 should ask first' }),
      });
      expect(prompt2.status).toBe(200);

      await stream.until((evts) => evts.some((e) => e.type === 'form.created'));
      const formEvent = stream.events.find((e) => e.type === 'form.created');
      expect(formEvent).toBeDefined();
      const form = (formEvent!.data as {
        form: {
          id: string;
          sessionID: string;
          title: string;
          fields: Array<{
            key: string;
            type: string;
            title?: string;
            description?: string;
            required?: boolean;
            custom?: boolean;
            default?: string;
            options?: Array<{ value: string; label: string; description?: string }>;
          }>;
        };
      }).form;

      expect(form.sessionID).toBe(sessionId);
      expect(form.title).toBe('Confirm model change');
      expect(form.fields).toHaveLength(1);
      expect(form.fields[0]).toEqual({
        key: 'decision',
        type: 'string',
        title: 'Confirm model change',
        description:
          'Switching mode Default → Auto also changed the model from Bare One to Bare Two (high).',
        required: true,
        custom: false,
        options: [
          {
            value: 'continue',
            label: 'Continue with Bare Two (high)',
            description: 'Send this message using Bare Two (high)',
          },
          {
            value: 'abort',
            label: 'Abort',
            description: 'Cancel without sending so you can switch models (/models)',
          },
        ],
      });

      // Verify pending form is served on /api/form, /api/form/request, and /api/session/:id/form
      const globalForms = (await (await fetch(`${url}/api/form`)).json()) as {
        data: Array<{ id: string }>;
      };
      const aliasForms = (await (await fetch(`${url}/api/form/request`)).json()) as {
        data: Array<{ id: string }>;
      };
      const sessionForms = (await (await fetch(`${url}/api/session/${sessionId}/form`)).json()) as {
        data: Array<{ id: string }>;
      };
      expect(globalForms.data.map((f) => f.id)).toEqual([form.id]);
      expect(aliasForms.data.map((f) => f.id)).toEqual([form.id]);
      expect(sessionForms.data.map((f) => f.id)).toEqual([form.id]);

      // Verify fake agent has NOT been prompted while waiting on the form.
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(await assistantReplies(url, sessionId)).toHaveLength(1);

      // Abort the prompt.
      const abortResp = await fetch(`${url}/api/session/${sessionId}/form/${form.id}/reply`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ answer: { decision: 'abort' } }),
      });
      expect(abortResp.status).toBe(204);

      await stream.until(
        (evts) =>
          evts.some((e) => e.type === 'form.replied') &&
          evts.some((e) => e.type === 'session.idle'),
      );
      expect(stream.events.some((e) => e.type === 'session.execution.interrupted')).toBe(true);
      const afterAbortSession = (await (await fetch(`${url}/api/session/${sessionId}`)).json()) as {
        data: { outcome?: string };
      };
      expect(afterAbortSession.data.outcome).toBe('interrupted');
      expect(await assistantReplies(url, sessionId)).toHaveLength(1);
      expect(
        logs.some((line) =>
          line.includes(
            `confirm mode+model switch -> form ${form.id} resolved (action=accept, decision=abort)`,
          ),
        ),
      ).toBe(true);

      // Turn 3: switch mode + model relative to Turn 1 baseline and pick Continue.
      const eventOffset = stream.events.length;
      await setAgent(url, sessionId, 'plan');
      await new Promise((resolve) => setTimeout(resolve, 40));
      await setModel(url, sessionId, 'bare-2');

      const prompt3 = await fetch(`${url}/api/session/${sessionId}/prompt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'turn 3 proceed' }),
      });
      expect(prompt3.status).toBe(200);

      await stream.until((evts) => evts.slice(eventOffset).some((e) => e.type === 'form.created'));
      const form3 = (
        stream.events.slice(eventOffset).find((e) => e.type === 'form.created')!.data as {
          form: { id: string; fields: Array<{ description?: string }> };
        }
      ).form;
      expect(form3.fields[0]?.description).toBe(
        'Switching mode Default → Plan also changed the model from Bare One to Bare Two.',
      );

      const continueResp = await fetch(`${url}/api/session/${sessionId}/form/${form3.id}/reply`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ answer: { decision: 'continue' } }),
      });
      expect(continueResp.status).toBe(204);

      await stream.until((evts) => evts.slice(eventOffset).some((e) => e.type === 'session.idle'));
      const repliesAfterContinue = await assistantReplies(url, sessionId);
      expect(repliesAfterContinue[0]).toContain('[mode=plan model=bare-2');
      expect(
        logs.some((line) =>
          line.includes(
            `confirm mode+model switch -> form ${form3.id} resolved (action=accept, decision=continue)`,
          ),
        ),
      ).toBe(true);
    } finally {
      stream.close();
    }
  });

  it('cancels cleanly on Esc (DELETE /form/:fid) and /interrupt without calling agent.prompt()', async () => {
    const { url, logs } = await start(
      {
        FAKE_ACP_MODELS: 'bare',
        FAKE_ACP_MODES: '1',
        FAKE_ACP_ECHO_CONFIG_UPDATE: '1',
        FAKE_ACP_COMBO_IN_REPLY: '1',
      },
      { pairSwitchWindowMs: 25 },
    );
    const sessionId = await createSession(url);
    await promptAndWaitReply(url, sessionId, 'turn 1');

    const stream = subscribe(url);
    await stream.ready;

    try {
      // Case 1: Esc (DELETE /api/session/:id/form/:fid)
      await setAgent(url, sessionId, 'auto');
      await new Promise((resolve) => setTimeout(resolve, 40));
      await setModel(url, sessionId, 'bare-2');
      expect(
        (
          await fetch(`${url}/api/session/${sessionId}/prompt`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ text: 'dismiss with esc' }),
          })
        ).status,
      ).toBe(200);

      await stream.until((evts) => evts.some((e) => e.type === 'form.created'));
      const form1 = (
        stream.events.find((e) => e.type === 'form.created')!.data as { form: { id: string } }
      ).form;
      expect(
        (await fetch(`${url}/api/session/${sessionId}/form/${form1.id}`, { method: 'DELETE' })).status,
      ).toBe(204);

      await stream.until(
        (evts) =>
          evts.some((e) => e.type === 'form.cancelled') &&
          evts.some((e) => e.type === 'session.idle'),
      );
      expect(
        logs.some((line) =>
          line.includes(`confirm mode+model switch -> form ${form1.id} resolved (action=cancel)`),
        ),
      ).toBe(true);

      // Case 2: POST /interrupt while form is open (still diverges from Turn 1 baseline)
      const offset = stream.events.length;
      await setAgent(url, sessionId, 'plan');
      await new Promise((resolve) => setTimeout(resolve, 40));
      await setModel(url, sessionId, 'bare-2');
      expect(
        (
          await fetch(`${url}/api/session/${sessionId}/prompt`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ text: 'dismiss with interrupt' }),
          })
        ).status,
      ).toBe(200);

      await stream.until((evts) => evts.slice(offset).some((e) => e.type === 'form.created'));
      const intResp = await fetch(`${url}/api/session/${sessionId}/interrupt`, { method: 'POST' });
      expect(intResp.status).toBe(200);
      expect(((await intResp.json()) as { interrupted: boolean }).interrupted).toBe(true);

      await stream.until(
        (evts) =>
          evts.slice(offset).some((e) => e.type === 'form.cancelled') &&
          evts.slice(offset).some((e) => e.type === 'session.idle'),
      );

      expect(await assistantReplies(url, sessionId)).toHaveLength(1);
    } finally {
      stream.close();
    }
  });

  it('skips confirmation on Home /new first turns, single-axis switches, variant-only changes, and round-trips back to baseline', async () => {
    const { url } = await start(
      {
        FAKE_ACP_MODELS: 'bare',
        FAKE_ACP_MODES: '1',
        FAKE_ACP_ECHO_CONFIG_UPDATE: '1',
        FAKE_ACP_COMBO_IN_REPLY: '1',
      },
      { pairSwitchWindowMs: 25 },
    );

    const stream = subscribe(url);
    await stream.ready;

    try {
      // 1) Home /new first turn (0 prior turns) with explicit POST /agent + POST /model before Turn 1
      const sessionId = await createSession(url);
      await setAgent(url, sessionId, 'auto');
      await setModel(url, sessionId, 'bare-2');
      const turn1 = await promptAndWaitReply(url, sessionId, 'first turn on new session');
      expect(turn1).toContain('[mode=auto model=bare-2');

      // 2) Mode-only switch on existing session
      await setAgent(url, sessionId, 'plan');
      const turn2 = await promptAndWaitReply(url, sessionId, 'mode only');
      expect(turn2).toContain('[mode=plan model=bare-2');

      // 3) Model-only switch on existing session
      await setModel(url, sessionId, 'bare-1');
      const turn3 = await promptAndWaitReply(url, sessionId, 'model only');
      expect(turn3).toContain('[mode=plan model=bare-1');

      // 4) Mode switch + variant-only change on the SAME model (bare-1 -> bare-1 low)
      await setAgent(url, sessionId, 'default');
      await setModel(url, sessionId, 'bare-1', 'low');
      const turn4 = await promptAndWaitReply(url, sessionId, 'mode + variant only');
      expect(turn4).toContain('[mode=default model=bare-1 effort=low]');

      // 5) Switch both mode+model, then switch both back before pressing <ENTER>
      await setAgent(url, sessionId, 'auto');
      await new Promise((resolve) => setTimeout(resolve, 40));
      await setModel(url, sessionId, 'bare-2');
      await setAgent(url, sessionId, 'default');
      await new Promise((resolve) => setTimeout(resolve, 40));
      await setModel(url, sessionId, 'bare-1', 'low');
      const turn5 = await promptAndWaitReply(url, sessionId, 'round-trip back');
      expect(turn5).toContain('[mode=default model=bare-1 effort=low]');

      expect(stream.events.filter((e) => e.type === 'form.created')).toHaveLength(0);
    } finally {
      stream.close();
    }
  });

  it('preserves baseline across Abort, Esc, and /interrupt so switching back skips a 2nd form', async () => {
    const { url } = await start(
      {
        FAKE_ACP_MODELS: 'bare',
        FAKE_ACP_MODES: '1',
        FAKE_ACP_ECHO_CONFIG_UPDATE: '1',
        FAKE_ACP_COMBO_IN_REPLY: '1',
      },
      { pairSwitchWindowMs: 25 },
    );
    const sessionResp = await fetch(`${url}/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        agent: 'auto',
        model: { providerID: 'acp', id: 'bare-2' },
      }),
    });
    expect(sessionResp.status).toBe(200);
    const sessionId = ((await sessionResp.json()) as { data: { id: string } }).data.id;
    expect(await promptAndWaitReply(url, sessionId, 'turn 1 on auto')).toContain('[mode=auto model=bare-2');

    const stream = subscribe(url);
    await stream.ready;

    try {
      const cancelAndVerifyRevert = async (opts: {
        label: string;
        cancel: (formId: string) => Promise<void>;
        revert: () => Promise<void>;
        expectedReply: string;
      }): Promise<void> => {
        const offset = stream.events.length;
        await setAgent(url, sessionId, 'default');
        await new Promise((resolve) => setTimeout(resolve, 40));
        await setModel(url, sessionId, 'bare-1');
        expect(
          (
            await fetch(`${url}/api/session/${sessionId}/prompt`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ text: `${opts.label}: switch to default` }),
            })
          ).status,
        ).toBe(200);

        await stream.until((evts) => evts.slice(offset).some((e) => e.type === 'form.created'));
        const form = (
          stream.events.slice(offset).find((e) => e.type === 'form.created')!.data as { form: { id: string } }
        ).form;
        await opts.cancel(form.id);
        await stream.until((evts) => evts.slice(offset).some((e) => e.type === 'session.idle'));

        const afterOffset = stream.events.length;
        await opts.revert();
        expect(await promptAndWaitReply(url, sessionId, `${opts.label}: reverted`)).toContain(
          opts.expectedReply,
        );
        expect(stream.events.slice(afterOffset).filter((e) => e.type === 'form.created')).toHaveLength(0);
      };

      await cancelAndVerifyRevert({
        label: 'abort',
        cancel: async (formId) => {
          expect(
            (
              await fetch(`${url}/api/session/${sessionId}/form/${formId}/reply`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ answer: { decision: 'abort' } }),
              })
            ).status,
          ).toBe(204);
        },
        revert: async () => {
          await setAgent(url, sessionId, 'auto');
          await setModel(url, sessionId, 'bare-2');
        },
        expectedReply: '[mode=auto model=bare-2',
      });

      await cancelAndVerifyRevert({
        label: 'esc',
        cancel: async (formId) => {
          expect(
            (await fetch(`${url}/api/session/${sessionId}/form/${formId}`, { method: 'DELETE' })).status,
          ).toBe(204);
        },
        revert: async () => {
          await setAgent(url, sessionId, 'auto');
          await setModel(url, sessionId, 'bare-2');
        },
        expectedReply: '[mode=auto model=bare-2',
      });

      await cancelAndVerifyRevert({
        label: 'interrupt',
        cancel: async () => {
          expect(
            (await fetch(`${url}/api/session/${sessionId}/interrupt`, { method: 'POST' })).status,
          ).toBe(200);
        },
        revert: async () => {
          await setModel(url, sessionId, 'bare-2');
        },
        expectedReply: '[mode=default model=bare-2',
      });
    } finally {
      stream.close();
    }
  });

  it('does not let stale mid-turn pendingModel revert a later idle switch after empty-inbox turn end', async () => {
    const gateDir = mkdtempSync(join(tmpdir(), 'oac-gate-stale-'));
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

    const sessionResp = await fetch(`${url}/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        agent: 'auto',
        model: { providerID: 'acp', id: 'bare-1', variant: 'medium' },
      }),
    });
    expect(sessionResp.status).toBe(200);
    const sessionId = ((await sessionResp.json()) as { data: { id: string } }).data.id;

    const stream = subscribe(url);
    await stream.ready;

    try {
      // Turn 1 on (auto, bare-1, medium), paused mid-turn.
      const turn1Resp = await fetch(`${url}/api/session/${sessionId}/prompt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'turn 1 mid-turn defer' }),
      });
      expect(turn1Resp.status).toBe(200);

      writeFileSync(`${gatePath}.before-tool`, '');
      await stream.until((evts) => evts.some((e) => e.type === 'session.tool.input.started'));

      // Mid-turn deferrals + queued prompt later deleted from inbox.
      await setAgent(url, sessionId, 'plan');
      await setModel(url, sessionId, 'bare-1', 'medium');
      const queuedResp = await fetch(`${url}/api/session/${sessionId}/prompt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'msg_queued_delete', text: 'testing', delivery: 'steer' }),
      });
      expect(queuedResp.status).toBe(200);
      const delResp = await fetch(`${url}/api/session/${sessionId}/inbox/msg_queued_delete`, {
        method: 'DELETE',
      });
      expect(delResp.status).toBe(204);

      // Release Turn 1; inbox is empty so deliverPending() does not run.
      writeFileSync(`${gatePath}.before-complete`, '');
      await stream.until((evts) => evts.some((e) => e.type === 'session.idle'));

      // Idle switch to (default, bare-2, high), confirm switch-time form, then submit Turn 2.
      const offset = stream.events.length;
      await setAgent(url, sessionId, 'default');
      await setModel(url, sessionId, 'bare-2', 'high');

      await stream.until((evts) => evts.slice(offset).some((e) => e.type === 'form.created'));
      const form = (
        stream.events.slice(offset).find((e) => e.type === 'form.created')!.data as {
          form: { id: string };
        }
      ).form;

      const switchResp = await fetch(`${url}/api/session/${sessionId}/form/${form.id}/reply`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ answer: { decision: 'switch' } }),
      });
      expect(switchResp.status).toBe(204);
      await stream.until((evts) => evts.slice(offset).some((e) => e.type === 'session.model.selected'));

      const turn2Resp = await fetch(`${url}/api/session/${sessionId}/prompt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'turn 2 after idle switch' }),
      });
      expect(turn2Resp.status).toBe(200);

      await stream.until((evts) => evts.slice(offset).some((e) => e.type === 'session.idle'));
      const replies = await assistantReplies(url, sessionId);
      expect(replies[0]).toContain('[mode=default model=bare-2 effort=high]');

      const afterSession = (await (await fetch(`${url}/api/session/${sessionId}`)).json()) as {
        data: { agent?: string; model?: { providerID?: string; id?: string; variant?: string } };
      };
      expect(afterSession.data.agent).toBe('default');
      expect(afterSession.data.model).toEqual({ providerID: 'acp', id: 'bare-2', variant: 'high' });
    } finally {
      writeFileSync(`${gatePath}.before-tool`, '');
      writeFileSync(`${gatePath}.before-complete`, '');
      stream.close();
    }
  });

  it('clears stale mid-turn pendingModel on idle already-selected POST /model short-circuit', async () => {
    const gateDir = mkdtempSync(join(tmpdir(), 'oac-gate-stale-noop-'));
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
    const sessionId = await createSession(url);
    const stream = subscribe(url);
    await stream.ready;
    try {
      const t1 = await fetch(`${url}/api/session/${sessionId}/prompt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'turn 1 on bare-1' }),
      });
      expect(t1.status).toBe(200);
      writeFileSync(`${gatePath}.before-tool`, '');
      await stream.until((evts) => evts.some((e) => e.type === 'session.tool.input.started'));

      // Agent is on bare-1; defer bare-2 mid-turn, finish with empty inbox, then idle-select bare-1.
      await setModel(url, sessionId, 'bare-2', 'low');
      writeFileSync(`${gatePath}.before-complete`, '');
      await stream.until((evts) => evts.some((e) => e.type === 'session.idle'));

      // Idle switch back to bare-1 (already selected on the agent) must clear stale pendingModel=bare-2.
      await setModel(url, sessionId, 'bare-1');
      const t2Reply = await promptAndWaitReply(url, sessionId, 'turn 2 stays on bare-1');
      expect(t2Reply).toContain('[mode=default model=bare-1');
    } finally {
      writeFileSync(`${gatePath}.before-tool`, '');
      writeFileSync(`${gatePath}.before-complete`, '');
      stream.close();
    }
  });

  it('triggers Confirm model change on a resumed session with replayed history after bridge restart', async () => {
    const first = await start({
      FAKE_ACP_MODELS: 'bare',
      FAKE_ACP_MODES: '1',
      FAKE_ACP_CAPS_LOAD_SESSION: '1',
      FAKE_ACP_ECHO_CONFIG_UPDATE: '1',
      FAKE_ACP_COMBO_IN_REPLY: '1',
    });
    const sessionResp = await fetch(`${first.url}/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        agent: 'auto',
        model: { providerID: 'acp', id: 'bare-1' },
      }),
    });
    expect(sessionResp.status).toBe(200);
    const sessionId = ((await sessionResp.json()) as { data: { id: string } }).data.id;
    expect(await promptAndWaitReply(first.url, sessionId, 'turn 1 before restart')).toContain(
      '[mode=auto model=bare-1',
    );
    const firstSession = (await (await fetch(`${first.url}/api/session/${sessionId}`)).json()) as {
      data: { acpSessionId?: string };
    };
    await first.server.close();

    // Restart bridge and resume the session; FAKE_ACP_REPLAY_ON_LOAD populates record.history while record.messages is empty.
    const second = await start(
      {
        FAKE_ACP_MODELS: 'bare',
        FAKE_ACP_MODES: '1',
        FAKE_ACP_CAPS_LOAD_SESSION: '1',
        FAKE_ACP_REPLAY_ON_LOAD: '1',
        FAKE_ACP_ECHO_CONFIG_UPDATE: '1',
        FAKE_ACP_COMBO_IN_REPLY: '1',
      },
      {
        mapPath: first.mapPath,
        resumeSession: firstSession.data.acpSessionId,
        resumeVisibleSessionId: sessionId,
      },
    );

    // Load transcript so session/load replay populates record.history and sticky (auto, bare-1) is hydrated.
    const msgResp = await fetch(`${second.url}/api/session/${sessionId}/message`);
    expect(msgResp.status).toBe(200);
    const resumedSession = (await (await fetch(`${second.url}/api/session/${sessionId}`)).json()) as {
      data: { agent?: string; model?: { providerID?: string; id?: string } };
    };
    expect(resumedSession.data.agent).toBe('auto');
    expect(resumedSession.data.model?.id).toBe('bare-1');

    const stream = subscribe(second.url);
    await stream.ready;
    try {
      await setAgent(second.url, sessionId, 'default');
      await setModel(second.url, sessionId, 'bare-2');

      await stream.until((evts) => evts.some((e) => e.type === 'form.created'));
      const form = (
        stream.events.find((e) => e.type === 'form.created')!.data as {
          form: { id: string; fields: Array<{ description?: string }> };
        }
      ).form;
      expect(form.fields[0]?.description).toBe(
        'Switching mode Auto → Default also changed the model from Bare One to Bare Two.',
      );

      const switchResp = await fetch(`${second.url}/api/session/${sessionId}/form/${form.id}/reply`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ answer: { decision: 'switch' } }),
      });
      expect(switchResp.status).toBe(204);
      await stream.until((evts) => evts.some((e) => e.type === 'session.model.selected'));

      const afterOffset = stream.events.length;
      const promptResp = await fetch(`${second.url}/api/session/${sessionId}/prompt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'turn 2 after restart' }),
      });
      expect(promptResp.status).toBe(200);

      await stream.until((evts) => evts.slice(afterOffset).some((e) => e.type === 'session.idle'));
      expect(stream.events.slice(afterOffset).some((e) => e.type === 'form.created')).toBe(false);
      const replies = await assistantReplies(second.url, sessionId);
      expect(replies[0]).toContain('[mode=default model=bare-2');
    } finally {
      stream.close();
    }
  });

  it('still reconciles mid-turn deferred mode+model on Turn 2 when inbox is empty and no idle switch follows', async () => {
    const gateDir = mkdtempSync(join(tmpdir(), 'oac-gate-defer-keep-'));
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

    const stream = subscribe(url);
    await stream.ready;
    try {
      const turn1Resp = await fetch(`${url}/api/session/${sessionId}/prompt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'turn 1 on default/bare-1' }),
      });
      expect(turn1Resp.status).toBe(200);
      writeFileSync(`${gatePath}.before-tool`, '');
      await stream.until((evts) => evts.some((e) => e.type === 'session.tool.input.started'));

      // Defer mode + model mid-turn without queuing a prompt; confirm switch-time form, then Turn 1 ends.
      const switchOffset = stream.events.length;
      await setAgent(url, sessionId, 'auto');
      await setModel(url, sessionId, 'bare-2', 'high');
      await stream.until((evts) => evts.slice(switchOffset).some((e) => e.type === 'form.created'));
      const form = (
        stream.events.slice(switchOffset).find((e) => e.type === 'form.created')!.data as {
          form: { id: string; fields: Array<{ description?: string }> };
        }
      ).form;
      expect(form.fields[0]?.description).toBe(
        'Switching mode Default → Auto also changed the model from Bare One (low) to Bare Two (high).',
      );
      const switchResp = await fetch(`${url}/api/session/${sessionId}/form/${form.id}/reply`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ answer: { decision: 'switch' } }),
      });
      expect(switchResp.status).toBe(204);
      await stream.until((evts) => evts.slice(switchOffset).some((e) => e.type === 'session.model.selected'));

      writeFileSync(`${gatePath}.before-complete`, '');
      await stream.until((evts) => evts.some((e) => e.type === 'session.idle'));

      // Without any idle switch, Turn 2 must reconcile the deferred (auto, bare-2, high) without a duplicate form.
      const offset = stream.events.length;
      const turn2Resp = await fetch(`${url}/api/session/${sessionId}/prompt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'turn 2 honors deferred switch' }),
      });
      expect(turn2Resp.status).toBe(200);

      await stream.until((evts) => evts.slice(offset).some((e) => e.type === 'session.idle'));
      expect(stream.events.slice(offset).some((e) => e.type === 'form.created')).toBe(false);
      const replies = await assistantReplies(url, sessionId);
      expect(replies[0]).toContain('[mode=auto model=bare-2 effort=high]');
    } finally {
      writeFileSync(`${gatePath}.before-tool`, '');
      writeFileSync(`${gatePath}.before-complete`, '');
      stream.close();
    }
  });

  it('triggers Confirm model change on POST /command for Abort and Continue', async () => {
    const { url } = await start(
      {
        FAKE_ACP_MODELS: 'bare',
        FAKE_ACP_MODES: '1',
        FAKE_ACP_ECHO_CONFIG_UPDATE: '1',
        FAKE_ACP_COMBO_IN_REPLY: '1',
      },
      { pairSwitchWindowMs: 25 },
    );
    const sessionResp = await fetch(`${url}/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        agent: 'default',
        model: { providerID: 'acp', id: 'bare-1' },
      }),
    });
    expect(sessionResp.status).toBe(200);
    const sessionId = ((await sessionResp.json()) as { data: { id: string } }).data.id;
    expect(await promptAndWaitReply(url, sessionId, 'turn 1 baseline')).toContain(
      '[mode=default model=bare-1',
    );

    const stream = subscribe(url);
    await stream.ready;
    try {
      // Abort a slash command after switching mode + model outside pairing window.
      await setAgent(url, sessionId, 'auto');
      await new Promise((resolve) => setTimeout(resolve, 40));
      await setModel(url, sessionId, 'bare-2');
      const abortCmd = await fetch(`${url}/api/session/${sessionId}/command`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'review', text: 'abort me' }),
      });
      expect(abortCmd.status).toBe(204);

      await stream.until((evts) => evts.some((e) => e.type === 'form.created'));
      const form1 = (
        stream.events.find((e) => e.type === 'form.created')!.data as { form: { id: string } }
      ).form;
      expect(
        (
          await fetch(`${url}/api/session/${sessionId}/form/${form1.id}/reply`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ answer: { decision: 'abort' } }),
          })
        ).status,
      ).toBe(204);
      await stream.until((evts) => evts.some((e) => e.type === 'session.idle'));
      expect(await assistantReplies(url, sessionId)).toHaveLength(1);

      // Continue a slash command on (plan, bare-2).
      const offset = stream.events.length;
      await setAgent(url, sessionId, 'plan');
      await new Promise((resolve) => setTimeout(resolve, 40));
      await setModel(url, sessionId, 'bare-2');
      const contCmd = await fetch(`${url}/api/session/${sessionId}/command`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'review', text: 'run me' }),
      });
      expect(contCmd.status).toBe(204);

      await stream.until((evts) => evts.slice(offset).some((e) => e.type === 'form.created'));
      const form2 = (
        stream.events.slice(offset).find((e) => e.type === 'form.created')!.data as {
          form: { id: string };
        }
      ).form;
      expect(
        (
          await fetch(`${url}/api/session/${sessionId}/form/${form2.id}/reply`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ answer: { decision: 'continue' } }),
          })
        ).status,
      ).toBe(204);

      await stream.until((evts) => evts.slice(offset).some((e) => e.type === 'session.idle'));
      const replies = await assistantReplies(url, sessionId);
      expect(replies).toHaveLength(2);
      expect(replies[0]).toContain('/review run me');
      expect(replies[0]).toContain('[mode=plan model=bare-2');
    } finally {
      stream.close();
    }
  });

  it('does not mutate ACP agent config when submit-time confirmation is Aborted after mid-turn deferral', async () => {
    const gateDir = mkdtempSync(join(tmpdir(), 'oac-gate-abort-order-'));
    tempDirs.push(gateDir);
    const gatePath = join(gateDir, 'gate');
    const { url, logs } = await start({
      FAKE_ACP_MODELS: 'bare',
      FAKE_ACP_MODES: '1',
      FAKE_ACP_TOOL: '1',
      FAKE_ACP_GATE: gatePath,
      FAKE_ACP_ECHO_CONFIG_UPDATE: '1',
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

    const stream = subscribe(url);
    await stream.ready;
    try {
      const turn1Resp = await fetch(`${url}/api/session/${sessionId}/prompt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'turn 1 on default/bare-1' }),
      });
      expect(turn1Resp.status).toBe(200);
      writeFileSync(`${gatePath}.before-tool`, '');
      await stream.until((evts) => evts.some((e) => e.type === 'session.tool.input.started'));

      // Explicit mode switch followed later (>1.5s) by model switch mid-turn so submit-time gate owns confirmation.
      await setAgent(url, sessionId, 'auto');
      await new Promise((resolve) => setTimeout(resolve, 1_600));
      await setModel(url, sessionId, 'bare-2', 'high');
      writeFileSync(`${gatePath}.before-complete`, '');
      await stream.until((evts) => evts.some((e) => e.type === 'session.idle'));

      const offset = stream.events.length;
      const logStart = logs.length;
      const turn2Resp = await fetch(`${url}/api/session/${sessionId}/prompt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'turn 2 aborted before reconcile' }),
      });
      expect(turn2Resp.status).toBe(200);

      await stream.until((evts) => evts.slice(offset).some((e) => e.type === 'form.created'));
      const form = (
        stream.events.slice(offset).find((e) => e.type === 'form.created')!.data as {
          form: { id: string };
        }
      ).form;

      expect(
        (
          await fetch(`${url}/api/session/${sessionId}/form/${form.id}/reply`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ answer: { decision: 'abort' } }),
          })
        ).status,
      ).toBe(204);
      await stream.until((evts) => evts.slice(offset).some((e) => e.type === 'session.idle'));

      const sliceLogs = logs.slice(logStart);
      expect(sliceLogs.some((line) => line.includes('reconciled model -> acp/bare-2'))).toBe(false);
      expect(sliceLogs.some((line) => line.includes('restored sticky mode -> auto'))).toBe(false);
    } finally {
      writeFileSync(`${gatePath}.before-tool`, '');
      writeFileSync(`${gatePath}.before-complete`, '');
      stream.close();
    }
  });

  it('enforces confirmation in deliverPending() before running a queued mid-turn prompt', async () => {
    const gateDir = mkdtempSync(join(tmpdir(), 'oac-gate-deliver-confirm-'));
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

    const stream = subscribe(url);
    await stream.ready;
    try {
      const turn1Resp = await fetch(`${url}/api/session/${sessionId}/prompt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'turn 1 running' }),
      });
      expect(turn1Resp.status).toBe(200);
      writeFileSync(`${gatePath}.before-tool`, '');
      await stream.until((evts) => evts.some((e) => e.type === 'session.tool.input.started'));

      // Explicit mode then delayed (>1.5s) model switch + queued Turn 2 while Turn 1 is busy.
      await setAgent(url, sessionId, 'auto');
      await new Promise((resolve) => setTimeout(resolve, 1_600));
      await setModel(url, sessionId, 'bare-2', 'medium');

      const queuedResp = await fetch(`${url}/api/session/${sessionId}/prompt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'queued turn 2 must confirm', delivery: 'steer' }),
      });
      expect(queuedResp.status).toBe(200);

      const offset = stream.events.length;
      writeFileSync(`${gatePath}.before-complete`, '');

      await stream.until((evts) => evts.slice(offset).some((e) => e.type === 'form.created'));
      const form = (
        stream.events.slice(offset).find((e) => e.type === 'form.created')!.data as {
          form: { id: string };
        }
      ).form;

      // Queued prompt must NOT have run yet before form resolution.
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(await assistantReplies(url, sessionId)).toHaveLength(1);

      const afterReplyOffset = stream.events.length;
      expect(
        (
          await fetch(`${url}/api/session/${sessionId}/form/${form.id}/reply`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ answer: { decision: 'continue' } }),
          })
        ).status,
      ).toBe(204);

      await stream.until((evts) => evts.slice(afterReplyOffset).some((e) => e.type === 'session.idle'));
      const replies = await assistantReplies(url, sessionId);
      expect(replies).toHaveLength(2);
      expect(replies[0]).toContain('[mode=auto model=bare-2 effort=medium]');
    } finally {
      writeFileSync(`${gatePath}.before-tool`, '');
      writeFileSync(`${gatePath}.before-complete`, '');
      stream.close();
    }
  });

  it('prompts at switch time on idle paired /agent + /model and handles Keep, Esc, /interrupt, and Switch without duplicate prompt form', async () => {
    const { url, logs } = await start({
      FAKE_ACP_MODELS: 'bare',
      FAKE_ACP_MODES: '1',
      FAKE_ACP_ECHO_CONFIG_UPDATE: '1',
      FAKE_ACP_COMBO_IN_REPLY: '1',
    });
    const sessionResp = await fetch(`${url}/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        agent: 'default',
        model: { providerID: 'acp', id: 'bare-1' },
      }),
    });
    expect(sessionResp.status).toBe(200);
    const sessionId = ((await sessionResp.json()) as { data: { id: string } }).data.id;
    expect(await promptAndWaitReply(url, sessionId, 'turn 1 baseline')).toContain(
      '[mode=default model=bare-1',
    );

    const stream = subscribe(url);
    await stream.ready;
    try {
      // 1) Paired idle switch (default -> auto, bare-1 -> bare-2 high): Keep Bare One
      const offset1 = stream.events.length;
      const logStart1 = logs.length;
      await setAgent(url, sessionId, 'auto');
      await setModel(url, sessionId, 'bare-2', 'high');

      await stream.until((evts) => evts.slice(offset1).some((e) => e.type === 'form.created'));
      const form1 = (
        stream.events.slice(offset1).find((e) => e.type === 'form.created')!.data as {
          form: {
            id: string;
            title: string;
            metadata?: { kind?: string };
            fields: Array<{
              key: string;
              default?: unknown;
              description?: string;
              options?: Array<{ value: string; label: string }>;
            }>;
          };
        }
      ).form;

      expect(form1.title).toBe('Confirm model change');
      expect(form1.metadata?.kind).toBe('mcp-elicitation');
      expect(form1.fields[0]?.default).toBeUndefined();
      expect(form1.fields[0]?.description).toBe(
        'Switching mode Default → Auto also changed the model from Bare One to Bare Two (high).',
      );
      expect(form1.fields[0]?.options?.map((o) => ({ value: o.value, label: o.label }))).toEqual([
        { value: 'keep', label: 'Keep Bare One' },
        { value: 'switch', label: 'Switch to Bare Two (high)' },
      ]);
      // Must NOT emit session.model.selected or mutate ACP agent while waiting.
      expect(stream.events.slice(offset1).some((e) => e.type === 'session.model.selected')).toBe(false);
      expect(logs.slice(logStart1).some((l) => l.includes('set_config_option model=bare-2'))).toBe(false);
      expect(logs.slice(logStart1).some((l) => /set effort=default|effort -> default/.test(l))).toBe(false);

      expect(
        (
          await fetch(`${url}/api/session/${sessionId}/form/${form1.id}/reply`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ answer: { decision: 'keep' } }),
          })
        ).status,
      ).toBe(204);

      await stream.until(
        (evts) =>
          evts.slice(offset1).some((e) => e.type === 'form.replied') &&
          evts
            .slice(offset1)
            .filter((e) => e.type === 'session.model.selected')
            .length >= 2,
      );
      const modelEvents1 = stream.events
        .slice(offset1)
        .filter((e) => e.type === 'session.model.selected')
        .map((e) => (e.data as { model?: { id?: string } }).model?.id);
      expect(modelEvents1).toEqual(['bare-2', 'bare-1']);
      expect(logs.slice(logStart1).some((l) => l.includes('set_config_option model=bare-2'))).toBe(false);
      expect(logs.slice(logStart1).some((l) => /set effort=default|effort -> default/.test(l))).toBe(false);

      const sessionAfterKeep = (await (await fetch(`${url}/api/session/${sessionId}`)).json()) as {
        data: { agent?: string; model?: { id?: string; variant?: string } };
      };
      expect(sessionAfterKeep.data.agent).toBe('auto');
      expect(sessionAfterKeep.data.model?.id).toBe('bare-1');

      const afterKeepOffset = stream.events.length;
      expect(await promptAndWaitReply(url, sessionId, 'after keep')).toContain('[mode=auto model=bare-1');
      expect(stream.events.slice(afterKeepOffset).some((e) => e.type === 'form.created')).toBe(false);

      // 2) Esc (DELETE /form/:fid) keeps Bare One
      const offset2 = stream.events.length;
      await setAgent(url, sessionId, 'plan');
      await setModel(url, sessionId, 'bare-2');
      await stream.until((evts) => evts.slice(offset2).some((e) => e.type === 'form.created'));
      const form2 = (
        stream.events.slice(offset2).find((e) => e.type === 'form.created')!.data as { form: { id: string } }
      ).form;
      expect((await fetch(`${url}/api/session/${sessionId}/form/${form2.id}`, { method: 'DELETE' })).status).toBe(
        204,
      );
      await stream.until(
        (evts) =>
          evts.slice(offset2).some((e) => e.type === 'form.cancelled') &&
          evts
            .slice(offset2)
            .filter((e) => e.type === 'session.model.selected')
            .length >= 2,
      );
      const afterEscOffset = stream.events.length;
      expect(await promptAndWaitReply(url, sessionId, 'after esc')).toContain('[mode=plan model=bare-1');
      expect(stream.events.slice(afterEscOffset).some((e) => e.type === 'form.created')).toBe(false);

      // 3) /interrupt keeps Bare One
      const offset3 = stream.events.length;
      await setAgent(url, sessionId, 'default');
      await setModel(url, sessionId, 'bare-2');
      await stream.until((evts) => evts.slice(offset3).some((e) => e.type === 'form.created'));
      expect((await fetch(`${url}/api/session/${sessionId}/interrupt`, { method: 'POST' })).status).toBe(200);
      await stream.until(
        (evts) =>
          evts.slice(offset3).some((e) => e.type === 'form.cancelled') &&
          evts
            .slice(offset3)
            .filter((e) => e.type === 'session.model.selected')
            .length >= 2,
      );
      const sessionAfterInt = (await (await fetch(`${url}/api/session/${sessionId}`)).json()) as {
        data: { agent?: string; model?: { id?: string } };
      };
      expect(sessionAfterInt.data.agent).toBe('default');
      expect(sessionAfterInt.data.model?.id).toBe('bare-1');

      // 4) Switch to Bare Two (high): applies on ACP agent and avoids duplicate form on POST /prompt
      const offset4 = stream.events.length;
      await setAgent(url, sessionId, 'auto');
      await setModel(url, sessionId, 'bare-2', 'high');
      await stream.until((evts) => evts.slice(offset4).some((e) => e.type === 'form.created'));
      const form4 = (
        stream.events.slice(offset4).find((e) => e.type === 'form.created')!.data as { form: { id: string } }
      ).form;
      expect(stream.events.slice(offset4).some((e) => e.type === 'session.model.selected')).toBe(false);

      expect(
        (
          await fetch(`${url}/api/session/${sessionId}/form/${form4.id}/reply`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ answer: { decision: 'switch' } }),
          })
        ).status,
      ).toBe(204);

      await stream.until(
        (evts) =>
          evts.slice(offset4).some((e) => e.type === 'form.replied') &&
          evts.slice(offset4).some((e) => e.type === 'session.model.selected'),
      );
      const sessionAfterSwitch = (await (await fetch(`${url}/api/session/${sessionId}`)).json()) as {
        data: { agent?: string; model?: { id?: string; variant?: string } };
      };
      expect(sessionAfterSwitch.data.agent).toBe('auto');
      expect(sessionAfterSwitch.data.model).toMatchObject({ id: 'bare-2', variant: 'high' });

      const afterSwitchOffset = stream.events.length;
      expect(await promptAndWaitReply(url, sessionId, 'after switch')).toContain(
        '[mode=auto model=bare-2 effort=high]',
      );
      expect(stream.events.slice(afterSwitchOffset).some((e) => e.type === 'form.created')).toBe(false);
    } finally {
      stream.close();
    }
  });

  it('triggers switch-time form mid-turn alongside active permission prompt without mutating running turn', async () => {
    const { url, logs } = await start({
      FAKE_ACP_MODELS: 'bare',
      FAKE_ACP_MODES: '1',
      FAKE_ACP_PERMISSION: 'allow',
      FAKE_ACP_ECHO_CONFIG_UPDATE: '1',
      FAKE_ACP_COMBO_IN_REPLY: '1',
    });
    const sessionResp = await fetch(`${url}/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        agent: 'default',
        model: { providerID: 'acp', id: 'bare-1' },
      }),
    });
    expect(sessionResp.status).toBe(200);
    const sessionId = ((await sessionResp.json()) as { data: { id: string } }).data.id;

    const stream = subscribe(url);
    await stream.ready;
    try {
      const turn1Resp = await fetch(`${url}/api/session/${sessionId}/prompt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'turn 1 with permission' }),
      });
      expect(turn1Resp.status).toBe(200);

      await stream.until((evts) => evts.some((e) => e.type === 'permission.asked'));
      const perm = (
        stream.events.find((e) => e.type === 'permission.asked')!.data as { id: string }
      );

      // Switch mode + model while Turn 1 and permission are active.
      const offset = stream.events.length;
      const logStart = logs.length;
      await setAgent(url, sessionId, 'auto');
      await setModel(url, sessionId, 'bare-2', 'high');

      await stream.until((evts) => evts.slice(offset).some((e) => e.type === 'form.created'));
      const form = (
        stream.events.slice(offset).find((e) => e.type === 'form.created')!.data as {
          form: { id: string; fields: Array<{ options?: Array<{ value: string }> }> };
        }
      ).form;
      expect(form.fields[0]?.options?.map((o) => o.value)).toEqual(['keep', 'switch']);
      expect(logs.slice(logStart).some((l) => l.includes('set_config_option model=bare-2'))).toBe(false);

      // Resolve switch-time form with 'switch' while Turn 1 is STILL busy -> must defer to pendingModel.
      expect(
        (
          await fetch(`${url}/api/session/${sessionId}/form/${form.id}/reply`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ answer: { decision: 'switch' } }),
          })
        ).status,
      ).toBe(204);
      await stream.until((evts) => evts.slice(offset).some((e) => e.type === 'form.replied'));
      expect(logs.slice(logStart).some((l) => l.includes('set_config_option model=bare-2'))).toBe(false);

      // Approve permission -> Turn 1 finishes on original (default, bare-1).
      expect(
        (
          await fetch(`${url}/api/session/${sessionId}/permission/${perm.id}/reply`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ decision: 'once' }),
          })
        ).status,
      ).toBe(204);
      await stream.until((evts) => evts.slice(offset).some((e) => e.type === 'session.idle'));

      const repliesAfterTurn1 = await assistantReplies(url, sessionId);
      expect(repliesAfterTurn1[0]).toContain('[mode=default model=bare-1');

      // Turn 2 runs on deferred (auto, bare-2, high) without a duplicate form.
      const turn2Offset = stream.events.length;
      const turn2Resp = await fetch(`${url}/api/session/${sessionId}/prompt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'turn 2 after mid-turn switch' }),
      });
      expect(turn2Resp.status).toBe(200);
      await stream.until((evts) => evts.slice(turn2Offset).some((e) => e.type === 'permission.asked'));
      const perm2 = (
        stream.events.slice(turn2Offset).find((e) => e.type === 'permission.asked')!.data as { id: string }
      );
      expect(
        (
          await fetch(`${url}/api/session/${sessionId}/permission/${perm2.id}/reply`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ decision: 'once' }),
          })
        ).status,
      ).toBe(204);
      await stream.until((evts) => evts.slice(turn2Offset).some((e) => e.type === 'session.idle'));
      const repliesAfterTurn2 = await assistantReplies(url, sessionId);
      expect(repliesAfterTurn2[0]).toContain('[mode=auto model=bare-2 effort=high]');
      expect(stream.events.slice(turn2Offset).some((e) => e.type === 'form.created')).toBe(false);

      // Turn 3: mid-turn Keep when baseline omitted variant must NOT schedule effort=default on turn end.
      await setModel(url, sessionId, 'bare-2');
      const turn3Offset = stream.events.length;
      const turn3LogStart = logs.length;
      const turn3Resp = await fetch(`${url}/api/session/${sessionId}/prompt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'turn 3 mid-turn keep omitted variant' }),
      });
      expect(turn3Resp.status).toBe(200);
      await stream.until((evts) => evts.slice(turn3Offset).some((e) => e.type === 'permission.asked'));
      const perm3 = (
        stream.events.slice(turn3Offset).find((e) => e.type === 'permission.asked')!.data as { id: string }
      );
      await setAgent(url, sessionId, 'default');
      await setModel(url, sessionId, 'bare-1');
      await stream.until((evts) => evts.slice(turn3Offset).some((e) => e.type === 'form.created'));
      const form3 = (
        stream.events.slice(turn3Offset).find((e) => e.type === 'form.created')!.data as { form: { id: string } }
      ).form;
      expect(
        (
          await fetch(`${url}/api/session/${sessionId}/form/${form3.id}/reply`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ answer: { decision: 'keep' } }),
          })
        ).status,
      ).toBe(204);
      await stream.until((evts) => evts.slice(turn3Offset).some((e) => e.type === 'form.replied'));
      expect(
        (
          await fetch(`${url}/api/session/${sessionId}/permission/${perm3.id}/reply`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ decision: 'once' }),
          })
        ).status,
      ).toBe(204);
      await stream.until((evts) => evts.slice(turn3Offset).some((e) => e.type === 'session.idle'));
      expect(
        logs.slice(turn3LogStart).some((l) => /set effort=default|effort -> default/.test(l)),
      ).toBe(false);
    } finally {
      stream.close();
    }
  });

  it('gates POST /prompt and deliverPending() while switch-time FormPrompt is open (Keep, Switch, Esc)', async () => {
    const gateDir = mkdtempSync(join(tmpdir(), 'oac-gate-switch-prompt-'));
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
    const sessionId = await createSession(url);
    writeFileSync(`${gatePath}.before-tool`, '');
    writeFileSync(`${gatePath}.before-complete`, '');
    expect(await promptAndWaitReply(url, sessionId, 'turn 1 baseline')).toContain(
      '[mode=default model=bare-1',
    );

    const stream = subscribe(url);
    await stream.ready;
    try {
      // 1) Idle: POST /prompt arrives immediately after paired /agent + /model while form is open -> Keep runs on bare-1
      const offset1 = stream.events.length;
      await setAgent(url, sessionId, 'auto');
      await setModel(url, sessionId, 'bare-2');
      const p1 = await fetch(`${url}/api/session/${sessionId}/prompt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'prompt waiting on keep' }),
      });
      expect(p1.status).toBe(200);
      await stream.until((evts) => evts.slice(offset1).some((e) => e.type === 'form.created'));
      const f1 = (
        stream.events.slice(offset1).find((e) => e.type === 'form.created')!.data as { form: { id: string } }
      ).form;
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(await assistantReplies(url, sessionId)).toHaveLength(1);

      expect(
        (
          await fetch(`${url}/api/session/${sessionId}/form/${f1.id}/reply`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ answer: { decision: 'keep' } }),
          })
        ).status,
      ).toBe(204);
      await stream.until((evts) => evts.slice(offset1).some((e) => e.type === 'session.idle'));
      expect((await assistantReplies(url, sessionId))[0]).toContain('[mode=auto model=bare-1');

      // 2b) Idle: POST /prompt waiting while form is open AND a follow-up prompt is queued in pendingInbox
      //     -> Esc cancels waiting prompt cleanly without firing the queued follow-up.
      const offset2 = stream.events.length;
      await setAgent(url, sessionId, 'plan');
      await setModel(url, sessionId, 'bare-2');
      const p2 = await fetch(`${url}/api/session/${sessionId}/prompt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'prompt waiting on esc' }),
      });
      expect(p2.status).toBe(200);
      await stream.until((evts) => evts.slice(offset2).some((e) => e.type === 'form.created'));
      const queuedWhileWaiting = await fetch(`${url}/api/session/${sessionId}/prompt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'queued behind cancelled prompt', delivery: 'steer' }),
      });
      expect(queuedWhileWaiting.status).toBe(200);
      await stream.until((evts) => evts.slice(offset2).some((e) => e.type === 'session.inbox.enqueued'));
      const afterEnqueueOffset = stream.events.length;
      const f2 = (
        stream.events.slice(offset2).find((e) => e.type === 'form.created')!.data as { form: { id: string } }
      ).form;
      expect((await fetch(`${url}/api/session/${sessionId}/form/${f2.id}`, { method: 'DELETE' })).status).toBe(
        204,
      );
      await stream.until((evts) => evts.slice(offset2).some((e) => e.type === 'session.idle'));
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(stream.events.slice(offset2).some((e) => e.type === 'session.execution.interrupted')).toBe(true);
      expect(stream.events.slice(afterEnqueueOffset).some((e) => e.type === 'session.inbox.delivered')).toBe(
        false,
      );
      expect(await assistantReplies(url, sessionId)).toHaveLength(2);
      const inboxBody = (await (await fetch(`${url}/api/session/${sessionId}/inbox`)).json()) as {
        data: Array<{ id: string }>;
      };
      expect(inboxBody.data).toHaveLength(1);
      expect(
        (await fetch(`${url}/api/session/${sessionId}/inbox/${inboxBody.data[0]!.id}`, { method: 'DELETE' }))
          .status,
      ).toBe(204);

      // 3) Mid-turn: queued Turn 4 via deliverPending() awaits open switch-time form -> Switch runs on bare-2
      rmSync(`${gatePath}.before-tool`, { force: true });
      rmSync(`${gatePath}.before-complete`, { force: true });
      const offset3 = stream.events.length;
      const busyTurn = await fetch(`${url}/api/session/${sessionId}/prompt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'busy turn holding gate' }),
      });
      expect(busyTurn.status).toBe(200);
      writeFileSync(`${gatePath}.before-tool`, '');
      await stream.until((evts) => evts.slice(offset3).some((e) => e.type === 'session.tool.input.started'));

      await setAgent(url, sessionId, 'default');
      await setModel(url, sessionId, 'bare-2', 'high');
      await stream.until((evts) => evts.slice(offset3).some((e) => e.type === 'form.created'));
      const f3 = (
        stream.events.slice(offset3).find((e) => e.type === 'form.created')!.data as { form: { id: string } }
      ).form;

      const queuedTurn = await fetch(`${url}/api/session/${sessionId}/prompt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'msg_queued_switch', text: 'queued awaiting switch form', delivery: 'steer' }),
      });
      expect(queuedTurn.status).toBe(200);
      await stream.until(
        (evts) =>
          evts
            .slice(offset3)
            .some((e) => e.type === 'session.inbox.enqueued' && e.data['inboxID'] === 'msg_queued_switch'),
      );
      const afterQueuedOffset3 = stream.events.length;

      writeFileSync(`${gatePath}.before-complete`, '');
      await stream.until((evts) => evts.slice(offset3).some((e) => e.type === 'session.idle'));
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(stream.events.slice(afterQueuedOffset3).some((e) => e.type === 'session.inbox.delivered')).toBe(
        false,
      );
      expect(await assistantReplies(url, sessionId)).toHaveLength(3);
      const pendingBeforeSwitch = (await (await fetch(`${url}/api/session/${sessionId}/inbox`)).json()) as {
        data: Array<{ id: string }>;
      };
      expect(pendingBeforeSwitch.data).toHaveLength(1);

      const afterSwitchOffset = stream.events.length;
      expect(
        (
          await fetch(`${url}/api/session/${sessionId}/form/${f3.id}/reply`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ answer: { decision: 'switch' } }),
          })
        ).status,
      ).toBe(204);

      await stream.until(
        (evts) =>
          evts.slice(afterSwitchOffset).some((e) => e.type === 'session.inbox.delivered') &&
          evts.slice(afterSwitchOffset).some((e) => e.type === 'session.idle'),
      );
      const finalReplies = await assistantReplies(url, sessionId);
      expect(finalReplies).toHaveLength(4);
      expect(finalReplies[0]).toContain('[mode=default model=bare-2 effort=high]');
      const pendingAfterSwitch = (await (await fetch(`${url}/api/session/${sessionId}/inbox`)).json()) as {
        data: unknown[];
      };
      expect(pendingAfterSwitch.data).toHaveLength(0);
    } finally {
      writeFileSync(`${gatePath}.before-tool`, '');
      writeFileSync(`${gatePath}.before-complete`, '');
      stream.close();
    }
  });

  it('keeps queued prompt in inbox with explicit notice when Esc cancels deliverPending() switch-time form', async () => {
    const gateDir = mkdtempSync(join(tmpdir(), 'oac-gate-deliver-esc-'));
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
    const sessionId = await createSession(url);
    writeFileSync(`${gatePath}.before-tool`, '');
    writeFileSync(`${gatePath}.before-complete`, '');
    expect(await promptAndWaitReply(url, sessionId, 'turn 1 baseline')).toContain(
      '[mode=default model=bare-1',
    );

    const stream = subscribe(url);
    await stream.ready;
    try {
      rmSync(`${gatePath}.before-tool`, { force: true });
      rmSync(`${gatePath}.before-complete`, { force: true });
      const offset = stream.events.length;
      const busyTurn = await fetch(`${url}/api/session/${sessionId}/prompt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'turn 2 holding gate' }),
      });
      expect(busyTurn.status).toBe(200);
      writeFileSync(`${gatePath}.before-tool`, '');
      await stream.until((evts) => evts.slice(offset).some((e) => e.type === 'session.tool.input.started'));

      await setAgent(url, sessionId, 'auto');
      await setModel(url, sessionId, 'bare-2', 'high');
      await stream.until((evts) => evts.slice(offset).some((e) => e.type === 'form.created'));
      const form = (
        stream.events.slice(offset).find((e) => e.type === 'form.created')!.data as { form: { id: string } }
      ).form;

      const queuedResp = await fetch(`${url}/api/session/${sessionId}/prompt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'msg_kept_on_esc', text: 'queued prompt kept on esc', delivery: 'steer' }),
      });
      expect(queuedResp.status).toBe(200);
      await stream.until(
        (evts) =>
          evts
            .slice(offset)
            .some((e) => e.type === 'session.inbox.enqueued' && e.data['inboxID'] === 'msg_kept_on_esc'),
      );
      const afterEnqueueOffset = stream.events.length;

      // Turn 2 completes while form is still open: deliverPending() blocks on the form without dequeuing.
      writeFileSync(`${gatePath}.before-complete`, '');
      await stream.until((evts) => evts.slice(offset).some((e) => e.type === 'session.idle'));
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(stream.events.slice(afterEnqueueOffset).some((e) => e.type === 'session.inbox.delivered')).toBe(
        false,
      );

      // Press Esc on the switch-time form while deliverPending() is blocked on it.
      const escOffset = stream.events.length;
      expect((await fetch(`${url}/api/session/${sessionId}/form/${form.id}`, { method: 'DELETE' })).status).toBe(
        204,
      );
      await stream.until(
        (evts) =>
          evts.slice(escOffset).some((e) => e.type === 'form.cancelled') &&
          evts
            .slice(escOffset)
            .some(
              (e) =>
                e.type === 'session.synthetic' &&
                String((e.data as { description?: string }).description ?? '').includes(
                  'queued prompt kept in inbox',
                ),
            ),
      );
      await new Promise((resolve) => setTimeout(resolve, 60));

      expect(stream.events.slice(afterEnqueueOffset).some((e) => e.type === 'session.inbox.delivered')).toBe(
        false,
      );
      expect(await assistantReplies(url, sessionId)).toHaveLength(2);

      const keptInbox = (await (await fetch(`${url}/api/session/${sessionId}/inbox`)).json()) as {
        data: Array<{ id: string; payload?: { text?: string } }>;
      };
      expect(keptInbox.data).toHaveLength(1);
      expect(keptInbox.data[0]?.id).toBe('msg_kept_on_esc');

      const sessionAfterEsc = (await (await fetch(`${url}/api/session/${sessionId}`)).json()) as {
        data: { agent?: string; model?: { id?: string } };
      };
      expect(sessionAfterEsc.data.agent).toBe('auto');
      expect(sessionAfterEsc.data.model?.id).toBe('bare-1');

      // Steering the kept inbox item while idle delivers it on the kept model.
      const steerOffset = stream.events.length;
      expect(
        (
          await fetch(`${url}/api/session/${sessionId}/inbox/msg_kept_on_esc`, {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ delivery: 'steer' }),
          })
        ).status,
      ).toBe(204);
      await stream.until(
        (evts) =>
          evts.slice(steerOffset).some((e) => e.type === 'session.inbox.delivered') &&
          evts.slice(steerOffset).some((e) => e.type === 'session.idle'),
      );
      const repliesAfterSteer = await assistantReplies(url, sessionId);
      expect(repliesAfterSteer).toHaveLength(3);
      expect(repliesAfterSteer[0]).toContain('[mode=auto model=bare-1');
      const inboxAfterSteer = (await (await fetch(`${url}/api/session/${sessionId}/inbox`)).json()) as {
        data: unknown[];
      };
      expect(inboxAfterSteer.data).toHaveLength(0);

      // Deleting the last queued item while deliverPending() is blocked suppresses the kept-in-inbox notice on Esc.
      rmSync(`${gatePath}.before-tool`, { force: true });
      rmSync(`${gatePath}.before-complete`, { force: true });
      const delOffset = stream.events.length;
      const busyBeforeDelete = await fetch(`${url}/api/session/${sessionId}/prompt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'turn 4 before mid-form delete' }),
      });
      expect(busyBeforeDelete.status).toBe(200);
      writeFileSync(`${gatePath}.before-tool`, '');
      await stream.until((evts) => evts.slice(delOffset).some((e) => e.type === 'session.tool.input.started'));
      await setAgent(url, sessionId, 'default');
      await setModel(url, sessionId, 'bare-2');
      await stream.until((evts) => evts.slice(delOffset).some((e) => e.type === 'form.created'));
      const form4 = (
        stream.events.slice(delOffset).find((e) => e.type === 'form.created')!.data as { form: { id: string } }
      ).form;
      expect(
        (
          await fetch(`${url}/api/session/${sessionId}/prompt`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id: 'msg_deleted_mid_form', text: 'deleted while blocked', delivery: 'steer' }),
          })
        ).status,
      ).toBe(200);
      await stream.until(
        (evts) =>
          evts
            .slice(delOffset)
            .some((e) => e.type === 'session.inbox.enqueued' && e.data['inboxID'] === 'msg_deleted_mid_form'),
      );
      writeFileSync(`${gatePath}.before-complete`, '');
      await stream.until((evts) => evts.slice(delOffset).some((e) => e.type === 'session.idle'));
      expect(
        (await fetch(`${url}/api/session/${sessionId}/inbox/msg_deleted_mid_form`, { method: 'DELETE' })).status,
      ).toBe(204);
      const escAfterDelOffset = stream.events.length;
      expect((await fetch(`${url}/api/session/${sessionId}/form/${form4.id}`, { method: 'DELETE' })).status).toBe(
        204,
      );
      await stream.until((evts) => evts.slice(escAfterDelOffset).some((e) => e.type === 'form.cancelled'));
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(
        stream.events
          .slice(escAfterDelOffset)
          .some(
            (e) =>
              e.type === 'session.synthetic' &&
              String((e.data as { description?: string }).description ?? '').includes(
                'queued prompt kept in inbox',
              ),
          ),
      ).toBe(false);
    } finally {
      writeFileSync(`${gatePath}.before-tool`, '');
      writeFileSync(`${gatePath}.before-complete`, '');
      stream.close();
    }
  });

  it('supersedes open switch-time form on rapid /agent or explicit /model, deduplicates re-posts, and skips switch-time form outside pairing window', async () => {
    const { url } = await start(
      {
        FAKE_ACP_MODELS: 'bare',
        FAKE_ACP_MODES: '1',
        FAKE_ACP_ECHO_CONFIG_UPDATE: '1',
        FAKE_ACP_COMBO_IN_REPLY: '1',
      },
      { pairSwitchWindowMs: 80 },
    );
    const sessionResp = await fetch(`${url}/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        agent: 'default',
        model: { providerID: 'acp', id: 'bare-1' },
      }),
    });
    expect(sessionResp.status).toBe(200);
    const sessionId = ((await sessionResp.json()) as { data: { id: string } }).data.id;
    expect(await promptAndWaitReply(url, sessionId, 'turn 1 baseline')).toContain(
      '[mode=default model=bare-1',
    );

    const stream = subscribe(url);
    await stream.ready;
    try {
      // 1) Duplicate POST /model re-post keeps the same switch-time form open without creating a 2nd form.
      const off1 = stream.events.length;
      await setAgent(url, sessionId, 'auto');
      await setModel(url, sessionId, 'bare-2', 'medium');
      await stream.until((evts) => evts.slice(off1).some((e) => e.type === 'form.created'));
      const form1 = (
        stream.events.slice(off1).find((e) => e.type === 'form.created')!.data as { form: { id: string } }
      ).form;

      await setModel(url, sessionId, 'bare-2', 'medium');
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(stream.events.slice(off1).filter((e) => e.type === 'form.created')).toHaveLength(1);
      expect(stream.events.slice(off1).some((e) => e.type === 'form.cancelled')).toBe(false);

      // 2) Invalid POST /agent (400) must NOT supersede open form1, whereas valid rapid POST /agent does.
      const badAgentResp = await fetch(`${url}/api/session/${sessionId}/agent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ agent: 'nonexistent-mode' }),
      });
      expect(badAgentResp.status).toBe(400);
      expect(stream.events.slice(off1).some((e) => e.type === 'form.cancelled')).toBe(false);

      // Rapid valid POST /agent supersedes form1 cleanly without emitting session.model.selected,
      // and paired POST /model opens a fresh form for the new mode.
      await setAgent(url, sessionId, 'plan');
      await stream.until((evts) => evts.slice(off1).some((e) => e.type === 'form.cancelled'));
      expect(stream.events.slice(off1).some((e) => e.type === 'session.model.selected')).toBe(false);

      const off2 = stream.events.length;
      await setModel(url, sessionId, 'bare-2');
      await stream.until((evts) => evts.slice(off2).some((e) => e.type === 'form.created'));
      const form2 = (
        stream.events.slice(off2).find((e) => e.type === 'form.created')!.data as {
          form: { id: string; fields: Array<{ description?: string }> };
        }
      ).form;
      expect(form2.id).not.toBe(form1.id);
      expect(form2.fields[0]?.description).toBe(
        'Switching mode Default → Plan also changed the model from Bare One to Bare Two.',
      );

      // 3) Superseding an open switch-time form while POST /prompt is awaiting it continues onto the new selection cleanly.
      const offPromptSup = stream.events.length;
      const waitingPromptResp = await fetch(`${url}/api/session/${sessionId}/prompt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'waiting across supersede' }),
      });
      expect(waitingPromptResp.status).toBe(200);
      await setModel(url, sessionId, 'bare-2', 'low');
      await stream.until(
        (evts) =>
          evts.slice(offPromptSup).some((e) => e.type === 'form.cancelled') &&
          evts.slice(offPromptSup).some((e) => e.type === 'session.idle'),
      );
      expect((await assistantReplies(url, sessionId))[0]).toContain('[mode=plan model=bare-2 effort=low]');
      const pendingAfterExplicit = (await (await fetch(`${url}/api/session/${sessionId}/form`)).json()) as {
        data: unknown[];
      };
      expect(pendingAfterExplicit.data).toHaveLength(0);

      // 4) Explicit /models pick > pairSwitchWindowMs after POST /agent does NOT pop a switch-time form.
      await setAgent(url, sessionId, 'default');
      await setModel(url, sessionId, 'bare-1');
      await setAgent(url, sessionId, 'auto');
      await new Promise((resolve) => setTimeout(resolve, 110));
      const offLate = stream.events.length;
      await setModel(url, sessionId, 'bare-2');
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(stream.events.slice(offLate).some((e) => e.type === 'form.created')).toBe(false);
    } finally {
      stream.close();
    }
  });

  it('applies mid-turn POST /agent live on mid-turn-capable agents and suppresses subsequent permissions in the same turn', async () => {
    const { url } = await start({
      FAKE_ACP_MODELS: 'bare',
      FAKE_ACP_MODES: '1',
      FAKE_ACP_ECHO_CONFIG_UPDATE: '1',
      FAKE_ACP_MID_TURN_CONFIG: 'mode-only-allow',
      FAKE_ACP_PERMISSION_BY_MODE: '1',
      FAKE_ACP_PERMISSION_STEPS: '2',
      FAKE_ACP_COMBO_IN_REPLY: '1',
    });
    const sessionResp = await fetch(`${url}/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        agent: 'default',
        model: { providerID: 'acp', id: 'bare-1' },
      }),
    });
    expect(sessionResp.status).toBe(200);
    const sessionId = ((await sessionResp.json()) as { data: { id: string } }).data.id;

    const stream = subscribe(url);
    await stream.ready;
    try {
      const turn1Resp = await fetch(`${url}/api/session/${sessionId}/prompt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'two-step turn' }),
      });
      expect(turn1Resp.status).toBe(200);

      await stream.until((evts) => evts.some((e) => e.type === 'permission.asked'));
      const perm1 = stream.events.find((e) => e.type === 'permission.asked')!.data as { id: string };

      // Switch to auto mid-turn while paused on step 1 permission -> must apply immediately.
      await setAgent(url, sessionId, 'auto');
      await stream.until((evts) => evts.some((e) => e.type === 'session.agent.selected'));

      const midSession = (await (await fetch(`${url}/api/session/${sessionId}`)).json()) as {
        data: { agent?: string };
      };
      expect(midSession.data.agent).toBe('auto');

      // Approve step 1 -> step 2 in the SAME turn must skip permission.asked.
      expect(
        (
          await fetch(`${url}/api/session/${sessionId}/permission/${perm1.id}/reply`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ decision: 'once' }),
          })
        ).status,
      ).toBe(204);

      await stream.until((evts) => evts.some((e) => e.type === 'session.idle'));
      expect(stream.events.filter((e) => e.type === 'permission.asked')).toHaveLength(1);

      const replies = await assistantReplies(url, sessionId);
      expect(replies[0]).toContain('AUTO_STEP_2 mode=auto');
      expect(replies[0]).toContain('[mode=auto model=bare-1');
    } finally {
      stream.close();
    }
  });

  it('keeps UI honest on mid-turn mode rejection and flushes pendingMode on empty-inbox turn end', async () => {
    const { url, mapPath, logs } = await start({
      FAKE_ACP_MODELS: 'bare',
      FAKE_ACP_MODES: '1',
      FAKE_ACP_ECHO_CONFIG_UPDATE: '1',
      FAKE_ACP_MID_TURN_CONFIG: 'reject',
      FAKE_ACP_PERMISSION_BY_MODE: '1',
      FAKE_ACP_PERMISSION_STEPS: '2',
      FAKE_ACP_COMBO_IN_REPLY: '1',
    });
    const sessionResp = await fetch(`${url}/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        agent: 'default',
        model: { providerID: 'acp', id: 'bare-1' },
      }),
    });
    expect(sessionResp.status).toBe(200);
    const sessionId = ((await sessionResp.json()) as { data: { id: string } }).data.id;

    const stream = subscribe(url);
    await stream.ready;
    try {
      const turn1Resp = await fetch(`${url}/api/session/${sessionId}/prompt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'two-step turn on rejecting agent' }),
      });
      expect(turn1Resp.status).toBe(200);

      await stream.until((evts) => evts.some((e) => e.type === 'permission.asked'));
      const perm1 = stream.events.find((e) => e.type === 'permission.asked')!.data as { id: string };

      // Switch to auto mid-turn -> agent rejects, so UI/session.agent snaps back to 'default' via
      // reconciling session.agent.selected events until turn end.
      await setAgent(url, sessionId, 'auto');
      await stream.until((evts) => evts.some((e) => e.type === 'session.synthetic'));
      const midSelected = stream.events
        .filter((e) => e.type === 'session.agent.selected')
        .map((e) => e.data as { agent: string; previous?: string });
      expect(midSelected).toEqual([
        { sessionID: sessionId, agent: 'auto', previous: 'default' },
        { sessionID: sessionId, agent: 'default', previous: 'auto' },
      ]);

      const midSession = (await (await fetch(`${url}/api/session/${sessionId}`)).json()) as {
        data: { agent?: string };
      };
      expect(midSession.data.agent).toBe('default');

      // Approve step 1 -> step 2 MUST still ask permission because backend mode is still default.
      expect(
        (
          await fetch(`${url}/api/session/${sessionId}/permission/${perm1.id}/reply`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ decision: 'once' }),
          })
        ).status,
      ).toBe(204);

      await stream.until((evts) => evts.filter((e) => e.type === 'permission.asked').length >= 2);
      const perm2 = stream.events.filter((e) => e.type === 'permission.asked')[1]!.data as { id: string };
      const afterStep2Offset = stream.events.length;
      expect(
        (
          await fetch(`${url}/api/session/${sessionId}/permission/${perm2.id}/reply`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ decision: 'once' }),
          })
        ).status,
      ).toBe(204);

      // Turn 1 settles with EMPTY inbox -> pendingMode must flush automatically right after turn end!
      await stream.until(
        (evts) =>
          evts.slice(afterStep2Offset).some((e) => e.type === 'session.idle') &&
          evts.slice(afterStep2Offset).some((e) => e.type === 'session.agent.selected'),
      );

      const afterTurn1Session = (await (await fetch(`${url}/api/session/${sessionId}`)).json()) as {
        data: { agent?: string };
      };
      expect(afterTurn1Session.data.agent).toBe('auto');
      expect(logs.some((l) => l.includes('set mode=auto'))).toBe(true);

      const persisted = JSON.parse(readFileSync(mapPath, 'utf8')) as Record<string, { mode?: string }>;
      expect(persisted[sessionId]?.mode).toBe('auto');

      // Turn 2 must skip permissions immediately without needing an idle POST /agent.
      const turn2Offset = stream.events.length;
      const turn2Resp = await fetch(`${url}/api/session/${sessionId}/prompt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'turn 2 auto' }),
      });
      expect(turn2Resp.status).toBe(200);
      await stream.until((evts) => evts.slice(turn2Offset).some((e) => e.type === 'session.idle'));
      expect(stream.events.slice(turn2Offset).some((e) => e.type === 'permission.asked')).toBe(false);
      expect((await assistantReplies(url, sessionId))[0]).toContain('[mode=auto model=bare-1');
    } finally {
      stream.close();
    }
  });

  it('defers empty-inbox turn-end flush while pendingSwitchConfirms is open and flushes once resolved', async () => {
    const gateDir = mkdtempSync(join(tmpdir(), 'oac-gate-empty-confirm-'));
    tempDirs.push(gateDir);
    const gatePath = join(gateDir, 'gate');
    const { url, logs } = await start({
      FAKE_ACP_MODELS: 'bare',
      FAKE_ACP_MODES: '1',
      FAKE_ACP_TOOL: '1',
      FAKE_ACP_GATE: gatePath,
      FAKE_ACP_ECHO_CONFIG_UPDATE: '1',
      FAKE_ACP_MID_TURN_CONFIG: 'reject',
      FAKE_ACP_COMBO_IN_REPLY: '1',
    });
    const sessionResp = await fetch(`${url}/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        agent: 'default',
        model: { providerID: 'acp', id: 'bare-1' },
      }),
    });
    expect(sessionResp.status).toBe(200);
    const sessionId = ((await sessionResp.json()) as { data: { id: string } }).data.id;

    const stream = subscribe(url);
    await stream.ready;
    try {
      const turn1Resp = await fetch(`${url}/api/session/${sessionId}/prompt`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'turn 1 with open confirm' }),
      });
      expect(turn1Resp.status).toBe(200);
      writeFileSync(`${gatePath}.before-tool`, '');
      await stream.until((evts) => evts.some((e) => e.type === 'session.tool.input.started'));

      // Paired mid-turn switch opens switch-time FormPrompt while Turn 1 is running.
      const switchOffset = stream.events.length;
      const logStart = logs.length;
      await setAgent(url, sessionId, 'auto');
      await setModel(url, sessionId, 'bare-2', 'high');
      await stream.until((evts) => evts.slice(switchOffset).some((e) => e.type === 'form.created'));
      const form = (
        stream.events.slice(switchOffset).find((e) => e.type === 'form.created')!.data as {
          form: { id: string };
        }
      ).form;

      // Turn 1 ends with empty inbox WHILE FormPrompt is still open -> must NOT mutate ACP config yet.
      writeFileSync(`${gatePath}.before-complete`, '');
      await stream.until((evts) => evts.some((e) => e.type === 'session.idle'));
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(logs.slice(logStart).some((l) => l.includes('set mode=auto'))).toBe(false);
      expect(logs.slice(logStart).some((l) => l.includes('set_config_option model=bare-2'))).toBe(false);

      // Now answer 'switch' after Turn 1 went idle -> must apply both bare-2 and pending auto immediately.
      expect(stream.events.slice(switchOffset).some((e) => e.type === 'session.synthetic')).toBe(true);
      expect(
        stream.events
          .slice(switchOffset)
          .filter((e) => e.type === 'session.agent.selected')
          .map((e) => (e.data as { agent: string }).agent),
      ).toEqual(['auto', 'default']);
      const replyOffset = stream.events.length;
      expect(
        (
          await fetch(`${url}/api/session/${sessionId}/form/${form.id}/reply`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ answer: { decision: 'switch' } }),
          })
        ).status,
      ).toBe(204);
      await stream.until(
        (evts) =>
          evts.slice(replyOffset).some((e) => e.type === 'form.replied') &&
          evts.slice(replyOffset).some((e) => e.type === 'session.agent.selected'),
      );
      expect(logs.slice(logStart).some((l) => l.includes('set mode=auto'))).toBe(true);
      expect(logs.slice(logStart).some((l) => l.includes('set_config_option model=bare-2'))).toBe(true);

      const settledSession = (await (await fetch(`${url}/api/session/${sessionId}`)).json()) as {
        data: { agent?: string; model?: { providerID?: string; id?: string; variant?: string } };
      };
      expect(settledSession.data.agent).toBe('auto');
      expect(settledSession.data.model).toEqual({ providerID: 'acp', id: 'bare-2', variant: 'high' });

      const turn2Offset = stream.events.length;
      expect(await promptAndWaitReply(url, sessionId, 'turn 2 after confirm')).toContain(
        '[mode=auto model=bare-2 effort=high]',
      );
      expect(stream.events.slice(turn2Offset).some((e) => e.type === 'form.created')).toBe(false);
    } finally {
      writeFileSync(`${gatePath}.before-tool`, '');
      writeFileSync(`${gatePath}.before-complete`, '');
      stream.close();
    }
  });
});
