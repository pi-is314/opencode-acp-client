import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { get as httpGet, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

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

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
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
          const timer = setTimeout(resolve, 15);
          waiters.push(() => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
      if (!predicate(events)) {
        throw new Error(`timed out waiting for SSE predicate (events=${events.length})`);
      }
      return events;
    },
    close() {
      response?.destroy();
      request.destroy();
    },
  };
}

async function start(
  env: Record<string, string>,
  options: {
    mapPath?: string;
    resumeSession?: string;
    resumeVisibleSessionId?: string;
    pairSwitchWindowMs?: number;
  } = {},
): Promise<{ url: string; server: BridgeServer; mapPath: string; logs: string[] }> {
  let mapPath = options.mapPath;
  if (!mapPath) {
    const dir = mkdtempSync(join(tmpdir(), 'oac-modes-sm-'));
    tempDirs.push(dir);
    mapPath = join(dir, 'sessions.json');
  }
  process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = mapPath;
  const logs: string[] = [];
  const server = new BridgeServer({
    command: process.execPath,
    args: [FAKE_AGENT],
    directory: process.cwd(),
    port: 0,
    env: { OPENCODE_ACP_CLIENT_SESSION_MAP: mapPath, ...env },
    ...(options.resumeSession ? { resumeSession: options.resumeSession } : {}),
    ...(options.resumeVisibleSessionId ? { resumeVisibleSessionId: options.resumeVisibleSessionId } : {}),
    ...(options.pairSwitchWindowMs !== undefined ? { pairSwitchWindowMs: options.pairSwitchWindowMs } : {}),
    onLog: (line) => logs.push(line),
  });
  servers.push(server);
  const { host, port } = await server.listen();
  await server.waitForCatalog();
  return { url: `http://${host}:${port}`, server, mapPath, logs };
}

async function fetchSession(url: string, sessionId: string): Promise<{
  id: string;
  acpSessionId?: string;
  agent?: string;
  model?: { providerID?: string; id?: string; variant?: string };
}> {
  const resp = await fetch(`${url}/api/session/${sessionId}`);
  expect(resp.status).toBe(200);
  return ((await resp.json()) as {
    data: {
      id: string;
      acpSessionId?: string;
      agent?: string;
      model?: { providerID?: string; id?: string; variant?: string };
    };
  }).data;
}

async function latestAssistantText(url: string, sessionId: string): Promise<string> {
  const body = (await (await fetch(`${url}/api/session/${sessionId}/message`)).json()) as {
    data: Array<{ type?: string; content?: Array<{ type?: string; text?: string }> }>;
  };
  const latest = body.data.find((m) => m.type === 'assistant');
  return (latest?.content ?? [])
    .filter((c) => c.type === 'text')
    .map((c) => c.text ?? '')
    .join('\n');
}

interface AgentProfile {
  name: string;
  seed: number;
  env: Record<string, string>;
  providerID: string;
  modes: readonly string[];
  models: readonly string[];
  variants?: readonly string[];
  midTurnModeAllowed: boolean;
  permissionByMode: boolean;
  autoMode?: string;
}

const PROFILES: AgentProfile[] = [
  {
    name: 'configOptions mid-turn allow',
    seed: 101,
    env: {
      FAKE_ACP_MODELS: 'bare',
      FAKE_ACP_MODES: '1',
      FAKE_ACP_ECHO_CONFIG_UPDATE: '1',
      FAKE_ACP_MID_TURN_CONFIG: 'mode-only-allow',
      FAKE_ACP_PERMISSION_BY_MODE: '1',
      FAKE_ACP_PERMISSION_STEPS: '2',
      FAKE_ACP_COMBO_IN_REPLY: '1',
      FAKE_ACP_CAPS_LOAD_SESSION: '1',
    },
    providerID: 'acp',
    modes: ['default', 'accept-edits', 'auto', 'plan'],
    models: ['bare-1', 'bare-2'],
    variants: ['low', 'medium', 'high'],
    midTurnModeAllowed: true,
    permissionByMode: true,
    autoMode: 'auto',
  },
  {
    name: 'configOptions mid-turn reject',
    seed: 202,
    env: {
      FAKE_ACP_MODELS: 'bare',
      FAKE_ACP_MODES: '1',
      FAKE_ACP_ECHO_CONFIG_UPDATE: '1',
      FAKE_ACP_MID_TURN_CONFIG: 'reject',
      FAKE_ACP_PERMISSION_BY_MODE: '1',
      FAKE_ACP_PERMISSION_STEPS: '2',
      FAKE_ACP_COMBO_IN_REPLY: '1',
      FAKE_ACP_CAPS_LOAD_SESSION: '1',
    },
    providerID: 'acp',
    modes: ['default', 'accept-edits', 'auto', 'plan'],
    models: ['bare-1', 'bare-2'],
    variants: ['low', 'medium', 'high'],
    midTurnModeAllowed: false,
    permissionByMode: true,
    autoMode: 'auto',
  },
  {
    name: 'legacy SessionModeState (modes + session/set_mode)',
    seed: 303,
    env: {
      FAKE_ACP_MODELS: '1',
      FAKE_ACP_LEGACY_MODES: '1',
      FAKE_ACP_ECHO_CONFIG_UPDATE: '1',
      FAKE_ACP_MID_TURN_CONFIG: 'mode-only-allow',
      FAKE_ACP_PERMISSION: 'allow',
      FAKE_ACP_MODE_IN_REPLY: '1',
      FAKE_ACP_CAPS_LOAD_SESSION: '1',
    },
    providerID: 'fake',
    modes: ['code', 'architect', 'ask'],
    models: ['model-1', 'model-2'],
    midTurnModeAllowed: true,
    permissionByMode: false,
  },
  {
    name: 'dual-surface modes + configOptions (qwen profile)',
    seed: 404,
    env: {
      FAKE_ACP_MODELS: '1',
      FAKE_ACP_LEGACY_MODES: 'both',
      FAKE_ACP_MODE_CONFIG_UNANSWERED: '1',
      FAKE_ACP_ECHO_CONFIG_UPDATE: '1',
      FAKE_ACP_MID_TURN_CONFIG: 'mode-only-allow',
      FAKE_ACP_PERMISSION_BY_MODE: '1',
      FAKE_ACP_PERMISSION_STEPS: '2',
      FAKE_ACP_MODE_IN_REPLY: '1',
      FAKE_ACP_CAPS_LOAD_SESSION: '1',
    },
    providerID: 'fake',
    modes: ['default', 'accept-edits', 'auto', 'plan'],
    models: ['model-1', 'model-2'],
    midTurnModeAllowed: true,
    permissionByMode: true,
    autoMode: 'auto',
  },
];

afterEach(async () => {
  while (servers.length) await servers.pop()?.close();
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  if (originalMapEnv !== undefined) process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = originalMapEnv;
  else delete process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
});

describe('seeded stateful mode + permission state machine across ACP profiles', () => {
  for (const profile of PROFILES) {
    it(`maintains parity and zero stale leaks across ${profile.name} (seed=${profile.seed})`, async () => {
      const rand = mulberry32(profile.seed);
      const { url, server, mapPath } = await start(profile.env, { pairSwitchWindowMs: 1_500 });
      const initialMode = profile.modes[0]!;
      const initialModel = profile.models[0]!;
      const initialVariant = profile.variants?.[0];

      const createResp = await fetch(`${url}/api/session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          agent: initialMode,
          model: {
            providerID: profile.providerID,
            id: initialModel,
            ...(initialVariant ? { variant: initialVariant } : {}),
          },
        }),
      });
      expect(createResp.status).toBe(200);
      const sessionId = ((await createResp.json()) as { data: { id: string } }).data.id;

      const stream = subscribe(url);
      await stream.ready;

      let activeMode = initialMode;
      let activeModel = initialModel;
      let activeVariant = initialVariant;

      const pick = <T,>(arr: readonly T[]): T => arr[Math.floor(rand() * arr.length)]!;

      const setAgent = async (agent: string) => {
        const resp = await fetch(`${url}/api/session/${sessionId}/agent`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ agent }),
        });
        expect(resp.status).toBe(204);
      };

      const setModel = async (id: string, variant?: string) => {
        const resp = await fetch(`${url}/api/session/${sessionId}/model`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            model: {
              providerID: profile.providerID,
              id,
              ...(variant ? { variant } : {}),
            },
          }),
        });
        expect(resp.status).toBe(204);
      };

      const resolveFormAfterPair = async (offset: number, decision: 'keep' | 'switch') => {
        await stream.until((evts) => evts.slice(offset).some((e) => e.type === 'form.created'));
        const form = (
          stream.events.slice(offset).find((e) => e.type === 'form.created')!.data as {
            form: { id: string };
          }
        ).form;
        const r = await fetch(`${url}/api/session/${sessionId}/form/${form.id}/reply`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ answer: { decision } }),
        });
        expect(r.status).toBe(204);
        await stream.until(
          (evts) =>
            evts.slice(offset).some((e) => e.type === 'form.replied') &&
            evts.slice(offset).some((e) => e.type === 'session.model.selected'),
        );
      };

      const answerAllPermissionsWhileIdle = async (
        offset: number,
        onPaused?: (permIdx: number) => Promise<void>,
      ): Promise<number> => {
        let answered = 0;
        while (true) {
          await stream.until(
            (evts) =>
              evts.slice(offset).some((e) => e.type === 'session.idle') ||
              evts.slice(offset).filter((e) => e.type === 'permission.asked').length > answered,
          );
          const slice = stream.events.slice(offset);
          if (slice.some((e) => e.type === 'session.idle')) {
            return slice.filter((e) => e.type === 'permission.asked').length;
          }
          const perms = slice.filter((e) => e.type === 'permission.asked');
          const perm = perms[answered]!.data as { id: string };
          if (onPaused) await onPaused(answered);
          const resp = await fetch(`${url}/api/session/${sessionId}/permission/${perm.id}/reply`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ decision: 'once' }),
          });
          expect(resp.status).toBe(204);
          answered += 1;
        }
      };

      const runIdleTurn = async (text: string, onFirstPerm?: () => Promise<void>): Promise<{ perms: number; reply: string }> => {
        const offset = stream.events.length;
        const promptResp = await fetch(`${url}/api/session/${sessionId}/prompt`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text }),
        });
        expect(promptResp.status).toBe(200);
        let perms = 0;
        if (profile.permissionByMode || profile.env.FAKE_ACP_PERMISSION) {
          perms = await answerAllPermissionsWhileIdle(offset, async (idx) => {
            if (idx === 0 && onFirstPerm) await onFirstPerm();
          });
        } else {
          await stream.until((evts) => evts.slice(offset).some((e) => e.type === 'session.idle'));
        }
        const reply = await latestAssistantText(url, sessionId);
        return { perms, reply };
      };

      try {
        // Baseline Turn 1 establishes prior conversation for switch-time confirm paths.
        const t1 = await runIdleTurn('seed baseline turn');
        expect(t1.reply).toContain(`[mode=${activeMode}`);
        if (profile.permissionByMode) {
          expect(t1.perms).toBe(2);
        }

        // Run 8 seeded stateful transitions mixing idle mode/model switches, mid-turn mode switches,
        // mid-turn paired model switches, and empty-inbox vs queued-prompt turn settlement.
        for (let step = 0; step < 8; step += 1) {
          const action = step % 4;
          if (action === 0) {
            // Idle single-axis mode switch + round-trip stale-state probe.
            const targetMode = pick(profile.modes);
            await setAgent(targetMode);
            activeMode = targetMode;

            const s = await fetchSession(url, sessionId);
            expect(s.agent).toBe(activeMode);

            const turn = await runIdleTurn(`idle-mode-${step}`);
            expect(turn.reply).toContain(`[mode=${activeMode}`);
            if (profile.permissionByMode && profile.autoMode) {
              expect(turn.perms).toBe(activeMode === profile.autoMode ? 0 : 2);
            }
          } else if (action === 1) {
            // Mid-turn mode switch during permission step 1 (on permission profiles) or idle switch + turn.
            if (profile.permissionByMode && profile.autoMode) {
              // Ensure we start non-auto so step 1 asks permission.
              const startMode = activeMode === profile.autoMode ? profile.modes[0]! : activeMode;
              if (startMode !== activeMode) {
                await setAgent(startMode);
                activeMode = startMode;
              }
              const targetMode = rand() < 0.7 ? profile.autoMode : pick(profile.modes);
              let midSessionAgent: string | undefined;
              const turn = await runIdleTurn(`mid-turn-mode-${step}`, async () => {
                await setAgent(targetMode);
                midSessionAgent = (await fetchSession(url, sessionId)).agent;
              });

              if (profile.midTurnModeAllowed) {
                expect(midSessionAgent).toBe(targetMode);
                expect(turn.perms).toBe(targetMode === profile.autoMode ? 1 : 2);
                expect(turn.reply).toContain(`[mode=${targetMode}`);
              } else {
                // Rejecting agent keeps UI honest during the turn and runs step 2 in startMode.
                expect(midSessionAgent).toBe(startMode);
                expect(turn.perms).toBe(2);
                expect(turn.reply).toContain(`[mode=${startMode}`);
              }
              // After empty-inbox turn settlement, session.agent converges to targetMode on BOTH profiles!
              activeMode = targetMode;
              await new Promise((resolve) => setTimeout(resolve, 25));
              expect((await fetchSession(url, sessionId)).agent).toBe(activeMode);

              // Verify next idle turn uses converged activeMode with zero stale pendingMode.
              const verifyTurn = await runIdleTurn(`post-mid-turn-${step}`);
              expect(verifyTurn.reply).toContain(`[mode=${activeMode}`);
              expect(verifyTurn.perms).toBe(activeMode === profile.autoMode ? 0 : 2);
            } else {
              const targetMode = profile.modes.find((m) => m !== activeMode) ?? pick(profile.modes);
              let midSessionAgent: string | undefined;
              const turn = await runIdleTurn(`legacy-mid-turn-${step}`, async () => {
                await setAgent(targetMode);
                midSessionAgent = (await fetchSession(url, sessionId)).agent;
              });
              expect(midSessionAgent).toBe(targetMode);
              activeMode = targetMode;
              expect(turn.reply).toContain(`[mode=${activeMode}`);
            }
          } else if (action === 2) {
            // Paired idle mode + model switch (triggers switch-time FormPrompt when both axes differ).
            const offset = stream.events.length;
            const targetMode = profile.modes.find((m) => m !== activeMode) ?? activeMode;
            const targetModel = profile.models.find((m) => m !== activeModel) ?? activeModel;
            const targetVariant = profile.variants ? pick(profile.variants) : undefined;
            await setAgent(targetMode);
            await setModel(targetModel, targetVariant);
            const expectsForm = targetMode !== activeMode && targetModel !== activeModel;
            activeMode = targetMode;
            const decision = rand() < 0.5 ? 'switch' : 'keep';
            if (expectsForm) {
              await resolveFormAfterPair(offset, decision);
            }
            if (!expectsForm || decision === 'switch') {
              activeModel = targetModel;
              activeVariant = targetVariant;
            }
            const after = await fetchSession(url, sessionId);
            expect(after.agent).toBe(activeMode);
            expect(after.model?.id).toBe(activeModel);

            const turn = await runIdleTurn(`paired-idle-${step}`);
            expect(turn.reply).toContain(`[mode=${activeMode}`);
            if (profile.env.FAKE_ACP_COMBO_IN_REPLY === '1') {
              expect(turn.reply).toContain(`model=${activeModel}`);
            }
          } else {
            // Idle no-op re-post + optional mid-turn queued prompt to verify zero stale leaks.
            await setAgent(activeMode);
            await setModel(activeModel, activeVariant);
            const turn = await runIdleTurn(`noop-parity-${step}`);
            expect(turn.reply).toContain(`[mode=${activeMode}`);
          }
        }

        // Verify persisted sessionMap matches final activeMode and survives restart via session/load & session/resume.
        const latestSession = await fetchSession(url, sessionId);
        expect(latestSession.agent).toBe(activeMode);
        const disk = JSON.parse(readFileSync(mapPath, 'utf8')) as Record<string, { mode?: string }>;
        expect(disk[sessionId]?.mode).toBe(activeMode);

        const acpSessionId = latestSession.acpSessionId!;
        expect(acpSessionId).toBeTruthy();
        stream.close();
        await server.close();

        // 1) Restart with session/load
        const loaded = await start(profile.env, {
          mapPath,
          resumeSession: acpSessionId,
          resumeVisibleSessionId: sessionId,
        });
        expect((await fetch(`${loaded.url}/api/session/${sessionId}/message`)).status).toBe(200);
        expect((await fetchSession(loaded.url, sessionId)).agent).toBe(activeMode);
        await loaded.server.close();

        // 2) Restart with session/resume (CAPS_LOAD_SESSION=0, CAPS_RESUME=1)
        const resumed = await start(
          {
            ...profile.env,
            FAKE_ACP_CAPS_LOAD_SESSION: '0',
            FAKE_ACP_CAPS_RESUME: '1',
          },
          {
            mapPath,
            resumeSession: acpSessionId,
            resumeVisibleSessionId: sessionId,
          },
        );
        expect((await fetch(`${resumed.url}/api/session/${sessionId}/message`)).status).toBe(200);
        const resumedSession = await fetchSession(resumed.url, sessionId);
        expect(resumedSession.agent).toBe(activeMode);
      } finally {
        stream.close();
      }
    });
  }
});
