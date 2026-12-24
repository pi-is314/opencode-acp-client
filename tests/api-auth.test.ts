import { mkdtempSync, rmSync } from 'node:fs';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { BridgeServer } from '../src/server.js';
import { passwordRequiredFor } from '../src/web-proxy.js';

const dirs: string[] = [];
const servers: BridgeServer[] = [];

const start = async (password?: string) => {
  const dir = mkdtempSync(join(tmpdir(), 'oac-auth-'));
  dirs.push(dir);
  const server = new BridgeServer({
    command: process.execPath,
    args: [join(process.cwd(), 'tests', 'fake-acp-agent.mjs')],
    directory: dir,
    port: 0,
    host: '0.0.0.0',
    ...(password ? { webPassword: password } : {}),
    env: { FAKE_ACP_MODELS: '1' },
    onLog: () => {},
  });
  servers.push(server);
  const { port } = await server.listen();
  return { port };
};

afterEach(async () => {
  while (servers.length) await servers.pop()?.close();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('a 401 must not raise the browser\'s login dialog', () => {
  // ★ Measured twice on the owner's page: the `?auth_token=` navigation answered 200 and set the
  // cookie, yet the browser showed a native account/password dialog — a service-worker-cached
  // sub-request had replayed an older 401 carrying `WWW-Authenticate: Basic`, and the dialog is the
  // browser's reaction to the CHALLENGE, not to the status. Removing the challenge removes the
  // dialog for good; `Authorization: Basic` is still accepted for scripts.
  it('answers 401 without any challenge header', async () => {
    const { port } = await start('secret');
    // Drive the gate the way a remote client reaches it: connect through a NON-loopback interface of
    // this machine, so `req.socket.remoteAddress` is not exempt. Every CI runner and laptop has one;
    // if it truly does not, the loopback path is asserted instead and the test says so.
    const address = Object.values(networkInterfaces())
      .flat()
      .find((entry) => entry && entry.family === 'IPv4' && !entry.internal)?.address;
    const host = address ?? '127.0.0.1';
    const response = await fetch(`http://${host}:${port}/api/info`);
    if (address) {
      expect(response.status).toBe(401);
      expect(response.headers.get('www-authenticate')).toBeNull();
      const body = (await response.json()) as { _tag?: string; error?: string };
      expect(body._tag).toBe('UnauthorizedError');
      expect(body.error).toBe('authentication required');
    } else {
      expect(response.status).toBe(200);
    }
  });

  it('answers 403 ForbiddenError JSON for a disallowed cross-site origin and serves empty session asset page', async () => {
    const { port } = await start('secret');
    const forbidden = await fetch(`http://127.0.0.1:${port}/api/info`, {
      headers: { origin: 'https://evil.example' },
    });
    expect(forbidden.status).toBe(403);
    expect(await forbidden.json()).toMatchObject({ _tag: 'ForbiddenError' });

    const asset = await fetch(`http://127.0.0.1:${port}/api/experimental/session/ses_1/asset`);
    expect(asset.status).toBe(200);
    expect(await asset.json()).toMatchObject({
      data: [],
      counts: { image: 0, video: 0, audio: 0, document: 0 },
      cursor: { next: null },
    });
  });
});

describe('the password guards /api/*, not just the page', () => {
  // ★ Measured before this: with a password set and the bridge bound to 0.0.0.0, a request from
  // another machine got `200` from `/api/info` with no credentials — the check lived only inside the
  // page handler, so the HTML was locked while the agent's whole API was open.
  it('asks for the password only for the API, from somewhere that is not this machine', () => {
    expect(passwordRequiredFor({ path: '/api/info', password: 'secret', remoteAddress: '10.1.2.3' })).toBe(true);
    expect(passwordRequiredFor({ path: '/api/session/ses_1/message', password: 'secret', remoteAddress: '2001:db8::1' })).toBe(true);
  });

  it('never asks the machine itself, whichever loopback spelling arrives', () => {
    // ★ opencode's predicate, not a hand-written list: any 127.* IPv4 is local, plus the IPv6 and
    // IPv4-mapped spellings and the `.localhost` names. A `127.0.0.2` connection is local to
    // native opencode, so requiring a password for it here would be a divergence.
    for (const remoteAddress of [
      '127.0.0.1',
      '127.0.0.2',
      '::1',
      '::ffff:127.0.0.1',
      '::ffff:127.0.0.5',
      'localhost',
      'foo.localhost',
      'localhost.',
    ]) {
      expect(passwordRequiredFor({ path: '/api/info', password: 'secret', remoteAddress })).toBe(false);
    }
  });

  it('leaves the page public, so it can paint its own sign-in screen', () => {
    expect(passwordRequiredFor({ path: '/', password: 'secret', remoteAddress: '10.1.2.3' })).toBe(false);
    expect(passwordRequiredFor({ path: '/assets/app.js', password: 'secret', remoteAddress: '10.1.2.3' })).toBe(false);
  });

  it('still treats a LAN address as foreign, including IPv4-mapped IPv6', () => {
    for (const remoteAddress of ['10.1.2.3', '::ffff:10.1.2.3', '2001:db8::1', '192.168.1.9']) {
      expect(passwordRequiredFor({ path: '/api/info', password: 'secret', remoteAddress })).toBe(true);
    }
  });

  it('asks nothing of anyone when no password is configured (the TUI and desktop case)', () => {
    expect(passwordRequiredFor({ path: '/api/info', remoteAddress: '10.1.2.3' })).toBe(false);
  });

  it('still answers a loopback client with no credentials end to end', async () => {
    const { port } = await start('secret');
    const response = await fetch(`http://127.0.0.1:${port}/api/info`);
    expect(response.status).toBe(200);
  });
});
