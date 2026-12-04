/**
 * The last millimetre of the measured session-restore failure.
 *
 * On the owner's host, after a `service restart`, `sessions.json` still held the original
 * pairings — but one `session/load` failed, `startFreshAfterLoad` bound a NEW agent session to
 * the visible id, and from then on `oc-acp-client -s <visible id>` simply served that rescued
 * `[new conversation]` record: the log showed no `asking the agent to load`, no failure and no
 * refusal. Opening by the agent-side id worked, because that path adopts a fresh id.
 *
 * The map is still correct in that state (`rememberPairing` is `missingOnly`), so nothing is
 * lost — the route just has to re-consult it when the record it holds came out of a rescue.
 *
 * This test fails without that re-adoption: `/message` is answered from the already-"ready"
 * rescued record, so neither the `re-adopting` line nor a second `asking the agent to load`
 * for the original id ever appears, and the session keeps the rescued agent id.
 *
 * The failure switch is a FILE (`FAKE_ACP_LOAD_FAILS_FILE`), not an env flag, because the
 * agent reads env once at spawn: deleting the file between the two requests is what lets the
 * SAME agent — the transient "another process still holds it" failure dsh reports — answer
 * the same load successfully on the retry that follows the re-adoption.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

import { BridgeServer } from '../src/server.js';
import { removeDirSync } from './remove-dir.js';

const FAKE_AGENT = fileURLToPath(new URL('./fake-acp-agent.mjs', import.meta.url));
const MAP_ENV = 'OPENCODE_ACP_CLIENT_SESSION_MAP';
const previousMap = process.env[MAP_ENV];

const servers: BridgeServer[] = [];
const logs: string[] = [];
const dirs: string[] = [];

/** Poll the bridge log for a line, instead of sleeping a guessed number of milliseconds. */
async function waitForLine(match: RegExp, timeoutMs = 20_000): Promise<string> {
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
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (servers.length) await servers.pop()?.close();
  logs.length = 0;
  if (previousMap === undefined) delete process.env[MAP_ENV];
  else process.env[MAP_ENV] = previousMap;
  for (const dir of dirs.splice(0)) removeDirSync(dir);
});

describe('a tab whose load failed once and was rescued', () => {
  it('re-adopts the original conversation from the map instead of serving the rescue', async () => {
    const work = tempDir('oac-readopt-work-');
    const home = tempDir('oac-readopt-map-');
    const mapPath = join(home, 'sessions.json');
    const lock = join(home, 'session.load.lock');
    const visible = 'ses_restored_visible';
    const original = 'agent-known-original';
    writeFileSync(lock, 'another process still holds this session');
    // `sessions.json` in the measured state: the ORIGINAL pairing, with the agent that owns it.
    writeFileSync(
      mapPath,
      JSON.stringify({
        [visible]: {
          acpSessionId: original,
          directory: work,
          title: 'the real conversation',
          agent: { command: process.execPath, args: [FAKE_AGENT] },
          createdAt: 1_700_000_000_000,
          updatedAt: 1_700_000_000_000,
        },
      }),
    );
    process.env[MAP_ENV] = mapPath;

    const server = new BridgeServer({
      command: process.execPath,
      args: [FAKE_AGENT],
      directory: work,
      port: 0,
      env: {
        FAKE_ACP_MODELS: '1',
        // The load fails while the file exists, with dsh's shape (`message` is opaque, the
        // sentence that explains it rides in `error.data.details`).
        FAKE_ACP_LOAD_FAILS_FILE: lock,
        FAKE_ACP_LOAD_FAILS_DETAILS:
          'stored log is corrupt: first frame is not exactly one header line',
      },
      resumeSession: original,
      resumeVisibleSessionId: visible,
      onLog: (line) => {
        logs.push(line);
      },
    });
    servers.push(server);
    const { host, port } = await server.listen();
    const url = `http://${host}:${port}`;

    // Phase 1 — the restart: an eager load that fails through its one retry, so the bridge
    // rescues the tab with a NEW agent session under the SAME visible id.
    await fetch(`${url}/api/session`).catch(() => undefined);
    await waitForLine(new RegExp(`history: load of '${original}' failed after retry:`));
    const rescueLine = await waitForLine(
      new RegExp(`\\[bridge\\] new agent session .* under '${visible}'`),
    );
    const rescuedId = /new agent session (\S+) under/.exec(rescueLine)?.[1];
    expect(rescuedId).toBeTruthy();
    expect(rescuedId).not.toBe(original);

    // The rescue must NOT have stolen the pairing: the map still names the real session.
    const stored = JSON.parse(readFileSync(mapPath, 'utf8')) as Record<
      string,
      { acpSessionId?: string }
    >;
    expect(stored[visible]?.acpSessionId).toBe(original);

    // Phase 2 — the user opens the visible id again. Release the lock first: the same agent
    // now answers the same load successfully (the transient one-writer failure).
    rmSync(lock);

    // The transcript read is what asks the agent to load. It must re-adopt the map's pairing
    // rather than serve the rescued record (which has an agent and would answer instantly).
    const listed = await fetch(`${url}/api/session/${visible}/message?limit=5`);
    expect(listed.status).toBe(200);

    // 8s, not the 20s default: a missing re-adoption must fail as "the line never came",
    // with the log printed, instead of tripping vitest's own timeout with no diagnosis.
    const reAdopt = await waitForLine(
      new RegExp(`re-adopting '${visible}' from the map`),
      8_000,
    );
    expect(reAdopt).toContain(`the tab held a rescued conversation (${rescuedId})`);
    expect(reAdopt).toContain(`the map still knows '${original}'`);

    // ...and it fell through to the normal adoption path, which names the ORIGINAL id.
    const reAdoptAt = logs.indexOf(reAdopt);
    const load = logs
      .slice(reAdoptAt)
      .find((line) => line.includes(`asking the agent to load '${original}'`));
    expect(load).toBeDefined();
    await waitForLine(/history: load answered/);

    // The id the client is shown now points at the conversation it asked for.
    const final = (await (await fetch(`${url}/api/session/${visible}`)).json()) as {
      data: { acpSessionId?: string; title?: string };
    };
    expect(final.data.acpSessionId).toBe(original);
    expect(final.data.acpSessionId).not.toBe(rescuedId);
    expect(final.data.title).toBe('the real conversation');
  });
});
