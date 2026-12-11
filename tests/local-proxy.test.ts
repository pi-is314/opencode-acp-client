/**
 * The local-machine routes (`fs/list|find|write|watch`, `pty`, `shell`) are proxied to the real
 * opencode server this bridge already borrows for the web page. They are NOT agent state: the
 * filesystem and the shell belong to the machine, and the client scopes them with
 * `location[directory]`. Everything agent-scoped must stay OURS.
 */
import http from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

import { BridgeServer } from '../src/server.js';

const FAKE_AGENT = fileURLToPath(new URL('./fake-acp-agent.mjs', import.meta.url));
const servers: BridgeServer[] = [];
const helpers: http.Server[] = [];
const helperSockets = new Set<import('node:net').Socket>();

async function helper(): Promise<string> {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://helper');
    const reply = (body: unknown, status = 200): void => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === '/api/fs/list') {
      if (url.searchParams.get('encoding') === '1') {
        const body = gzipSync(JSON.stringify({ data: [{ name: 'a.txt' }], seen: req.url }));
        res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' });
        res.end(body);
        return;
      }
      reply({ data: [{ name: 'a.txt' }], seen: req.url, method: req.method });
      return;
    }
    if (url.pathname.startsWith('/api/fs/read/')) {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end('sandbox-bytes');
      return;
    }
    if (url.pathname === '/api/fs/find') {
      reply({ data: [{ path: 'found.ts' }], seen: req.url });
      return;
    }
    if (url.pathname === '/api/experimental/fs/write') {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      reply({ seen: req.url, body: Buffer.concat(chunks).toString('utf8') });
      return;
    }
    if (url.pathname === '/api/experimental/fs/watch') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
      res.write('data: one\n\n');
      setTimeout(() => {
        res.write('data: two\n\n');
        res.end();
      }, 30);
      return;
    }
    if (url.pathname === '/api/worktree' && req.method === 'GET') {
      reply({ data: [{ directory: '/work/wt' }], seen: req.url });
      return;
    }
    if (url.pathname === '/api/vcs/status') {
      reply({ location: { directory: '/work' }, data: [{ file: 'a.ts', status: 'modified' }], seen: req.url });
      return;
    }
    if (url.pathname === '/api/pty' || url.pathname === '/api/experimental/persistent-pty') {
      reply({ id: 'pty_1', title: 'shell', seen: req.url });
      return;
    }
    reply({ helperMiss: true }, 404);
  });
  // The live terminal channel is a WebSocket upgrade; echo whatever the client sends.
  server.on('upgrade', (_req, socket) => {
    helperSockets.add(socket);
    socket.on('close', () => helperSockets.delete(socket));
    socket.write('HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\n\r\n');
    socket.on('data', (chunk) => socket.write(chunk));
    socket.on('error', () => socket.destroy());
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  helpers.push(server);
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return `http://127.0.0.1:${port}`;
}

async function bridge(webProxy?: string): Promise<string> {
  const server = new BridgeServer({
    command: process.execPath,
    args: [FAKE_AGENT],
    directory: process.cwd(),
    port: 0,
    env: {},
    ...(webProxy ? { webProxy } : {}),
    onLog: () => {},
  });
  servers.push(server);
  const { host, port } = await server.listen();
  return `http://${host}:${port}`;
}

afterEach(async () => {
  for (const socket of helperSockets) socket.destroy();
  helperSockets.clear();
  while (servers.length) await servers.pop()?.close();
  while (helpers.length) {
    const server = helpers.pop()!;
    await new Promise<void>((done) => server.close(() => done()));
  }
});

describe('local-machine routes proxy to the helper', () => {
  it('forwards a proxied route with its location query untouched', async () => {
    const base = await bridge(await helper());
    const response = await fetch(`${base}/api/pty?location%5Bdirectory%5D=%2Fwork&path=src`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { id: string; seen: string };
    expect(body.id).toBe('pty_1');
    expect(body.seen).toContain('location%5Bdirectory%5D=%2Fwork');
    expect(body.seen).toContain('path=src');
  });

  it('proxies fs read/list/find when a helper is configured', async () => {
    const base = await bridge(await helper());
    const list = await fetch(`${base}/api/fs/list?location%5Bdirectory%5D=%2Fwork&path=src`);
    const listBody = (await list.json()) as { data: unknown[]; seen: string };
    expect(listBody.data).toHaveLength(1);
    expect(listBody.seen).toContain('path=src');
    const read = await fetch(`${base}/api/fs/read/a.txt?location%5Bdirectory%5D=%2Fwork`);
    expect(read.status).toBe(200);
    expect(await read.text()).toBe('sandbox-bytes');
    const found = await fetch(`${base}/api/fs/find?location%5Bdirectory%5D=%2Fwork&query=a`);
    expect(((await found.json()) as { seen: string }).seen).toContain('query=a');
  });

  it('proxies worktree to the helper', async () => {
    const base = await bridge(await helper());
    const response = await fetch(`${base}/api/worktree?location%5Bdirectory%5D=%2Fwork`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: unknown[]; seen: string };
    expect(body.data).toHaveLength(1);
    expect(body.seen).toContain('location%5Bdirectory%5D=%2Fwork');
  });

  it('proxies vcs to the helper', async () => {
    const base = await bridge(await helper());
    const response = await fetch(`${base}/api/vcs/status?location%5Bdirectory%5D=%2Fwork`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: unknown[]; seen: string };
    expect(body.data).toHaveLength(1);
    expect(body.seen).toContain('location%5Bdirectory%5D=%2Fwork');
  });

  it('drops the upstream content-encoding after fetch decoded the body', async () => {
    const base = await bridge(await helper());
    const response = await fetch(`${base}/api/fs/list?location%5Bdirectory%5D=%2Fwork&encoding=1`);
    expect(response.status).toBe(200);
    // Forwarding `content-encoding` after undici decoded the body makes the TUI's fetch try to
    // gunzip plain JSON (measured: `/cd` said "Could not search directories").
    expect(response.headers.get('content-encoding')).toBeNull();
    expect(((await response.json()) as { data: unknown[] }).data).toHaveLength(1);
  });

  it('forwards a non-JSON body byte for byte (a file write is not JSON)', async () => {
    const base = await bridge(await helper());
    const response = await fetch(`${base}/api/experimental/fs/write?path=a.txt`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: 'hello\nworld\n',
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { body: string };
    expect(body.body).toBe('hello\nworld\n');
  });

  it('streams fs/watch (SSE) instead of buffering it', async () => {
    const base = await bridge(await helper());
    const response = await fetch(`${base}/api/experimental/fs/watch?location%5Bdirectory%5D=%2Fwork`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"path":"a.txt"}',
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');
    const text = await response.text();
    expect(text).toContain('data: one');
    expect(text).toContain('data: two');
  });

  it('forwards pty create, and leaves agent-scoped routes OURS', async () => {
    const helperPort = await helper();
    const base = await bridge(helperPort);
    const pty = await fetch(`${base}/api/pty?location%5Bdirectory%5D=%2Fwork`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(pty.status).toBe(200);
    expect(((await pty.json()) as { id: string }).id).toBe('pty_1');

    // `/api/session` must never reach the helper: its sessions are not opencode's.
    const sessions = await fetch(`${base}/api/session`);
    expect(sessions.status).toBe(200);
    const body = (await sessions.json()) as { data?: unknown };
    expect(body).not.toHaveProperty('helperMiss');
  });

  it('answers 502 when the helper is gone, not a silent empty envelope', async () => {
    const helperPort = await helper();
    const base = await bridge(helperPort);
    await new Promise<void>((done) => helpers.pop()!.close(() => done()));
    const response = await fetch(`${base}/api/pty?location%5Bdirectory%5D=%2Fwork`);
    expect(response.status).toBe(502);
    expect(((await response.json()) as { error: { type: string } }).error.type).toBe('BadGateway');
  });

  it('applies the cross-site allowlist before proxying', async () => {
    const base = await bridge(await helper());
    const response = await fetch(`${base}/api/pty?location%5Bdirectory%5D=%2Fwork`, {
      headers: { origin: 'https://evil.example' },
    });
    expect(response.status).toBe(403);
  });
});

function upgrade(
  base: string,
  path: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; socket: import('node:net').Socket; first: Promise<string> }> {
  const url = new URL(base);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: url.hostname,
      port: url.port,
      path,
      headers: { connection: 'upgrade', upgrade: 'websocket', ...headers },
    });
    req.on('upgrade', (response, socket) => {
      const first = new Promise<string>((done) => socket.once('data', (chunk) => done(String(chunk))));
      resolve({ status: response.statusCode ?? 0, socket, first });
    });
    req.on('response', (response) => reject(new Error(`no upgrade: ${response.statusCode}`)));
    req.on('error', reject);
    req.end();
  });
}

describe('fs without a helper', () => {
  it('answers 503 with a reason instead of a native implementation', async () => {
    const base = await bridge();
    const response = await fetch(`${base}/api/fs/list?location%5Bdirectory%5D=%2Fwork`);
    expect(response.status).toBe(503);
    const body = (await response.json()) as { error?: { message?: string } };
    expect(body.error?.message).toContain('local opencode helper');
  });
});

describe('the PTY terminal channel (a WebSocket) is proxied too', () => {
  it('proxies a persistent-pty create over HTTP', async () => {
    const base = await bridge(await helper());
    const response = await fetch(`${base}/api/experimental/persistent-pty?location%5Bdirectory%5D=%2Fwork`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(response.status).toBe(200);
    expect(((await response.json()) as { id: string }).id).toBe('pty_1');
  });

  it('upgrades /api/pty/{id}/connect and carries bytes both ways', async () => {
    const base = await bridge(await helper());
    const { status, socket, first } = await upgrade(base, '/api/pty/pty_1/connect');
    expect(status).toBe(101);
    socket.write('hello');
    await expect(first).resolves.toBe('hello');
    socket.destroy();
  });

  it('refuses an upgrade from a foreign origin', async () => {
    const base = await bridge(await helper());
    await expect(
      upgrade(base, '/api/pty/pty_1/connect', { origin: 'https://evil.example' }),
    ).rejects.toThrow(/403/);
  });
});
