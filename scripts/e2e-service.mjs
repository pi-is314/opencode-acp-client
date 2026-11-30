#!/usr/bin/env node
/**
 * The SERVICE, end to end: one process, one bridge per agent, several clients at once.
 *
 * ★ Why this exists. `verify.sh` drives thirteen real-TUI modes and every one of them talks to a
 * `serve` or a `--standalone` bridge — a single server in a single process. All thirteen would have
 * stayed green if the service were broken outright, because none of them goes near it. This script
 * is the missing half: a real `oc-acp-client supervisor` process, real ports, real HTTP, and a check
 * that one agent's death does not take the other's.
 *
 * ★ It is deliberately a NODE script, not a bash one: the Windows gate has no bash, and this is the
 * one gate step where "several agent processes under one supervisor" is the thing being tested.
 *
 * What it asserts, in order:
 *   1. one process holds two agents on two different ports;
 *   2. `service.json` carries opencode's own fields plus `agents`;
 *   3. a second client asking for the same agent gets the SAME port (no second bridge);
 *   4. a TUI and a browser — two clients, different URLs — see the same agent and the same session;
 *   5. killing one agent's ACP child leaves the other agent answering;
 *   6. `stop` takes the whole tree down and removes the record.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const ENTRY = join(ROOT, 'dist', 'index.js');
const AGENT = join(ROOT, 'tests', 'fake-acp-agent.mjs');

const STATE = mkdtempSync(join(tmpdir(), 'oac-svc-state-'));
const WORK = mkdtempSync(join(tmpdir(), 'oac-svc-work-'));
const WORK2 = mkdtempSync(join(tmpdir(), 'oac-svc-work2-'));

process.env['OPENCODE_ACP_CLIENT_STATE'] = STATE;
process.env['OPENCODE_ACP_CLIENT_SESSION_MAP'] = join(STATE, 'sessions.json');
process.env['NO_PROXY'] = '127.0.0.1,localhost,::1';

let passed = 0;
let failed = 0;
const ok = (what) => {
  passed += 1;
  process.stdout.write(`  ✓ ${what}\n`);
};
const bad = (what, detail) => {
  failed += 1;
  process.stdout.write(`  ✗ ${what}${detail ? ` — ${detail}` : ''}\n`);
};
const check = (what, condition, detail) => (condition ? ok(what) : bad(what, detail));

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

const serviceRecord = () => {
  try {
    return JSON.parse(readFileSync(join(STATE, 'service.json'), 'utf8'));
  } catch {
    return undefined;
  }
};

const post = async (base, path, body) => {
  const response = await fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  return { status: response.status, body: await response.json().catch(() => undefined) };
};
const get = async (base, path) => (await fetch(base + path)).json();

/** Poll until `check()` is truthy or the deadline passes — never a fixed sleep. */
const waitFor = async (check, timeoutMs = 30_000, stepMs = 250) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    // The predicate may answer a value or a promise; `.catch` on a plain value is not a thing.
    if (await Promise.resolve(check()).catch(() => false)) return true;
    await sleep(stepMs);
  }
  return false;
};

const children = [];
const cleanup = () => {
  for (const child of children) {
    try {
      child.kill('SIGTERM');
    } catch {
      /* gone */
    }
  }
  for (const dir of [STATE, WORK, WORK2]) rmSync(dir, { recursive: true, force: true });
};
process.on('exit', cleanup);
process.on('SIGINT', () => {
  cleanup();
  process.exit(130);
});

const main = async () => {
  process.stdout.write('▸ e2e: the service — one process, one bridge per agent, several clients\n');

  const supervisor = spawn(process.execPath, [ENTRY, 'supervisor', '--supervisor-port', '0'], {
    cwd: ROOT,
    env: { ...process.env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(supervisor);
  let serviceLog = '';
  supervisor.stdout.on('data', (chunk) => {
    serviceLog += String(chunk);
  });
  supervisor.stderr.on('data', (chunk) => {
    serviceLog += String(chunk);
  });

  // The ready line names the port; never assume the one we asked for.
  // ★ `waitFor` answers a boolean; the VALUE has to come from the closure. Reading `ready` as the
  // URL is how this script first failed with `Failed to parse URL from true/agents`.
  let serviceUrl;
  const started = await waitFor(() => {
    const match = /supervisor ready: (http:\/\/[^\s]+)/.exec(serviceLog);
    if (!match) return false;
    serviceUrl = match[1];
    return true;
  });
  if (!started || !serviceUrl) {
    bad('the service started', serviceLog.slice(-400));
    return;
  }
  ok(`the service started at ${serviceUrl}`);

  // ── 1. two agents, two ports, one process ────────────────────────────────
  const ask = async (name, directory) => {
    const asked = await post(serviceUrl, '/agents', {
      command: process.execPath,
      args: [AGENT],
      directory,
      name,
    });
    if (asked.status !== 200) throw new Error(`/agents ${name} -> ${asked.status}`);
    return asked.body;
  };
  const alpha = await ask('alpha', WORK);
  const beta = await ask('beta', WORK2);
  check('two agents were given two DIFFERENT ports', alpha.port !== beta.port, `${alpha.port} / ${beta.port}`);
  check('both bridges are owned by one process', alpha.pid === beta.pid && alpha.pid === supervisor.pid, String(alpha.pid));

  const bridge = (endpoint) => `http://${endpoint.host}:${endpoint.port}`;
  check('agent alpha answers', (await get(bridge(alpha), '/api/health')).healthy === true);
  check('agent beta answers', (await get(bridge(beta), '/api/health')).healthy === true);

  // ── 2. service.json ──────────────────────────────────────────────────────
  const record = serviceRecord();
  check('service.json exists', record !== undefined);
  if (record) {
    check(
      'it carries opencode\'s own fields plus `agents`',
      ['id', 'pid', 'url', 'version', 'agents'].every((key) => key in record),
      Object.keys(record).join(','),
    );
    check(
      '`agents` names both, on the ports the bridges actually use',
      record.agents?.alpha === bridge(alpha) && record.agents?.beta === bridge(beta),
      JSON.stringify(record.agents),
    );
  }

  // ── 3. a second client asking for alpha gets the port alpha already has ──
  const again = await ask('alpha', WORK);
  check('asking for alpha again reuses its port (no second bridge)', again.port === alpha.port, `${again.port} vs ${alpha.port}`);

  // ── 4. two clients, one agent ────────────────────────────────────────────
  //
  // A TUI and a browser are two HTTP clients looking at the same bridge. They must see the same
  // session: that is what makes "open it in the desktop while the TUI is running" work at all.
  const sessionA = await post(bridge(alpha), '/api/session', { location: { directory: WORK } });
  const sessionId = sessionA.body?.data?.id ?? sessionA.body?.id;
  check('a session was created on alpha', typeof sessionId === 'string', JSON.stringify(sessionA.body).slice(0, 120));
  const listed = await get(bridge(alpha), '/api/session');
  check(
    'a SECOND client reading /api/session sees that session',
    (listed.data ?? []).some((row) => row.id === sessionId),
  );

  // ── 5. one agent's death does not take the other's ──────────────────────
  //
  // ★ The reason the merge is safe at all. Kill alpha's ACP child and beta must not notice: the
  // guard installed by the service logs and never exits, and beta's bridge has its own connection.
  // ★ The agent is a child of the service, so it is found by walking the SERVICE's children — not by
  // searching every process on the machine for the script name, which found nothing because the
  // ACP child is spawned lazily (only once a prompt arrives) and this script never sends one.
  // Driving a real turn first is what makes the kill meaningful: before it, there is no child.
  await post(bridge(alpha), `/api/session/${sessionId}/prompt`, {
    parts: [{ type: 'text', text: 'say something so the agent starts' }],
  });
  const withSession = await waitFor(async () => {
    const rows = (await get(bridge(alpha), `/api/session/${sessionId}/message`)).data ?? [];
    return rows.length > 0;
  }, 30_000);
  check('alpha ran a turn, so its agent process exists', withSession);

  const childOf = (parentPid, needle) => {
    const ps = spawn('ps', ['-eo', 'pid=,ppid=,command='], { stdio: ['ignore', 'pipe', 'ignore'] });
    let table = '';
    ps.stdout.on('data', (chunk) => {
      table += String(chunk);
    });
    return new Promise((done) =>
      ps.on('exit', () => {
        const row = table
          .split('\n')
          .map((line) => line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/))
          .filter(Boolean)
          .find((match) => Number(match[2]) === parentPid && match[3].includes(needle));
        done(row ? Number(row[1]) : undefined);
      }),
    );
  };

  const alphaAgent = await childOf(supervisor.pid, 'fake-acp-agent.mjs');
  if (alphaAgent !== undefined) {
    process.kill(alphaAgent, 'SIGKILL');
    ok(`killed one agent's ACP child (pid ${alphaAgent})`);
  } else {
    bad('one agent\'s ACP child was found to kill', 'no child of the service matched');
  }

  await sleep(1500);
  const betaAfter = await get(bridge(beta), '/api/health').catch(() => undefined);
  check('the OTHER agent still answers after one died', betaAfter?.healthy === true);
  check('the service process is still alive', supervisor.exitCode === null && !supervisor.killed);

  // ── 6. stop takes the whole tree ────────────────────────────────────────
  const stopped = spawn(process.execPath, [ENTRY, 'service', 'stop'], {
    cwd: ROOT,
    env: { ...process.env },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  await new Promise((done) => stopped.on('exit', done));
  await sleep(1500);
  check('`service stop` removed service.json', serviceRecord() === undefined);
  const goneAtAlpha = await fetch(bridge(alpha) + '/api/health', { signal: AbortSignal.timeout(2000) })
    .then(() => false)
    .catch(() => true);
  check('the bridges are gone with it', goneAtAlpha);
};

main()
  .catch((error) => {
    bad('the run threw', error instanceof Error ? error.message : String(error));
  })
  .then(() => {
    process.stdout.write(`\n── ${passed} passed, ${failed} failed\n`);
    if (failed > 0) {
      process.stdout.write('panes/logs are not kept: this script asserts on HTTP, not on a screen\n');
    }
    process.exit(failed === 0 ? 0 : 1);
  });
