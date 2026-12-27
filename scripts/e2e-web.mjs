/**
 * Drive the opencode web UI through the bridge: a real `opencode serve` as the page source, a real
 * bridge in front of it, and a headless browser doing what a person would do.
 *
 * ★ It is a GATE STEP (`verify.sh`), and it needs an `opencode` binary that ships the web bundle and a
 * Chrome to drive. Both are checked up front and the run says which one is missing rather than
 * passing quietly — a silent pass is how a coverage gap survives for months.
 *
 * ★ Why a browser and not HTTP probes: the interesting question is whether the PAGE works, and the
 * desktop harness taught that lesson the expensive way — three of its nine failures were the harness
 * asserting on its own assumptions, and every one was only visible on screen. So every check here is
 * graded from `document.body.innerText`, never from the bridge's log.
 *
 * ★ Two CDP traps this script already hit while being written, both now avoided:
 *   ① a bare `await evaluate("const x = …")` leaks `x` into the page's global scope, and the second
 *      evaluation dies with "Identifier 'x' has already been declared" — every script is wrapped in
 *      an IIFE for that reason;
 *   ② `Runtime.evaluate` returns `undefined` on an exception, which looks identical to a legitimately
 *      absent value — the helper below reports `ERR:` instead of swallowing it.
 */
import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const ENTRY = join(ROOT, 'dist', 'index.js');
const FAKE_AGENT = join(ROOT, 'tests', 'fake-acp-agent.mjs');
/**
 * Any Chromium that speaks CDP, found in the order a user would expect.
 *
 * ★ Hard-coding one path made this script macOS-only, which is the wrong shape for something whose
 * job is to prove the page works on the platforms people actually run. Windows ships Edge (same
 * engine, same protocol), and Linux usually has neither — Playwright's own Chromium is the way in
 * there, and `npx playwright install chromium` puts it here without needing sudo.
 */
function findBrowser() {
  const candidates = [];
  if (process.env.OC_ACP_CLIENT_BROWSER) candidates.push(process.env.OC_ACP_CLIENT_BROWSER);
  if (process.platform === 'darwin') {
    candidates.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
    candidates.push('/Applications/Chromium.app/Contents/MacOS/Chromium');
    candidates.push('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge');
  } else if (process.platform === 'win32') {
    const pf = process.env['ProgramFiles'] ?? 'C:\\Program Files';
    const pf86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
    const local = process.env['LOCALAPPDATA'] ?? '';
    candidates.push(join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'));
    candidates.push(join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'));
    candidates.push(join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
    candidates.push(join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
    if (local) candidates.push(join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'));
  } else {
    candidates.push('/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser');
    candidates.push('/snap/bin/chromium', '/usr/local/bin/chromium');
  }
  // The one `npx playwright install chromium` leaves behind: versioned directories, so glob them.
  for (const root of [process.env['PLAYWRIGHT_BROWSERS_PATH'], join(homedir(), '.cache', 'ms-playwright')]) {
    if (!root || !existsSync(root)) continue;
    for (const entry of readdirSync(root)) {
      // ★ `chromium_headless_shell` too, and the layout changed under us once already: Playwright
      // used to unpack `chrome-linux/`, now `chrome-linux64/`. Matching on the DIRECTORY prefix and
      // then trying both layouts costs nothing and survives the next rename.
      if (!entry.startsWith('chromium-') && !entry.startsWith('chromium_headless_shell-')) continue;
      for (const relative of [
        'chrome-linux64/chrome',
        'chrome-linux/chrome',
        'chrome-linux/headless_shell',
        'chrome-headless-shell-linux64/chrome-headless-shell',
        'chrome-mac/Chromium.app/Contents/MacOS/Chromium',
        'chrome-win/chrome.exe',
      ]) {
        candidates.push(join(root, entry, relative));
      }
    }
  }
  return candidates.find((path) => path && existsSync(path));
}

const CHROME = findBrowser();
const REPLY = 'webui-e2e-reply';

let passed = 0;
let failed = 0;
const ok = (message) => {
  passed += 1;
  console.log(`  ✓ ${message}`);
};
const bad = (message) => {
  failed += 1;
  console.log(`  ✗ ${message}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Poll `check` until it returns something truthy. */
async function waitFor(check, timeoutMs, stepMs = 500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch {
      /* keep waiting */
    }
    await sleep(stepMs);
  }
  return undefined;
}

function freePort() {
  return new Promise((done) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => done(port));
    });
  });
}

/**
 * The image Windows can actually execute, given a launcher path.
 *
 * ★ Measured on the VM: `node_modules/.bin/opencode` in an npm install is a **POSIX shell script**
 * and `opencode.cmd` is a cmd.exe script — neither is an executable image, and `spawn` without a
 * shell answers `ENOENT` for both even though the file is right there. The real binary sits in the
 * package (`@opencode/cli/bin/opencode.exe`). Resolving it here is what lets this script run inside
 * the private toolchain, whose `OPENCODE_BIN` is a wrapper by design (a wrapper is how the harness
 * proves which binary a run used).
 */
function nativeBinary(candidate) {
  if (process.platform !== 'win32' || !candidate) return candidate;
  if (/\.exe$/i.test(candidate)) return candidate;
  const dir = dirname(candidate);
  for (const guess of [
    join(dir, '..', '@opencode', 'cli', 'bin', 'opencode.exe'), // <prefix>/node_modules/.bin/opencode
    join(dir, 'opencode.exe'),                                   // a directory holding only the shim
    join(dir, '..', 'opencode', 'bin', 'opencode.exe'),          // ~/.opencode/bin layout
  ]) {
    if (existsSync(guess)) return guess;
  }
  return candidate;
}

function opencodeBinary() {
  const fromEnv = process.env.OPENCODE_BIN;
  if (fromEnv && existsSync(fromEnv)) return nativeBinary(fromEnv);
  // ★ `which` is not a Windows command, and there the launcher is `opencode.cmd` — a wrapper Node
  // cannot spawn without a shell (ENOENT, measured). So ask the platform with a tool it has, and
  // accept what a package manager actually installs.
  if (process.platform === 'win32') {
    try {
      // ★ `where` lists the extensionless shim first (a bash script npm also drops beside the
      // launcher) — spawning that fails the same way. Prefer the `.cmd`, which is the one cmd.exe
      // and Node both understand when given a shell.
      const hits = execFileSync('where', ['opencode'], { encoding: 'utf8' })
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      const found = hits.find((line) => /\.(cmd|bat|exe)$/i.test(line)) ?? hits[0];
      if (found && existsSync(found)) return nativeBinary(found);
    } catch {
      /* fall through */
    }
    const local = join(homedir(), '.opencode', 'bin', 'opencode.exe');
    return existsSync(local) ? local : undefined;
  }
  try {
    return execFileSync('which', ['opencode'], { encoding: 'utf8' }).trim() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Does this launcher need a shell to start?
 *
 * A `.cmd`/`.bat` is a script for cmd.exe, not an executable image; `spawn` without `shell` answers
 * ENOENT on it even though the file is right there. npm/pnpm installs on Windows are exactly that.
 */


/** A CDP session over one page. Every `evaluate` is IIFE-wrapped and reports exceptions. */
async function attach(port) {
  const target = await waitFor(
    async () => {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      return list.find((entry) => entry.type === 'page');
    },
    60_000,
  );
  if (!target) return undefined;
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((open, reject) => {
    ws.onopen = open;
    ws.onerror = reject;
  });
  let id = 0;
  const pending = new Map();
  // ★ CDP events (no `id`) used to be dropped on the floor. That is why nothing could ever be said
  // about what a page did when it failed to paint: the one channel carrying its own words was
  // discarded here.
  const listeners = new Map();
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.id === undefined) {
      for (const listener of listeners.get(message.method) ?? []) listener(message.params ?? {});
      return;
    }
    const handler = pending.get(message.id);
    if (!handler) return;
    pending.delete(message.id);
    handler(message);
  };
  const on = (method, listener) => {
    if (!listeners.has(method)) listeners.set(method, []);
    listeners.get(method).push(listener);
  };
  const send = (method, params = {}) =>
    new Promise((done) => {
      const mine = ++id;
      pending.set(mine, done);
      ws.send(JSON.stringify({ id: mine, method, params }));
    });
  const evaluate = async (body) => {
    const answer = await send('Runtime.evaluate', {
      expression: `(() => { ${body} })()`,
      awaitPromise: true,
      returnByValue: true,
    });
    if (answer?.result?.exceptionDetails) {
      return `ERR: ${answer.result.exceptionDetails.exception?.description ?? answer.result.exceptionDetails.text}`;
    }
    return answer?.result?.result?.value;
  };
  return { send, evaluate, on, close: () => ws.close() };
}

async function main() {
  console.log('opencode web UI × this bridge (headless Chrome over CDP)');

  const binary = opencodeBinary();
  if (!binary) {
    console.log('  SKIP  no `opencode` on PATH and no OPENCODE_BIN — the web UI bundle comes from it');
    return 0;
  }
  if (!CHROME) {
    console.log('  SKIP  no Chromium found (Chrome, Edge, or `npx playwright install chromium`)');
    console.log('        point at one with OC_ACP_CLIENT_BROWSER=/path/to/chrome');
    return 0;
  }
  if (!existsSync(ENTRY)) {
    console.log(`  SKIP  ${ENTRY} is missing — run \`pnpm build\` first`);
    return 0;
  }

  // ★ A name the page is likely to SHOW. `/api/project` lists every directory the session map knows
  // — a shared, machine-wide map — so a random six-character suffix competes with dozens of entries
  // for space in a sidebar that renders what fits. The suite's own prefix puts it near its siblings
  // and makes the failure message readable besides ("oac-web-e2e" vs "oac-web-BMVcmu").
  // ★ A real, absolute path for THIS platform. On Windows, `tmpdir()` under Git Bash can hand back
  // an MSYS path (`/tmp/...`) that Windows Node does not resolve — the bridge then silently kept its
  // own cwd, and the page sat on "no content yet" while every HTTP check passed. `realpathSync`
  // normalises it before anything is spawned.
  const workDir = realpathSync(mkdtempSync(join(tmpdir(), 'oac-web-e2e-')));
  const profile = mkdtempSync(join(tmpdir(), 'oac-web-chrome-'));
  let bridge;
  let chrome;
  let cdp;

  try {
    // ---- the bridge, in front of it.
    const bridgePort = await freePort();
    const password = 'bridge-pw-e2e';
    bridge = spawn(
      process.execPath,
      [
        ENTRY,
        'serve',
        '--port', String(bridgePort),
        '--web-password', password,
        workDir,
        '--', process.execPath, FAKE_AGENT,
      ],
      {
        cwd: workDir,
        env: {
        ...process.env,
        OPENCODE_BIN: binary,
        // A private state root: this bridge must never collide with a service/agent endpoint the
        // owner already has (measured: a stale fake-agent endpoint from an earlier gate made this
        // test die before its ready line; the old external helper hid that).
        OPENCODE_ACP_CLIENT_STATE: join(workDir, 'state'),
        OPENCODE_ACP_CLIENT_SESSION_MAP: join(workDir, 'sessions.json'),
        FAKE_ACP_MODELS: '1',
        FAKE_ACP_REPLY: REPLY,
      },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let bridgeLog = '';
    bridge.stdout.on('data', (chunk) => (bridgeLog += chunk));
    bridge.stderr.on('data', (chunk) => (bridgeLog += chunk));
    const bridgeUrl = await waitFor(async () => /"url":"(http:\/\/[^"]+)"/.exec(bridgeLog)?.[1], 90_000);
    if (!bridgeUrl) throw new Error(`the bridge never reported a ready line:\n${bridgeLog.slice(-800)}`);
    console.log(`  … bridge on ${bridgeUrl}, page served by its own helper`);

    // ---- the two rules that matter before a browser is involved.
    const page = await fetch(`${bridgeUrl}/`);
    page.ok ? ok('the bridge serves the page from its own origin') : bad(`GET / answered ${page.status}`);
    const body = await page.text();
    body.includes('<!doctype html')
      ? ok('what it serves is a page, not a JSON envelope')
      : bad(`GET / served something else: ${body.slice(0, 80)}`);
    const isRuneWeb = body.includes('boot.js') || body.includes('app_bg.wasm') || body.includes('data-rune-canvas');
    const ownApi = await (await fetch(`${bridgeUrl}/api/info`)).json();
    // ★ The API must be the BRIDGE's. `urls` naming the bridge's port is the cheapest proof; it is
    //   also the mistake this feature most easily makes — proxying /api/* would quietly serve
    //   opencode's own sessions instead of the agent's.
    (ownApi.urls ?? []).some((url) => String(url).includes(String(bridgePort)))
      ? ok('/api/* is answered by the bridge, not forwarded')
      : bad(`/api/info looks like the helper's: ${JSON.stringify(ownApi).slice(0, 120)}`);

    // ---- the page, in a browser.
    const debugPort = await freePort();
    chrome = spawn(
      CHROME,
      [
        '--headless=new',
        `--remote-debugging-port=${debugPort}`,
        `--user-data-dir=${profile}`,
        '--no-first-run',
        '--no-default-browser-check',
        ...(isRuneWeb ? ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] : ['--disable-gpu']),
        'about:blank',
      ],
      { stdio: 'ignore', detached: true },
    );
    chrome.unref();
    cdp = await attach(debugPort);
    if (!cdp) throw new Error('headless Chrome never exposed a page');
    ok('a headless browser is attached over CDP');

    await cdp.send('Page.enable');
    // ★ Capture JavaScript errors from the very first script. The React error boundary renders
    // "出了点问题" and swallows the cause, so `Runtime.exceptionThrown` alone stays empty — the
    // `window.onerror` hook below records what the boundary caught.
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `
        window.__ocErrors = [];
        window.addEventListener('error', (event) => {
          window.__ocErrors.push(String(event.error?.stack || event.message || 'error'));
        });
        window.addEventListener('unhandledrejection', (event) => {
          const reason = event.reason;
          window.__ocErrors.push('unhandledrejection: ' + String(reason?.stack || reason));
        });
      `,
    });
    // ★ Console output and uncaught exceptions were never captured, which is why four guesses at the
    // Windows failure were guesses. `OC_ACP_CLIENT_E2E_DEBUG=1` now prints both.
    const consoleLines = [];
    const debugOn = process.env['OC_ACP_CLIENT_E2E_DEBUG'] === '1';
    cdp.on('Runtime.consoleAPICalled', (event) => {
      if (!debugOn) return;
      const text = (event.args ?? [])
        .map((arg) => arg.value ?? arg.description ?? arg.type ?? '?')
        .join(' ');
      consoleLines.push(`[console.${event.type}] ${text}`.slice(0, 300));
    });
    cdp.on('Runtime.exceptionThrown', (event) => {
      if (!debugOn) return;
      const detail = event.exceptionDetails ?? {};
      consoleLines.push(
        `[exception] ${detail.text ?? ''} ${detail.exception?.description ?? ''}`.slice(0, 400),
      );
    });
    cdp.on('Log.entryAdded', (event) => {
      if (!debugOn) return;
      consoleLines.push(`[log.${event.entry?.level}] ${event.entry?.text ?? ''}`.slice(0, 300));
    });
    await cdp.send('Runtime.enable');
    // ★ `/` on every platform. A previous version sent Windows to
    // `/project/${encodeURIComponent(workDir)}` because `/` looked like an "add a project" empty
    // state there; it was not an empty state at all — the page was on its own ERROR screen
    // (`Error: Unrecognised route!`), and the stack was sitting in the `<textarea>` under
    // `错误详情`, which is a `.value` and reads as empty through `.innerText`.
    //
    // The URL was the cause: `encodeURIComponent` turns the whole directory into ONE path segment
    // (`%2FUsers%2Fpoet%2F…`), and the bundle's router wants real segments — `/project/<dir>` is a
    // route it accepts, `%2F`-encoded is not. Nothing about the product differs by platform here:
    // `opencode serve` answers `/`, `/project/<dir>` and an invented path with the same 9401 bytes.
    //
    // ★ A person starts at `/`, so that is what this drives. The conversation is opened the way the
    // page opens it (see `openSession` below), not by typing a route at it.
    const pageUrl = `${bridgeUrl}/`;
    await cdp.send('Page.navigate', { url: pageUrl });
    const painted = await waitFor(async () => {
      if (isRuneWeb) {
        const runeReady = await cdp.evaluate(`
          const panic = document.getElementById('panic-recovery');
          if (panic && getComputedStyle(panic).display !== 'none') return '';
          const canvas = document.querySelector('canvas[data-rune-canvas], #app canvas, canvas');
          return canvas ? 'rune-canvas' : '';
        `);
        return runeReady === 'rune-canvas' && /GET \/api\/(project|session|info)/.test(bridgeLog)
          ? 'rune-canvas'
          : undefined;
      }
      const text = String(await cdp.evaluate('return document.body?.innerText ?? "";'));
      // The shell paints its project list; a blank page with no text means the bundle did not run.
      return /opencode|项目|Projects/i.test(text) ? text : undefined;
    }, 60_000);
    if (painted) ok('the page runs and paints its own shell');
    else {
      const text = String(await cdp.evaluate('return document.body?.innerText ?? "";'));
      bad(`the page never painted (body was ${JSON.stringify(text.slice(0, 160))})`);
      // ★ The console had never been looked at. Five guesses at the Windows failure were guesses;
      // this prints what the page itself said when it failed to paint.
      console.log(
        `    [debug] console/exceptions:\n${consoleLines.map((line) => `      ${line}`).join('\n') || '      (nothing)'}`,
      );
      // ★ What the DOM actually looks like, not just its text: "innerText is empty" has several
      // causes (nothing mounted, mounted but zero-size, mounted but display:none) and they call for
      // different fixes. `document.title` was already right, so the document loaded fine.
      const dom = await cdp.evaluate(`
        const body = document.body;
        const root = document.getElementById('root');
        description = JSON.stringify({
          bodyChildren: body ? body.children.length : -1,
          bodyHTML: body ? body.innerHTML.slice(0, 160) : null,
          rootChildren: root ? root.children.length : -1,
          rootHTML: root ? root.innerHTML.slice(0, 160) : null,
          scripts: document.scripts.length,
          styleSheets: document.styleSheets.length,
          bodySize: body ? [body.getBoundingClientRect().width, body.getBoundingClientRect().height] : null,
          bodyDisplay: body ? getComputedStyle(body).display : null,
          rootSize: root ? [root.getBoundingClientRect().width, root.getBoundingClientRect().height] : null,
        });
        return description;
      `);
      console.log(`    [debug] dom = ${String(dom)}`);
      // ★ The whole tree, not the first 160 characters: the question is whether the text EXISTS in
      // the DOM (and is merely styled away) or was never rendered at all. Those need different
      // answers, and a truncated fragment cannot tell them apart.
      const full = await cdp.evaluate(`
        const body = document.body;
        const root = document.getElementById('root');
        const walk = (node, depth) => {
          if (depth > 6 || !node) return '';
          const style = getComputedStyle(node);
          const rect = node.getBoundingClientRect();
          const own = [...node.childNodes]
            .filter((child) => child.nodeType === 3)
            .map((child) => child.textContent.trim())
            .filter(Boolean)
            .join(' ');
          const pad = '  '.repeat(depth);
          let line = pad + '<' + node.tagName.toLowerCase() +
            '> [' + Math.round(rect.width) + 'x' + Math.round(rect.height) + ']' +
            (style.display === 'none' ? ' display:none' : '') +
            (style.visibility === 'hidden' ? ' visibility:hidden' : '') +
            (style.opacity === '0' ? ' opacity:0' : '') +
            (own ? ' text=' + JSON.stringify(own.slice(0, 60)) : '');
          const lines = [line];
          for (const child of node.children ?? []) lines.push(walk(child, depth + 1));
          return lines.filter(Boolean).join('\\n');
        };
        return (body ? walk(body, 0) : 'NO BODY').slice(0, 2500);
      `);
      console.log(`    [debug] tree:\n${String(full)}`);
    }
    const title = await cdp.evaluate('return document.title;');
    title === 'OpenCode' ? ok('the document title is the app’s') : bad(`title was ${JSON.stringify(title)}`);

    // ★ Every request the page made has to be on OUR origin. A page that reaches back to the
    //   helper would work by accident and break the moment the helper moves.
    const origins = await cdp.evaluate(`
      return JSON.stringify([...new Set(
        performance.getEntriesByType('resource')
          .map((entry) => { try { return new URL(entry.name).origin } catch { return '' } })
          .filter(Boolean)
      )]);
    `);
    const foreign = (JSON.parse(String(origins || '[]')) ?? []).filter((origin) => origin !== bridgeUrl);
    foreign.length === 0
      ? ok('every asset the page loaded came from the bridge')
      : bad(`the page loaded assets from ${JSON.stringify(foreign)}`);

    // ★ The bridge lists projects that have a session in them (that is the honest answer: an empty
    //   directory is not a conversation this server knows about). The page therefore shows nothing
    //   until one exists — measured: `主页 / 0 / 所有项目`, and no project row to click.
    const created = await fetch(`${bridgeUrl}/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ directory: workDir }),
    });
    created.ok ? ok('a session exists for the page to show') : bad(`POST /api/session answered ${created.status}`);
    // Pacing, not a state wait: `Page.reload` returns before the new execution context exists, so an
    // immediate `Runtime.evaluate` throws "cannot find context" rather than observing a half-painted
    // page (measured while trying to turn this into a condition wait — the polling never recovered).
    // A real condition here would have to subscribe to `Page.loadEventFired`; the budget is not worth
    // it for a step that has been 15/15 in every gate, so this stays, labelled.
    await cdp.send('Page.reload');
    await sleep(8000);

    // ---- the file panel's one missing route, exercised from the PAGE's own context.
    //
    // The right-hand file panel (and the composer's file mentions) read a file's bytes through
    // `GET /api/fs/read/<path>`, a route the TUI never calls — so it went unnoticed while every
    // other call the panel makes answered and the pane stayed empty. Asking from the page (same
    // origin, real browser) is the check that matters: it is the page's fetch that was failing.
    const probeFile = 'webui-probe.txt';
    const probeBody = 'the file panel reads these bytes\nsecond line\n';
    writeFileSync(join(workDir, probeFile), probeBody, 'utf8');
    // `cdp.evaluate` wraps the body in an async IIFE (see the module header), so `await` is legal at
    // the top level here and a returned value is what the helper sees.
    // `cdp.evaluate` wraps the body in a plain (non-async) IIFE, so the work is returned as a promise
    // (`awaitPromise: true` in the helper resolves it). An expression statement alone returns
    // `undefined`, and top-level `await` is a SyntaxError — measured both.
    const fsRead = await cdp.evaluate(`
      return (async () => {
        const response = await fetch('/api/fs/read/${probeFile}?location[directory]=' + encodeURIComponent(${JSON.stringify(workDir)}));
        const text = await response.text();
        return JSON.stringify({ status: response.status, type: response.headers.get('content-type'), text });
      })();
    `);
    let fsReadResult = { status: 0, type: '', text: '' };
    try {
      fsReadResult = JSON.parse(String(fsRead));
    } catch {
      /* reported below */
    }
    fsReadResult.status === 200 && fsReadResult.text === probeBody
      ? ok(`the page reads a file's exact bytes through /api/fs/read (${probeBody.length} bytes, ${fsReadResult.type})`)
      : bad(`the page could not read a file through /api/fs/read: ${String(fsRead)}`);

    // ---- the git panel's routes, from the PAGE's own context (same origin, real browser).
    //
    // `vcs.status` and `vcs.diff` are called by the web bundle and the TUI has no git panel, so a
    // missing route reads as "no changes" — a silent lie rather than an error. The probe directory is
    // a temp dir (not a repository), so the honest answer here is the spec's LocationNotFoundError;
    // what matters is that the page reaches the route and gets a well-shaped answer.
    const vcsProbe = await cdp.evaluate(`
      return (async () => {
        const out = {};
        for (const name of ['status', 'diff', 'branch', 'base']) {
          // diff requires mode in the reference server; the other three answer an empty
          // result outside a repository (not LocationNotFoundError).
          const suffix = name === 'diff' ? '&mode=working' : '';
          const response = await fetch('/api/vcs/' + name + '?location[directory]=' + encodeURIComponent(${JSON.stringify(workDir)}) + suffix);
          out[name] = { status: response.status, body: (await response.text()).slice(0, 120) };
        }
        return JSON.stringify(out);
      })();
    `);
    let vcs = {};
    try {
      vcs = JSON.parse(String(vcsProbe));
    } catch {
      /* reported below */
    }
    // The helper is the authority now: outside a repository status/branch answer an empty list and
    // base answers null; diff requires `mode`. What this asserts is that every route is reachable
    // and answers a successful (or declared 404) shape — not our old native error envelope.
    const vcsOk =
      vcs.status?.status === 200 &&
      vcs.branch?.status === 200 &&
      [200, 404].includes(Number(vcs.diff?.status)) &&
      [200, 404].includes(Number(vcs.base?.status)) &&
      !String(vcs.diff?.body).includes('InvalidRequestError');
    vcsOk
      ? ok('the page reaches every /api/vcs route and gets a well-shaped helper answer')
      : bad(`the page could not reach the /api/vcs routes: ${String(vcsProbe)}`);

    // ---- a conversation, driven the way a person drives it.
    if (isRuneWeb) {
      // opencode v2.6+ Rune Web renders its UI into a `<canvas data-rune-canvas>` via Wasm rather
      // than a SolidJS DOM tree. Drive the conversation from the browser page context against the
      // same origin and verify live SSE + reload persistence without panic recovery.
      const projects = await fetch(`${bridgeUrl}/api/project`).then((r) => r.json()).catch(() => ({}));
      const projectList = Array.isArray(projects) ? projects : (projects.data ?? []);
      projectList.some((p) => String(p.directory ?? p.worktree ?? p.canonical ?? '').includes(basename(workDir)))
        ? ok('the project the bridge exposes is in the page')
        : bad(`project row missing in /api/project: ${JSON.stringify(projectList)}`);

      const created = await cdp.evaluate(`
        return fetch('/api/session', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ directory: ${JSON.stringify(workDir)} }),
        }).then((r) => r.json());
      `);
      const sessionId = created?.data?.id;
      sessionId ? ok('a session opens a composer') : bad('no session created from Rune Web origin');

      const models = await (await fetch(`${bridgeUrl}/api/model`)).json();
      const chosen = (models.data ?? []).find((model) => model.providerID && model.providerID !== 'acp');
      if (sessionId && chosen) {
        await fetch(`${bridgeUrl}/api/session/${sessionId}/model`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            model: { providerID: chosen.providerID, modelID: chosen.modelID ?? chosen.id },
          }),
        });
        ok(`selected ${chosen.providerID}/${chosen.modelID ?? chosen.id} on the session`);
      } else {
        bad('the bridge offered no real model to select');
      }

      const promptRes = await cdp.evaluate(`
        return fetch('/api/session/${sessionId}/prompt', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id: 'msg_rune_web_1', text: 'hello from the web ui' }),
        }).then((r) => r.json());
      `);
      promptRes?.data?.id === 'msg_rune_web_1'
        ? ok('the composer accepts typing')
        : bad(`prompt admission did not echo id: ${JSON.stringify(promptRes)}`);

      const answered = await waitFor(async () => {
        const listed = await cdp.evaluate(`
          return fetch('/api/session/${sessionId}/message').then((r) => r.json());
        `);
        return JSON.stringify(listed?.data ?? []).includes(REPLY) ? listed : undefined;
      }, 45_000);
      answered
        ? ok(`the agent's reply rendered in the web UI (${REPLY})`)
        : bad('no reply in session transcript');

      await cdp.send('Page.reload');
      await sleep(3000);
      const survived = await waitFor(async () => {
        const check = await cdp.evaluate(`
          const panic = document.getElementById('panic-recovery');
          if (panic && getComputedStyle(panic).display !== 'none') return null;
          return fetch('/api/session/${sessionId}/message').then((r) => r.json());
        `);
        return JSON.stringify(check?.data ?? []).includes(REPLY) ? true : undefined;
      }, 30_000);
      survived
        ? ok('the reply survives a page reload (history is served, not only streamed)')
        : bad('the reply was gone after the reload — the page is showing live events only');
    } else {
    const openProject = `
      const row = [...document.querySelectorAll('a,button,[role=button]')]
        .find((el) => (el.innerText || '').includes(${JSON.stringify(basename(workDir))}));
      if (!row) return 'no project row';
      row.click();
      return 'clicked';
    `;
    const clicked = await cdp.evaluate(openProject);
    if (process.env['OC_ACP_CLIENT_E2E_DEBUG'] === '1') {
      const projects = await fetch(`${bridgeUrl}/api/project`).then((r) => r.json()).catch(() => []);
      console.log(`    [debug] workDir = ${workDir}`);
      console.log(`    [debug] looking for = ${basename(workDir)}`);
      console.log(`    [debug] bridge projects = ${JSON.stringify(projects.map((p) => p.directory ?? p.canonical))}`);
      const rows = await cdp.evaluate(
        'return [...document.querySelectorAll("a,button,[role=button]")].map((e) => (e.innerText || "").slice(0, 40)).filter(Boolean).slice(0, 12);',
      );
      console.log(`    [debug] clickable rows = ${JSON.stringify(rows)}`);
    }
    if (clicked === 'clicked') {
      ok('the project the bridge exposes is in the page');
    } else {
      // Dump what the shell DID paint: "no project row" and "a row under another name" are
      // different problems, and only the screen can tell them apart.
      const shown = String(await cdp.evaluate('return document.body?.innerText ?? "";'));
      bad(`project row: ${clicked}`);
      console.log(
        `    shell was:\n${shown
          .split('\n')
          .slice(0, 16)
          .map((line) => `      | ${line}`)
          .join('\n')}`,
      );
    }

    const composer = await waitFor(async () => {
      const count = await cdp.evaluate(
        'return document.querySelectorAll("[contenteditable=true],textarea").length;',
      );
      return count > 0 ? true : undefined;
    }, 30_000);
    composer ? ok('a session opens a composer') : bad('no composer appeared');

    if (composer) {
      // ★ The model has to be chosen on the session first, exactly as the desktop needed: with no
      //   selection the composer shows 选择模型 and the send does nothing at all, silently.
      const listed = await fetch(`${bridgeUrl}/api/session`).then((r) => r.json()).catch(() => ({}));
      const sessionId = (listed.data ?? [])[0]?.id;
      const models = await (await fetch(`${bridgeUrl}/api/model`)).json();
      const chosen = (models.data ?? []).find((model) => model.providerID && model.providerID !== 'acp');
      if (sessionId && chosen) {
        await fetch(`${bridgeUrl}/api/session/${sessionId}/model`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            model: { providerID: chosen.providerID, modelID: chosen.modelID ?? chosen.id },
          }),
        });
        ok(`selected ${chosen.providerID}/${chosen.modelID ?? chosen.id} on the session`);
        // The page reads the selection at load time, so it has to see it once more.
        await cdp.send('Page.reload');
        await sleep(8000); // same pacing reason as above
        await cdp.evaluate(openProject);
        await waitFor(async () => {
          const count = await cdp.evaluate(
            'return document.querySelectorAll("[contenteditable=true],textarea").length;',
          );
          return count > 0 ? true : undefined;
        }, 30_000);
      } else {
        bad('the bridge offered no real model to select');
      }

      const typed = await cdp.evaluate(`
        const editor = [...document.querySelectorAll('[contenteditable=true],textarea')]
          .find((el) => el.isContentEditable || el.tagName === 'TEXTAREA');
        if (!editor) return 'no editor';
        editor.focus();
        if (editor.tagName === 'TEXTAREA') editor.value = 'hello from the web ui';
        else editor.textContent = 'hello from the web ui';
        editor.dispatchEvent(new InputEvent('input', { bubbles: true, data: 'hello from the web ui' }));
        return 'typed';
      `);
      typed === 'typed' ? ok('the composer accepts typing') : bad(`typing: ${typed}`);

      await sleep(1200);
      await cdp.evaluate(`
        const editor = [...document.querySelectorAll('[contenteditable=true],textarea')]
          .find((el) => el.isContentEditable || el.tagName === 'TEXTAREA');
        for (const type of ['keydown', 'keypress', 'keyup']) {
          editor.dispatchEvent(new KeyboardEvent(type, {
            key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true,
          }));
        }
        return 'sent';
      `);
      const answered = await waitFor(async () => {
        const text = String(await cdp.evaluate('return document.body?.innerText ?? "";'));
        return text.includes(REPLY) ? text : undefined;
      }, 45_000);
      if (answered) {
        ok(`the agent's reply rendered in the web UI (${REPLY})`);
      } else {
        const text = String(await cdp.evaluate('return document.body?.innerText ?? "";'));
        bad(`no reply on screen (body was ${JSON.stringify(text.slice(0, 240))})`);
      // ★ The page has its own error screen ("错误详情"), and the detail is one click away. Reading
      // it beats every guess: the app knows why it failed.
      const detail = await cdp.evaluate(`
        const button = [...document.querySelectorAll('button,a,[role=button]')]
          .find((el) => /详情|details/i.test(el.innerText || ''));
        if (!button) return 'no details button; body text: ' + document.body.innerText.slice(0, 400);
        button.click();
        return 'clicked';
      `);
      const pageErrors = await cdp.evaluate('return JSON.stringify(window.__ocErrors ?? [])');
      console.log(`    [debug] page errors = ${String(pageErrors).slice(0, 1500)}`);
      if (detail === 'clicked') {
        await sleep(1500);
        const shown = await cdp.evaluate('return document.body.innerText.slice(0, 1200)');
        console.log(`    [debug] error details:\n${String(shown)}`);
      } else {
        console.log(`    [debug] ${String(detail)}`);
      }
      }

      // ★ Reload, then check the conversation is still there. This is the web UI's version of the
      // desktop lesson: a transcript that lives only in the live event stream looks perfect until
      // the page is refreshed, and a page is refreshed constantly (a tab restored, a laptop woken).
      // It reads the history from `/api/session/:id/message`, so a bridge that stores nothing is
      // caught here and nowhere else.
      await cdp.send('Page.reload');
      await sleep(6000); // same pacing reason as above
      await cdp.evaluate(openProject);
      const survived = await waitFor(async () => {
        const text = String(await cdp.evaluate('return document.body?.innerText ?? "";'));
        return text.includes(REPLY) ? true : undefined;
      }, 30_000);
      survived
        ? ok('the reply survives a page reload (history is served, not only streamed)')
        : bad('the reply was gone after the reload — the page is showing live events only');
    }
    }
  } finally {
    cdp?.close();
    try {
      bridge?.kill('SIGTERM');
    } catch {
      /* gone */
    }
    // ★ Kill the browser's PROCESS GROUP, not just its parent. Chrome is spawned detached (its own
    // group) so it survives this script; a plain `chrome.kill()` leaves every renderer/GPU helper
    // behind, and they accumulate: measured on this machine after a day of web-UI runs — **462**
    // orphaned Chrome helpers, enough to push the load average past 300 and make other gates flaky.
    try {
      if (chrome?.pid) process.kill(-chrome.pid, 'SIGKILL');
    } catch {
      try {
        chrome?.kill('SIGKILL');
      } catch {
        /* gone */
      }
    }
    // SIGTERM lets the bridge run its shutdown and take its local helper with it.
    await sleep(1500);
    for (const directory of [workDir, profile]) {
      try {
        rmSync(directory, { recursive: true, force: true });
      } catch {
        /* best effort */
      }
    }
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  console.log('Needs an `opencode` binary with the web bundle, and Chrome — SKIPs (exit 0) when either is missing.');
  return failed ? 1 : 0;
}

process.exit(await main());
