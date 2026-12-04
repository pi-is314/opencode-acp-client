/**
 * What a `session/load` failure leaves behind — in the LOG, and in which directory we are
 * willing to load at all.
 *
 * Measured on the owner's Linux host (the incident these tests are written from): after
 * `service restart`, two tabs came back as new conversations while their real agent sessions
 * sat on disk under the right directories and `sessions.json` mapped them correctly. The log
 * went straight from `asking the agent to load '<id>'` to `new agent session …` with **no error
 * line at all**, so "the agent refused", "the id was wrong" and "the workspace was locked" were
 * indistinguishable from the outside. A second, silent direction was a remembered id asked to
 * load into a directory the pairing was never written for.
 *
 * Two separate failures, two separate guards, and each test below fails when its guard is
 * removed:
 *   1. the FINAL failure of a load is logged with both ids, the directory, the attempt number
 *      and the agent's own words (`error.data.details` included);
 *   2. a load is refused outright when the map says the session was recorded for another
 *      directory — before the agent is even asked.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

import { BridgeServer } from '../src/server.js';
import { removeDirSync } from './remove-dir.js';

const FAKE_AGENT = fileURLToPath(new URL('./fake-acp-agent.mjs', import.meta.url));

const servers: BridgeServer[] = [];
const logs: string[] = [];
const tempDirs: string[] = [];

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

afterEach(async () => {
  while (servers.length) await servers.pop()?.close();
  logs.length = 0;
  // `removeDirSync`, not `rmSync`: on Windows a temp dir stays locked for a moment after
  // the agent child exits, and an immediate removal answers EBUSY after the assertions
  // already passed.
  for (const dir of tempDirs.splice(0)) removeDirSync(dir);
});

describe('a session/load that fails twice', () => {
  it('logs the final failure with both ids, the directory, the attempt and the agent’s own words', async () => {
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
    await fetch(`http://${host}:${port}/api/session`).catch(() => undefined);

    // The retry costs 2s; wait for the line rather than for a duration.
    const final = await waitForLine(/history: load of 'agent-side-before-restart' failed after retry:/);

    // Every fact needed to tell the three causes apart, on ONE line.
    expect(final).toContain(`'agent-side-before-restart'`); // the agent-side id we asked for
    expect(final).toContain(`visible id 'ses_visible_before_restart'`); // the id the client shows
    expect(final).toContain(process.cwd()); // the directory we asked to load it in
    expect(final).toContain('attempt 2/2');
    expect(final).toContain('session/load failed: unknown session agent-side-before-restart'); // `message`
    expect(final).toContain('stored log is corrupt: first frame is not exactly one header line'); // `data.details`

    // And it is emitted BEFORE any recovery decision: the incident's log proved the opposite
    // order, where the next line after the failed load was the new session.
    const recovered = await waitForLine(/\[bridge\] new agent session/);
    const finalAt = logs.findIndex((line) => line.includes('failed after retry'));
    const recoveredAt = logs.indexOf(recovered);
    expect(finalAt).toBeGreaterThanOrEqual(0);
    expect(recoveredAt).toBeGreaterThan(finalAt);
  });
});

describe('a remembered id that belongs to another directory', () => {
  it('refuses the load before asking the agent, and starts a new conversation under the visible id', async () => {
    const owner = tempDir('oac-load-owner-');
    const launch = tempDir('oac-load-launch-');
    const mapDir = tempDir('oac-load-map-');
    const mapPath = join(mapDir, 'sessions.json');
    // The map says this pairing lives in `owner`; this bridge was launched in `launch`. Loading
    // `owner`'s agent id with `launch` as the cwd is exactly the cross-wiring that came back as
    // a new conversation — the agent either refuses or opens something empty.
    writeFileSync(
      mapPath,
      JSON.stringify({
        ses_cross_directory: {
          acpSessionId: 'agent-lives-elsewhere',
          directory: owner,
          updatedAt: Date.now(),
        },
      }),
      'utf8',
    );
    const previous = process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
    process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = mapPath;
    try {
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

      // Refused MEANS refused: the agent was never asked.
      await waitForLine(
        new RegExp(`\\[bridge\\] new agent session .* under 'ses_cross_directory'`),
      );
      expect(logs.some((line) => line.includes("asking the agent to load 'agent-lives-elsewhere'"))).toBe(false);

      // The not-resumed path ran: marked, and with a NEW agent session behind the visible id.
      const info = (await (await fetch(`${url}/api/session/ses_cross_directory`)).json()) as {
        data: { title?: string; acpSessionId?: string };
      };
      expect(info.data.title).toMatch(/^\[new conversation\] /);
      expect(info.data.acpSessionId).toBeTruthy();
      expect(info.data.acpSessionId).not.toBe('agent-lives-elsewhere');
    } finally {
      if (previous === undefined) delete process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
      else process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = previous;
    }
  });

  it('still loads when the two spellings are the same place (canonical, not string, compare)', async () => {
    // The map stores whatever the client sent — a trailing `/.`, a symlinked workspace, macOS's
    // `/var` vs `/private/var`. A refusal for one directory spelled two ways would be a worse
    // bug than the one the guard exists for, so the comparison is `canonicalPath` on both sides.
    const dir = tempDir('oac-load-same-place-');
    const mapDir = tempDir('oac-load-same-map-');
    const mapPath = join(mapDir, 'sessions.json');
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
    const previous = process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
    process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = mapPath;
    try {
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
    } finally {
      if (previous === undefined) delete process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
      else process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = previous;
    }
  });
});
