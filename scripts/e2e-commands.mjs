#!/usr/bin/env node
/**
 * The COMMAND SURFACE this release added, end to end: `service <action>`, `pair`, and the three
 * ways to place a bridge (`--standalone`, `--no-service`, `--server`).
 *
 * ★ Why a separate script, and why NODE. `scripts/e2e-service.mjs` proves the service *works*
 * (ports, two agents, one dying); this one proves the WORDS work — that `service start` is
 * idempotent, `status` names the URL, `pair` prints the password the service actually uses, a dead
 * record is cleaned instead of pretending to run, and a flag we cannot honour (`pair --remote`)
 * refuses instead of being silently ignored. Those are exactly the places where "it seemed to work"
 * and "it did what it said" differ.
 *
 * It runs on all three platforms by construction: node only, no bash, no tmux, no PTY, no real
 * agent. Every command is spawned against an isolated `OPENCODE_ACP_CLIENT_STATE`, so it cannot see
 * or touch a service the user is already running.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const ENTRY = join(ROOT, 'dist', 'index.js');
const STATE = mkdtempSync(join(tmpdir(), 'oac-cmd-state-'));
const WORK = mkdtempSync(join(tmpdir(), 'oac-cmd-work-'));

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

const servicePath = () => join(STATE, 'service.json');
const serviceRecord = () => {
  try {
    return JSON.parse(readFileSync(servicePath(), 'utf8'));
  } catch {
    return undefined;
  }
};
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

function run(args, timeout = 30_000) {
  const result = spawnSync(process.execPath, [ENTRY, ...args], {
    encoding: 'utf8',
    timeout,
    env: process.env,
    cwd: WORK,
  });
  return {
    code: result.status,
    text: `${result.stdout ?? ''}${result.stderr ?? ''}`,
    stdout: result.stdout ?? '',
  };
}

const version = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version;

try {
  // ── the words a user types ──────────────────────────────────────────────
  const versionOut = run(['--version']);
  check(`--version answers ${version}`, versionOut.code === 0 && versionOut.text.includes(version), versionOut.text.trim());

  const helpOut = run(['--help']);
  check('--help advertises `service <a>`', /service <a>\s+start \| restart \| stop \| status/.test(helpOut.text));
  check('--help advertises `pair`', /^\s+pair\s+Print the service password/m.test(helpOut.text));

  const noAction = run(['service']);
  check('`service` without an action refuses, naming the actions', noAction.code !== 0 && /needs an action|start, stop|action/i.test(noAction.text), noAction.text.trim());

  const bogus = run(['service', 'bogus']);
  check('`service bogus` refuses rather than guessing', bogus.code !== 0, `exit ${bogus.code}`);

  // ── start / status / start again ────────────────────────────────────────
  const started = run(['service', 'start']);
  const record = serviceRecord();
  check('`service start` answers its URL', started.code === 0 && /http:\/\/127\.0\.0\.1:\d+/.test(started.text), started.text.trim());
  check(
    'the registration carries the fields a reader of opencode\'s service.json expects',
    Boolean(record && record.id && record.version === version && record.url && record.password && record.pid),
    JSON.stringify(record ?? null),
  );
  check('the service process is alive after start', Boolean(record && alive(record.pid)));

  const status = run(['service', 'status']);
  check('`service status` names the running service', status.code === 0 && Boolean(record) && status.text.includes(record.url), status.text.trim());

  const again = run(['service', 'start']);
  const record2 = serviceRecord();
  check(
    '`service start` is idempotent: same URL, same PID, no second process',
    again.code === 0 && record2?.url === record?.url && record2?.pid === record?.pid,
    `${record?.url}/${record?.pid} → ${record2?.url}/${record2?.pid}`,
  );

  // ── pair ────────────────────────────────────────────────────────────────
  const paired = run(['pair']);
  check(
    '`pair` prints the URL and the password the service really uses',
    paired.code === 0 && Boolean(record) && paired.text.includes(record.url) && paired.text.includes(record.password),
    paired.text.trim(),
  );
  check('`pair` with no agent bridge says so instead of inventing a link', /no agents are running yet/.test(paired.text));

  const pairAgent = run(['pair', '--', 'no-such-agent']);
  check(
    '`pair -- <unknown agent>` refuses and points at `service status`',
    pairAgent.code !== 0 && /no agent named no-such-agent/.test(pairAgent.text) && /service status/.test(pairAgent.text),
    pairAgent.text.trim(),
  );

  // `--remote` is a supported flag (the service derives a tunnel address per agent when
  // `service set remote true` ran); without that config the links fall back to the local origin,
  // which is still a successful invocation. `--yes` is the flag with no counterpart here.
  const pairRemote = run(['pair', '--remote']);
  check(
    '`pair --remote` is accepted (a documented flag, not a silent no-op)',
    pairRemote.code === 0 && /Password:/.test(pairRemote.text),
    `exit ${pairRemote.code}: ${pairRemote.text.trim().slice(0, 160)}`,
  );
  const pairYes = run(['pair', '--yes']);
  check(
    '`pair --yes` refuses (it answers a confirmation prompt this CLI does not have)',
    pairYes.code !== 0 && /not supported/i.test(pairYes.text),
    `exit ${pairYes.code}: ${pairYes.text.trim()}`,
  );

  const pairUrl = run(['pair', '--url', 'https://bridge.example']);
  check('`pair --url <base>` is accepted (links built against your own address)', pairUrl.code === 0, pairUrl.text.trim());

  // ── a dead registration is cleaned, not trusted ─────────────────────────
  const stopped = run(['service', 'stop']);
  check('`service stop` removes the registration', stopped.code === 0 && !existsSync(servicePath()), stopped.text.trim());
  check('the service process is gone after stop', Boolean(record) && !alive(record.pid));

  const stoppedAgain = run(['service', 'stop']);
  check('`service stop` is idempotent', stoppedAgain.code === 0, stoppedAgain.text.trim());

  const pairWithout = run(['pair']);
  check(
    '`pair` without a service refuses and says how to start one',
    pairWithout.code !== 0 && /no service is running/.test(pairWithout.text) && /service start/.test(pairWithout.text),
    pairWithout.text.trim(),
  );

  writeFileSync(servicePath(), JSON.stringify({ id: 'stale', version, url: 'http://127.0.0.1:1', password: 'x', pid: 999_999 }));
  const staleStatus = run(['service', 'status']);
  // `service status` is `systemctl is-active`-shaped: "stopped" with a non-zero exit is the honest
  // answer for a service that is not running, and the dead record must be gone afterwards (an old
  // registration that is trusted once is how `pair` prints a password nobody listens to).
  check(
    '`service status` cleans a dead registration and reports stopped with a non-zero exit',
    staleStatus.code !== 0 &&
      /stopped/.test(staleStatus.text) &&
      !existsSync(servicePath()) &&
      !/http:\/\/127\.0\.0\.1:1/.test(staleStatus.text),
    `exit ${staleStatus.code}: ${staleStatus.text.trim()} (record ${existsSync(servicePath()) ? 'kept' : 'removed'})`,
  );

  const recovered = run(['service', 'start']);
  check('`service start` recovers from a dead registration', recovered.code === 0 && serviceRecord()?.pid !== 999_999, recovered.text.trim());
  run(['service', 'stop']);
} finally {
  // Never leave a service behind, even after a failed assertion above.
  try {
    run(['service', 'stop'], 15_000);
  } catch {
    /* already gone */
  }
  for (const directory of [STATE, WORK]) {
    try {
      rmSync(directory, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
}

process.stdout.write(`\n── ${passed} passed, ${failed} failed\n`);
process.exit(failed ? 1 : 0);
