/**
 * The routes the client needs, checked shape by shape — the conformance probes
 * as tests.
 *
 * `scripts/check-openapi.py` still owns the exhaustive, schema-level check
 * (all 42 probes, validated against opencode's published OpenAPI). That one
 * needs Python, `jsonschema` and the network, so it lives in `pnpm verify`
 * rather than in `pnpm test`. What this file adds is that the *shapes we got
 * wrong once* — the ones a real TUI noticed before we did — cannot regress
 * silently on a plain `pnpm test` run:
 *
 *  - `ServerInfo` needs `version`, `pid`, `urls`, `paths` (and no extra `healthy`);
 *  - the envelope's `location` is `{directory}`, not the rich location object;
 *  - `session.active` is a map keyed by *running* sessions, values `{type}`;
 *  - a transcript item is a typed `Session.Message.Info` (id `^msg_`, `type`,
 *    and — for the assistant — `agent`/`model`/`content`), not our internal row;
 *  - the single-message read is one typed message, not an `{info, parts}` pair.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

import { BridgeServer, displayAgentCommand } from '../src/server.js';

const FAKE_AGENT = fileURLToPath(new URL('./fake-acp-agent.mjs', import.meta.url));
const servers: BridgeServer[] = [];

async function start(
  env: Record<string, string> = {},
  clientVersion?: string,
  directory: string = process.cwd(),
): Promise<string> {
  const server = new BridgeServer({
    command: process.execPath,
    args: [FAKE_AGENT],
    directory,
    port: 0,
    env,
    ...(clientVersion ? { clientVersion } : {}),
    onLog: () => {},
  });
  servers.push(server);
  const { host, port } = await server.listen();
  return `http://${host}:${port}`;
}

afterEach(async () => {
  while (servers.length) await servers.pop()?.close();
});

const createSession = async (url: string): Promise<string> => {
  const response = await fetch(`${url}/api/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  expect(response.status).toBe(200);
  return ((await response.json()) as { data: { id: string } }).data.id;
};

describe('the surface the client boots against', () => {
  it('reports ServerInfo with the fields the spec requires', async () => {
    const url = await start();
    const info = (await (await fetch(`${url}/api/info`)).json()) as Record<string, unknown>;
    // Required by `ServerInfo`; a missing `urls`/`paths` is what made the real
    // client's own validation unhappy.
    expect(info).toHaveProperty('version');
    expect(info).toHaveProperty('pid');
    expect(Array.isArray(info.urls)).toBe(true);
    expect(info.paths).toMatchObject({ tmp: expect.any(String) });
    // `additionalProperties: false` — `healthy` used to ride along here.
    expect(info).not.toHaveProperty('healthy');
  });

  it('reports the launcher\'s resolved client version, not a hardcoded hint', async () => {
    // The TUI warns when its own version differs from the server's /api/info
    // version. Hardcoding 2.0.32 made every v2.1 client print
    // "server has version 2.0.32; this client is 2.1.0"; the launcher passes the
    // version it actually resolved before spawning the TUI.
    const url = await start({}, '9.9.9');
    const info = (await (await fetch(`${url}/api/info`)).json()) as { version?: unknown };
    expect(info.version).toBe('9.9.9');
    const health = (await (await fetch(`${url}/api/health`)).json()) as { version?: unknown };
    expect(health.version).toBe('9.9.9');
  });

  it('serves /api/server with the urls a v2.0.0 client dereferences', async () => {
    // opencode v2.0.0's `/pair` screen calls `urls.some(...)` on this route; the
    // bridge did not serve it, answered its shape-correct empty envelope, and the
    // client crashed with `TypeError: undefined is not an object (evaluating
    // 'V.urls.some')`. The schema is exactly `{urls: string[]}`.
    const url = await start();
    const response = await fetch(`${url}/api/server`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { urls?: unknown };
    expect(Array.isArray(body.urls)).toBe(true);
    expect((body.urls as unknown[]).length).toBeGreaterThan(0);
  });

  it('serves both spellings of the health probe', async () => {
    const url = await start();
    // 2.0.27 (and the published spec) probes /api/info; the desktop app's
    // "Add server" flow in current source probes /api/health. A bridge that
    // answers only one of them is incompatible with half the clients.
    const info = (await (await fetch(`${url}/api/info`)).json()) as { version?: unknown };
    expect(typeof info.version).toBe('string');

    const health = await fetch(`${url}/api/health`);
    expect(health.status).toBe(200);
    const body = (await health.json()) as { healthy?: unknown; version?: unknown; pid?: unknown };
    expect(body.healthy).toBe(true);
    expect(typeof body.version).toBe('string');
    expect(typeof body.pid).toBe('number');
  });

  it('answers the routes a client hits before it can render anything', async () => {
    const url = await start();
    for (const route of ['/api/location', '/api/agent', '/api/model', '/api/provider', '/api/config', '/api/form']) {
      const response = await fetch(`${url}${route}`);
      expect(response.status, route).toBe(200);
    }
  });

  it('keeps the envelope location to `{directory}`, as the spec types it', async () => {
    const url = await start();
    const body = (await (await fetch(`${url}/api/provider`)).json()) as {
      location: Record<string, unknown>;
    };
    expect(body.location).toEqual({ directory: expect.any(String) });
    // The rich location belongs to `/api/location` only.
    const rich = (await (await fetch(`${url}/api/location`)).json()) as Record<string, unknown>;
    expect(rich).toHaveProperty('project');
  });
});

describe('the transcript the client reads', () => {
  const runTurn = async (url: string): Promise<string> => {
    const session = await createSession(url);
    await fetch(`${url}/api/session/${session}/prompt`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'remember this line' }),
    });
    // The turn runs in the background; the reply is a few events away.
    for (let i = 0; i < 100; i += 1) {
      const body = (await (await fetch(`${url}/api/session/${session}/message`)).json()) as {
        data: Array<{ type?: string }>;
      };
      if (body.data?.some((item) => item.type === 'assistant')) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return session;
  };

  it('serves typed messages, with the user text the client renders', async () => {
    const url = await start({ FAKE_ACP_MODELS: '1', FAKE_ACP_REPLY: 'PONG_FROM_AGENT' });
    const session = await runTurn(url);
    const body = (await (await fetch(`${url}/api/session/${session}/message`)).json()) as {
      data: Array<Record<string, unknown>>;
      cursor: { previous: unknown; next: unknown };
    };

    expect(body.cursor).toHaveProperty('previous');
    for (const item of body.data) {
      expect(String(item.id)).toMatch(/^msg_/);
      expect(['user', 'assistant']).toContain(item.type);
    }

    const user = body.data.find((item) => item.type === 'user');
    // A user row with empty text renders as a blank line — the bug the real TUI
    // exposed after the first projection rewrite.
    expect(user?.text).toBe('remember this line');

    const assistant = body.data.find((item) => item.type === 'assistant');
    expect(assistant).toHaveProperty('agent');
    expect(assistant?.model).toMatchObject({ providerID: expect.any(String) });
    expect(Array.isArray(assistant?.content)).toBe(true);
  });

  it('serves one typed message from the single-message route', async () => {
    const url = await start({ FAKE_ACP_MODELS: '1', FAKE_ACP_REPLY: 'PONG_FROM_AGENT' });
    const session = await runTurn(url);
    const list = (await (await fetch(`${url}/api/session/${session}/message`)).json()) as {
      data: Array<{ id: string; type: string }>;
    };
    const first = list.data[0]!;

    const body = (await (
      await fetch(`${url}/api/session/${session}/message/${first.id}`)
    ).json()) as { data: Record<string, unknown> };

    // `{data: Session.Message.Info}` — not our old `{data: {info, parts}}`.
    expect(body.data).toMatchObject({ id: first.id, type: first.type });
    expect(body.data).not.toHaveProperty('info');
  });

  it('reports only running sessions in the active map, with SessionActive values', async () => {
    const url = await start();
    await createSession(url);
    const body = (await (await fetch(`${url}/api/session/active`)).json()) as {
      data: Record<string, { type?: string }>;
    };
    for (const [id, value] of Object.entries(body.data)) {
      expect(id).toMatch(/^ses_/);
      expect(value).toMatchObject({ type: 'running' });
    }
  });
});

describe('v2.2.0 additions', () => {
  it('answers /api/experimental/usage/limits with the declared null', async () => {
    // v2.2.0's TUI reads the location's Console budgets on startup. ACP has no Console, and
    // the route's schema is `UsageLimits.Info | null` — an empty array is the wrong shape and
    // used to fall through to the catch-all while logging "unhandled route".
    const url = await start();
    const response = await fetch(`${url}/api/experimental/usage/limits`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { location?: unknown; data?: unknown };
    expect(body.location).toEqual({ directory: expect.any(String) });
    expect(body.data).toBeNull();
  });

  it('names every model as a chat model and filters on `types`', async () => {
    // v2.2.0 made models typed and `GET /api/model` lists `chat` by default.
    const url = await start({ FAKE_ACP_MODELS: '1' });
    const all = (await (await fetch(`${url}/api/model`)).json()) as { data: Array<{ type?: string }> };
    expect(all.data.length).toBeGreaterThan(0);
    expect(all.data.every((model) => model.type === 'chat')).toBe(true);

    const chatOnly = (await (await fetch(`${url}/api/model?types=chat`)).json()) as { data: unknown[] };
    expect(chatOnly.data.length).toBe(all.data.length);

    const imageOnly = (await (await fetch(`${url}/api/model?types=image`)).json()) as { data: unknown[] };
    expect(imageOnly.data).toEqual([]);
  });
});

describe('the reasoning-effort option reaches the model picker', () => {
  it('reads an option the agent calls `effort`, not only `thought_level`', async () => {
    // ★ The option's name belongs to the agent; only its category is the spec's. Matching the
    // name alone made an agent that calls it `effort` show no variants at
    // all, so thinking could not be switched on from the TUI and the session stayed silent.
    const url = await start({ FAKE_ACP_MODELS: '1', FAKE_ACP_EFFORT: '1' });
    // The variants are read from a LIVE session's config options, so one has to exist.
    await createSession(url);
    const models = (await (await fetch(`${url}/api/model`)).json()) as {
      data: Array<{ providerID?: string; variants?: Array<{ id: string }> }>;
    };
    const real = models.data.find((model) => model.providerID !== 'acp');
    // `default` is part of the fixture on purpose: dsh's real effort picker has one, and the
    // bridge's "go back to default" path keys off its presence — a fixture without it made that
    // path unreachable, which is how a regression that reset the agent on every model re-post
    // passed the suite while the real client showed the variant flicker.
    expect(real?.variants?.map((variant) => variant.id)).toEqual(['off', 'high', 'max', 'default']);
  });
});

describe('naming the agent when it does not name itself', () => {
  it('shows the launch command, masked and capped', () => {
    // ACP makes `agentInfo` a SHOULD, so an agent that says nothing used to appear as
    // `acp`. The launch command is always true — but it is on screen, so secrets in named
    // flags are masked and a long invocation is truncated.
    expect(displayAgentCommand('dsh --profile acp')).toBe('dsh --profile acp');
    // An absolute path would spend the whole footer width on one directory.
    expect(displayAgentCommand('node /Users/me/deep/tree/agent.mjs')).toBe('node agent.mjs');
    expect(displayAgentCommand('agent --api-key sk-123 --verbose')).toBe('agent --api-key *** --verbose');
    expect(displayAgentCommand('agent --token=abc')).toBe('agent --token=***');
    expect(displayAgentCommand('npx -y @scope/something-quite-long --flag value')).toBe(
      'npx -y @scope/something-quite-long --flag value',
    );
    const long = displayAgentCommand(`npx -y ${'x'.repeat(120)}`);
    expect(long.length).toBe(80);
    expect(long.endsWith('…')).toBe(true);
  });
});

describe('a shell event id', () => {
  it('carries the evt_ prefix both client generations strip', () => {
    // A `!command` renders only when the row's messageID matches the store's message.
    // Both the store (`SessionMessage.ID.fromEvent`) and the TUI rows derive it as
    // `event.id.replace(/^evt_/, "msg_")`, so a bare `sh_…` event id produced a row that
    // pointed at `sh_…` while the message is `msg_sh_…`: v2.2 resolves the message before
    // rendering and dropped the row entirely (measured: no row at all for `!command`).
    const server = new BridgeServer({
      command: process.execPath,
      args: [FAKE_AGENT],
      directory: process.cwd(),
      port: 0,
      env: {},
      onLog: () => {},
    });
    const id = (server as unknown as { eventIdForShell(id: string): string }).eventIdForShell('sh_probe');
    expect(id).toBe('evt_sh_probe');
    expect(id.replace(/^evt_/, 'msg_')).toBe('msg_sh_probe');
    // Already-prefixed ids are left alone.
    expect((server as unknown as { eventIdForShell(id: string): string }).eventIdForShell('evt_sh_x')).toBe('evt_sh_x');
  });
});

describe('reading a file for the web/desktop file panel', () => {
  // The panel and the composer's file mentions read bytes through `GET /api/fs/read/<path>`
  // (`packages/app/src/workspaces/files/model.tsx`). The TUI never calls it, so it was the one
  // route a working sidebar still needed — measured: every other call answered, the pane stayed
  // empty.
  it('serves the exact bytes of a file under the session directory', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oac-fsread-'));
    // ★ A name that is legal on ALL THREE platforms. It used to be `hello with space#and?mark.txt`,
    // and Windows refused the write with ENOENT (`?` cannot appear in a filename there) — the test
    // then failed for the platform, not the route. Space and `#` still need percent-decoding in the
    // URL; `&` adds a second reserved character that every filesystem accepts.
    const name = 'hello with space#and&mark.txt';
    const body = 'first line\nsecond line — ünïcode\n';
    writeFileSync(join(dir, name), body, 'utf8');
    try {
      const url = await start();
      const response = await fetch(
        `${url}/api/fs/read/${encodeURIComponent(name)}?location[directory]=${encodeURIComponent(dir)}`,
      );
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('application/octet-stream');
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.text()).toBe(body);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('answers the spec\'s FileNotFoundError for a missing file and for an escape', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oac-fsread-'));
    try {
      const url = await start();
      const missing = await fetch(
        `${url}/api/fs/read/no-such-file.txt?location[directory]=${encodeURIComponent(dir)}`,
      );
      expect(missing.status).toBe(404);
      expect(await missing.json()).toEqual({
        _tag: 'FileNotFoundError',
        path: 'no-such-file.txt',
        message: expect.stringContaining('cannot read'),
      });

      // `..` must not read outside the location; the answer is the same 404 shape, so the route
      // does not confirm what exists elsewhere.
      const escape = await fetch(
        `${url}/api/fs/read/${encodeURIComponent('../package.json')}?location[directory]=${encodeURIComponent(dir)}`,
      );
      expect(escape.status).toBe(404);
      const shape = (await escape.json()) as { _tag: string; path: string };
      expect(shape._tag).toBe('FileNotFoundError');
      expect(shape.path).toBe('../package.json');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the vcs surface the web panel reads', () => {
  // The TUI has no git panel, so these routes were never reachable before the web UI; a missing one
  // reads as "no changes", which is a silent lie.
  //
  // ★ The test owns the repository instead of assuming its own checkout is one. It used to start the
  // bridge with `process.cwd()` and assert 200, which passes in a developer's clone and FAILS in the
  // gate, where the tree comes from `git archive` (no `.git`): the honest answer there is
  // `LocationNotFoundError`, and the gate went red for a correct route. A test must not depend on
  // how the harness produced the tree (measured on the Linux host, run #1 of the v6 gate).
  function git(directory: string, args: string[]): void {
    const result = spawnSync('git', ['-C', directory, ...args], { encoding: 'utf8' });
    if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  }

  it('serves status, diff, branch and base from a real repository', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oac-routes-vcs-'));
    try {
      git(dir, ['init', '-q', '-b', 'main']);
      git(dir, ['config', 'user.email', 'test@example.com']);
      git(dir, ['config', 'user.name', 'Test']);
      writeFileSync(join(dir, 'tracked.txt'), 'one\ntwo\n', 'utf8');
      git(dir, ['add', '.']);
      git(dir, ['commit', '-q', '-m', 'first']);
      writeFileSync(join(dir, 'tracked.txt'), 'one\nchanged\n', 'utf8');
      writeFileSync(join(dir, 'untracked.txt'), 'new\n', 'utf8');

      const url = await start({}, undefined, dir);
      const query = `?location[directory]=${encodeURIComponent(dir)}`;

      const status = await fetch(`${url}/api/vcs/status${query}`);
      expect(status.status).toBe(200);
      const statusBody = (await status.json()) as {
        location: { directory: string };
        data: Array<{ file: string; status: string; additions: number; deletions: number }>;
      };
      expect(statusBody.location.directory).toBe(dir);
      const tracked = statusBody.data.find((row) => row.file === 'tracked.txt');
      expect(tracked).toMatchObject({ status: 'modified', additions: 1, deletions: 1 });
      expect(statusBody.data.find((row) => row.file === 'untracked.txt')?.status).toBe('added');

      const diff = await fetch(`${url}/api/vcs/diff?mode=working&location[directory]=${encodeURIComponent(dir)}`);
      expect(diff.status).toBe(200);
      const diffBody = (await diff.json()) as { data: Array<{ file: string; patch: string }> };
      expect(diffBody.data.find((row) => row.file === 'tracked.txt')?.patch).toContain('+changed');

      const branch = await fetch(`${url}/api/vcs/branch${query}`);
      expect(branch.status).toBe(200);
      const branches = (await branch.json()) as { data: string[] };
      expect(branches.data).toContain('main');

      const base = await fetch(`${url}/api/vcs/base${query}`);
      expect(base.status).toBe(200);
      expect(((await base.json()) as { data: { name: string } }).data.name).toBe('main');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('answers LocationNotFoundError outside a work tree', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oac-routes-plain-'));
    try {
      const url = await start({}, undefined, dir);
      const query = `?location[directory]=${encodeURIComponent(dir)}`;
      for (const route of ['status', 'diff', 'branch', 'base']) {
        const response = await fetch(`${url}/api/vcs/${route}${query}`);
        expect(response.status, route).toBe(404);
        expect(((await response.json()) as { _tag: string })._tag, route).toBe('LocationNotFoundError');
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses to create a repository with the spec error', async () => {
    const url = await start();
    const response = await fetch(`${url}/api/vcs/init?provider=git`, { method: 'POST' });
    expect(response.status).toBe(501);
    expect(await response.json()).toEqual({
      _tag: 'VcsInitNotSupportedError',
      providerID: 'git',
      message: expect.stringContaining('git init'),
    });
  });
});

describe('the settings surfaces the web/desktop panels read', () => {
  // The TUI never opens these; the web UI's settings pages and the desktop's Settings screen do,
  // and every one of them used to answer the generic empty envelope — `data` absent, so a page that
  // decodes the body before drawing it threw instead of rendering its empty state.

  it('serves one provider by id, and the declared error for an unknown one', async () => {
    const url = await start({ FAKE_ACP_MODELS: '1' });
    await createSession(url);
    const list = (await (await fetch(`${url}/api/provider`)).json()) as {
      data: Array<{ id: string }>;
    };
    // The catalog can still be the `acp` placeholder until a session reaches the agent; the route
    // starts one itself, so there is at least one provider by the time it is asked.
    expect(list.data.length).toBeGreaterThan(0);
    const first = list.data[0]!;

    const one = await fetch(`${url}/api/provider/${encodeURIComponent(first.id)}`);
    expect(one.status).toBe(200);
    const body = (await one.json()) as {
      location: { directory: string };
      data: { id: string; models: unknown[] };
    };
    // The envelope's location is the spec's `{directory}`; the detail and the list must agree.
    expect(body.location).toHaveProperty('directory');
    expect(body.data.id).toBe(first.id);
    expect(Array.isArray(body.data.models)).toBe(true);

    const missing = await fetch(`${url}/api/provider/no-such-provider`);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({
      _tag: 'ProviderNotFoundError',
      providerID: 'no-such-provider',
      message: expect.stringContaining('no provider'),
    });
  });

  it('lists no saved permissions, and refuses to edit a rule that does not exist', async () => {
    const url = await start();
    const list = await fetch(`${url}/api/permission/saved`);
    expect(list.status).toBe(200);
    const body = (await list.json()) as { data: unknown[] };
    expect(body.data).toEqual([]);
    // ★ Data-only, unlike its neighbours: this operation's schema is `{data}` with
    // `additionalProperties: false`, so a `location` sibling is a schema violation (the spec
    // checker caught exactly that).
    expect(body).not.toHaveProperty('location');

    for (const method of ['PATCH', 'DELETE']) {
      const response = await fetch(`${url}/api/permission/saved/per_missing`, {
        method,
        headers: { 'content-type': 'application/json' },
        ...(method === 'PATCH' ? { body: JSON.stringify({ action: 'shell' }) } : {}),
      });
      expect(response.status, method).toBe(404);
      expect(await response.json()).toEqual({
        _tag: 'PermissionSavedNotFoundError',
        id: 'per_missing',
        message: expect.stringContaining('stores no permission rules'),
      });
    }
  });

  it('serves one pending permission by id, and the declared error for an unknown one', async () => {
    const url = await start({ FAKE_ACP_MODELS: '1', FAKE_ACP_PERMISSION: 'allow', FAKE_ACP_REPLY: 'ok' });
    const session = await createSession(url);
    // The agent blocks on the request, so the prompt is not awaited — the request is what this
    // route is about, and it stays pending until an answer arrives.
    void fetch(`${url}/api/session/${session}/prompt`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'run the tool' }),
    });
    let requestId: string | undefined;
    for (let i = 0; i < 100; i += 1) {
      const pending = (await (await fetch(`${url}/api/permission/request`)).json()) as {
        data: Array<{ id: string }>;
      };
      requestId = pending.data?.[0]?.id;
      if (requestId) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(requestId).toBeTruthy();

    const one = await fetch(`${url}/api/session/${session}/permission/${requestId}`);
    expect(one.status).toBe(200);
    const body = (await one.json()) as { data: { id: string; sessionID: string } };
    // `{data}` only — this operation has no location sibling, same as the list.
    expect(body).not.toHaveProperty('location');
    expect(body.data).toMatchObject({ id: requestId, sessionID: session });

    const missing = await fetch(`${url}/api/session/${session}/permission/per_missing`);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({
      _tag: 'PermissionNotFoundError',
      requestID: 'per_missing',
      message: expect.stringContaining('no pending permission'),
    });

    // Release the agent so the turn does not outlive the test.
    await fetch(`${url}/api/session/${session}/permission/${requestId}/reply`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'once' }),
    });
  });

  it('answers the credential and websearch lists as empty, in the shape the page decodes', async () => {
    const url = await start();
    for (const route of ['/api/credential', '/api/websearch/provider']) {
      const response = await fetch(`${url}${route}`);
      expect(response.status, route).toBe(200);
      const body = (await response.json()) as { location?: { directory: string }; data: unknown[] };
      expect(body.data, route).toEqual([]);
      // `credential.list` is data-only; `websearch.providers` carries the location envelope. The
      // distinction is the spec's, and getting it wrong is a body the generated client rejects.
      if (route === '/api/credential') expect(body, route).not.toHaveProperty('location');
      else expect(body.location, route).toHaveProperty('directory');
    }
    // Deleting a credential this bridge never stored is a declared 400 — the schema has no 404 for
    // this route, so a made-up `CredentialNotFoundError` would be a body the client cannot decode.
    const removed = await fetch(`${url}/api/credential/cred_missing`, { method: 'DELETE' });
    expect(removed.status).toBe(400);
    expect(await removed.json()).toEqual({
      _tag: 'InvalidRequestError',
      message: expect.stringContaining('agent owns its own auth'),
    });
  });
});

describe('a skill file for the viewer', () => {
  it('serves the bytes of a file inside the skill, and refuses an escape', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oac-skill-file-'));
    const skillDir = join(dir, '.opencode', 'skill', 'demo');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: demo\n---\nbody\n', 'utf8');
    writeFileSync(join(skillDir, 'notes.txt'), 'skill sibling bytes\n', 'utf8');
    try {
      const url = await start({}, undefined, dir);
      const list = (await (await fetch(`${url}/api/skill`)).json()) as {
        data: Array<{ id: string }>;
      };
      expect(list.data.map((skill) => skill.id)).toContain('demo');

      const file = await fetch(`${url}/api/experimental/skill/demo/file/notes.txt`);
      expect(file.status).toBe(200);
      expect(file.headers.get('content-type')).toBe('application/octet-stream');
      expect(file.headers.get('cache-control')).toBe('no-store');
      expect(await file.text()).toBe('skill sibling bytes\n');

      const missing = await fetch(`${url}/api/experimental/skill/demo/file/nope.txt`);
      expect(missing.status).toBe(404);
      expect(await missing.json()).toEqual({
        _tag: 'FileNotFoundError',
        path: 'nope.txt',
        message: expect.stringContaining('cannot read'),
      });

      // `..` must not leave the skill directory, and the answer must not confirm what exists.
      const escape = await fetch(
        `${url}/api/experimental/skill/demo/file/${encodeURIComponent('../../../../package.json')}`,
      );
      expect(escape.status).toBe(404);
      expect(((await escape.json()) as { _tag: string })._tag).toBe('FileNotFoundError');

      const unknown = await fetch(`${url}/api/experimental/skill/no-such-skill/file/SKILL.md`);
      expect(unknown.status).toBe(404);
      expect(await unknown.json()).toEqual({
        _tag: 'SkillNotFoundError',
        skill: 'no-such-skill',
        message: expect.stringContaining('no skill'),
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the active context, and what it says a turn cost', () => {
  it('serves the transcript as context (oldest first) with the step tokens on the assistant row', async () => {
    // `FAKE_ACP_USAGE=1` makes the agent report usage in the prompt RESULT, which is the dialect
    // opencode itself speaks; the bridge must keep that per-turn usage on the row so a RELOADED
    // transcript still feeds the context meter the web/desktop read `message.tokens` from.
    const url = await start({ FAKE_ACP_MODELS: '1', FAKE_ACP_USAGE: '1', FAKE_ACP_REPLY: 'PONG' });
    const session = await createSession(url);
    await fetch(`${url}/api/session/${session}/prompt`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'remember this line' }),
    });
    let list: Array<Record<string, unknown>> = [];
    for (let i = 0; i < 100; i += 1) {
      const body = (await (await fetch(`${url}/api/session/${session}/message`)).json()) as {
        data: Array<Record<string, unknown>>;
      };
      list = body.data ?? [];
      // ★ Wait for the turn to SETTLE, not just for the row to exist: the assistant row is created
      // with the first `message.updated`, while `cost`/`tokens` are written when the step ends.
      if (
        list.some(
          (item) =>
            item.type === 'assistant' &&
            (item.time as { completed?: number } | undefined)?.completed !== undefined,
        )
      ) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    // The reload path (`/message`) carries the same fields the context route is built from.
    const reloaded = list.find((item) => item.type === 'assistant');
    expect(reloaded?.tokens).toMatchObject({
      input: 1234,
      output: 56,
      reasoning: 7,
      cache: { read: 890, write: 12 },
    });
    expect(typeof reloaded?.cost).toBe('number');

    const response = await fetch(`${url}/api/session/${session}/context`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      data: Array<{ id: string; type: string; tokens?: unknown }>;
    };
    // `SessionContextResponse` is `{data}` with no location sibling.
    expect(body).not.toHaveProperty('location');
    expect(body.data.map((item) => item.type)).toEqual(['user', 'assistant']);
    expect(String(body.data[0]!.id)).toMatch(/^msg_/);
    expect(body.data[1]!.tokens).toMatchObject({ input: 1234 });
  });
});
