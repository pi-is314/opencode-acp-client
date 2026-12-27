/**
 * Each session's catalog is its own.
 *
 * ACP scopes config options (models, reasoning effort…) to a session: `session/new`,
 * `session/load` and `session/resume` each carry their own list, and
 * `session/set_config_option` targets one session. The bridge kept them in a single
 * field while one connection meant one session; now that a connection can host many
 * sessions, a single field lets the newest session's defaults — or a switch meant for
 * another session — leak across.
 *
 * Asserted here, on the client, because the bug is bookkeeping: nothing in the HTTP
 * surface would show it until a shared connection exists.
 */
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

import { AcpClient } from '../src/acp/client.js';

const FAKE_AGENT = fileURLToPath(new URL('./fake-acp-agent.mjs', import.meta.url));

const clients: AcpClient[] = [];

function makeClient(env: Record<string, string> = { FAKE_ACP_MODELS: '1' }, logs?: string[]): AcpClient {
  const client = new AcpClient({
    command: process.execPath,
    args: [FAKE_AGENT],
    env,
    onLog: (line) => logs?.push(line),
  });
  clients.push(client);
  return client;
}

/** The `model` option's value as the agent advertised it, e.g. `["fake","model-1"]`. */
function modelValue(client: AcpClient, sessionId?: string): string | undefined {
  const option = client
    .configOptionsFor(sessionId)
    .find((entry) => (entry.id ?? (entry as { configId?: string }).configId) === 'model');
  return option?.currentValue === undefined ? undefined : String(option.currentValue);
}

afterEach(async () => {
  while (clients.length) await clients.pop()?.dispose();
});

describe('per-session catalogs on one connection', () => {
  it('keeps two sessions apart through new/set_config', async () => {
    const client = makeClient();
    await client.initialize();
    const a = await client.newSession(process.cwd());
    const b = await client.newSession(process.cwd());

    expect(modelValue(client, a.sessionId)).toBe('["fake","model-1"]');
    expect(modelValue(client, b.sessionId)).toBe('["fake","model-1"]');

    // A switch meant for A must not touch B…
    await client.setConfig(a.sessionId, 'model', '["fake","model-2"]');
    expect(modelValue(client, a.sessionId)).toBe('["fake","model-2"]');
    expect(modelValue(client, b.sessionId)).toBe('["fake","model-1"]');

    // …and the compat getter tracks the most recently touched session.
    expect(modelValue(client)).toBe('["fake","model-2"]');

    // An agent-pushed config state lands on the session it names, and only there.
    client.applyConfigOptions(b.sessionId, [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: '["fake","model-2"]',
        options: [],
      },
    ]);
    expect(modelValue(client, b.sessionId)).toBe('["fake","model-2"]');
    expect(modelValue(client, a.sessionId)).toBe('["fake","model-2"]');
  });

  it('keeps configOptions[model] authoritative over hyphen-suffixed models and switches via session/set_config_option', async () => {
    const logs: string[] = [];
    const client = makeClient({ FAKE_ACP_MODELS: 'bare', FAKE_ACP_MODELS_HYPHEN: '1' }, logs);
    await client.initialize();
    const session = await client.newSession(process.cwd());

    const modelOptions = client
      .configOptionsFor(session.sessionId)
      .filter((entry) => entry.category === 'model' || (entry.id ?? entry.configId) === 'model');
    expect(modelOptions).toHaveLength(1);
    expect(modelOptions[0]?.options).toEqual([
      { value: 'bare-1', name: 'Bare One' },
      { value: 'bare-2', name: 'Bare Two' },
    ]);
    expect(client.standardModelsFor(session.sessionId)).toBeUndefined();

    await client.setConfig(session.sessionId, 'model', 'bare-2');
    expect(modelValue(client, session.sessionId)).toBe('bare-2');
    // ★ The fixture writes `[fake] set_config_option …` to STDERR and then answers on STDOUT; the
    // client forwards those two pipes independently, so the log line's delivery is NOT ordered
    // against the RPC response. Asserting immediately after `setConfig()` resolves therefore
    // measured the race, not the behaviour — one of two gate runs failed here while the other
    // passed on identical code. Wait for the CONDITION; the negative assertion below stays
    // synchronous, because a line that must not appear cannot be waited for.
    const sawSetConfigOption = async (): Promise<boolean> => {
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline) {
        if (logs.some((line) => line.includes('[fake] set_config_option model=bare-2'))) return true;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      return false;
    };
    expect(await sawSetConfigOption()).toBe(true);
    expect(logs.some((line) => line.includes('[fake] set_model='))).toBe(false);
  });

  it('keeps session/set_model for agents that only advertise models.availableModels', async () => {
    const logs: string[] = [];
    const client = makeClient({ FAKE_ACP_MODELS_FIELD: '1' }, logs);
    await client.initialize();
    const session = await client.newSession(process.cwd());

    const modelOptions = client
      .configOptionsFor(session.sessionId)
      .filter((entry) => entry.category === 'model' || (entry.id ?? entry.configId) === 'model');
    expect(modelOptions).toHaveLength(1);

    await client.setConfig(session.sessionId, 'model', 'qwen-like-2');
    // The fixture writes its stderr line independently of the RPC response, so waiting for the
    // the RPC alone races the log delivery (the same race the sibling test above documents).
    const sawSetModel = async (): Promise<boolean> => {
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline) {
        if (logs.some((line) => line.includes('[fake] set_model=qwen-like-2'))) return true;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      return false;
    };
    expect(await sawSetModel()).toBe(true);
    expect(logs.some((line) => line.includes('[fake] set_config_option model='))).toBe(false);
  });
});
