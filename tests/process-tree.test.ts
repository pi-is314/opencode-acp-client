/**
 * An agent's helpers die with it.
 *
 * `child.kill()` reaches only the direct child. An agent that forks helpers (shells,
 * watchers) used to leave them behind as `ppid=1` orphans — measured twice with dsh,
 * where the survivors kept the workspace lock and every later `session/load` failed
 * with the bridge's log looking perfectly healthy. The client now spawns the agent as
 * its own process group and signals the group, so a test can watch a forked helper
 * disappear when the client is disposed.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { removeDirSync } from './remove-dir.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

import { AcpClient, windowsKillArgs } from '../src/acp/client.js';

const FAKE_AGENT = fileURLToPath(new URL('./fake-acp-agent.mjs', import.meta.url));

const clients: AcpClient[] = [];
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (process.platform === 'linux') {
    // Inside PID-namespace containers without a reaping PID 1, a killed child
    // reparented to PID 1 stays in Z (zombie) state where kill(pid, 0) still succeeds.
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const rparen = stat.lastIndexOf(')');
      if (rparen !== -1) {
        const state = stat.slice(rparen + 1).trimStart()[0];
        if (state === 'Z' || state === 'X') return false;
      }
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === 'ENOENT' || code === 'ESRCH') return false;
    }
  }
  return true;
}

afterEach(async () => {
  while (clients.length) await clients.pop()?.dispose();
});

describe('process tree', () => {
  it('builds the Windows tree-kill arguments, force only for the kill step', () => {
    // Windows has no signalable process groups; `taskkill /T` is the tree walk.
    // The graceful step asks the app to close, the force step adds /F.
    expect(windowsKillArgs(42, 'SIGTERM')).toEqual(['/PID', '42', '/T']);
    expect(windowsKillArgs(42, 'SIGKILL')).toEqual(['/PID', '42', '/T', '/F']);
  });

  it("kills the agent's forked helpers with it", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oac-tree-'));
    const pidFile = join(dir, 'helper.pid');
    try {
      const client = new AcpClient({
        command: process.execPath,
        args: [FAKE_AGENT],
        env: { FAKE_ACP_SPAWN_CHILD: pidFile },
        onLog: () => {},
      });
      clients.push(client);
      await client.initialize();
      await client.newSession(process.cwd());

      const deadline = Date.now() + 5_000;
      while (!existsSync(pidFile) && Date.now() < deadline) await sleep(50);
      const pid = Number(readFileSync(pidFile, 'utf8'));
      expect(pid).toBeGreaterThan(0);
      expect(alive(pid)).toBe(true);

      await client.dispose();
      const until = Date.now() + 5_000;
      while (alive(pid) && Date.now() < until) await sleep(50);
      expect(alive(pid)).toBe(false);
    } finally {
      removeDirSync(dir);
    }
  });

  it('resolves dispose() promptly when the agent binary fails to spawn', async () => {
    const logs: string[] = [];
    const client = new AcpClient({
      command: 'oc-acp-client-no-such-agent-binary',
      args: [],
      onLog: (line) => logs.push(line),
    });
    clients.push(client);

    const started = Date.now();
    await client.dispose();
    const elapsed = Date.now() - started;

    expect(elapsed).toBeLessThan(process.platform === 'win32' ? 1500 : 200);
  });

  it('names the missing command instead of calling it a crash', async () => {
    // ★ Measured on the Windows VM: `qwen --acp` and `dsh --profile acp` were not installed, and
    // every cell reported `agent exited: ACP connection closed` in about a second — which reads as
    // a broken agent, not a missing one. On Windows a bare command goes through `cmd /d /s /c`, so
    // there is no ENOENT to catch: cmd answers exit 1 and says "not recognized" on stderr.
    const client = new AcpClient({
      command: 'oc-acp-client-no-such-agent-binary',
      args: ['--acp'],
      onLog: () => {},
    });
    clients.push(client);
    const failure = await client.initialize().then(
      () => undefined,
      (err: unknown) => err as Error & { code?: string },
    );
    expect(failure).toBeDefined();
    expect(failure?.message).toContain('agent not found: oc-acp-client-no-such-agent-binary --acp');
    expect(failure?.message).toContain('is it installed and on PATH?');
    expect(failure?.code).toBe('agent-not-found');
  });

  it('resolves dispose() promptly when the agent has already exited', async () => {
    const client = new AcpClient({
      command: process.execPath,
      args: ['-e', 'process.exit(0)'],
      onLog: () => {},
    });
    clients.push(client);
    await new Promise<void>((resolve) => client.once('exit', () => resolve()));

    const started = Date.now();
    await client.dispose();
    expect(Date.now() - started).toBeLessThan(200);
  });
});
