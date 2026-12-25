/**
 * Config and plugin management belong to this agent's helper now. Config is still the one
 * intentionally shared document; runtime plugin/MCP state is per helper.
 */
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { BridgeServer } from '../src/server.js';

const FAKE_AGENT = fileURLToPath(new URL('./fake-acp-agent.mjs', import.meta.url));
const servers: BridgeServer[] = [];
const helpers: http.Server[] = [];

async function helper(): Promise<string> {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://helper');
    const reply = (body: unknown, status = 200): void => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === '/api/config' && req.method === 'GET') {
      reply([
        {
          type: 'document',
          path: '/sandbox/opencode/opencode.json',
          info: {
            theme: 'sandbox-theme',
            model: { providerID: 'opencode', modelID: 'big' },
            plugin: ['sandbox-plugin'],
          },
        },
      ]);
      return;
    }
    if (url.pathname === '/api/config/shell' && req.method === 'GET') {
      reply([{ name: 'sandbox-shell' }]);
      return;
    }
    if (url.pathname === '/api/experimental/config' && req.method === 'PATCH') {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      reply({ seen: Buffer.concat(chunks).toString('utf8') });
      return;
    }
    if (url.pathname === '/api/plugin' && req.method === 'GET') {
      reply([{ name: 'sandbox-plugin' }]);
      return;
    }
    if (url.pathname === '/api/plugin/check' && req.method === 'POST') {
      reply({ checked: true });
      return;
    }
    if (url.pathname === '/api/mcp' && req.method === 'GET') {
      reply({ location: { directory: '/sandbox' }, data: [{ name: 'sandbox-mcp', status: { status: 'connected' } }] });
      return;
    }
    if (url.pathname === '/api/reference' && req.method === 'GET') {
      reply({ location: { directory: '/sandbox' }, data: [{ id: 'ref-1' }] });
      return;
    }
    if (url.pathname === '/api/websearch/provider' && req.method === 'GET') {
      reply({ location: { directory: '/sandbox' }, data: [{ id: 'sandbox-search' }] });
      return;
    }
    if (url.pathname === '/api/experimental/mcp/sandbox/connect' && req.method === 'POST') {
      reply({ connected: 'sandbox' });
      return;
    }
    reply({ helperMiss: true }, 404);
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  helpers.push(server);
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return `http://127.0.0.1:${port}`;
}

async function bridge(webProxy: string): Promise<string> {
  const server = new BridgeServer({
    command: process.execPath,
    args: [FAKE_AGENT],
    directory: process.cwd(),
    port: 0,
    env: {},
    webProxy,
    onLog: () => {},
  });
  servers.push(server);
  const { host, port } = await server.listen();
  return `http://${host}:${port}`;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  while (servers.length) await servers.pop()?.close();
  while (helpers.length) {
    const server = helpers.pop()!;
    await new Promise<void>((done) => server.close(() => done()));
  }
});

describe('sandbox config and plugins', () => {
  it('keeps config native: opencode config is not read from the helper', async () => {
    vi.stubEnv('OPENCODE_ACP_CLIENT_HELPER_CONFIG', '/sandbox/config');
    const base = await bridge(await helper());
    const response = await fetch(`${base}/api/config`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as Array<{
      type: string;
      info: { theme?: string; model?: { providerID?: string } };
    }>;
    expect(body[0]?.type).toBe('document');
    expect(body[0]?.info.theme).toBeUndefined();
    expect(body[0]?.info.model?.providerID).not.toBe('opencode');
  });

  it('does not proxy shell list or plugin list from the helper', async () => {
    vi.stubEnv('OPENCODE_ACP_CLIENT_HELPER_CONFIG', '/sandbox/config');
    const base = await bridge(await helper());
    const shells = (await (await fetch(`${base}/api/config/shell`)).json()) as unknown[];
    expect(shells).toEqual([]);
    const plugins = (await (await fetch(`${base}/api/plugin`)).json()) as unknown[];
    expect((plugins as { data?: unknown[] }).data).toEqual([]);
  });

  it('does not forward config writes or plugin actions to the helper', async () => {
    vi.stubEnv('OPENCODE_ACP_CLIENT_HELPER_CONFIG', '/sandbox/config');
    const base = await bridge(await helper());
    const patched = await fetch(`${base}/api/experimental/config`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: '{"theme":"dark"}',
    });
    expect(await patched.json()).not.toEqual({ seen: '{"theme":"dark"}' });
    expect([204, 200]).toContain(patched.status);
    const checked = await fetch(`${base}/api/plugin/check`, { method: 'POST' });
    expect(await checked.json()).not.toEqual({ checked: true });
    expect([204, 200]).toContain(checked.status);
  });

  it('does not proxy opencode MCP state to the sandbox helper', async () => {
    vi.stubEnv('OPENCODE_ACP_CLIENT_HELPER_CONFIG', '/sandbox/config');
    const base = await bridge(await helper());
    const mcp = (await (await fetch(`${base}/api/mcp`)).json()) as { data: Array<{ name: string }> };
    expect(mcp.data).toEqual([]);
    const pending = await fetch(`${base}/api/experimental/mcp/sandbox/connect`, { method: 'POST' });
    expect(await pending.json()).not.toEqual({ connected: 'sandbox' });
    expect([204, 200]).toContain(pending.status);
    const reference = (await (await fetch(`${base}/api/reference`)).json()) as { data: Array<{ id: string }> };
    expect(reference.data[0]?.id).toBe('ref-1');
    const search = (await (await fetch(`${base}/api/websearch/provider`)).json()) as {
      data: Array<{ id: string }>;
    };
    expect(search.data[0]?.id).toBe('sandbox-search');
  });

  it('keeps config and plugin native outside a sandbox too', async () => {
    const base = await bridge(await helper());
    const plugins = (await (await fetch(`${base}/api/plugin`)).json()) as { data?: unknown[] };
    expect(plugins.data).toEqual([]);
    const shells = (await (await fetch(`${base}/api/config/shell`)).json()) as unknown[];
    expect(shells).toEqual([]);
  });
});
