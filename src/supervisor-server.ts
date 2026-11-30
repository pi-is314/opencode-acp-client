import * as http from 'node:http';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname } from 'node:path';

import { agentIdentity, agentSlug, type AgentIdentity } from './agent-identity.js';
import { isAlive } from './daemons.js';
import { resolveOpenCodeBinary } from './opencode-bin.js';
import {
  agentEndpointFile,
  registerSupervisor,
  requestAgent,
  supervisorDir,
  unregisterSupervisor,
  type AgentEndpoint,
  type SupervisorRecord,
} from './supervisor.js';

/**
 * The supervisor's own loop: a small HTTP surface plus the children it owns.
 *
 * Everything the supervisor does is a consequence of one decision: **it owns processes so nobody
 * else has to scan the process table.** Starting a daemon for an agent, starting the web-UI helper
 * once for all of them, and tearing all of it down on the way out are all "ask the parent".
 *
 * ★ The HTTP surface is loopback and credential-free, like the TUI and desktop connections it sits
 * beside. It never carries a session: `/agents` answers with an endpoint, and the client then talks
 * to that daemon directly. Keeping it that thin is what lets the daemons stay ordinary servers.
 */

export interface SupervisorOptions {
  readonly host: string;
  readonly port: number;
  readonly version: string;
  /** The password the web UI requires; generated once and shared by every daemon here. */
  readonly webPassword?: string;
  /** The opencode binary to borrow the web UI's static files from, when one is asked for. */
  readonly opencodeBinary?: string;
  readonly onLog?: (line: string) => void;
}

interface ManagedAgent {
  identity: AgentIdentity;
  child: ChildProcess;
  endpoint: AgentEndpoint;
}

/**
 * The port a previous run of this agent used, if it is still free.
 *
 * ★ Free-or-nothing on purpose. Rebinding a port somebody else took now would fail inside the
 * daemon, where the error reads as "the supervisor could not start it" rather than "the port is
 * gone" — and a port that changed is a client that cannot find us anyway, so a clean fallback is
 * the honest answer.
 */
async function reusablePort(endpointFile: string): Promise<number | undefined> {
  let previous: number;
  try {
    const record = JSON.parse(readFileSync(endpointFile, 'utf8')) as { port?: unknown };
    if (typeof record.port !== 'number' || !Number.isInteger(record.port) || record.port <= 0) {
      return undefined;
    }
    previous = record.port;
  } catch {
    return undefined;
  }
  const free = await new Promise<boolean>((done) => {
    const probe = createServer();
    probe.once('error', () => done(false));
    probe.listen(previous, '127.0.0.1', () => probe.close(() => done(true)));
  });
  return free ? previous : undefined;
}

/** A free loopback port. The daemons need one each, and so does the helper. */
async function freePort(): Promise<number> {
  return await new Promise((done, fail) => {
    const server = http.createServer();
    server.on('error', fail);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => done(port));
    });
  });
}

export function watchStdinLease(onClosed: () => void): () => void {
  const stdin = process.stdin;
  const close = (): void => onClosed();
  stdin.once('end', close);
  stdin.once('close', close);
  stdin.resume();
  // A parent that died before this line ran leaves the stream already ended.
  if (stdin.readableEnded || stdin.destroyed) {
    close();
    return () => {};
  }
  return () => {
    stdin.off('end', close);
    stdin.off('close', close);
    stdin.pause();
  };
}

export class Supervisor {
  readonly #agents = new Map<string, ManagedAgent>();
  #server: http.Server | undefined;
  #helper: { child: ChildProcess; port: number } | undefined;
  #shuttingDown = false;

  constructor(private readonly options: SupervisorOptions) {}

  private log(line: string): void {
    this.options.onLog?.(line);
  }

  async listen(): Promise<{ host: string; port: number }> {
    // ★ Every supervisor start passes through here — the client's `ensureSupervisor` and a hand-run
    // `oc-acp-client supervisor` alike — so the cleanup belongs here, not in the spawn path.
    //
    // Bridges left by an OLDER build hold their agent's backend, and a backend has one writer: a new
    // bridge asking for the same session gets `Internal error`, which reads as a bug in the new
    // version. Measured after an upgrade: `-s <session>` failed exactly that way while a 19-hour-old
    // bridge from 0.3.0 was still serving the same agent.
    //
    // Stopped rather than reported, because a version difference cannot be reconciled: the old
    // bridge does not know this codebase's fixes and will not learn them by waiting.
    await stopBridgesFromOtherVersions(this.options.version, this.options.onLog);
    mkdirSync(supervisorDir(), { recursive: true });
    this.#server = http.createServer((request, response) => {
      void this.#handle(request, response).catch((error: unknown) => {
        this.log(`[supervisor] request failed: ${String(error)}`);
        if (!response.headersSent) response.writeHead(500, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: String(error) }));
      });
    });
    await new Promise<void>((done) => this.#server!.listen(this.options.port, this.options.host, done));
    const address = this.#server.address();
    const port = typeof address === 'object' && address ? address.port : this.options.port;

    registerSupervisor({
      host: this.options.host,
      port,
      startedAt: Date.now(),
      version: this.options.version,
      ...(this.options.webPassword ? { webPassword: this.options.webPassword } : {}),
    });
    this.log(`[supervisor] listening on http://${this.options.host}:${port}`);
    return { host: this.options.host, port };
  }

  async #handle(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', 'http://placeholder');
    const answer = (data: unknown, status = 200): void => {
      if (response.headersSent) return;
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(data));
    };
    const body = async (): Promise<Record<string, unknown>> => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      try {
        return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>;
      } catch {
        return {};
      }
    };

    if (url.pathname === '/health') {
      answer({ ok: true, pid: process.pid, agents: [...this.#agents.keys()] });
      return;
    }
    if (url.pathname === '/agents' && request.method === 'GET') {
      answer([...this.#agents.values()].map((managed) => managed.endpoint));
      return;
    }
    if (url.pathname === '/agents' && request.method === 'POST') {
      const input = await body();
      const command = typeof input['command'] === 'string' ? input['command'] : '';
      if (!command) {
        answer({ error: 'command is required' }, 400);
        return;
      }
      const args = Array.isArray(input['args']) ? (input['args'] as string[]) : [];
      const directory = typeof input['directory'] === 'string' ? input['directory'] : process.cwd();
      const name = typeof input['name'] === 'string' ? input['name'] : undefined;
      const resume =
        typeof input['resume'] === 'object' && input['resume'] !== null
          ? (input['resume'] as { agentSessionId?: string; visibleSessionId?: string })
          : undefined;
      try {
        answer(
          await this.#ensureAgent({
            command,
            args,
            directory,
            ...(name ? { name } : {}),
            ...(resume ? { resume } : {}),
          }),
        );
      } catch (error) {
        answer({ error: String(error) }, 500);
      }
      return;
    }
    if (url.pathname === '/web-helper' && request.method === 'POST') {
      try {
        answer(await this.#ensureHelper());
      } catch (error) {
        answer({ error: String(error) }, 500);
      }
      return;
    }
    answer({ error: `not found: ${request.method} ${url.pathname}` }, 404);
  }

  /**
   * Make sure the daemon for one agent is running, then answer where it is.
   *
   * ★ One daemon per agent name, not per directory. Two workspaces for one agent share a daemon
   * because the daemon is keyed on the agent — the directories are what the sessions are for, and
   * the bridge already keeps them apart per session.
   */
  async #ensureAgent(request: {
    command: string;
    args: string[];
    directory: string;
    name?: string;
    resume?: { agentSessionId?: string; visibleSessionId?: string };
  }): Promise<AgentEndpoint> {
    const identity = agentIdentity(request.command, request.args, {
      ...(request.name ? { name: request.name } : {}),
    });
    const existing = this.#agents.get(identity.name);
    if (existing && isAlive(existing.endpoint.pid)) {
      return existing.endpoint;
    }

    const endpointFile = agentEndpointFile(identity);
    // ★ **Reuse the port this agent had before.** A client that is already connected does not know
    // how to find a new one: the TUI's event stream retries its OLD url (`reconnectDelay` in
    // `client/src/solid/connection.ts`) and only the optional `service.reconnect` callback — which
    // the CLI injects for ITS managed service, not for us — could change it. A desktop or a browser
    // is worse off still.
    //
    // So a supervisor restart must bring the daemon back on the same port. `previousPort` is read
    // from the record the last run left behind; `freePort()` is the fallback when it is taken.
    const port = (await reusablePort(endpointFile)) ?? (await freePort());
    mkdirSync(dirname(endpointFile), { recursive: true });
    const endpoint: AgentEndpoint = {
      agent: identity.name,
      command: identity.command,
      args: identity.args,
      host: this.options.host,
      port,
      directory: request.directory,
      pid: 0,
      version: this.options.version,
      startedAt: Date.now(),
    };

    const child = spawn(
      process.execPath,
      [
        process.argv[1] ?? '',
        'daemon',
        '--bridge-port', String(port),
        // The daemon inherits the supervisor's password so a page and the desktop agree on one
        // door, and so the helper it starts speaks the same one.
        ...(this.options.webPassword ? ['--web-password', this.options.webPassword] : []),
        ...(this.options.opencodeBinary ? ['--opencode-bin', this.options.opencodeBinary] : []),
        '--agent-name', identity.name,
        '--supervisor-port', String(this.options.port),
        // ★ NOT `--session`: that flag means "the user-visible `ses_…` id" and is refused alongside
        // `-- <agent>`, which this argv always carries — the daemon exited on that error and the
        // supervisor timed out waiting for a port (measured: "never started answering").
        //
        // The daemon gets the AGENT's own id through a flag of its own instead. It is internal,
        // never typed by a user, and carries exactly what `BridgeServer.resumeSession` wants.
        ...(request.resume?.agentSessionId
          ? ['--resume-agent-session', request.resume.agentSessionId]
          : []),
        // The daemon needs to know stdin is a lease rather than a terminal it should leave alone.
        // An env var is the channel because argv is already crowded and this is not user-facing.
        '--stdin-lease',
        request.directory,
        '--', identity.command, ...identity.args,
      ],
      // ★ `cwd` is the workspace, not the supervisor's own directory. Measured: without it the
      //   daemon inherited the supervisor's cwd and `/api/info` reported the wrong workspace while
      //   the endpoint record — written from the request — claimed the right one. Two answers that
      //   disagree are worse than either being wrong.
      {
        cwd: request.directory,
        detached: false,
        // ★ stdin is a PIPE the supervisor holds open, and that is the child's death certificate:
        // when this process dies — cleanly, by SIGKILL, by a closed terminal — the OS closes the
        // write end, the daemon reads EOF, and it shuts itself down. opencode does exactly this
        // (`--stdio`, `waitForStdinClose` in its server-process.ts), and it is the only mechanism
        // found that works without a platform-specific service, administrator rights, or a poll.
        //
        // `detached: false` alone covers only a CLEAN parent exit; measured, a SIGKILLed supervisor
        // left its daemons running, and an orphan holds the workspace lock that makes the next
        // restore fail. The pipe closes on every kind of death, because the OS does it.
        stdio: ['pipe', 'inherit', 'inherit'],
      },
    );
    endpoint.pid = child.pid ?? 0;
    if (!endpoint.pid) throw new Error(`could not start a daemon for ${identity.name}`);

    // ★ Advertise the endpoint so a client that knows only the agent's NAME can find it without
    //   asking the supervisor again — `oc-acp-client ps` shows the name, and "attach to the daemon
    //   for `qwen`" is the natural next thing a person or a script wants to do.
    try {
      writeFileSync(endpointFile, `${JSON.stringify(endpoint, undefined, 2)}\n`);
    } catch (error) {
      this.log(`[supervisor] could not write ${endpointFile}: ${String(error)}`);
    }
    this.#agents.set(identity.name, { identity, child, endpoint });
    child.on('exit', () => {
      this.#agents.delete(identity.name);
      // ★ Keep the file when WE are the ones going away. Its pid check already tells a client the
      // daemon is gone; the port inside is what lets the next supervisor bring it back on the same
      // port, which is what keeps an already-connected client working. A crash or a `stop <pid>`
      // removes it, because then there is no "next run" to inform.
      if (this.#shuttingDown) return;
      try {
        rmSync(endpointFile, { force: true });
      } catch {
        /* gone */
      }
    });

    // Wait for the daemon to answer before handing the URL to a client: a client that gets a port
    // before the server is listening shows a connection error that is not its own fault.
    const ready = await this.#waitForDaemon(endpoint);
    if (!ready) {
      child.kill('SIGTERM');
      throw new Error(`the daemon for ${identity.name} never started answering on port ${port}`);
    }
    return endpoint;
  }

  async #waitForDaemon(endpoint: AgentEndpoint, timeoutMs = 60_000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const response = await fetch(`http://${endpoint.host}:${endpoint.port}/api/health`, {
          signal: AbortSignal.timeout(2000),
        });
        if (response.ok) return true;
      } catch {
        /* not up yet */
      }
      await new Promise((done) => setTimeout(done, 300));
    }
    return false;
  }

  /**
   * Start the web-UI helper, once, for every daemon here.
   *
   * ★ The helper is a real `opencode serve`: it is where the page's static bytes come from. It is
   * shared because it costs ~150 MB (measured) and what it serves has nothing to do with which
   * agent is driving the session — only with which opencode version is installed.
   */
  async #ensureHelper(): Promise<{ host: string; port: number }> {
    if (this.#helper && isAlive(this.#helper.child.pid ?? 0)) {
      return { host: this.options.host, port: this.#helper.port };
    }
    // ★ Resolve it here rather than requiring a flag: the supervisor already lives in the same
    //   install, and `resolveOpenCodeBinary` is the single place that answers "which opencode is
    //   this". A user who starts the supervisor by hand must not get a web UI that cannot find the
    //   binary that is plainly on their PATH (measured: exactly that 500).
    const binary = this.options.opencodeBinary ?? resolveOpenCodeBinary().path;
    if (!binary) throw new Error('no opencode binary is known; the web UI needs one for its files');

    // ★ The page is borrowed, so the version matters twice over: opencode v1 serves a DIFFERENT web
    // UI (it asks `/project`, `/session/status`, `/provider` — no `/api/` prefix) and this bridge
    // implements the v2 surface. Handing a v1 page to a v2 bridge produces a page that loads, paints
    // its chrome, and leaves `<main>` empty while every request it does make succeeds — measured on
    // a Windows VM whose `opencode` was 1.19.6, after hours spent doubting everything else.
    //
    // Failing here is the honest answer: the bridge cannot make a v1 page speak v2.
    const helperVersion = await readHelperVersion(binary);
    if (helperVersion !== undefined && helperVersion.major < 2) {
      throw new Error(
        `the web UI needs opencode v2, but ${binary} is v${helperVersion.major}.${helperVersion.minor}.${helperVersion.patch}. ` +
          `Its page speaks the v1 API (no /api prefix) and this bridge serves v2, so the page would paint its chrome and show nothing. ` +
          `Install opencode v2 and point OPENCODE_BIN at it.`,
      );
    }

    const port = await freePort();
    this.log(`[supervisor] starting the web-UI helper (${binary} serve --port ${port})`);
    const child = spawn(
      binary,
      [
        'serve',
        '--hostname', '127.0.0.1',
        '--port', String(port),
        // ★ The marker `ps` and the cleaner look for. `serve` has no flag of its own for this and
        // rejects unknown ones (measured), so it rides on `--cors`, which takes a free-form origin
        // and shows up in the command line on all three platforms.
        '--cors', `oc-acp-client-helper://${process.pid}`,
      ],
      { detached: false, stdio: 'ignore' },
    );
    this.#helper = { child, port };
    child.on('exit', () => {
      this.#helper = undefined;
    });

    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(2000) });
        if (response.ok) return { host: this.options.host, port };
      } catch {
        /* not up yet */
      }
      await new Promise((done) => setTimeout(done, 300));
    }
    child.kill('SIGTERM');
    throw new Error('the web-UI helper never answered; is the opencode binary usable?');
  }

  /** The helper's port, if one is running — the daemons ask for it when a page is first requested. */
  helperPort(): number | undefined {
    return this.#helper?.port;
  }

  /**
   * Stop everything this supervisor started.
   *
   * ★ SIGTERM, then a bounded wait, then SIGKILL — the same shape as the bridge's own agent
   * handling. A daemon gets the chance to close its agent; if it does not, the agent would linger
   * holding a workspace lock, which is the failure the daemons registry exists to report.
   */
  async shutdown(reason: string): Promise<void> {
    if (this.#shuttingDown) return;
    this.#shuttingDown = true;
    this.log(`[supervisor] ${reason}, stopping ${this.#agents.size} daemon(s)`);
    const children: ChildProcess[] = [...this.#agents.values()].map((managed) => managed.child);
    if (this.#helper) children.push(this.#helper.child);
    for (const child of children) {
      try {
        child.kill('SIGTERM');
      } catch {
        /* gone */
      }
    }
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && children.some((child) => isAlive(child.pid ?? 0))) {
      await new Promise((done) => setTimeout(done, 100));
    }
    for (const child of children) {
      if (isAlive(child.pid ?? 0)) {
        try {
          child.kill('SIGKILL');
        } catch {
          /* gone */
        }
      }
    }
    // ★ The endpoint files are NOT removed here, and that is the whole point of keeping them.
    //
    // They are two things at once: "this agent is at <port>" for a client that wants to attach, and
    // "this agent was at <port>" for the next supervisor. `readAgentEndpoint` already treats a dead
    // pid as absent, so a stale file cannot mislead a client — but deleting it here threw away the
    // one record that lets the next run bring the daemon back on the SAME port, which is what keeps
    // an already-connected TUI, desktop or browser working (they retry their old url; nothing tells
    // them a new one).
    //
    // Measured before this: restart the supervisor, and the agent came back on a different port.
    await new Promise<void>((done) => {
      if (!this.#server) return done();
      this.#server.close(() => done());
    });
    unregisterSupervisor();
  }
}

/**
 * Find the running supervisor or start one, then return its record.
 *
 * ★ The supervisor is spawned detached with its own stdio, so the terminal that triggered it can
 * close without taking it down — that is the whole reason it exists. Its readiness is confirmed by
 * the record file appearing, not by the spawn call returning.
 */
export async function ensureSupervisor(options: {
  version: string;
  webPassword?: string;
  opencodeBinary?: string;
  onLog?: (line: string) => void;
  timeoutMs?: number;
}): Promise<SupervisorRecord> {
  const { findSupervisor } = await import('./supervisor.js');
  const running = findSupervisor();
  if (running) {
    // ★ A package upgrade replaces the code on disk; the supervisor already running is still the
    // old one, and every daemon it starts inherits that. Silently keeping it means a user upgrades,
    // sees no change, and cannot tell why — so a version mismatch restarts the tree.
    //
    // The shutdown is the ordinary one (SIGTERM, children get it, the endpoint files are removed),
    // and it is awaited: two supervisors fighting over the same agents is a worse failure than a
    // slow restart.
    if (running.record.version !== options.version) {
      options.onLog?.(`[supervisor] ${running.record.version} -> ${options.version}; restarting`);
      await stopSupervisor(running.record, 'version changed');
    } else {
      return running.record;
    }
  }

  const port = await freePort();
  const child = spawn(
    process.execPath,
    [
      process.argv[1] ?? '',
      'supervisor',
      '--supervisor-port', String(port),
      ...(options.webPassword ? ['--web-password', options.webPassword] : []),
      ...(options.opencodeBinary ? ['--opencode-bin', options.opencodeBinary] : []),
    ],
    { detached: true, stdio: 'ignore' },
  );
  child.unref();

  const deadline = Date.now() + (options.timeoutMs ?? 30_000);
  while (Date.now() < deadline) {
    const maybe = findSupervisor();
    if (maybe) return maybe.record;
    await new Promise((done) => setTimeout(done, 200));
  }
  throw new Error('the supervisor did not come up; run `oc-acp-client supervisor` to see why');
}

/**
 * Stop a running supervisor and wait for it to be gone.
 *
 * ★ SIGTERM and wait, because the supervisor's own shutdown is what disposes the daemons' agents
 * and removes their endpoint files. Killing it outright would leave both behind, which is the
 * orphan-holds-the-workspace-lock failure this project has already paid for three times.
 *
 * ★ On Windows a detached child does not receive SIGTERM; `taskkill /T` is the way to take a tree
 * down there, and it is the only branch of this function that needs a platform check.
 */
export async function stopSupervisor(
  record: SupervisorRecord,
  reason: string,
  timeoutMs = 10_000,
): Promise<void> {
  const { isAlive } = await import('./daemons.js');
  if (!isAlive(record.pid)) return;
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/PID', String(record.pid), '/T', '/F'], { stdio: 'ignore' });
    } catch {
      /* already gone, or no permission — the wait below reports it */
    }
  } else {
    try {
      process.kill(record.pid, 'SIGTERM');
    } catch {
      /* already gone */
    }
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(record.pid)) return;
    await new Promise((done) => setTimeout(done, 150));
  }
  throw new Error(`the supervisor (pid ${record.pid}) did not stop for "${reason}"`);
}

/**
 * Stop bridges recorded by a DIFFERENT version of this package.
 *
 * ★ Their records are the only evidence: a bridge from 0.3.0 registered itself, and a plain
 * `--bridge-port` run is indistinguishable from a supervisor's daemon in the process table. The
 * registry already carries the version for exactly this question — it was written down as "for
 * spotting entries from an older install" and nothing had used it yet.
 *
 * The stop is the ordinary one (SIGTERM, then wait, then SIGKILL), so the bridge disposes its agent
 * on the way out. A bridge that will not stop is reported and left alone: killing it would orphan
 * an agent, which is the failure the whole registry exists to detect.
 */
export async function stopBridgesFromOtherVersions(
  version: string,
  onLog?: (line: string) => void,
): Promise<void> {
  const { listDaemons, isAlive } = await import('./daemons.js');
  // ★ Only bridges a SUPERVISOR started. `serve` and `--standalone` register in the same table —
  // `ps` should show them — but their lifetime belongs to whoever started them. opencode draws the
  // same line: its `ensure` looks at one record in `service.json`, so a standalone server (a private
  // child of one TUI) is invisible to it and is never replaced by an upgrade.
  //
  // A record written before `supervised` existed reads as `undefined`, which is not `true`, so it is
  // left alone — stopping somebody else's bridge is the mistake that cannot be undone.
  const stale = listDaemons().filter(
    (entry) =>
      entry.alive &&
      entry.record.supervised === true &&
      typeof entry.record.version === 'string' &&
      entry.record.version !== version,
  );
  if (stale.length === 0) return;
  onLog?.(
    `[upgrade] ${stale.length} bridge(s) from another version are still running; stopping them so this one can serve the same agents`,
  );
  for (const entry of stale) {
    const { pid, version: recorded, agent } = entry.record;
    onLog?.(`[upgrade]   ${pid}  ${agent}  (${recorded})`);
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      continue;
    }
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline && isAlive(pid)) {
      await new Promise((done) => setTimeout(done, 150));
    }
    if (isAlive(pid)) {
      onLog?.(`[upgrade]   ${pid} did not stop; leaving it alone rather than orphaning its agent`);
    }
  }
}

/**
 * Read `opencode --version`, or `undefined` when it cannot be read.
 *
 * ★ Undefined rather than a failure: a binary that will not answer `--version` is a problem the
 * helper will report for itself in a moment, and refusing here would turn an unrelated quirk into a
 * "web UI unavailable". The guard exists for the case that is silent — a v1 page that loads fine.
 */
async function readHelperVersion(
  binary: string,
): Promise<{ major: number; minor: number; patch: number } | undefined> {
  const { execFileSync } = await import('node:child_process');
  try {
    const run =
      process.platform === 'win32'
        ? execFileSync('cmd.exe', ['/d', '/s', '/c', `""${binary}" --version"`], { encoding: 'utf8' })
        : execFileSync(binary, ['--version'], { encoding: 'utf8' });
    const match = /v?(\d+)\.(\d+)\.(\d+)/.exec(run);
    if (!match) return undefined;
    return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
  } catch {
    return undefined;
  }
}

/** A bound on how long a client waits for the supervisor to hand back an agent endpoint. */
export const AGENT_REQUEST_TIMEOUT_MS = 120_000;

export { requestAgent };
