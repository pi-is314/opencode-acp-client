/**
 * Scenario-engine assertions: tool calls, !command shell rows, forms, fs/find, slash commands, and protocol edges.
 *
 * These drive the **real** stack — the bridge spawns the fake agent over stdio,
 * the assertions read the HTTP surface the TUI reads — so a green run here means
 * the client behaved, not that the agent echoed what it was told.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import {
  createScenarioHarness,
  collectSse,
  createSession,
  messages,
  runTurn,
  sseDuring,
  toolsOf,
  until,
} from './helpers/scenario-harness.js';

const {
  logs,
  deferredRemovals,
  start,
  startLaunched,
  cleanup,
  cleanupScripts,
  twoStageWrite,
  writeBytes,
} = createScenarioHarness();

afterAll(cleanupScripts);
afterEach(cleanup);

describe('a tool call whose ACP id looks like a content part', () => {
  it('gets the bridge\'s own row id, so classification never depends on id shape', async () => {
    // The official suite proves the client classifies a live tool row from the *event* and not
    // from the id's shape, by emitting `session.tool.input.started` with the id `reasoning:0`
    // (`cli/tui/data.test.tsx:1069`). That test drives the client with a stubbed transport, so the
    // half it constrains here is the bytes: a bridge that passed the raw ACP call id straight
    // through as the row id would hand the client an id shaped like a content part. Measured, ours
    // maps it to its own `prt_*` — this pins that.
    const url = await start('rich-turn', { FAKE_ACP_ADVERSARIAL_TOOL_ID: '1', FAKE_ACP_REPLY: 'ok' });
    const session = await createSession(url);
    await runTurn(url, session);

    const items = await messages(url, session);
    // `rich-turn` also emits its own tool, so select the adversarial one by name rather than by
    // assuming it is the only row.
    const tools = toolsOf(items).filter((row) => row.name === 'bash');
    expect(tools).toHaveLength(1);
    const tool = tools[0]!;
    expect(tool.state.status).toBe('completed');
    // The row id is the bridge's own, never the ACP call id. Scoped to the id field: an earlier
    // version searched the whole payload, where the call id legitimately appears elsewhere (it is
    // what correlates later updates to this row).
    expect(tool.id).toMatch(/^prt_/);
    expect(tool.id).not.toBe('reasoning:0');
  });
});

describe('a tool whose input arrives after the pending frame (opencode\'s shape)', () => {
  it('creates the row with the command, not the pending cwd-only snapshot', async () => {
    // Measured on opencode v2.0.32: `tool_call` is `{cwd}` with `status: pending`, the
    // command arrives in the `in_progress` update, and completion adds
    // `rawOutput.metadata`. The TUI's shell card reads `input.command` and only leaves
    // "Writing command…" when it exists, so publishing the pending snapshot left every
    // card stuck on that label; the search card had the same problem with `input.query`.
    const url = await start('rich-turn', { FAKE_ACP_TOOL_STAGES: '1', FAKE_ACP_REPLY: 'ok' });
    const session = await createSession(url);
    const stream = await sseDuring(url, () => runTurn(url, session));

    const events = stream
      .split('\n')
      .filter((line) => line.startsWith('data: '))
      .map((line) => JSON.parse(line.slice(6)) as { type: string; data: Record<string, unknown> });
    const of = (type: string) => events.filter((event) => event.type === type).map((event) => event.data);

    // The row is created at in_progress, with the stable tool name ("shell", not the
    // later title "echo hello" — the TUI picks its component by this name). `rich-turn`
    // has a tool of its own, so look the two up rather than assume they are the only ones.
    const names = of('session.tool.input.started').map((data) => data['name']);
    expect(names).toContain('shell');
    expect(names).toContain('websearch');
    expect(names.indexOf('shell')).toBeLessThan(names.indexOf('websearch'));
    expect(JSON.stringify(of('session.tool.input.ended'))).toContain('echo hello');

    const called = of('session.tool.called');
    expect(called.find((data) => (data['input'] as Record<string, unknown>)['command'] === 'echo hello')).toMatchObject({
      input: { command: 'echo hello', cwd: '/tmp' },
    });
    expect(called.find((data) => (data['input'] as Record<string, unknown>)['query'] === 'opencode v2')).toBeTruthy();

    // Completion carries the agent's own metadata and output text; failure carries its
    // reason. Both used to be flattened to `{}` / "tool failed".
    const success = of('session.tool.success').find((data) => data['metadata'] && (data['metadata'] as Record<string, unknown>)['exit'] === 0)!;
    expect(success['metadata']).toMatchObject({ exit: 0, status: 'completed' });
    expect(JSON.stringify(success['content'])).toContain('hello');
    // The failure carries a STRUCTURED error, because opencode v2's tool part declares
    // `state.error: {type, message}` and its renderer reads `.message` — a bare string made
    // the real TUI crash with "Expected a `string`, got `undefined`".
    const failed = of('session.tool.failed').find(
      (data) => (data['error'] as { message?: string } | undefined)?.message === 'Web search cancelled',
    )!;
    expect(failed).toBeTruthy();
    expect(failed['error']).toEqual({ type: 'tool', message: 'Web search cancelled' });
    expect(JSON.stringify(failed['content'])).toContain('Web search cancelled');
  });
});

describe('fs/find and image attachments from the TUI', () => {
  it('searches files for the @ autocomplete: substring, type filter, limit', async () => {
    // The TUI's @ attachment menu queries /api/fs/find; an always-empty answer
    // made every attachment search say "No matching files" — the entry point of
    // the whole image path was dead until this was implemented.
    const url = await start('rich-turn');
    const info = (await (await fetch(`${url}/api/info`)).json()) as {
      data?: { project?: { directory?: string } };
      location?: { directory?: string };
    };
    const root = info.data?.project?.directory ?? info.location?.directory ?? process.cwd();
    const find = async (params: string) =>
      (await (await fetch(`${url}/api/fs/find?location%5Bdirectory%5D=${encodeURIComponent(root)}&${params}`)).json()) as {
        data: Array<{ path: string; type: string }>;
      };
    const hit = await find('query=package.json&limit=5');
    expect(hit.data.some((e) => e.path === 'package.json' && e.type === 'file')).toBe(true);
    const dirs = await find('query=src&type=directory');
    expect(dirs.data.every((e) => e.type === 'directory')).toBe(true);
    const none = await find('query=definitely-not-here-xyz');
    expect(none.data).toEqual([]);
  });

  it('forwards a file:// image attachment as an ACP image block', async () => {
    // Measured v2.0.30: the TUI's @file picker sends {uri: "file://…", mime,
    // name} — NOT the base64 the schema's {data} suggests. The bridge reads the
    // file and inlines base64; the fake agent (image-capable) counts what
    // actually crossed the ACP wire in its reply.
    const url = await start('images', { FAKE_ACP_CAPS_IMAGES: '1' });
    const session = await createSession(url);
    const response = await fetch(`${url}/api/session/${session}/prompt`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        text: 'what is this',
        files: [
          {
            uri: `file://${join(process.cwd(), 'tests/fixtures/red.png')}`,
            mime: 'image/png',
            name: 'red.png',
          },
        ],
      }),
    });
    expect(response.status).toBe(200);
    // The reply arrives via the turn's events; the transcript read races the
    // turn when a previous test's server shares the process. Poll briefly.
    let text = '';
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const reply = [...(await messages(url, session))].reverse().find((m) => m.type === 'assistant');
      text = JSON.stringify(reply?.content ?? []);
      if (text.includes('images:1')) break;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    expect(text).toContain('images:1');
  });

  it('forwards a non-image file:// attachment as an ACP resource_link block', async () => {
    const url = await start('rich-turn', { FAKE_ACP_ECHO_PROMPT: '1' });
    const session = await createSession(url);
    const fileUri = pathToFileURL(join(process.cwd(), 'package.json')).href;
    const response = await fetch(`${url}/api/session/${session}/prompt`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        text: 'see @package.json',
        files: [{ uri: fileUri, name: 'package.json' }],
      }),
    });
    expect(response.status).toBe(200);
    await runTurn(url, session);
    const reply = [...(await messages(url, session))]
      .reverse()
      .find((m) => m.type === 'assistant' && JSON.stringify(m.content ?? []).includes('ECHO'));
    const text = (reply?.content ?? [])
      .map((part) => (typeof part.text === 'string' ? part.text : ''))
      .join('');
    const echoed = JSON.parse(text.slice(text.indexOf('['))) as Array<Record<string, unknown>>;
    expect(echoed).toContainEqual({
      type: 'resource_link',
      uri: fileUri,
      name: 'package.json',
    });
  });

  it('forwards directory file:// URIs (even with trailing slash) and preserves mimeType on resource_link', async () => {
    const url = await start('rich-turn', { FAKE_ACP_ECHO_PROMPT: '1' });
    const session = await createSession(url);
    const dirUri = `${pathToFileURL(join(process.cwd(), 'src')).href}/`;
    const fileUri = pathToFileURL(join(process.cwd(), 'package.json')).href;
    const winDirUri = 'file://D:\\a\\repo\\src\\';
    const response = await fetch(`${url}/api/session/${session}/prompt`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        text: 'check @src and @package.json',
        files: [
          { uri: dirUri },
          { uri: fileUri, mime: 'application/json', name: 'package.json' },
          { uri: winDirUri },
        ],
      }),
    });
    expect(response.status).toBe(200);
    await runTurn(url, session);
    const reply = [...(await messages(url, session))]
      .reverse()
      .find((m) => m.type === 'assistant' && JSON.stringify(m.content ?? []).includes('ECHO'));
    const text = (reply?.content ?? [])
      .map((part) => (typeof part.text === 'string' ? part.text : ''))
      .join('');
    const echoed = JSON.parse(text.slice(text.indexOf('['))) as Array<Record<string, unknown>>;
    expect(echoed).toContainEqual({
      type: 'resource_link',
      uri: dirUri,
      name: 'src',
    });
    expect(echoed).toContainEqual({
      type: 'resource_link',
      uri: fileUri,
      name: 'package.json',
      mimeType: 'application/json',
    });
    expect(echoed).toContainEqual({
      type: 'resource_link',
      uri: winDirUri,
      name: 'src',
    });
  });
});

describe('terminal form reply and cancel races', () => {
  it('cancels via the DELETE spelling the shipped client actually uses', async () => {
    // The v2.0.28+ client's Esc-on-a-form is `DELETE /api/session/:id/form/:fid`
    // (spec-declared 204, optional `message` query) — not the older POST /cancel. The
    // bridge only had the POST spelling, so the DELETE fell through to the generic 404:
    // the form stayed open with a red "Error", and the agent's elicitation hung pending
    // forever (the owner's report: pressing Esc did nothing but show the error).
    const url = await start('elicit-form');
    const session = await createSession(url);
    const promptRequest = fetch(`${url}/api/session/${session}/prompt`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'ask me' }),
    });

    let form: { id: string } | undefined;
    for (let attempt = 0; attempt < 40; attempt++) {
      const body = (await (await fetch(`${url}/api/session/${session}/form`)).json()) as {
        data: Array<{ id: string }>;
      };
      form = body.data[0];
      if (form) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(form).toBeDefined();

    // Esc, exactly as the client sends it: DELETE, with the optional message query.
    const cancel = await fetch(
      `${url}/api/session/${session}/form/${form!.id}?message=${encodeURIComponent('dismissed')}`,
      { method: 'DELETE' },
    );
    expect(cancel.status).toBe(204);
    // The form is gone from every list the client reads.
    expect((await (await fetch(`${url}/api/session/${session}/form`)).json()).data).toEqual([]);
    expect((await (await fetch(`${url}/api/form`)).json()).data).toEqual([]);
    // And the agent really got its answer: the turn can only finish once the
    // elicitation is resolved, and the fixture streams what it received.
    expect((await promptRequest).status).toBe(200);
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const active = (await (await fetch(`${url}/api/session/active`)).json()) as { data: Record<string, unknown> };
      if (!(session in active.data)) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const reply = [...(await messages(url, session))]
      .reverse()
      .find((item) => item.type === 'assistant');
    const text = JSON.stringify(reply?.content ?? []);
    expect(text).toContain('cancel');
  });


  it('settles once, rejects stale reply/cancel with 404, and restores the turn', async () => {
    const url = await start('elicit-form');
    const session = await createSession(url);
    const promptRequest = fetch(`${url}/api/session/${session}/prompt`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'ask me' }),
    });

    let form: { id: string } | undefined;
    for (let attempt = 0; attempt < 40; attempt++) {
      const body = (await (await fetch(`${url}/api/session/${session}/form`)).json()) as {
        data: Array<{ id: string }>;
      };
      form = body.data[0];
      if (form) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(form).toBeDefined();
    const globalBefore = (await (await fetch(`${url}/api/form`)).json()) as { data: Array<{ id: string }> };
    const aliasBefore = (await (await fetch(`${url}/api/form/request`)).json()) as { data: Array<{ id: string }> };
    expect(globalBefore.data.map((entry) => entry.id)).toContain(form!.id);
    expect(aliasBefore.data.map((entry) => entry.id)).toContain(form!.id);

    const cancel = await fetch(`${url}/api/session/${session}/form/${form!.id}/cancel`, { method: 'POST' });
    expect(cancel.status).toBe(204);
    const staleCancel = await fetch(`${url}/api/session/${session}/form/${form!.id}/cancel`, { method: 'POST' });
    const staleReply = await fetch(`${url}/api/session/${session}/form/${form!.id}/reply`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ answer: { strategy: 'balanced' } }),
    });
    expect(staleCancel.status).toBe(404);
    expect(staleReply.status).toBe(404);
    expect((await (await fetch(`${url}/api/session/${session}/form`)).json()).data).toEqual([]);
    expect((await (await fetch(`${url}/api/form`)).json()).data).toEqual([]);
    expect((await (await fetch(`${url}/api/form/request`)).json()).data).toEqual([]);

    expect((await promptRequest).status).toBe(200);
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const active = (await (await fetch(`${url}/api/session/active`)).json()) as { data: Record<string, unknown> };
      if (!(session in active.data)) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const transcript = await messages(url, session);
    expect(JSON.stringify(transcript)).toContain('ELICIT');
    expect(JSON.stringify(transcript)).toContain('cancel');
  });
});

describe('what the transcript tells the UI about a tool', () => {
  it('carries the times, at entry level rather than inside state', async () => {
    const url = await start('rich-turn');
    const session = await createSession(url);
    await runTurn(url, session);

    const entries = (await messages(url, session)).flatMap((item) => item.content ?? []);
    const tool = entries.find((entry) => entry.type === 'tool') as
      | { time?: { created?: number; completed?: number } }
      | undefined;
    expect(tool).toBeTruthy();
    // `created`/`ran` are the start and `completed` the end. They live on the entry,
    // NOT inside `state` — reading state.time is the mistake that made me report a
    // missing field that was there all along.
    expect(typeof tool?.time?.created).toBe('number');
    expect(typeof tool?.time?.completed).toBe('number');
  });
});

describe('protocol edges the official conformance corpus names', () => {
  it('answers an idle interrupt as interrupted:false and keeps the session usable', async () => {
    const url = await start('rich-turn', { FAKE_ACP_REPLY: 'after-idle' });
    const session = await createSession(url);
    // No turn is running: ACP's `session/cancel` must still be accepted quietly
    // (acpx's `acp.v1.session.cancel.idle`).
    const idle = await fetch(`${url}/api/session/${session}/interrupt`, { method: 'POST' });
    expect(idle.status).toBe(200);
    expect(await idle.json()).toEqual({ interrupted: false });
    await runTurn(url, session, 'still works');
    expect(JSON.stringify(await messages(url, session))).toContain('after-idle');
  });

  it('rejects an empty prompt with a readable 400', async () => {
    // acpx's `session.prompt.echo_empty`: an adapter must answer, not hang. For the
    // bridge the honest answer is "nothing to send".
    const url = await start('rich-turn');
    const session = await createSession(url);
    const response = await fetch(`${url}/api/session/${session}/prompt`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '' }),
    });
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error?: string }).error).toBe('prompt has no parts');
  });

  it('carries a resource_link across the wire and still answers', async () => {
    const url = await start('rich-turn', { FAKE_ACP_ECHO_PROMPT: '1' });
    const session = await createSession(url);
    const response = await fetch(`${url}/api/session/${session}/prompt`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        parts: [
          { type: 'text', text: 'see this' },
          { type: 'resource_link', uri: 'file:///tmp/a.txt', name: 'a.txt' },
        ],
      }),
    });
    expect(response.status).toBe(200);
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const active = (await (await fetch(`${url}/api/session/active`)).json()) as {
        data: Record<string, unknown>;
      };
      if (!(session in (active.data ?? {}))) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(JSON.stringify(await messages(url, session))).toContain('resource_link');
  });

  it('drops an unknown content type instead of failing the turn', async () => {
    // The agent's schema may reject a block type it has never heard of, and then
    // the whole turn is lost. The bridge drops it (and logs it) before sending.
    const url = await start('rich-turn', { FAKE_ACP_ECHO_PROMPT: '1' });
    const session = await createSession(url);
    const response = await fetch(`${url}/api/session/${session}/prompt`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        parts: [
          { type: 'text', text: 'hello' },
          { type: 'mystery', data: 1 },
        ],
      }),
    });
    expect(response.status).toBe(200);
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const active = (await (await fetch(`${url}/api/session/active`)).json()) as {
        data: Record<string, unknown>;
      };
      if (!(session in (active.data ?? {}))) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const transcript = JSON.stringify(await messages(url, session));
    expect(transcript).toContain('hello');
    expect(transcript).not.toContain('"mystery"');
  });

  it('treats a null directory as absent, not as a second workspace', async () => {
    // A malformed body (the TUI never sends this) must not create a session in a
    // guessed directory: null is absent, so the bridge's own directory applies.
    const url = await start('rich-turn');
    const response = await fetch(`${url}/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ location: { directory: null } }),
    });
    expect(response.status).toBe(200);
    const created = (await response.json()) as { data: { directory?: string } };
    expect(created.data.directory).toBe(process.cwd());
  });
});

describe('the agent slash commands (ACP available_commands_update)', () => {
  it('lists the agent\'s commands so the palette offers them', async () => {
    // dsh advertises ~45 slash commands over ACP (mostly skill runners); the bridge used
    // to log them away, so none could ever be triggered from this TUI while the same
    // agent's own web UI runs them fine. The commands must land in GET /api/command —
    // and a session that exists but has not started yet is started, because the palette
    // opens at startup, before any prompt.
    const url = await start('rich-turn', { FAKE_ACP_COMMANDS: '1' });
    await createSession(url); // creates + starts the agent lazily
    const response = await fetch(`${url}/api/command?location[directory]=${process.cwd()}`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      data: Array<{ name: string; description?: string }>;
    };
    const names = body.data.map((command) => command.name);
    expect(names).toContain('greet');
    expect(names).toContain('status');
    const greet = body.data.find((command) => command.name === 'greet');
    expect(greet?.description).toBe('Run the greet skill');
  });

  it('runs a picked command as a slash prompt, the ACP contract way', async () => {
    // "Commands are included as regular user messages in prompt requests … The Agent
    // recognizes the command prefix" (agentclientprotocol.com/protocol/v1/slash-commands).
    // The bridge turns POST /command {name, text} into the prompt `/greet hello` — same
    // turn lifecycle as any message. The echo fixture proves the exact text the agent
    // received, so this pins the contract byte for byte.
    const url = await start('rich-turn', { FAKE_ACP_COMMANDS: '1', FAKE_ACP_ECHO_PROMPT: '1' });
    const session = await createSession(url);
    const response = await fetch(`${url}/api/session/${session}/command`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'greet', text: 'hello', delivery: 'steer' }),
    });
    // The declaration is `successStatus: 204, empty: true` — same placeholder shape as
    // POST /prompt.
    // The declaration is `successStatus: 204, empty: true`, unlike POST /prompt's
    // 200-with-body: answering 200 made every command fail in the client with
    // `UnexpectedStatus: 200 / Failed to set up session`, and the composer then kept
    // its text and concatenated it onto the next command.
    expect(response.status).toBe(204);
    await runTurn(url, session);
    const reply = [...(await messages(url, session))]
      .reverse()
      .find((item) => item.type === 'assistant' && JSON.stringify(item.content ?? []).includes('ECHO'));
    const text = JSON.stringify(reply?.content ?? []);
    expect(text).toContain('/greet hello');
  });
});

describe('the verbs this client cannot perform', () => {
  it('refuses /generate with a declared status instead of an undeclared 204', async () => {
    const url = await start('rich-turn');
    const session = await createSession(url);

    // The TUI's `/btw` posts here and shows the returned `{text}` in a dialog. ACP has no
    // side-question method that leaves the conversation untouched (the unstable `session/fork`
    // would be that method, and dsh does not advertise it), so the answer must be the declared
    // 503 — a 204 from the generic verb fallback shows up as `UnexpectedStatus: 204`.
    const refused = await fetch(`${url}/api/session/${session}/generate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'side question' }),
    });
    expect(refused.status).toBe(503);
    const body = (await refused.json()) as { _tag?: string; message?: string; service?: string };
    expect(body._tag).toBe('ServiceUnavailableError');
    expect(body.message).toBe('side questions (/btw) are not acp supported');
    expect(body.service).toBe('session generation');
  });


  it('refuses every TUI feature ACP has no method for with a declared status', async () => {
    const url = await start('rich-turn');
    const session = await createSession(url);
    await runTurn(url, session, 'first turn');

    // The TUI offers these commands; ACP has no method behind them. Each must answer a
    // status the route *declares*, so the client shows an ordinary toast — the generic 204
    // fallback either threw `UnexpectedStatus` (204 outside declaredStatuses) or, worse,
    // silently did nothing while the UI believed the action succeeded.
    const cases: Array<{
      name: string;
      run: () => Promise<Response>;
      status: number;
      tag: string;
      message: string;
    }> = [
      {
        name: 'undo (revert stage)',
        run: () =>
          fetch(`${url}/api/session/${session}/revert/stage`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ messageID: 'msg_x', files: [] }),
          }),
        status: 409,
        tag: 'ConflictError',
        message: 'session undo (/undo) is not acp supported',
      },
      {
        name: 'redo (revert clear)',
        run: () => fetch(`${url}/api/session/${session}/revert`, { method: 'DELETE' }),
        status: 409,
        tag: 'ConflictError',
        message: 'session redo (/redo) is not acp supported',
      },
      {
        name: 'background',
        run: () => fetch(`${url}/api/session/${session}/background`, { method: 'POST' }),
        status: 400,
        tag: 'InvalidRequestError',
        message: 'background blocking tools (/background) are not acp supported',
      },
      {
        name: 'synthetic (editor context)',
        run: () =>
          fetch(`${url}/api/session/${session}/synthetic`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id: 'ctx_1', text: 'selection', description: 'editor', metadata: {} }),
          }),
        status: 409,
        tag: 'ConflictError',
        message: 'editor context (/synthetic) is not acp supported',
      },
      {
        name: 'fork',
        run: () =>
          fetch(`${url}/api/session/${session}/fork`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ before: 'msg_x' }),
          }),
        status: 400,
        tag: 'InvalidRequestError',
        message: 'session forking (/fork) is not acp supported',
      },
    ];
    for (const item of cases) {
      const response = await item.run();
      expect(`${item.name}: ${response.status}`).toBe(`${item.name}: ${item.status}`);
      const body = (await response.json()) as { _tag?: string; message?: string };
      expect(`${item.name}: ${body._tag}`).toBe(`${item.name}: ${item.tag}`);
      expect(`${item.name}: ${body.message}`).toBe(`${item.name}: ${item.message}`);
    }
  });

  it('answers the experimental wait verb so /undo does not hit the generic fallback', async () => {
    const url = await start('rich-turn');
    const session = await createSession(url);

    // The TUI calls `session.wait` after an interrupt and before staging an undo. The route
    // declares `successStatus: 204`; the generic unmatched-route fallback answered 200 with an
    // array, which the client rejects as UnexpectedStatus. With no turn running the wait
    // returns immediately.
    const response = await fetch(`${url}/api/experimental/session/${session}/wait`, {
      method: 'POST',
    });
    expect(response.status).toBe(204);
  });

  it('refuses /compact with a declared status instead of an undeclared 204', async () => {
    const url = await start('rich-turn');
    const session = await createSession(url);

    // The TUI's `/compact` posts here and shows the failure as a toast. The declaration is
    // `successStatus: 200, empty: false, declaredStatuses: [400,401,404,409]`, and the generated
    // client throws `UnexpectedStatus` for any status outside that set — which is what a 204 from
    // the generic unimplemented-verb fallback produced on screen.
    //
    // We cannot answer 200 with a `SessionInboxCompaction`, and must not invent one: ACP has no
    // method for a client to compact a session. `clientCapabilities.session.compaction` only
    // permits the *agent* to send compaction updates, and this bridge deliberately does not
    // advertise it. So the honest answer is a declared one.
    const refused = await fetch(`${url}/api/session/${session}/compact`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(refused.status).toBe(409);
    // The spec declares the 409 body as `ConflictError` (`{_tag, message, resource?}`); the
    // conformance probe rejects anything else, which is how an earlier `{error, detail}` shape was
    // caught.
    const body = (await refused.json()) as { _tag?: string; message?: string; resource?: string };
    expect(body._tag).toBe('ConflictError');
    expect(body.message).toBe('session compaction (/compact) is not acp supported');
    expect(body.resource).toBe('session.compaction');
  });

  it('still answers 204 for the verbs the spec declares empty', async () => {
    const url = await start('rich-turn');
    const session = await createSession(url);
    // `/environment` declares `success: NoContent`, so 204 is correct there — the fallback is only
    // wrong for verbs that declare a body. This guards the distinction.
    const environment = await fetch(`${url}/api/session/${session}/environment`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ variables: {} }),
    });
    expect(environment.status).toBe(204);
  });
});

describe('shapes the client indexes into', () => {
  it('answers /api/integration/:id with an object, not an array', async () => {
    const url = await start('rich-turn');
    const response = await fetch(`${url}/api/integration/anything`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { data?: { connections?: unknown } };
    // The client calls `.connections.filter(...)`; an array here throws.
    expect(Array.isArray(body.data)).toBe(false);
    expect(Array.isArray(body.data?.connections)).toBe(true);
  });
});

describe('the shell the TUI runs with !command', () => {
  it('accepts the session-scoped route and its plain-string command', async () => {
    const url = await start('rich-turn');
    const session = await createSession(url);
    // Exactly what the real TUI sends (read off its own request): a session-scoped path
    // and `{"command": "ls -la"}` — a string, not the global route's nested object.
    // Exactly what the real TUI sends (read off its own request): a session-scoped path and
    // `{"command": "ls -la"}` — a string, not the global route's nested object. The id is the
    // one the client chose, which is how its events are matched.
    const shellId = 'sh_session_scoped_id';
    const created = await fetch(`${url}/api/session/${session}/shell`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: shellId, command: 'echo shell-output-marker' }),
    });
    // The protocol declares `success: NoContent` for this endpoint and the generated
    // client marks it `empty: true` — a 200 here is rejected as `UnexpectedStatus: 200`,
    // which the TUI shows as "Failed to set up session". Nothing may read this body.
    expect(created.status).toBe(204);

    // The output stays readable through the cursor-paged route after the command exits. We do not
    // read it from `/api/shell`: that list holds only in-flight shells (the client's live table),
    // which is deliberate — see the shell-history case in tests.

    let output = '';
    for (let attempt = 0; attempt < 40; attempt++) {
      // The cursor-paged route the TUI's own shell row fetches, not `/api/shell/:id`:
      // the list deliberately carries no output (sending it there made the card skip its
      // fetch and render nothing).
      const polled = (await (await fetch(`${url}/api/shell/${shellId}/output`)).json()) as {
        data: { output?: string; size?: number };
      };
      output = polled.data.output ?? '';
      if ((polled.data.size ?? 0) > 0 && (polled.data.output ?? '') !== '') break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(output).toContain('shell-output-marker');
  });

  it('keeps cursor-paged output readable after the shell exits', async () => {
    const url = await start('rich-turn');
    // The global route answers immediately, unlike the session-scoped completion signal. It
    // lets us exercise the viewer contract the official TUI tests: an output cursor can advance,
    // then a final read after exit still supplies the tail.
    const started = (await (
      await fetch(`${url}/api/shell`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          command: {
            // `printf` and `sleep` are POSIX, and `node -e '<code>'` loses its quotes to
            // cmd.exe — so this is a script FILE too, for the same reason as `writeBytes`.
            command: twoStageWrite(),
          },
        }),
      })
    ).json()) as { data: { id: string } };
    const shellId = started.data.id;

    let first: { output: string; cursor: number; size: number; truncated: boolean } | undefined;
    for (let attempt = 0; attempt < 40; attempt++) {
      const body = (await (await fetch(`${url}/api/shell/${shellId}/output?cursor=0`)).json()) as {
        data: { output: string; cursor: number; size: number; truncated: boolean };
      };
      if (body.data.size > 0) {
        first = body.data;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(first).toBeDefined();
    expect(first!.cursor).toBeGreaterThanOrEqual(0);
    expect(first!.cursor).toBeLessThanOrEqual(first!.size);
    expect(first!.truncated).toBe(false);

    await new Promise((resolve) => setTimeout(resolve, 350));
    const tail = (await (await fetch(`${url}/api/shell/${shellId}/output?cursor=${first!.cursor}`)).json()) as {
      data: { output: string; cursor: number; size: number; truncated: boolean };
    };
    expect(tail.data.cursor).toBe(tail.data.size);
    expect(tail.data.cursor).toBeGreaterThanOrEqual(first!.cursor);
    expect(`${first!.output}${tail.data.output}`).toBe('firstsecond');
  });

  it('uses UTF-8 bytes, not JavaScript string units, for cursor and size', async () => {
    const url = await start('rich-turn');
    const started = (await (
      await fetch(`${url}/api/shell`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        // ★ `printf` does not exist in cmd.exe, so on Windows the shell produced nothing and
        // `size` stayed 0 — the test then failed on its very first wait, for a missing
        // utility rather than for the byte arithmetic it is about. `node -e` is present
        // wherever this suite runs, and writes the same bytes without a shell builtin.
        body: JSON.stringify({
          command: {
            command: writeBytes([0xc3, 0xa9, 0xf0, 0x9f, 0x99, 0x82, 0x78]), // é🙂x
          },
        }),
      })
    ).json()) as { data: { id: string } };
    const shellId = started.data.id;

    let first: { output: string; cursor: number; size: number; truncated: boolean } | undefined;
    for (let attempt = 0; attempt < 40; attempt++) {
      const body = (await (await fetch(`${url}/api/shell/${shellId}/output?cursor=0&limit=2`)).json()) as {
        data: { output: string; cursor: number; size: number; truncated: boolean };
      };
      if (body.data.size > 0) {
        first = body.data;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    // é is two UTF-8 bytes, 🙂 is four and x is one. The first two-byte page must
    // contain exactly é, then the next four-byte page exactly 🙂 — no UTF-16 offsets.
    expect(first).toEqual({ output: 'é', cursor: 2, size: 7, truncated: false });
    const second = (await (await fetch(`${url}/api/shell/${shellId}/output?cursor=2&limit=4`)).json()) as {
      data: { output: string; cursor: number; size: number; truncated: boolean };
    };
    expect(second.data).toEqual({ output: '🙂', cursor: 6, size: 7, truncated: false });
    const final = (await (await fetch(`${url}/api/shell/${shellId}/output?cursor=6&limit=4`)).json()) as {
      data: { output: string; cursor: number; size: number; truncated: boolean };
    };
    expect(final.data).toEqual({ output: 'x', cursor: 7, size: 7, truncated: false });
    const beyond = (await (await fetch(`${url}/api/shell/${shellId}/output?cursor=${Number.MAX_SAFE_INTEGER}`)).json()) as {
      data: { output: string; cursor: number; size: number; truncated: boolean };
    };
    expect(beyond.data).toEqual({ output: '', cursor: 7, size: 7, truncated: false });
  });

  it('removes a deleted shell from list and output endpoints', async () => {
    const url = await start('rich-turn');
    const started = (await (
      await fetch(`${url}/api/shell`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ command: { command: 'sleep 5' } }),
      })
    ).json()) as { data: { id: string } };
    const shellId = started.data.id;
    const removed = await fetch(`${url}/api/shell/${shellId}`, { method: 'DELETE' });
    expect(removed.status).toBe(204);
    expect((await fetch(`${url}/api/shell/${shellId}`)).status).toBe(404);
    expect((await fetch(`${url}/api/shell/${shellId}/output`)).status).toBe(404);
    const list = (await (await fetch(`${url}/api/shell`)).json()) as { data: Array<{ id: string }> };
    expect(list.data.map((shell) => shell.id)).not.toContain(shellId);
  });
});

describe('the shell id the client chooses', () => {
  it('keeps the id the client sent, because its events are matched by id', async () => {
    const url = await start('rich-turn');
    const session = await createSession(url);
    const chosen = 'sh_client_chosen_id';
    const response = await fetch(`${url}/api/session/${session}/shell`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: chosen, command: 'echo kept' }),
    });
    // `success: NoContent` — see the other shell test.
    expect(response.status).toBe(204);
    // The id the client chose is the one the shell is filed under: it created its row
    // under that id, and matches the events against it.
    const polled = (await (await fetch(`${url}/api/shell/${chosen}`)).json()) as { data: { id: string } };
    expect(polled.data.id).toBe(chosen);
  });
});

describe('the shapes the two opencode clients index into', () => {
  it('answers /api/config and /api/config/shell with bare arrays', async () => {
    const url = await start('rich-turn');
    // The TUI hydrates its config store from this and calls `config.list(...).findLast`;
    // the desktop's Settings page calls `.reduce` on the shell entry. Both are arrays.
    // An object here crashes one of them, and the TUI crash is reproduced by e2e-real-tui.
    for (const path of ['/api/config', '/api/config/shell']) {
      const response = await fetch(`${url}${path}`);
      expect(response.status).toBe(200);
      expect(Array.isArray(await response.json())).toBe(true);
    }
    // And it must not be the unknown-route fallback any more.
    expect(logs.filter((line) => line.includes('unhandled route') && line.includes('/api/config/shell'))).toEqual([]);
  });

  it('answers a CORS preflight, because one client is a browser page', async () => {
    const url = await start('rich-turn');
    const preflight = await fetch(`${url}/api/session/x/model`, {
      method: 'OPTIONS',
      headers: {
        origin: 'oc://renderer',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type',
      },
    });
    expect(preflight.status).toBe(204);
    // The origin is echoed (an allowlist, like upstream's `server/src/cors.ts`), never `*`.
    expect(preflight.headers.get('access-control-allow-origin')).toBe('oc://renderer');
    expect(preflight.headers.get('access-control-allow-credentials')).toBe('true');
    expect(preflight.headers.get('access-control-allow-headers')).toContain('content-type');
    const posted = await fetch(`${url}/api/session/x/model`, {
      method: 'POST',
      headers: { origin: 'oc://renderer', 'content-type': 'application/json' },
      body: '{}',
    });
    expect(posted.headers.get('access-control-allow-origin')).toBe('oc://renderer');
  });

  it('stamps the workspace the client asked about, and only then', async () => {
    const url = await start('rich-turn');
    const asked = '/tmp/asked-workspace';
    const withDir = (await (
      await fetch(`${url}/api/agent?location[directory]=${encodeURIComponent(asked)}`)
    ).json()) as { location: { directory: string } };
    expect(withDir.location.directory).toBe(asked);
    // No query, as the single-workspace TUI behaves: the bridge's own directory.
    const bare = (await (await fetch(`${url}/api/agent`)).json()) as { location: { directory: string } };
    expect(bare.location.directory).not.toBe(asked);
  });

  it('emits shell events the client can actually correlate and render', async () => {
    const url = await start('rich-turn');
    const session = await createSession(url);
    const chosen = 'sh_correlation_probe';
    const stream = collectSse(`${url}/api/event`, 4000);
    await new Promise((resolve) => setTimeout(resolve, 250));

    await fetch(`${url}/api/session/${session}/shell`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: chosen, command: 'echo rendered-output' }),
    });
    await new Promise((resolve) => setTimeout(resolve, 1200));
    stream.stop();

    const events = stream.frames.map((frame) => JSON.parse(frame) as {
      id: string; created?: number; metadata?: unknown;
      type: string;
      data: {
        sessionID?: string;
        output?: { output?: string; cursor?: number; size?: number; truncated?: boolean };
        shell?: { id?: string; output?: string };
      };
    });
    const started = events.find((e) => e.type === 'session.shell.started');
    const ended = events.find((e) => e.type === 'session.shell.ended');
    expect(started).toBeDefined();
    expect(ended).toBeDefined();

    for (const event of [started!, ended!]) {
      // The envelope id must name THIS shell (not an internal sequence number), and it
      // must carry the `evt_` prefix: both client generations derive the message id as
      // `event.id.replace(/^evt_/, "msg_")`, while the stored shell message is
      // `msg_<shellId>`. A bare `sh_…` id left the row pointing at `sh_…` — v2.2 resolves
      // the message before rendering and dropped the row, so `!command` showed nothing.
      expect(event.id).toBe(`evt_${chosen}`);
      expect(event.id.replace(/^evt_/, 'msg_')).toBe(`msg_${chosen}`);
      expect(event.created).toEqual(expect.any(Number));
      expect(event.metadata).toBeDefined();
      expect(event.data.sessionID).toBe(session);
      expect(event.data.shell?.id).toBe(chosen);
    }
    // This is the upstream v2 Shell.Output shape. The TUI transport's shellTerminal()
    // reads all four fields; sending the old plain-string shape left its output undefined.
    expect(ended!.data.output).toEqual({
      output: expect.stringContaining('rendered-output'),
      cursor: expect.any(Number),
      size: expect.any(Number),
      truncated: false,
    });
    expect(ended!.data.output!.cursor).toBe(ended!.data.output!.size);
    // And NOT on the shell object: the TUI's shell row skips its own fetch when the part
    // already has an output, so a value here kept the card empty.
    expect((ended!.data.shell as { output?: unknown }).output).toBeUndefined();
  });
});

describe('what the shell list tells the client', () => {
  it('scopes a running shell to its session and says where it ran', async () => {
    const url = await start('rich-turn');
    const session = await createSession(url);
    // The global route answers immediately, unlike the session-scoped one, whose HTTP response is
    // the completion signal and therefore returns only after the command settled. `sleep` keeps
    // the shell in flight, which matters: the list is the client's live table and holds only
    // running shells, so a command that finishes before we read would legitimately be absent.
    const shellId = 'sh_scoped_running';
    await fetch(`${url}/api/shell`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ command: { command: 'sleep 5', cwd: undefined } }),
    });
    const listed = (await (await fetch(`${url}/api/shell`)).json()) as {
      data: Array<{ id: string; status?: string; metadata?: { sessionID?: string }; location?: { directory?: string; project?: { id?: string } } }>;
    };
    const entry = listed.data.find((row) => row.status === 'running');
    expect(entry).toBeDefined();
    // The TUI draws a shell's card inside a session by `metadata.sessionID`
    // (`data.shell.listBySession`), and opens the output dialog with `entry.location`.
    expect(entry!.metadata?.sessionID).toBe(session);
    expect(entry!.location?.directory).toBeTruthy();
    expect(entry!.location?.project?.id).toMatch(/^proj/);
  });

  it('drops a finished shell from the live list but keeps its output readable', async () => {
    const url = await start('rich-turn');
    const session = await createSession(url);
    const shellId = 'sh_finished_but_readable';
    await fetch(`${url}/api/session/${session}/shell`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: shellId, command: 'echo still-readable' }),
    });
    await new Promise((resolve) => setTimeout(resolve, 400));

    // The client derives `backgroundRunning` from this list, so an exited shell must leave it —
    // otherwise the reopened card spins forever. The record itself survives, because the official
    // viewer's final read after exit is the output route.
    const listed = (await (await fetch(`${url}/api/shell`)).json()) as { data: Array<{ id: string }> };
    expect(listed.data.map((row) => row.id)).not.toContain(shellId);

    const output = (await (await fetch(`${url}/api/shell/${shellId}/output`)).json()) as {
      data: { output?: string; cursor?: number; size?: number };
    };
    // ★ `echo` is the PLATFORM's echo: cmd.exe terminates with CRLF, not LF. Asserting the
    // exact POSIX bytes made a correct capture look wrong on windows-latest.
    expect(output.data.output).toBe(process.platform === 'win32' ? 'still-readable\r\n' : 'still-readable\n');
    expect(output.data.cursor).toBe(output.data.size);
  });
});

describe('the tool row a shell expands into', () => {
  it('emits the part the transcript renders a !command in', async () => {
    const url = await start('rich-turn');
    const session = await createSession(url);
    const chosen = 'sh_tool_row_probe';
    const stream = collectSse(`${url}/api/event`, 5000);
    await new Promise((resolve) => setTimeout(resolve, 200));
    await fetch(`${url}/api/session/${session}/shell`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: chosen, command: 'echo tool-row' }),
    });
    await new Promise((resolve) => setTimeout(resolve, 1200));
    stream.stop();
    const events = stream.frames.map((frame) => JSON.parse(frame) as {
      id: string; type: string;
      data: { sessionID?: string; assistantMessageID?: string; id?: string; name?: string; input?: { command?: string }; metadata?: { shellID?: string } };
    });
    const started = events.find((e) => e.type === 'session.tool.input.started');
    const called = events.find((e) => e.type === 'session.tool.called');
    const success = events.find((e) => e.type === 'session.tool.success');
    expect(started).toBeDefined();
    expect(called).toBeDefined();
    expect(success).toBeDefined();
    // The row's message id comes from `event.id.replace(/^evt_/, "msg_")` in rows.ts, and
    // the component reads `metadata.shellID` and `input.command` off the part.
    expect(started!.id).toBe(`evt_${chosen}`);
    expect(started!.data.assistantMessageID).toBe(`msg_${chosen}`);
    expect(called!.data.input?.command).toBe('echo tool-row');
    expect(success!.data.metadata?.shellID).toBe(chosen);
  });
});

describe('the shell row in stored history', () => {
  it('survives a transcript reload as the shell message the client renders', async () => {
    const url = await start('rich-turn');
    const session = await createSession(url);
    const response = await fetch(`${url}/api/session/${session}/shell`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'sh_history_row', command: 'echo history-shell' }),
    });
    expect(response.status).toBe(204);
    await new Promise((resolve) => setTimeout(resolve, 400));

    // This is the reload path: the client reads the transcript, not the event stream. A shell is
    // its own message type in the published schema (`Session.Message.Shell`), and the TUI
    // matches `message.type === "shell"` to render it; storing it as an assistant `tool` part
    // brought it back as a generic card whose status and output were both wrong.
    const items = (await (await fetch(`${url}/api/session/${session}/message`)).json()) as {
      data: Array<Record<string, unknown>>;
    };
    const shell = items.data.find((item) => item.type === 'shell') as
      | {
          shellID?: string;
          command?: string;
          status?: string;
          exit?: number;
          output?: { output?: string; cursor?: number; size?: number; truncated?: boolean };
          time?: { created?: number; completed?: number };
        }
      | undefined;
    expect(shell).toBeDefined();
    expect(shell!.shellID).toBe('sh_history_row');
    expect(shell!.command).toBe('echo history-shell');
    expect(shell!.status).toBe('exited');
    expect(shell!.exit).toBe(0);
    // `Shell.Output` is the cursor-paged envelope, and the count is in UTF-8 bytes.
    // ★ The line ending is whatever the platform's own `echo` produced (CRLF on Windows);
    // what this asserts is that cursor and size agree with the bytes actually captured.
    const echoed = process.platform === 'win32' ? 'history-shell\r\n' : 'history-shell\n';
    expect(shell!.output).toEqual({
      output: echoed,
      cursor: Buffer.byteLength(echoed, 'utf8'),
      size: Buffer.byteLength(echoed, 'utf8'),
      truncated: false,
    });
    expect(shell!.time?.completed).toEqual(expect.any(Number));
  });
});

describe('replayed historical tool calls', () => {
  it('projects completed, unclosed, and failed single-frame replayed tool_calls without status running and timestamps reasoning', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oac-replay-tools-'));
    const mapPath = join(dir, 'sessions.json');
    const previous = process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
    process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = mapPath;
    try {
      const baseEnv = {
        OPENCODE_ACP_CLIENT_SESSION_MAP: mapPath,
        FAKE_ACP_CAPS_LOAD_SESSION: '1',
      };
      const first = await start('rich-turn', baseEnv);
      const warmup = await createSession(first);
      await runTurn(first, warmup);
      const session = await createSession(first);
      await runTurn(first, session);

      const second = await startLaunched('rich-turn', {
        ...baseEnv,
        FAKE_ACP_REPLAY_TOOLS: '1',
      });
      await fetch(`${second}/api/session/${session}`);
      const items = await messages(second, session);
      const assistant = items.find((item) => item.type === 'assistant') as
        | { content?: Array<Record<string, unknown>> }
        | undefined;
      expect(assistant).toBeDefined();
      const content = assistant!.content ?? [];

      const tools = content.filter((part) => part.type === 'tool') as Array<{
        id?: string;
        state?: { status?: string; input?: unknown; content?: Array<{ text?: string }>; error?: unknown };
        time?: { created?: unknown; completed?: unknown };
      }>;
      expect(tools).toHaveLength(3);
      expect(tools.some((t) => t.state?.status === 'running')).toBe(false);

      const done = tools.find((t) => t.id === 'rep-done');
      expect(done?.state?.status).toBe('completed');
      expect(done?.state?.content?.[0]?.text).toBe('replayed-tool-output');
      expect(typeof done?.time?.completed).toBe('number');

      const open = tools.find((t) => t.id === 'rep-open');
      expect(open?.state?.status).toBe('completed');
      expect(open?.state?.input).toEqual({});
      expect(typeof open?.time?.completed).toBe('number');

      const fail = tools.find((t) => t.id === 'rep-fail');
      expect(fail?.state?.status).toBe('error');
      expect(fail?.state?.error).toEqual({ type: 'tool', message: 'boom' });
      expect(typeof fail?.time?.completed).toBe('number');

      const reasoning = content.find((part) => part.type === 'reasoning') as
        | { time?: { created?: unknown; completed?: unknown } }
        | undefined;
      expect(reasoning?.time).toEqual({
        created: expect.any(Number),
        completed: expect.any(Number),
      });
    } finally {
      if (previous === undefined) delete process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'];
      else process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = previous;
      deferredRemovals.push(dir);
    }
  });
});
