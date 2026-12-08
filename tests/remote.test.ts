import { describe, expect, it } from 'vitest';
import { newRoute, newSalt, remoteUrl, routeFor } from '../src/remote.js';
import { setServiceConfig, readServiceConfig, patchServiceConfig } from '../src/service-config.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

describe('remote access addresses', () => {
  it('builds the provider URL from route and hostname', () => {
    expect(remoteUrl('abc123', 'xyz.opentunnel.xyz')).toBe('https://abc123.xyz.opentunnel.xyz');
  });

  it('derives a DNS-safe, unguessable route per agent', () => {
    const salt = newSalt();
    const a = routeFor(salt, 'dsh fish');
    const b = routeFor(salt, 'qwen');
    expect(a).toMatch(/^[0-9a-f]{16}$/);
    expect(a).not.toBe(b);
    // Stable across restarts: yesterday's link must still work today.
    expect(routeFor(salt, 'dsh fish')).toBe(a);
    // A different installation gets a different address for the same agent.
    expect(routeFor(newSalt(), 'dsh fish')).not.toBe(a);
  });

  it('generates fresh routes and salts without collisions', () => {
    const routes = new Set(Array.from({ length: 50 }, () => newRoute()));
    expect(routes.size).toBe(50);
    expect(newSalt()).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('the remote setting', () => {
  it('stores the salt that makes the address stable', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oac-remote-'));
    try {
      const env = { OPENCODE_ACP_CLIENT_STATE: dir } as NodeJS.ProcessEnv;
      const salt = newSalt();
      setServiceConfig('remote', 'true', { env });
      expect(readServiceConfig(env).remote).toBe(true);
      patchServiceConfig({ remote: { salt } }, env);
      expect(readServiceConfig(env).remote).toEqual({ salt });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
