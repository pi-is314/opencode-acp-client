import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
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
