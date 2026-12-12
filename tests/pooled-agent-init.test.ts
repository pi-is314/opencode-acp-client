/**
 * A second tab must not read capabilities from a pooled agent that is still initializing.
 *
 * Measured after a service restart on the owner's Mac: the selected tab printed
 * "Cannot restore: this agent does not support reopening an existing session …" while the log showed
 * `initialized: loadSession: true` a few milliseconds LATER, and the other tab loaded 974 replay
 * updates over the same connection. One `AcpClient` is pooled per agent program; the pool was
 * inserted before `initialize()` resolved, so the second tab saw the default
 * `loadSession: false`.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

import { BridgeServer } from '../src/server.js';
import { removeDirSync } from './remove-dir.js';

const FAKE_AGENT = fileURLToPath(new URL('./fake-acp-agent.mjs', import.meta.url));
const MAP_ENV = 'OPENCODE_ACP_CLIENT_SESSION_MAP';
const servers: BridgeServer[] = [];
const tempDirs: string[] = [];
let previousMap: string | undefined;

afterEach(async () => {
  while (servers.length) await servers.pop()?.close();
  if (previousMap === undefined) delete process.env[MAP_ENV];
  else process.env[MAP_ENV] = previousMap;
  previousMap = undefined;
  for (const dir of tempDirs.splice(0)) removeDirSync(dir);
});

describe('two restored tabs on one initializing agent connection', () => {
  it('waits for initialize before deciding the agent cannot reopen a session', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oac-pooled-init-'));
    tempDirs.push(dir);
    const mapPath = join(dir, 'sessions.json');
    previousMap = process.env[MAP_ENV];
    process.env[MAP_ENV] = mapPath;
    const binding = { command: process.execPath, args: [FAKE_AGENT] };
    writeFileSync(
      mapPath,
      JSON.stringify({
        ses_one: {
          acpSessionId: 'one-agent',
          directory: dir,
          title: 'one',
          agent: binding,
          createdAt: 1,
          updatedAt: 1,
        },
        ses_two: {
          acpSessionId: 'two-agent',
          directory: dir,
          title: 'two',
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
        FAKE_ACP_CAPS_LOAD_SESSION: '1',
        FAKE_ACP_REPLAY_ON_LOAD: '1',
        // The first request creates the pooled client; the second arrives while initialize is
        // still outstanding.
        FAKE_ACP_DELAY_INIT_MS: '350',
      },
      onLog: (line) => logs.push(line),
    });
    servers.push(server);
    const { host, port } = await server.listen();
    const base = `http://${host}:${port}`;

    // Both tabs reconnect together, exactly as the TUI does after `service restart`.
    const [first, second] = await Promise.all([
      fetch(`${base}/api/session/ses_one/message?limit=5`),
      fetch(`${base}/api/session/ses_two/message?limit=5`),
    ]);
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);

    const bodies = await Promise.all([first.text(), second.text()]);
    for (const body of bodies) {
      expect(body).not.toContain('Cannot restore: this agent does not support reopening');
    }
    expect(logs.some((line) => line.includes('waiting for the') && line.includes('initialize'))).toBe(true);

    for (const id of ['ses_one', 'ses_two']) {
      const body = (await (await fetch(`${base}/api/session/${id}`)).json()) as {
        data: { acpSessionId?: string };
      };
      expect(body.data.acpSessionId, id).toBeTruthy();
    }
  });
});
