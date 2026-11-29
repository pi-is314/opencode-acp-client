import * as http from 'node:http';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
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

/**
 * Exit when the process that owns us is gone.
 *
 * ★ `detached: false` only means "a clean exit of the parent takes the child with it". Measured:
 * a SIGKILLed supervisor leaves its daemons running as orphans — the exact failure that makes the
 * next `session/load` fail with "Internal error" while every log looks healthy, and the one thing
 * the daemons registry exists to report after the fact rather than prevent.
 *
 * Node has no prctl here, so the child polls: `kill(ppid, 0)` throws once the parent is gone, and
 * the child shuts itself down through its own path (which disposes the agent). A dead parent that
 * is reaped by init reports ppid 1, which is not a supervisor either.
 */
export function watchParent(options: { onParentGone: () => void; intervalMs?: number }): () => void {
  const parent = process.ppid;
  if (!parent || parent === 1) return () => {};
  const timer = setInterval(() => {
    let alive = true;
    try {
      process.kill(parent, 0);
    } catch {
      alive = false;
    }
    // `ppid` changes to 1 (or to a reaper) when the real parent dies; a live-but-different pid is
    // still "our parent is gone" for this purpose.
    if (!alive || (process.ppid !== parent && process.ppid !== 0)) {
      clearInterval(timer);
      options.onParentGone();
    }
  // 500ms: an orphan holds a workspace lock, and every extra second is a second in which the
  // next restore fails for a reason that looks unrelated. The probe is two syscalls.
  }, options.intervalMs ?? 500);
  timer.unref?.();
  return () => clearInterval(timer);
}

/**
 * Exit when the supervisor's stdin pipe closes.
 *
 * ★ This is the primary lifetime mechanism, and it is deliberately the *pipe* rather than a poll:
 * `watchParent` costs a syscall every 500 ms and reports a death up to half a second late, while a
 * closed pipe is an event the OS delivers immediately — and it fires for every kind of death,
 * including the ones that leave no chance to run cleanup.
 *
 * opencode does the same thing for its own background server (`--stdio` +
 * `waitForStdinClose`, `packages/cli/src/server-process.ts`), which is why this shape was chosen
 * over a Windows service: it needs no administrator rights and no platform-specific registration.
 *
 * ★ `resume()` is required. A paused stdin never emits `end`, and the absence of that line is
 * exactly the kind of bug that only shows up after a crash.
 */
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
      try {
        answer(await this.#ensureAgent({ command, args, directory, ...(name ? { name } : {}) }));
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
  }): Promise<AgentEndpoint> {
    const identity = agentIdentity(request.command, request.args, {
      ...(request.name ? { name: request.name } : {}),
    });
    const existing = this.#agents.get(identity.name);
    if (existing && isAlive(existing.endpoint.pid)) {
      return existing.endpoint;
    }

    const port = await freePort();
    const endpointFile = agentEndpointFile(identity);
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
    for (const managed of this.#agents.values()) {
      try {
        rmSync(agentEndpointFile(managed.identity), { force: true });
      } catch {
        /* gone */
      }
    }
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

/** A bound on how long a client waits for the supervisor to hand back an agent endpoint. */
export const AGENT_REQUEST_TIMEOUT_MS = 120_000;

export { requestAgent };
