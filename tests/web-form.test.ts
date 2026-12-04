/**
 * The `form.created` frame the **opencode web UI** needs in order to open its form dock.
 *
 * ★ The measured failure this test pins: a real session's `ask_user_question` made the bridge
 * build a form and emit `form.created` (`src/server.ts`, `awaitElicitation`), the TUI showed the
 * form — and the browser page showed only the blocked tool row (`使用了 1 个 ask_user_question`)
 * with the turn still running. The page then never asked for the form: the event already carried
 * the whole form, and the store did insert it. The app's request tree hid it.
 *
 * What the web app does with the event (opencode v2.4.3; identical in v2.4.1, which is what
 * `opencode serve` ships today):
 *
 *   packages/app/src/session/requests/session-request-tree.ts:73-86
 *     export function sessionFormRequest(session, request, sessionID) {
 *       return sessionTreeRequest(session, request, sessionID, (item) =>
 *         item.metadata?.kind === "question" ||
 *         item.metadata?.kind === "websearch.provider" ||
 *         item.metadata?.kind === "mcp-elicitation")
 *     }
 *
 *   packages/app/src/session/requests/model.ts:123-134
 *     const questionRequest = ... form?.metadata?.kind === "question" ? form : undefined
 *     const elicitationRequest = ... form?.metadata?.kind === "mcp-elicitation" ? form : undefined
 *
 *   packages/app/src/session/requests/model.ts:163
 *     return !!permissionRequest() || !!questionRequest() || !!elicitationRequest() || ...
 *
 *   packages/app/src/session/composer/session-composer-region.tsx:66-70
 *     (the question / elicitation docks are mounted from exactly those two memos)
 *
 * and the client store itself only reaches its `form.created` case at all when the event carries
 * a top-level `location` — the guard returns before the switch otherwise:
 *
 *   packages/client/src/solid/data.ts:1522-1533   `if (!event.location) { … return }`
 *   packages/client/src/solid/data.ts:1547-1551   `case "form.created": … setStore("session","form", …)`
 *
 * So the frame must be a `Form.Info` (id `frm_…`, the session the client opened, a title, a
 * non-empty field union) **with** a top-level location and `metadata.kind` set to a value the
 * request tree accepts. Without `metadata.kind` this test fails while the bridge log still says
 * the form was emitted — the exact shape of the report.
 *
 * Only a real browser can prove the dock actually paints; what is asserted here is the frame the
 * store and the request tree consume, plus the reload path (`GET /api/session/:id/form`) and the
 * answer round trip back to the agent.
 */
import http from 'node:http';
import type { IncomingMessage } from 'node:http';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

import { BridgeServer } from '../src/server.js';

const FAKE_AGENT = fileURLToPath(new URL('./fake-acp-agent.mjs', import.meta.url));

interface Frame {
  id: string;
  type: string;
  data: Record<string, unknown>;
  location?: { directory?: string };
}

/** The `Form.Info` subset this suite reads (opencode `packages/schema/src/form.ts`). */
interface FrameForm {
  id: string;
  sessionID: string;
  title: string;
  metadata?: Record<string, unknown>;
  fields: Array<{
    key: string;
    type: string;
    title?: string;
    options?: Array<{ value: string; label: string; description?: string }>;
  }>;
}

const servers: BridgeServer[] = [];

async function start(env: Record<string, string> = {}): Promise<string> {
  const server = new BridgeServer({
    command: process.execPath,
    args: [FAKE_AGENT],
    directory: process.cwd(),
    port: 0,
    // `FAKE_ACP_ELICIT` makes the fixture ask a real form-mode `elicitation/create` and block
    // until it is answered (see the switch's documentation in `tests/fake-acp-agent.mjs`).
    env: { FAKE_ACP_ELICIT: '1', ...env },
    onLog: () => {},
  });
  servers.push(server);
  const { host, port } = await server.listen();
  return `http://${host}:${port}`;
}

afterEach(async () => {
  while (servers.length) await servers.pop()?.close();
});

/**
 * A live SSE subscription over `node:http`.
 *
 * `fetch` cannot be used inside vitest: a `text/event-stream` body is buffered, so the reads never
 * resolve and every assertion here would time out no matter how correct the bridge is (the six
 * skipped cases in `tests/server.test.ts` were exactly this). `http.get` gives a real socket.
 */
function subscribe(url: string): {
  frames: Frame[];
  /** Resolves once the hub has registered us, so the first event is not lost. */
  ready: Promise<void>;
  until: (predicate: (types: string[]) => boolean, timeoutMs?: number) => Promise<Frame[]>;
  close: () => void;
} {
  const frames: Frame[] = [];
  const waiters: Array<() => void> = [];
  let buffer = '';
  let response: IncomingMessage | undefined;
  let markReady: () => void = () => {};
  const ready = new Promise<void>((resolve) => {
    markReady = resolve;
  });

  const request = http.get(`${url}/api/event`, (incoming) => {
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
            frames.push(JSON.parse(line.slice(6)) as Frame);
          } catch {
            /* a frame split across chunks: the next read completes it */
          }
        }
        for (const wake of waiters.splice(0)) wake();
        index = buffer.indexOf('\n\n');
      }
    });
  });
  request.on('error', () => {});

  return {
    frames,
    ready,
    async until(predicate, timeoutMs = 10_000) {
      const deadline = Date.now() + timeoutMs;
      while (!predicate(frames.map((frame) => frame.type)) && Date.now() < deadline) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 25);
          waiters.push(() => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
      return frames;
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
  return ((await response.json()) as { data: { id: string } }).data.id;
}

/** The assistant text of a session, newest message first, concatenated. */
async function assistantText(url: string, session: string): Promise<string> {
  const body = (await (await fetch(`${url}/api/session/${session}/message`)).json()) as {
    data: Array<{ type?: string; content?: Array<{ type?: string; text?: string }> }>;
  };
  return body.data
    .filter((message) => message.type === 'assistant')
    .flatMap((message) => message.content ?? [])
    .map((part) => (typeof part.text === 'string' ? part.text : ''))
    .join('');
}

describe('the form.created frame the opencode web UI consumes', () => {
  it('carries Form.Info plus the location and metadata.kind its request tree needs', async () => {
    const url = await start();
    const stream = subscribe(url);
    await stream.ready;

    const session = await createSession(url);
    // The turn cannot finish until the elicitation is answered, so it is left pending on purpose.
    const prompt = fetch(`${url}/api/session/${session}/prompt`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'ask me' }),
    });
    prompt.catch(() => undefined);

    const frames = await stream.until((types) => types.includes('form.created'));
    stream.close();
    const created = frames.find((frame) => frame.type === 'form.created');
    expect(created).toBeDefined();

    // 1. The store's guard: `packages/client/src/solid/data.ts:1522` returns on a frame with no
    //    location, before its `form.created` case (1547) can insert the form.
    expect(created!.location).toMatchObject({ directory: expect.any(String) });

    // 2. `Form.Info` as `packages/schema/src/form.ts` declares it, from the fake agent's schema.
    const form = created!.data['form'] as FrameForm;
    expect(form).toBeDefined();
    expect(form.id).toMatch(/^frm_/);
    // The handler keys the store by `form.sessionID`, so it must be the session the page opened.
    expect(form.sessionID).toBe(session);
    expect(form.title.length).toBeGreaterThan(0);
    expect(form.fields.length).toBeGreaterThan(0);
    for (const field of form.fields) {
      expect(['string', 'number', 'integer', 'boolean', 'multiselect']).toContain(field.type);
      expect(field.key.length).toBeGreaterThan(0);
      // `multiselect` requires `options` in the schema; the dock dereferences them unguarded.
      if (field.type === 'multiselect') expect(field.options?.length ?? 0).toBeGreaterThan(0);
    }
    expect(form.fields.find((field) => field.key === 'strategy')).toMatchObject({
      type: 'string',
      options: [
        { value: 'conservative', label: 'conservative' },
        { value: 'balanced', label: 'balanced' },
      ],
    });

    // 3. The requirement under test: this is the only thing standing between the event above and
    //    a dock on screen. `sessionFormRequest` (session-request-tree.ts:73-86) drops everything
    //    that does not match one of its three kinds, and `model.ts:130-134` mounts the generic
    //    elicitation dock for this one.
    expect(form.metadata?.['kind']).toBe('mcp-elicitation');

    // 4. The reload / reconnect path the page also uses (`data.session.form.sync`): the same form
    //    must be listed for that session, or a page opened after the event would never see it.
    const listed = (await (await fetch(`${url}/api/session/${session}/form`)).json()) as { data: FrameForm[] };
    expect(listed.data).toEqual([form]);

    // 5. And it is answerable: the reply reaches the agent, which is what unblocks the turn.
    const reply = await fetch(`${url}/api/session/${session}/form/${form.id}/reply`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ answer: { strategy: 'balanced', notes: '', extras: [] } }),
    });
    expect(reply.status).toBe(204);
    expect((await prompt).status).toBe(200);

    const deadline = Date.now() + 10_000;
    let text = '';
    while (Date.now() < deadline) {
      text = await assistantText(url, session);
      if (text.includes('ELICIT')) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    // The fixture streams what the client actually sent back over ACP.
    expect(text).toContain('ELICIT');
    expect(text).toContain('balanced');
  });
});
