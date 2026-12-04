import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { BridgeServer } from '../src/server.js';

const FAKE_AGENT = fileURLToPath(new URL('./fake-acp-agent.mjs', import.meta.url));
const MAP_ENV = 'OPENCODE_ACP_CLIENT_SESSION_MAP';
const prev = process.env[MAP_ENV];
const dirs: string[] = [];
const servers: BridgeServer[] = [];

afterEach(async () => {
  while (servers.length) await servers.pop()?.close();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  if (prev === undefined) delete process.env[MAP_ENV];
  else process.env[MAP_ENV] = prev;
});

describe('adoption of a remembered session in ANOTHER directory', () => {
  // ★ Proved first: with an agent that advertises loadSession, adoption of a remembered id whose
  // directory is NOT the bridge's launch directory DOES ask for the load. So "the default dir
  // decides" is not the bug the owner hit; the bug is the state below (a record rescued into a new
  // conversation keeps serving that rescue even though the map still holds the original pairing).
  it('still asks the agent to load it (the bridge default dir must not decide)', async () => {
    const launch = mkdtempSync(join(tmpdir(), 'oac-launch-')); dirs.push(launch);
    const home = mkdtempSync(join(tmpdir(), 'oac-home-')); dirs.push(home);
    const mapPath = join(home, 'sessions.json');
    writeFileSync(mapPath, JSON.stringify({
      ses_other: {
        acpSessionId: 'agent-other',
        directory: home,
        title: 'elsewhere',
        agent: { command: process.execPath, args: [FAKE_AGENT] },
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_000_000,
      },
    }));
    process.env[MAP_ENV] = mapPath;
    const logs: string[] = [];
    const server = new BridgeServer({
      command: process.execPath, args: [FAKE_AGENT],
      directory: launch, port: 0, env: { FAKE_ACP_MODELS: '1', FAKE_ACP_CAPS_LOAD_SESSION: '1' },
      onLog: (line: string) => logs.push(line),
    });
    servers.push(server);
    const { host, port } = await server.listen();
    const url = `http://${host}:${port}`;
    const adopted = await fetch(`${url}/api/session/ses_other`);
    expect(adopted.status).toBe(200);
    const body = (await adopted.json()) as { data?: { location?: { directory?: string } } };
    expect(body.data?.location?.directory).toBe(home);
    await fetch(`${url}/api/session/ses_other/message?limit=5`).catch(() => undefined);
    const text = logs.join('\n');
    expect(text).toMatch(/asking the agent to load 'agent-other'/);
  });
});
