import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { BridgeServer } from '../src/server.js';
import { removeDirSync } from './remove-dir.js';

const FAKE_AGENT = fileURLToPath(new URL('./fake-acp-agent.mjs', import.meta.url));
const servers: BridgeServer[] = [];
const dirs: string[] = [];

afterEach(async () => {
  while (servers.length) await servers.pop()?.close();
  for (const dir of dirs.splice(0)) removeDirSync(dir);
});

describe('a stale service worker can always be replaced', () => {
  // ★ The owner's HAR showed 55 requests with no cookie, no Set-Cookie and no token — a cached shell
  // serving cached API answers. The worker's own script sat behind the password, so it could never
  // be replaced. `/sw.js` is now served by the bridge, unauthenticated and uncached, and it
  // unregisters itself the moment it activates.
  it('serves a self-destructing worker without auth and without caching', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oac-sw-'));
    dirs.push(dir);
    const server = new BridgeServer({
      command: process.execPath,
      args: [FAKE_AGENT],
      directory: dir,
      port: 0,
      webPassword: 'secret',
      webProxy: 'http://127.0.0.1:9', // unreachable on purpose: /sw.js must not be proxied
      onLog: () => {},
    });
    servers.push(server);
    const { host, port } = await server.listen();
    const response = await fetch(`http://${host}:${port}/sw.js`);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const body = await response.text();
    expect(body).toMatch(/unregister\(\)/);
    expect(body).toMatch(/caches\.delete/);
  });
});
