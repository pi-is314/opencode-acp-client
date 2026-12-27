#!/usr/bin/env node
/**
 * Shared harness for the Windows TUI acceptance modes.
 *
 * The POSIX counterpart is `scripts/e2e-real-tui.sh`, which drives the real opencode v2 TUI in
 * tmux and asserts against `tmux capture-pane`. Windows has no tmux, so `node-pty` stands in for
 * it: the TUI is spawned on a real pseudo-terminal, its byte stream is replayed into a small
 * VT screen model, and assertions run against that screen — not against the raw stream, where a
 * dialog that was drawn once and then closed would still look present.
 *
 * Why a screen model and not `String.includes` on the stripped stream: a full-screen TUI
 * (opencode v2 enters the alternate screen and repaints with cursor addressing) writes history
 * that is no longer on the screen. "The permission footer disappeared" and "the spinner is gone"
 * are only answerable from the final screen buffer.
 *
 * The model was checked against `@xterm/headless` on a captured 25 KB stream from the Windows VM:
 * both produce byte-identical 160x42 grids, so the small parser below is not a guess.
 *
 * Windows only. Off Windows the entry points exit 0 with a note, exactly like
 * `scripts/e2e-todo-windows.mjs`: the bash modes own every other platform.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import net from 'node:net';

export const ROOT = fileURLToPath(new URL('../..', import.meta.url)).replace(/[\\/]$/, '');
export const ENTRY = join(ROOT, 'dist', 'index.js');
export const AGENT = join(ROOT, 'tests', 'fake-acp-agent.mjs');
/** Where the final screens land, so a failing run leaves the evidence behind. */
export const ARTIFACTS = join(ROOT, '.artifacts');

export const COLS = 160;
export const ROWS = 42;

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Exit 0 off Windows: this file is the complement of a bash mode, not a cross-platform test. */
export function windowsOnly(bashMode) {
  if (process.platform === 'win32') return;
  console.log(`  ! this check is for Windows (${bashMode} in scripts/e2e-real-tui.sh covers the rest)`);
  process.exit(0);
}

/**
 * ★ `createRequire`, not `await import()`: node-pty is a native CJS addon, and under pnpm a
 * dependency that is not the project's own is reachable through a symlinked store path that
 * `require` follows and the ESM resolver does not (measured on the Windows VM).
 * A missing addon is SKIPPED-with-a-reason (exit 2), never a failure: the gate still needs every
 * other step to run on a machine that has not installed it.
 */
export function loadPty() {
  try {
    return createRequire(import.meta.url)('node-pty');
  } catch {
    console.error('  ! node-pty is not installed — this check is skipped');
    console.error('  !   pnpm add -D node-pty && pnpm rebuild node-pty   (allowBuilds: node-pty: true)');
    process.exit(2);
  }
}

/** A tiny assertion helper; `done()` is the exit code. */
export function suite() {
  let passed = 0;
  let failed = 0;
  return {
    ok(what) {
      passed += 1;
      console.log(`  ✓ ${what}`);
    },
    bad(what) {
      failed += 1;
      console.error(`  ✗ ${what}`);
    },
    note(what) {
      console.log(`  ! ${what}`);
    },
    get failed() {
      return failed;
    },
    done() {
      console.log(`\n── ${passed} passed, ${failed} failed`);
      // `done()` runs after the entry point's own `finally` (which kills the TUI and the bridge).
      // It must still exit explicitly: a pty handle keeps the event loop alive after the summary,
      // and a gate that never returns is worse than a failure.
      process.exit(failed === 0 ? 0 : 1);
    },
  };
}

/**
 * A VT100 subset sufficient for the opencode v2 TUI, replayed into a fixed grid.
 *
 * Captured sequences on the VM (v2.1.4): `CSI H`, `CSI C`, `CSI X`, `CSI K`, `CSI J`, `CSI m`,
 * `CSI ?2026h/l` (synchronised output), `CSI ?25h/l` (cursor), `CSI ?1049h` (alternate screen),
 * OSC 0/12/66/99/1337/7501. The alternate-screen transition is handled by clearing the grid: the
 * warning the client prints before it is not part of the screen the user sees.
 */
export class Screen {
  constructor(cols = COLS, rows = ROWS) {
    this.cols = cols;
    this.rows = rows;
    this.grid = Array.from({ length: rows }, () => new Array(cols).fill(' '));
    this.r = 0;
    this.c = 0;
    this.saved = [0, 0];
    this.pending = '';
    this.raw = '';
  }

  write(data) {
    this.raw += data;
    const s = (this.pending += data);
    let i = 0;
    while (i < s.length) {
      const ch = s[i];
      if (ch === '\x1b') {
        if (i + 1 >= s.length) break;
        const n = s[i + 1];
        if (n === ']') {
          // OSC: terminated by BEL or ST (ESC \). Hold an unterminated one for the next chunk.
          let k = i + 2;
          let end = -1;
          while (k < s.length) {
            if (s[k] === '\x07') {
              end = k + 1;
              break;
            }
            if (s[k] === '\x1b' && k + 1 < s.length && s[k + 1] === '\\') {
              end = k + 2;
              break;
            }
            k += 1;
          }
          if (end < 0) break;
          i = end;
          continue;
        }
        if (n === '[') {
          let k = i + 2;
          while (k < s.length && s.charCodeAt(k) >= 0x30 && s.charCodeAt(k) <= 0x3f) k += 1;
          while (k < s.length && s.charCodeAt(k) >= 0x20 && s.charCodeAt(k) <= 0x2f) k += 1;
          if (k >= s.length) break; // the final byte has not arrived yet
          const final = s[k];
          const code = s.charCodeAt(k);
          if (code < 0x40 || code > 0x7e) {
            i = k + 1; // malformed; do not paint it
            continue;
          }
          this.#csi(s.slice(i + 2, k), final);
          i = k + 1;
          continue;
        }
        if (n === '(' || n === ')') {
          if (i + 2 >= s.length) break;
          i += 3;
          continue;
        }
        if (n === '7') {
          this.saved = [this.r, this.c];
          i += 2;
          continue;
        }
        if (n === '8') {
          [this.r, this.c] = this.saved;
          i += 2;
          continue;
        }
        i += 2;
        continue;
      }
      if (ch === '\n') {
        this.r += 1;
        if (this.r >= this.rows) this.#scroll();
        i += 1;
        continue;
      }
      if (ch === '\r') {
        this.c = 0;
        i += 1;
        continue;
      }
      if (ch.charCodeAt(0) < 32) {
        i += 1;
        continue;
      }
      if (this.c >= this.cols) {
        this.c = 0;
        this.r += 1;
        if (this.r >= this.rows) this.#scroll();
      }
      this.grid[this.r][this.c] = ch;
      this.c += 1;
      i += 1;
    }
    this.pending = s.slice(i);
  }

  #scroll() {
    this.grid.shift();
    this.grid.push(new Array(this.cols).fill(' '));
    this.r = this.rows - 1;
  }

  #nums(params) {
    const clean = params.replace(/[^0-9;]/g, '');
    return clean.length > 0 ? clean.split(';').map((x) => (x ? Number(x) : 0)) : [];
  }

  #csi(params, final) {
    const nums = this.#nums(params);
    const n = (idx, fallback = 1) => (nums.length > idx && nums[idx] ? nums[idx] : fallback);
    const privateSeq = params.startsWith('?');
    switch (final) {
      case 'H':
      case 'f':
        this.r = Math.max(0, Math.min(this.rows - 1, n(0) - 1));
        this.c = Math.max(0, Math.min(this.cols - 1, n(1) - 1));
        break;
      case 'A':
        this.r = Math.max(0, this.r - n(0));
        break;
      case 'B':
        this.r = Math.min(this.rows - 1, this.r + n(0));
        break;
      case 'C':
        this.c = Math.min(this.cols - 1, this.c + n(0));
        break;
      case 'D':
        this.c = Math.max(0, this.c - n(0));
        break;
      case 'E':
        this.r = Math.min(this.rows - 1, this.r + n(0));
        this.c = 0;
        break;
      case 'F':
        this.r = Math.max(0, this.r - n(0));
        this.c = 0;
        break;
      case 'G':
        this.c = Math.max(0, Math.min(this.cols - 1, n(0) - 1));
        break;
      case 'd':
        this.r = Math.max(0, Math.min(this.rows - 1, n(0) - 1));
        break;
      case 'X': {
        const count = n(0);
        for (let x = this.c; x < Math.min(this.cols, this.c + count); x += 1) this.grid[this.r][x] = ' ';
        break;
      }
      case 'K': {
        const mode = nums[0] ?? 0;
        if (mode === 0) for (let x = this.c; x < this.cols; x += 1) this.grid[this.r][x] = ' ';
        else if (mode === 1) for (let x = 0; x <= this.c; x += 1) this.grid[this.r][x] = ' ';
        else this.grid[this.r] = new Array(this.cols).fill(' ');
        break;
      }
      case 'J': {
        const mode = nums[0] ?? 0;
        if (mode === 0) {
          for (let x = this.c; x < this.cols; x += 1) this.grid[this.r][x] = ' ';
          for (let y = this.r + 1; y < this.rows; y += 1) this.grid[y] = new Array(this.cols).fill(' ');
        } else if (mode === 1) {
          for (let y = 0; y < this.r; y += 1) this.grid[y] = new Array(this.cols).fill(' ');
          for (let x = 0; x <= this.c; x += 1) this.grid[this.r][x] = ' ';
        } else {
          for (let y = 0; y < this.rows; y += 1) this.grid[y] = new Array(this.cols).fill(' ');
        }
        break;
      }
      case 's':
        if (!privateSeq) this.saved = [this.r, this.c];
        break;
      case 'u':
        if (!privateSeq) [this.r, this.c] = this.saved;
        break;
      case 'h':
      case 'l':
        if (privateSeq) {
          for (const value of nums) {
            if (value === 1049 || value === 47 || value === 1047) {
              // Entering (or leaving) the alternate screen. The main screen's content is gone
              // from the user's view, which is what the assertions are about.
              for (let y = 0; y < this.rows; y += 1) this.grid[y] = new Array(this.cols).fill(' ');
              this.r = 0;
              this.c = 0;
            }
          }
        }
        break;
      default:
        break;
    }
  }

  /** The visible screen, trailing blanks removed, one line per row. */
  text() {
    return this.grid.map((row) => row.join('').replace(/\s+$/, '')).join('\n');
  }
}

/** A free loopback port; the bridge must not collide with a stale one from an earlier run. */
export function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

/**
 * The harness's own TUI config: v2.4 opens a release-highlights screen on top of the composer and
 * v2.3 collapses tool rows by default. Both are the client's business, but they would make a
 * fixed set of screen assertions release-dependent, so the harness pins them (same file the bash
 * harness writes). `OPENCODE_CONFIG_DIR` is honoured by the TUI itself.
 */
export function prepareWork(prefix) {
  const work = mkdtempSync(join(tmpdir(), prefix));
  const configDir = join(work, 'tui-config');
  mkdirSync(configDir, { recursive: true });
  const config = '{"highlights":false,"session":{"verbosity":"high"}}\n';
  writeFileSync(join(configDir, 'cli.json'), config, 'utf8');
  writeFileSync(join(configDir, 'tui.json'), config, 'utf8');
  return { work, configDir, map: join(work, 'sessions.json') };
}

/** Kill a process tree on Windows (a bridge with an agent child; a pty with a TUI child). */
export function killTree(proc) {
  if (!proc || !proc.pid) return;
  if (typeof proc.exitCode === 'number') return;
  // ★ A node-pty handle has no `exitCode`. Its `kill()` asks the ConPTY helper for the console's
  // process list (`conpty_console_list_agent` → `getConsoleProcessList`), and with NO console (SSH,
  // or this gate's pipes) that helper dies with `AttachConsole failed` — the PTY's child tree is
  // then never reaped. Measured on the VM: the three modes printed `✓ … passed` and each leaked its
  // `serve --service` bridge; the gate's classifier cannot see it because the mode exited 0, and the
  // orphan kept a port (and an agent) alive after the run.
  //
  // With a console, node-pty's own kill is the right call (it knows the tree). Without one, kill the
  // shell's tree with taskkill and never invoke the helper.
  if (proc.exitCode === undefined) {
    if (process.stdout.isTTY) {
      try {
        proc.kill();
      } catch {
        /* already gone */
      }
      return;
    }
    try {
      spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
    } catch {
      /* already gone */
    }
    return;
  }
  // A ChildProcess: `null` while running. Kill the tree, then the process itself as a fallback.
  try {
    spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
  } catch {
    /* fall through */
  }
  try {
    proc.kill();
  } catch {
    /* already gone */
  }
}

/**
 * The bridge in server-only mode (`serve --port <n>`, the spelling this client has), with
 * stdout+stderr captured: in server-only mode the `[http]` lines are the other oracle ("did the
 * TUI really send the interrupt / the permission reply / a `/message` read?").
 */
export function startBridge({ work, port, env, tag = 'bridge' }) {
  const proc = spawn(
    process.execPath,
    // ★ `serve`, not the removed `--no-tui --bridge-port`: those flags went away with the CLI
    // alignment (`serve` replaced them), and these four Windows PTY modes kept the old spelling —
    // so once `node-pty` was installed they failed with
    //     `--no-tui` is gone: `serve` replaced it
    // at the very first line. Measured on the VM: permission/cancel/restore-tab were 0 passed,
    // 1 failed ("the bridge never came up") and had been unable to run at all since the rename.
    [ENTRY, 'serve', '--port', String(port), work, '--', process.execPath, AGENT],
    {
      cwd: ROOT,
      env: { ...process.env, OPENCODE_ACP_CLIENT_SESSION_MAP: join(work, 'sessions.json'), ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  let log = '';
  // A spawn failure arrives as an EVENT, not a throw: without this listener the only symptom is
  // "no ready line", with the real reason discarded.
  proc.on('error', (err) => {
    log += `\n[spawn error] ${err.code ?? ''}: ${err.message}\n`;
  });
  proc.stdout.on('data', (chunk) => (log += String(chunk)));
  proc.stderr.on('data', (chunk) => (log += String(chunk)));
  const url = `http://127.0.0.1:${port}`;
  return {
    proc,
    tag,
    url,
    log: () => log,
    /** Wait for the ready line, then for `/api/info` to answer. */
    async ready(timeoutMs = 30000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (new RegExp(`"url":"${url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`).test(log)) break;
        if (proc.exitCode !== null) break;
        await sleep(200);
      }
      if (proc.exitCode !== null) return false;
      while (Date.now() < deadline) {
        try {
          const res = await fetch(`${url}/api/info`, { signal: AbortSignal.timeout(2000) });
          if (res.ok) return true;
        } catch {
          /* not up yet */
        }
        await sleep(250);
      }
      return false;
    },
  };
}

export async function stopBridge(bridge) {
  if (!bridge) return;
  const exited = bridge.proc.exitCode !== null ? Promise.resolve() : once(bridge.proc, 'exit');
  killTree(bridge.proc);
  await Promise.race([exited, sleep(5000)]);
}

/** The TUI's own binary: `OPENCODE_BIN` may be npm's `.cmd` shim, but `@opencode/cli` ships a real exe. */
export function opencodeTarget() {
  const given = process.env['OPENCODE_BIN'] ?? 'opencode';
  const exe = /\.cmd$/i.test(given)
    ? join(given.replace(/[\\/][^\\/]+$/, ''), '..', '@opencode', 'cli', 'bin', 'opencode.exe')
    : undefined;
  return { given, target: exe && existsSync(exe) ? exe : given };
}

/** Spawn the real TUI on a pseudo-terminal and keep its screen model up to date. */
export function startTui(pty, { url, work, configDir, tag = 'tui', env = {} }) {
  const { given, target } = opencodeTarget();
  const mergedEnv = {
    ...process.env,
    OPENCODE_DISABLE_AUTOUPDATE: '1',
    OPENCODE_CONFIG_DIR: configDir,
    ...env,
  };
  if (mergedEnv['XDG_STATE_HOME']) {
    const stateOpencodeDir = join(mergedEnv['XDG_STATE_HOME'], 'opencode');
    mkdirSync(stateOpencodeDir, { recursive: true });
    writeFileSync(
      join(stateOpencodeDir, 'service.json'),
      `${JSON.stringify({ url: String(url).replace(/\/+$/, ''), pid: process.pid })}\n`,
    );
  }
  const term = pty.spawn(target, ['--server', url], {
    name: 'xterm-256color',
    cols: COLS,
    rows: ROWS,
    cwd: work,
    env: mergedEnv,
  });
  const screen = new Screen();
  term.onData((data) => screen.write(data));
  let announcements = 0;
  const tui = {
    term,
    tag,
    screen,
    text: () => screen.text(),
    write: (data) => term.write(data),
    /** Send a prompt and submit it. */
    async say(text) {
      term.write(text);
      await sleep(400);
      term.write('\r');
    },
    /** Named keys as the bytes a terminal sends. */
    press(key, waitMs = 0) {
      const bytes = {
        enter: '\r',
        escape: '\x1b',
        right: '\x1b[C',
        left: '\x1b[D',
        down: '\x1b[B',
        up: '\x1b[A',
        'ctrl-x': '\x18',
        backspace: '\x7f',
      }[key];
      if (bytes === undefined) throw new Error(`unknown key ${key}`);
      term.write(bytes);
      return waitMs > 0 ? sleep(waitMs) : Promise.resolve();
    },
    /**
     * Wait until the visible screen matches. A v2.3+ first run can open a release-announcement
     * dialog (`scroll ↑/↓ … ok`); it is dismissed from inside the wait, exactly like the bash
     * harness does, so every mode does not have to know about it.
     */
    async waitFor(pattern, timeoutMs, label) {
      const re = pattern instanceof RegExp ? pattern : new RegExp(pattern, 'i');
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const text = screen.text();
        if (re.test(text)) return true;
        if (announcements < 2 && /scroll ↑\/↓.*ok/.test(text)) {
          announcements += 1;
          term.write('\r');
        }
        await sleep(300);
      }
      console.error(`  ! timed out waiting for ${label ?? pattern}`);
      console.error(`  ! screen at timeout:\n${screen.text().split('\n').map((line) => `  │ ${line}`).join('\n')}`);
      return false;
    },
    async waitForGone(pattern, timeoutMs, label) {
      const re = pattern instanceof RegExp ? pattern : new RegExp(pattern, 'i');
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (!re.test(screen.text())) return true;
        await sleep(300);
      }
      console.error(`  ! timed out waiting for ${label ?? pattern} to disappear`);
      return false;
    },
    /** Persist the final screen; a failed run then leaves the evidence behind. */
    save(name) {
      mkdirSync(ARTIFACTS, { recursive: true });
      const path = join(ARTIFACTS, `tui-windows-${name}.txt`);
      writeFileSync(path, `${screen.text()}\n`, 'utf8');
      return path;
    },
    async ready(timeoutMs = 60000) {
      return tui.waitFor(/Ask anything|Fake-Acp/, timeoutMs, 'the TUI to become ready');
    },
    kill() {
      killTree(term);
    },
  };
  if (target !== given) tui.note = `using ${target} (the package's own exe, not npm's .cmd shim)`;
  return tui;
}

export function cleanup(work) {
  try {
    rmSync(work, { recursive: true, force: true });
  } catch {
    /* Windows may still hold it; the OS collects temp */
  }
}
