import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { BridgeServer } from '../src/server.js';

const FAKE_AGENT = fileURLToPath(new URL('./fake-acp-agent.mjs', import.meta.url));
const MAP_ENV = 'OPENCODE_ACP_CLIENT_SESSION_MAP';
const previousMap = process.env[MAP_ENV];
const dirs: string[] = [];
const servers: BridgeServer[] = [];

afterEach(async () => {
  while (servers.length) await servers.pop()?.close();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  if (previousMap === undefined) delete process.env[MAP_ENV];
  else process.env[MAP_ENV] = previousMap;
});

async function startWithMap(rows: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), 'oac-list-'));
  dirs.push(dir);
  const mapPath = join(dir, 'sessions.json');
  writeFileSync(mapPath, JSON.stringify(rows));
  // `SessionMap` reads `process.env` when it is constructed, so the path has to be set here — an
  // option passed to BridgeServer would be silently ignored and the fixture would be pretend.
  process.env[MAP_ENV] = mapPath;
  const server = new BridgeServer({
    command: process.execPath,
    args: [FAKE_AGENT],
    directory: dir,
    port: 0,
    env: { FAKE_ACP_MODELS: '1' },
    onLog: () => {},
  });
  servers.push(server);
  const { host, port } = await server.listen();
  return `http://${host}:${port}`;
}

const entry = (title: string, agent: { command: string; args: string[] }, updatedAt: number) => ({
  acpSessionId: `agent-${title}`,
  directory: `/w/${title}`,
  title,
  agent,
  createdAt: updatedAt - 100,
  updatedAt,
});

describe('the session list says what the bridge REMEMBERS', () => {
  // ★ Measured: after a restart `/api/session` answered ONE session while `session list` showed
  // three, because the bridge only materialises a session when something loads it. The user should
  // not have to know which rows are "loaded" — opening one runs the ordinary adoption path, so
  // these rows carry no marker at all.
  it('lists remembered sessions that have not been loaded yet, with no marker', async () => {
    const url = await startWithMap({
      ses_a: entry('first', { command: process.execPath, args: [FAKE_AGENT] }, 1_700_000_000_500),
      ses_b: entry('second', { command: process.execPath, args: [FAKE_AGENT] }, 1_700_000_100_500),
    });
    const body = (await (await fetch(`${url}/api/session?parentID=null&limit=50`)).json()) as {
      data: Array<Record<string, unknown> & { id: string; time: { updated: number } }>;
    };
    const ids = body.data.map((row) => row.id);
    expect(ids).toContain('ses_a');
    expect(ids).toContain('ses_b');
    // Newest first, the client's default order.
    expect(ids.indexOf('ses_b')).toBeLessThan(ids.indexOf('ses_a'));
    // Exactly the fields a loaded row carries — nothing that says "not loaded".
    expect(Object.keys(body.data.find((row) => row.id === 'ses_a')!).sort()).toEqual([
      'id',
      'location',
      'model',
      'time',
      'title',
    ]);
  });

  it('lets a history read adopt a remembered session (the web UI asks /message first)', async () => {
    // Measured in the browser: `GET …/message` answered 404 because the session had not been loaded
    // yet; the page then fetched the body (which adopted it) and never re-asked for the history, so
    // the conversation rendered empty. The TUI asks in the other order, which is why it never showed.
    const url = await startWithMap({
      ses_hist: entry('hist', { command: process.execPath, args: [FAKE_AGENT] }, 1_700_000_000_000),
    });
    const response = await fetch(`${url}/api/session/ses_hist/message?limit=40&order=desc`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { data?: unknown[] };
    expect(Array.isArray(body.data)).toBe(true);
  });

  it('still answers 404 for an id nobody can vouch for', async () => {
    const url = await startWithMap({});
    const response = await fetch(`${url}/api/session/totally-made-up/message?limit=40`);
    expect(response.status).toBe(404);
  });

  it('answers a PROJECT with only its own sessions', async () => {
    // ★ Measured on the owner's web UI: one conversation appeared under THREE projects, because
    // this route ignored `?location[directory]=` and answered with every session it held. Native
    // opencode scopes the list per location; the web UI relies on it.
    const url = await startWithMap({
      ses_one: entry('first', { command: process.execPath, args: [FAKE_AGENT] }, 1_700_000_000_100),
      ses_two: entry('second', { command: process.execPath, args: [FAKE_AGENT] }, 1_700_000_000_200),
    });
    const scoped = (await (
      await fetch(`${url}/api/session?location%5Bdirectory%5D=${encodeURIComponent('/w/first')}`)
    ).json()) as { data: Array<{ id: string }> };
    expect(scoped.data.map((row) => row.id)).toEqual(['ses_one']);
    // The web UI uses the plain spelling, the desktop the `location[...]` one.
    const plain = (await (
      await fetch(`${url}/api/session?directory=${encodeURIComponent('/w/first')}`)
    ).json()) as { data: Array<{ id: string }> };
    expect(plain.data.map((row) => row.id)).toEqual(['ses_one']);
    const both = (await (await fetch(`${url}/api/session`)).json()) as { data: Array<{ id: string }> };
    // The unscoped list may also carry a session the route materialised for the asked directory.
    expect(both.data.map((row) => row.id)).toEqual(expect.arrayContaining(['ses_one', 'ses_two']));
  });

  it('leaves out sessions that belong to another agent', async () => {
    const url = await startWithMap({
      ses_mine: entry('mine', { command: process.execPath, args: [FAKE_AGENT] }, 2),
      ses_theirs: entry('theirs', { command: 'some-other-agent', args: [] }, 2),
    });
    const body = (await (await fetch(`${url}/api/session?parentID=null&limit=50`)).json()) as {
      data: Array<{ id: string }>;
    };
    const ids = body.data.map((row) => row.id);
    expect(ids).toContain('ses_mine');
    expect(ids).not.toContain('ses_theirs');
  });
});
