import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { BridgeServer, type BridgeServerOptions } from '../../src/server.js';
import { removeDirSync } from '../remove-dir.js';

export const FAKE_AGENT = fileURLToPath(new URL('../fake-acp-agent.mjs', import.meta.url));
export const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';

export interface Info {
  id: string;
  time?: { completed?: number };
}

export interface ScenarioHarness {
  servers: BridgeServer[];
  logs: string[];
  deferredRemovals: string[];
  start: (
    scenario: string,
    extra?: Record<string, string>,
    options?: Partial<BridgeServerOptions>,
  ) => Promise<string>;
  startLaunched: (scenario: string, extra?: Record<string, string>) => Promise<string>;
  cleanup: () => Promise<void>;
  cleanupScripts: () => void;
  twoStageWrite: () => string;
  writeBytes: (bytes: number[]) => string;
}

/**
 * Per-file isolated state and lifecycle helpers for scenario tests.
 *
 * Each split test file creates its own harness instance so `servers`, `logs`,
 * `deferredRemovals`, and generated helper scripts never collide across parallel
 * Vitest workers.
 */
export function createScenarioHarness(): ScenarioHarness {
  const servers: BridgeServer[] = [];
  const logs: string[] = [];
  const deferredRemovals: string[] = [];
  const scriptFiles: string[] = [];
  let scriptSeq = 0;

  const uniqueSuffix = (): string => `${process.pid}-${++scriptSeq}-${randomBytes(4).toString('hex')}`;

  /**
   * A command line that runs `<base>.mjs`, with the shell quoting kept out of it.
   *
   * The bridge runs `!command` through `cmd.exe` on Windows (`shell: true`). A quoted path inside
   * that string loses its quotes and node then received a path it could not open — it exited 0
   * and wrote **zero bytes**, twice, which is what kept two shell tests red through several
   * attempts at the fixtures themselves. POSIX gets the quoting it needs, because `/bin/sh`
   * honours it there; Windows gets a `.cmd` shim instead, so the command line carries no quotes.
   */
  const runnable = (base: string): string => {
    if (process.platform !== 'win32') return `"${process.execPath}" "${base}.mjs"`;
    const shim = `${base}.cmd`;
    writeFileSync(shim, `@echo off\r\n"${process.execPath}" "%~dp0${basename(base)}.mjs"\r\n`, 'utf8');
    scriptFiles.push(shim);
    return shim;
  };

  /**
   * A command that writes `first`, waits, then writes `second` — the paged-output fixture.
   *
   * Same quoting hazard as `writeBytes`: the code cannot ride on the command line. It is a script
   * file, quoted per platform.
   */
  const twoStageWrite = (): string => {
    const base = join(tmpdir(), `oac-twostage-${uniqueSuffix()}`);
    const script = `${base}.mjs`;
    writeFileSync(
      script,
      "process.stdout.write('first');\nsetTimeout(() => process.stdout.write('second'), 200);\n",
      'utf8',
    );
    scriptFiles.push(script);
    return runnable(base);
  };

  /**
   * A shell command that writes `bytes` with no trailing newline, on any platform.
   *
   * `printf` is POSIX-only: cmd.exe answers "not recognized" and produces no output, which made
   * the shell tests fail on Windows for a missing utility rather than for the behaviour they
   * exercise. `node -e` is guaranteed — the suite itself runs on it — and the bytes are written
   * directly so the UTF-8 case is exact.
   */
  const writeBytes = (bytes: number[]): string => {
    // ★ A script FILE, not `node -e '<code>'`: the shell the bridge spawns is cmd.exe on
    // Windows, which strips the quotes that keep the code together, so the command failed and
    // wrote nothing — measured in CI, where the poll never saw a byte and the test failed for a
    // quoting accident. The path is quoted per platform and holds no spaces (tmpdir), and the
    // script is removed when the suite exits.
    const base = join(tmpdir(), `oac-write-${uniqueSuffix()}-${bytes.join('_')}`);
    const script = `${base}.mjs`;
    writeFileSync(script, `process.stdout.write(Buffer.from([${bytes.join(',')}]));\n`, 'utf8');
    scriptFiles.push(script);
    return runnable(base);
  };

  const start = async (
    scenario: string,
    extra: Record<string, string> = {},
    options: Partial<BridgeServerOptions> = {},
  ): Promise<string> => {
    const server = new BridgeServer({
      command: process.execPath,
      args: [FAKE_AGENT],
      directory: process.cwd(),
      port: 0,
      env: { FAKE_ACP_SCENARIO: scenario, FAKE_ACP_MODELS: '1', ...extra },
      onLog: (line) => logs.push(line),
      ...options,
    });
    servers.push(server);
    const { host, port } = await server.listen();
    return `http://${host}:${port}`;
  };

  /**
   * Start a bridge the way the single-entry launch does: it resolves the model catalog before the
   * client connects (`waitForCatalog()` in src/index.ts). Tests about restored sessions need this,
   * because a bridge that never warmed the catalog is still serving the `acp/default` placeholder —
   * which is exactly the state the reporter's client is not in.
   */
  const startLaunched = async (scenario: string, extra: Record<string, string> = {}): Promise<string> => {
    const url = await start(scenario, extra);
    const server = servers[servers.length - 1]!;
    await server.waitForCatalog(5_000);
    return url;
  };

  const cleanup = async (): Promise<void> => {
    while (servers.length) await servers.pop()?.close();
    // ★ Temp directories are removed HERE, not in each test's `finally`: the fixture's agent
    // child is only reaped by `close()`, and on Windows a process whose cwd is a directory
    // locks it until it exits. A `finally` runs before this hook, so it raced a live agent and
    // answered EBUSY — six seconds of retries were not enough because the child was still
    // there. Deferred, the removal happens after the child is gone.
    for (const dir of deferredRemovals.splice(0)) removeDirSync(dir);
    logs.length = 0;
  };

  const cleanupScripts = (): void => {
    for (const file of scriptFiles.splice(0)) {
      try {
        rmSync(file, { force: true });
      } catch {
        /* best effort */
      }
    }
  };

  return {
    servers,
    logs,
    deferredRemovals,
    start,
    startLaunched,
    cleanup,
    cleanupScripts,
    twoStageWrite,
    writeBytes,
  };
}

/**
 * The directory a path names, spelled one way, for comparisons across platforms.
 *
 * `realpath` covers two things a plain string comparison does not: macOS turns `/var/…` into
 * `/private/var/…`, and Windows may answer with an 8.3 short name (`RUNNER~1`). Note that
 * `.native` alone is NOT enough there — measured on windows-latest, it returned the short form
 * unchanged, so both sides still disagreed. `realpathSync` (the JS implementation) expands the
 * short name on Windows, which is what makes the comparison work.
 */
export function sameDir(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    // A path that no longer exists cannot disagree about its spelling; compare as given.
    return p;
  }
}

/**
 * Poll `check` until it returns something truthy, or give up.
 *
 * ★ `await new Promise((r) => setTimeout(r, N))` is a guess about how long the bridge takes to reach
 * a state, and the guess is wrong on a loaded machine. Two tests here failed intermittently for
 * exactly that reason, and each failure looked like a different bug. Waiting for the CONDITION costs
 * a few extra requests and cannot be too early.
 */
export async function waitForCondition<T>(
  check: () => Promise<T | undefined>,
  timeoutMs: number,
  stepMs = 50,
): Promise<T | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check().catch(() => undefined);
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  return undefined;
}

export const createSession = async (url: string): Promise<string> => {
  const response = await fetch(`${url}/api/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  return ((await response.json()) as { data: Info }).data.id;
};

/** Run one turn and wait for it to settle, so nothing is asserted mid-flight. */
export async function runTurn(url: string, session: string, text = 'go'): Promise<void> {
  await fetch(`${url}/api/session/${session}/prompt`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text }),
  });
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const active = (await (await fetch(`${url}/api/session/active`)).json()) as {
      data: Record<string, unknown>;
    };
    if (!(session in (active.data ?? {}))) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('the turn never settled');
}

export const messages = async (url: string, session: string) =>
  (
    (await (await fetch(`${url}/api/session/${session}/message`)).json()) as {
      data: Array<{ id?: string; type?: string; content?: Array<Record<string, unknown>>; error?: unknown }>;
    }
  ).data;

export const toolsOf = (items: Awaited<ReturnType<typeof messages>>) =>
  items
    .flatMap((item) => item.content ?? [])
    .filter((entry) => entry.type === 'tool') as Array<{
    id?: string;
    name: string;
    state: { status: string };
  }>;

/**
 * Poll until a condition holds.
 *
 * ★ These tests used fixed sleeps (600/800 ms) to wait for an async resume, which made them fail
 * under a loaded gate and pass in isolation — a false red that cost a full gate run. Waiting for the
 * CONDITION is the same assertion without the guess: if it never holds, the message names what was
 * missing instead of showing a log that merely had not arrived yet.
 */
export async function until(what: string, check: () => boolean, ms = 8000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out after ${ms} ms waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/**
 * Collect the SSE stream for the duration of `run`. Uses node:http rather than
 * fetch on purpose: under vitest a fetch body buffers, so the read never returns
 * (the reason six tests in this repo used to be skipped).
 */
export async function sseDuring(url: string, run: () => Promise<unknown>): Promise<string> {
  const chunks: string[] = [];
  const request = http.get(`${url}/api/event`, (response) => {
    response.setEncoding('utf8');
    response.on('data', (chunk: string) => chunks.push(chunk));
  });
  // The subscription is established asynchronously; acting before the handshake
  // loses the earliest events.
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline && !chunks.join('').includes('server.connected')) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  await run();
  await new Promise((resolve) => setTimeout(resolve, 300));
  request.destroy();
  return chunks.join('');
}

export function parseSseEvents(stream: string): Array<{ type: string; data: Record<string, unknown> }> {
  return stream
    .split('\n')
    .filter((line) => line.startsWith('data: '))
    .map((line) => JSON.parse(line.slice(6)) as { type: string; data: Record<string, unknown> });
}

export async function activeSessions(url: string): Promise<Record<string, unknown>> {
  return ((await (await fetch(`${url}/api/session/active`)).json()) as {
    data: Record<string, unknown>;
  }).data;
}

export async function interruptHeldTurn(
  url: string,
  session: string,
  waitExtra?: () => Promise<boolean>,
): Promise<Array<{ type: string; data: Record<string, unknown> }>> {
  const stream = await sseDuring(url, async () => {
    await fetch(`${url}/api/session/${session}/prompt`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'HOLD_ME' }),
    });
    const started = await waitForCondition(async () => {
      if ((await activeSessions(url))[session] === undefined) return false;
      return waitExtra ? waitExtra() : true;
    }, 10_000);
    if (started !== true) throw new Error('held turn did not start before timeout');

    const interrupt = await fetch(`${url}/api/session/${session}/interrupt`, { method: 'POST' });
    if (interrupt.status !== 200) throw new Error(`unexpected interrupt status: ${interrupt.status}`);
    const body = (await interrupt.json()) as { interrupted?: boolean };
    if (!body.interrupted) throw new Error('expected interrupted: true');
    const settled = await waitForCondition(
      async () => (await activeSessions(url))[session] === undefined,
      10_000,
    );
    if (settled !== true) throw new Error('interrupted turn did not settle before timeout');
  });
  return parseSseEvents(stream);
}

/** Prompt with a body of our choosing, so attachments can be exercised. */
export async function promptWith(url: string, session: string, body: Record<string, unknown>) {
  return fetch(`${url}/api/session/${session}/prompt`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export async function waitForFallbackSession(
  url: string,
  sessionId: string,
): Promise<{ data: { id: string; title?: string; acpSessionId?: string } } | undefined> {
  return waitForCondition(async () => {
    const body = (await (
      await fetch(`${url}/api/session/${sessionId}`)
    ).json()) as { data: { id: string; title?: string; acpSessionId?: string } };
    return body.data.title?.startsWith('[new conversation] ') &&
      body.data.acpSessionId &&
      body.data.acpSessionId !== sessionId
      ? body
      : undefined;
  }, 8_000);
}

export function collectSse(url: string, ms: number): { frames: string[]; ready: Promise<void>; stop: () => void } {
  const frames: string[] = [];
  let resolveReady!: () => void;
  const ready = new Promise<void>((resolve) => {
    resolveReady = resolve;
  });
  const req = http.get(url, (res) => {
    let buffer = '';
    res.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      for (;;) {
        const end = buffer.indexOf('\n\n');
        if (end < 0) break;
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (frame.startsWith('data: ')) {
          frames.push(frame.slice('data: '.length));
          resolveReady();
        }
      }
    });
  });
  req.on('error', () => resolveReady());
  const timer = setTimeout(() => {
    resolveReady();
    req.destroy();
  }, ms);
  return {
    frames,
    ready,
    stop: () => {
      clearTimeout(timer);
      resolveReady();
      req.destroy();
    },
  };
}
