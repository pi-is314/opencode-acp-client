/**
 * The web UI's "Add project" resolves a directory through `GET /api/location` and then refreshes
 * `/api/project`. A directory with no session used to be invisible in the latter, so the picker
 * closed with no new row. Remember explicitly opened directories per agent and persist them beside
 * the session map.
 */
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { BridgeServer } from '../src/server.js';

const MAP_ENV = 'OPENCODE_ACP_CLIENT_SESSION_MAP';
const servers: BridgeServer[] = [];
const dirs: string[] = [];
let previousMap: string | undefined;

afterEach(async () => {
  while (servers.length) await servers.pop()?.close();
  if (previousMap === undefined) delete process.env[MAP_ENV];
  else process.env[MAP_ENV] = previousMap;
  previousMap = undefined;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function start(directory: string): Promise<string> {
  const server = new BridgeServer({ command: process.execPath, args: [], directory, port: 0 });
  servers.push(server);
  const { host, port } = await server.listen();
  return `http://${host}:${port}`;
}

describe('projects without a session', () => {
  it('remembers an explicitly opened directory across a bridge restart', async () => {
    const root = mkdtempSync(join(tmpdir(), 'oac-project-registry-'));
    dirs.push(root);
    previousMap = process.env[MAP_ENV];
    process.env[MAP_ENV] = join(root, 'sessions.json');
    const workspace = join(root, 'workspace');
    const opened = join(root, 'opened-without-session');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(workspace);
    mkdirSync(opened);
    const canonicalOpened = realpathSync(opened);

    const first = await start(workspace);
    const before = (await (await fetch(`${first}/api/project`)).json()) as Array<{ canonical: string }>;
    expect(before.some((project) => project.canonical === opened)).toBe(false);

    const location = (await (
      await fetch(`${first}/api/location?location%5Bdirectory%5D=${encodeURIComponent(opened)}`)
    ).json()) as { project: { id: string; directory: string } };
    expect(location.project.directory).toBe(opened);

    const after = (await (await fetch(`${first}/api/project`)).json()) as Array<{
      id: string;
      canonical: string;
    }>;
    expect(after.some((project) => project.id === location.project.id)).toBe(true);
    expect(after.some((project) => project.canonical === canonicalOpened)).toBe(true);

    // The bridge writes a new per-agent registry; a restart must read it rather than lose the tab.
    await servers.pop()!.close();
    const restarted = await start(workspace);
    const again = (await (await fetch(`${restarted}/api/project`)).json()) as Array<{
      canonical: string;
    }>;
    expect(again.some((project) => project.canonical === canonicalOpened)).toBe(true);
  });
});
