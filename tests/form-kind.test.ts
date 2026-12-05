/**
 * `Form.Info.metadata.kind` is load-bearing for the opencode web UI.
 *
 * Measured against `packages/app/src/session/requests/session-request-tree.ts`: the request tree
 * keeps a request only when `metadata.kind` is `question`, `websearch.provider` or `mcp-elicitation`.
 * The store accepts `form.created` regardless, so a form without `kind` exists server-side, is
 * fetched by nobody, and the turn waits on an answer that can never be given — the exact shape of
 * the owner's report ("ask_user_question never showed a form").
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

import { BridgeServer } from '../src/server.js';
import { FORM_KIND_ELICITATION } from '../src/contract.js';
import { removeDirSync } from './remove-dir.js';

const FAKE_AGENT = fileURLToPath(new URL('./fake-acp-agent.mjs', import.meta.url));
const servers: BridgeServer[] = [];
const dirs: string[] = [];

afterEach(async () => {
  while (servers.length) await servers.pop()?.close();
  for (const dir of dirs.splice(0)) removeDirSync(dir);
});

describe('the form a client must be able to answer', () => {
  it('carries metadata.kind on the elicitation form, so the web UI can mount its dock', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oac-form-kind-'));
    dirs.push(dir);
    const server = new BridgeServer({
      command: process.execPath,
      args: [FAKE_AGENT],
      directory: dir,
      port: 0,
      env: { FAKE_ACP_MODELS: '1', FAKE_ACP_ELICIT: '1' },
      onLog: () => {},
    });
    servers.push(server);
    const { host, port } = await server.listen();
    const url = `http://${host}:${port}`;
    const created = (await (
      await fetch(`${url}/api/session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ location: { directory: dir } }),
      })
    ).json()) as { data?: { id?: string } };
    const session = created.data?.id;
    expect(session).toBeTruthy();
    // The agent asks on its first turn; the bridge must expose the form with the kind the web UI
    // filters on. `GET /form` serves the same object the SSE frame carried.
    void fetch(`${url}/api/session/${session}/prompt`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ parts: [{ type: 'text', text: 'ask me' }] }),
    }).catch(() => undefined);
    const deadline = Date.now() + 10_000;
    let form: { metadata?: { kind?: string } } | undefined;
    while (Date.now() < deadline) {
      const listed = (await (await fetch(`${url}/api/session/${session}/form`)).json()) as {
        data?: Array<{ metadata?: { kind?: string } }>;
      };
      form = listed.data?.[0];
      if (form) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(form).toBeTruthy();
    expect(form?.metadata?.kind).toBe(FORM_KIND_ELICITATION);
  });
});
