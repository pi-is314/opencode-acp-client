import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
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
    // `disabled` is still refused with a reason the reader can act on — never stored and silently
    // ignored. (`remote` graduated: it stores `true`, and `service set remote true` adds the salt.)
    expect(() => setServiceConfig('disabled', 'true', { env: e })).toThrow(/not implemented/);
    expect(() => setServiceConfig('nonsense', 'x', { env: e })).toThrow(/unknown service setting/);
    expect(() => setServiceConfig('env', 'FOO', { env: e })).toThrow(/--env-value/);
    expect(readServiceConfig(e)).toEqual({});
  });
});

describe('reading and removing settings', () => {
  it('prints one setting, or all of them, the way opencode does', () => {
    const e = env();
    setServiceConfig('hostname', '0.0.0.0', { env: e });
    setServiceConfig('port', '4123', { env: e });
    setServiceConfig('env', 'FOO', { envValue: 'bar', env: e });
    const config = readServiceConfig(e);
    expect(formatServiceConfig(config, 'port')).toBe('4123');
    expect(formatServiceConfig(config, 'env')).toBe('FOO=bar');
    expect(formatServiceConfig(config, 'password')).toBe('');
    expect(formatServiceConfig(config)).toBe('hostname=0.0.0.0\nport=4123\nenv FOO=bar');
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
});
