import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  buildHelperEnv,
  mergeHelperConfigContent,
  Service,
  startLocalWebHelper,
} from '../src/service-server.js';
import { removeDirSync } from './remove-dir.js';

interface CapturedHelperEnv {
  pid: number;
  configContent: string | null;
  xdgConfigHome: string | null;
}

const tempDirs: string[] = [];
const services: Service[] = [];
const spawnedPids: number[] = [];

function scratch(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFakeHelper(captureFile: string): string {
  const dir = scratch('oac-fake-helper-');
  const script = join(dir, 'fake-opencode.mjs');
  writeFileSync(
    script,
    `#!/usr/bin/env node
import http from 'node:http';
import { writeFileSync } from 'node:fs';

if (process.argv.includes('--version')) {
  process.stdout.write('2.6.7\\n');
  process.exit(0);
}

writeFileSync(
  ${JSON.stringify(captureFile)},
  JSON.stringify({
    pid: process.pid,
    configContent: process.env['OPENCODE_CONFIG_CONTENT'] ?? null,
    xdgConfigHome: process.env['XDG_CONFIG_HOME'] ?? null,
  }),
);

const server = http.createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end('ok');
});
server.listen(0, '127.0.0.1', () => {
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  process.stdout.write(\`server listening on http://127.0.0.1:\${port}\\n\`);
});
`,
    'utf8',
  );
  if (process.platform === 'win32') {
    const cmd = join(dir, 'fake-opencode.cmd');
    writeFileSync(cmd, `@"${process.execPath}" "${script}" %*\r\n`, 'utf8');
    return cmd;
  }
  chmodSync(script, 0o755);
  return script;
}

async function waitForExit(pid: number, timeoutMs = 1_500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

afterEach(async () => {
  while (services.length > 0) await services.pop()?.shutdown('test cleanup');
  while (spawnedPids.length > 0) {
    const pid = spawnedPids.pop()!;
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      /* already exited */
    }
    await waitForExit(pid);
  }
  while (tempDirs.length > 0) removeDirSync(tempDirs.pop()!);
  vi.unstubAllEnvs();
});

describe('mergeHelperConfigContent', () => {
  it('injects false for standalone and 24 hours for service when unset or blank', () => {
    const logs: string[] = [];
    for (const raw of [undefined, '', '   ']) {
      expect(JSON.parse(mergeHelperConfigContent(raw, 'standalone', (l) => logs.push(l)))).toEqual({
        experimental: { location_idle_timeout: false },
      });
      expect(JSON.parse(mergeHelperConfigContent(raw, 'service', (l) => logs.push(l)))).toEqual({
        experimental: { location_idle_timeout: '24 hours' },
      });
    }
    expect(logs).toEqual([]);
  });

  it('merges into existing JSON objects without dropping other top-level or experimental fields', () => {
    const existing = JSON.stringify({
      theme: 'dark',
      experimental: { part_rows: false },
    });
    expect(JSON.parse(mergeHelperConfigContent(existing, 'standalone'))).toEqual({
      theme: 'dark',
      experimental: { part_rows: false, location_idle_timeout: false },
    });
    expect(JSON.parse(mergeHelperConfigContent(existing, 'service'))).toEqual({
      theme: 'dark',
      experimental: { part_rows: false, location_idle_timeout: '24 hours' },
    });
  });

  it('preserves explicit user experimental.location_idle_timeout verbatim', () => {
    for (const raw of [
      '{"experimental":{"location_idle_timeout":"15 minutes"}}',
      '{"experimental":{"location_idle_timeout":false}}',
      '{"experimental":{"location_idle_timeout":null}}',
    ]) {
      expect(mergeHelperConfigContent(raw, 'standalone')).toBe(raw);
      expect(mergeHelperConfigContent(raw, 'service')).toBe(raw);
    }
  });

  it('leaves non-strict JSON, BOM, non-object JSON, and non-object experimental untouched with a warning', () => {
    const cases: Array<{ raw: string; expected: string }> = [
      { raw: '{ /* jsonc */ "theme": "dark", }', expected: 'not strict JSON' },
      { raw: '\uFEFF{}', expected: 'not strict JSON' },
      { raw: '["not", "an", "object"]', expected: 'not a JSON object' },
      { raw: 'null', expected: 'not a JSON object' },
      { raw: 'true', expected: 'not a JSON object' },
      { raw: '{"experimental":null}', expected: 'experimental is not a JSON object' },
      { raw: '{"experimental":[]}', expected: 'experimental is not a JSON object' },
    ];
    for (const { raw, expected } of cases) {
      const logs: string[] = [];
      expect(mergeHelperConfigContent(raw, 'standalone', (l) => logs.push(l))).toBe(raw);
      expect(logs).toHaveLength(1);
      expect(logs[0]).toContain(expected);
    }
  });

  it('does not pollute Object.prototype when merging __proto__ keys', () => {
    const raw = '{"__proto__":{"polluted":true},"experimental":{"__proto__":{"location_idle_timeout":"1 second"}}}';
    const merged = JSON.parse(mergeHelperConfigContent(raw, 'standalone')) as {
      experimental: { location_idle_timeout: boolean };
    };
    expect(merged.experimental.location_idle_timeout).toBe(false);
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
    expect(({} as Record<string, unknown>)['location_idle_timeout']).toBeUndefined();
  });
});

describe('buildHelperEnv', () => {
  it('sets forced helper markers and forwards OPENCODE_ACP_CLIENT_HELPER_CONFIG only for service', () => {
    vi.stubEnv('OPENCODE_ACP_CLIENT_STATE', scratch('oac-env-state-'));
    const sandboxConfig = scratch('oac-helper-config-');
    const baseEnv: NodeJS.ProcessEnv = {
      OPENCODE_BIN: '/fake/tui',
      OPENCODE_ACP_CLIENT_HELPER_CONFIG: sandboxConfig,
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ theme: 'dark' }),
    };

    const serviceEnv = buildHelperEnv('service', '/real/opencode', 'pw-s', undefined, baseEnv);
    expect(serviceEnv['OPENCODE_BIN']).toBe('/real/opencode');
    expect(serviceEnv['OPENCODE_ACP_CLIENT_HELPER_ACTIVE']).toBe('1');
    expect(serviceEnv['OPENCODE_PASSWORD']).toBe('pw-s');
    expect(serviceEnv['XDG_CONFIG_HOME']).toBe(sandboxConfig);
    expect(JSON.parse(serviceEnv['OPENCODE_CONFIG_CONTENT']!)).toEqual({
      theme: 'dark',
      experimental: { location_idle_timeout: '24 hours' },
    });

    const standaloneEnv = buildHelperEnv('standalone', '/real/opencode', 'pw-l', undefined, baseEnv);
    expect(standaloneEnv['OPENCODE_BIN']).toBe('/real/opencode');
    expect(standaloneEnv['OPENCODE_ACP_CLIENT_HELPER_ACTIVE']).toBe('1');
    expect(standaloneEnv['OPENCODE_PASSWORD']).toBe('pw-l');
    expect(standaloneEnv['XDG_CONFIG_HOME']).toBeUndefined();
    expect(JSON.parse(standaloneEnv['OPENCODE_CONFIG_CONTENT']!)).toEqual({
      theme: 'dark',
      experimental: { location_idle_timeout: false },
    });
  });
});

describe('helper spawn wiring smoke tests', () => {
  it('passes merged OPENCODE_CONFIG_CONTENT and logs warnings in standalone helper', async () => {
    vi.stubEnv('OPENCODE_ACP_CLIENT_STATE', scratch('oac-standalone-state-'));
    const rawJsonc = '{ /* jsonc */ "theme": "dark", }';
    vi.stubEnv('OPENCODE_CONFIG_CONTENT', rawJsonc);
    const captureFile = join(scratch('oac-standalone-cap-'), 'env.json');
    const binary = makeFakeHelper(captureFile);
    const logs: string[] = [];

    await startLocalWebHelper(binary, (line) => logs.push(line));
    const captured = JSON.parse(readFileSync(captureFile, 'utf8')) as CapturedHelperEnv;
    spawnedPids.push(captured.pid);

    expect(captured.configContent).toBe(rawJsonc);
    expect(logs.some((line) => line.includes('not strict JSON'))).toBe(true);
  });

  it('passes merged OPENCODE_CONFIG_CONTENT, XDG_CONFIG_HOME, and logs warnings in service helper', async () => {
    vi.stubEnv('OPENCODE_ACP_CLIENT_STATE', scratch('oac-service-state-'));
    const sandboxConfig = scratch('oac-service-cfg-');
    vi.stubEnv('OPENCODE_ACP_CLIENT_HELPER_CONFIG', sandboxConfig);
    vi.stubEnv('OPENCODE_CONFIG_CONTENT', '{"experimental":null}');
    const captureFile = join(scratch('oac-service-cap-'), 'env.json');
    const binary = makeFakeHelper(captureFile);
    const logs: string[] = [];

    const service = new Service({
      host: '127.0.0.1',
      port: 0,
      version: '0.0.0-test',
      opencodeBinary: binary,
      onLog: (line) => logs.push(line),
    });
    services.push(service);
    const address = await service.listen();
    const response = await fetch(`http://${address.host}:${address.port}/web-helper`, { method: 'POST' });
    expect(response.status).toBe(200);

    const captured = JSON.parse(readFileSync(captureFile, 'utf8')) as CapturedHelperEnv;
    spawnedPids.push(captured.pid);

    expect(captured.configContent).toBe('{"experimental":null}');
    expect(captured.xdgConfigHome).toBe(sandboxConfig);
    expect(logs.some((line) => line.includes('experimental is not a JSON object'))).toBe(true);
  });
});
