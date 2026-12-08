import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { agentsToRestore } from '../src/index.js';
import { formatServiceConfig, readServiceConfig, setServiceConfig } from '../src/service-config.js';

describe('pinning a port per agent', () => {
  // ★ A reverse proxy needs a STABLE upstream. `service set port` pins one agent; a machine that
  // serves three behind nginx needs three, keyed by the agent's identity (the command the user types).
  it('parses `agent=port` pairs, including agent names with spaces', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oac-ports-'));
    try {
      const env = { OPENCODE_ACP_CLIENT_STATE: dir } as NodeJS.ProcessEnv;
      setServiceConfig('ports', 'dsh fish=12305,dsh --profile acp=12306,qwen --acp=12307', { env });
      expect(readServiceConfig(env).ports).toEqual({
        'dsh fish': 12305,
        'dsh --profile acp': 12306,
        'qwen --acp': 12307,
      });
      expect(formatServiceConfig(readServiceConfig(env), 'ports')).toBe(
        'dsh fish=12305,dsh --profile acp=12306,qwen --acp=12307',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a malformed pair instead of storing half of it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oac-ports-'));
    try {
      const env = { OPENCODE_ACP_CLIENT_STATE: dir } as NodeJS.ProcessEnv;
      expect(() => setServiceConfig('ports', 'dsh fish', { env })).toThrow(/agent=port/);
      expect(() => setServiceConfig('ports', 'dsh fish=99999', { env })).toThrow(/1-65535/);
      expect(readServiceConfig(env).ports).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('restoring an agent under the name the user typed', () => {
  it('uses the recorded `typed` command, not the resolved path', () => {
    // Measured consequence of getting this wrong: a restart re-registered `dsh fish` as
    // `…/@deepseek-ai/dsh/lib/bin.js fish`, i.e. a second identity for the same program.
    const rows = agentsToRestore(
      [
        {
          agent: 'dsh fish',
          command: '/usr/local/lib/node_modules/@deepseek-ai/dsh/lib/bin.js',
          typed: 'dsh fish',
          args: ['fish'],
          directory: '/w/metabase',
          port: 12305,
          pid: 42,
        },
      ],
      () => true,
    );
    expect(rows).toEqual([
      { agent: 'dsh fish', command: 'dsh', args: ['fish'], directory: '/w/metabase', port: 12305 },
    ]);
  });
});
