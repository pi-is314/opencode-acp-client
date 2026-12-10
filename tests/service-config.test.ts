import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  SERVICE_CONFIG_KEYS,
  formatServiceConfig,
  readServiceConfig,
  serviceConfigPath,
  setServiceConfig,
  unsetServiceConfig,
} from '../src/service-config.js';

const dirs: string[] = [];
const env = (): NodeJS.ProcessEnv => {
  const dir = mkdtempSync(join(tmpdir(), 'oac-svc-cfg-'));
  dirs.push(dir);
  return { OPENCODE_ACP_CLIENT_STATE: dir } as NodeJS.ProcessEnv;
};

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('the service configuration', () => {
  it('starts empty, and tolerates a missing file', () => {
    expect(readServiceConfig(env())).toEqual({});
  });

  it('stores the keys opencode stores, with their types', () => {
    const e = env();
    setServiceConfig('hostname', '0.0.0.0', { env: e });
    setServiceConfig('port', '4123', { env: e });
    setServiceConfig('password', 'secret', { env: e });
    setServiceConfig('cors', 'https://a.test,https://b.test', { env: e });
    setServiceConfig('env', 'FOO', { envValue: 'bar', env: e });
    // Every key opencode knows is accepted; nothing else is.
    expect(SERVICE_CONFIG_KEYS).toEqual(['disabled', 'hostname', 'port', 'ports', 'password', 'cors', 'env', 'remote']);
    expect(readServiceConfig(e)).toEqual({
      hostname: '0.0.0.0',
      port: 4123,
      password: 'secret',
      cors: ['https://a.test', 'https://b.test'],
      env: { FOO: 'bar' },
    });
  });

  it('refuses a value of the wrong shape instead of storing it', () => {
    const e = env();
    expect(() => setServiceConfig('port', 'http', { env: e })).toThrow(/1-65535/);
    // `disabled` is an upstream key now: it is stored, and the launcher refuses to auto-start
    // (see `attachThroughService`). It is no longer a hand-written refusal.
    setServiceConfig('disabled', 'true', { env: e });
    expect(readServiceConfig(e).disabled).toBe(true);
    unsetServiceConfig('disabled', undefined, e);
    expect(() => setServiceConfig('nonsense', 'x', { env: e })).toThrow(/unknown service setting/);
    expect(() => setServiceConfig('env', 'FOO', { env: e })).toThrow(/--env-value/);
    expect(readServiceConfig(e)).toEqual({});
  });

  it('accepts only http(s) origins for cors, as upstream does', () => {
    const e = env();
    // A CORS match compares ORIGINS: a path, a trailing slash or another scheme never matches what
    // a browser sends, so storing one would be a setting that cannot work.
    for (const bad of ['not-a-url', 'https://a.test/', 'https://a.test/path', 'ftp://a.test', 'a.test']) {
      expect(() => setServiceConfig('cors', bad, { env: e }), bad).toThrow(/HTTP\(S\) origins/);
    }
    setServiceConfig('cors', 'https://a.test, http://b.test:8080', { env: e });
    expect(readServiceConfig(e).cors).toEqual(['https://a.test', 'http://b.test:8080']);
  });
});

describe('reading and removing settings', () => {
  it('prints one setting, or all of them, the way opencode does', () => {
    const e = env();
    setServiceConfig('hostname', '0.0.0.0', { env: e });
    setServiceConfig('port', '4123', { env: e });
    setServiceConfig('env', 'FOO', { envValue: 'bar', env: e });
    setServiceConfig('password', 'secret', { env: e });
    setServiceConfig('cors', 'https://a.test', { env: e });
    const config = readServiceConfig(e);

    // Upstream's shapes, key by key (v2.4.6 `ServiceConfig.get`).
    expect(formatServiceConfig(config, 'port')).toBe('4123');
    expect(formatServiceConfig(config, 'hostname')).toBe('0.0.0.0');
    expect(formatServiceConfig(config, 'password')).toBe('secret');
    expect(formatServiceConfig(config, 'disabled')).toBe('false');
    expect(formatServiceConfig(config, 'remote')).toBe('false');
    expect(formatServiceConfig(config, 'env')).toBe(JSON.stringify({ FOO: 'bar' }, null, 2));
    expect(formatServiceConfig(config, 'env', 'FOO')).toBe('bar');
    expect(formatServiceConfig(config, 'env', 'MISSING')).toBe('');
    expect(formatServiceConfig(config, 'cors')).toBe(JSON.stringify(['https://a.test'], null, 2));

    // No key: pretty JSON, **without the password** — and the routes redacted to `{}`.
    const all = JSON.parse(formatServiceConfig(config)) as Record<string, unknown>;
    expect(all).not.toHaveProperty('password');
    expect(all.port).toBe(4123);
    expect(all.env).toEqual({ FOO: 'bar' });
    const withRemote = formatServiceConfig({ ...config, remote: { salt: 's', route: 'r' } });
    expect(JSON.parse(withRemote).remote).toEqual({});
  });

  it('unsets one variable, then the whole key, then removes the file', () => {
    const e = env();
    setServiceConfig('env', 'FOO', { envValue: 'bar', env: e });
    setServiceConfig('env', 'BAZ', { envValue: 'qux', env: e });
    unsetServiceConfig('env', 'FOO', e);
    expect(readServiceConfig(e).env).toEqual({ BAZ: 'qux' });
    unsetServiceConfig('env', undefined, e);
    expect(readServiceConfig(e)).toEqual({});
    expect(() => readFileSync(serviceConfigPath(e), 'utf8')).toThrow();
  });

  it('migrates the pre-upstream service-config.json and keeps our extras out of the raw file', () => {
    const e = env();
    const dir = e['OPENCODE_ACP_CLIENT_STATE']!;
    // The shape the previous release wrote: everything in one file, including our extensions.
    writeFileSync(
      `${dir}/service-config.json`,
      JSON.stringify(
        {
          hostname: '127.0.0.1',
          port: 49374,
          password: 'secret',
          cors: ['https://a.test'],
          env: { FOO: 'bar' },
          ports: { 'dsh fish': 12306 },
          remote: { salt: 'abc' },
        },
        null,
        2,
      ),
    );
    const migrated = readServiceConfig(e);
    // Our view merges the extensions back…
    expect(migrated).toMatchObject({
      hostname: '127.0.0.1',
      port: 49374,
      password: 'secret',
      ports: { 'dsh fish': 12306 },
      remote: { salt: 'abc' },
    });
    // …while upstream's file carries ONLY upstream keys (its schema rejects `remote: {salt}` and
    // would ignore `ports`), and the extras live beside it.
    const raw = JSON.parse(readFileSync(serviceConfigPath(e), 'utf8')) as Record<string, unknown>;
    expect(raw).toMatchObject({ hostname: '127.0.0.1', port: 49374, password: 'secret' });
    expect(raw).not.toHaveProperty('ports');
    expect(raw).not.toHaveProperty('remote');
    const extras = JSON.parse(readFileSync(`${dir}/service-extras.json`, 'utf8')) as Record<string, unknown>;
    expect(extras).toMatchObject({ ports: { 'dsh fish': 12306 }, remote: { salt: 'abc' } });
    // The legacy file is kept as `.migrated`, so the move is visible rather than destructive.
    expect(existsSync(`${dir}/service-config.json`)).toBe(false);
    expect(existsSync(`${dir}/service-config.json.migrated`)).toBe(true);
  });
});
