import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { isAlive } from './daemons.js';
import { agentIdentity, agentSlug, type AgentIdentity } from './agent-identity.js';

/**
 * The parent of every bridge this machine runs.
 *
 * A daemon per agent solves "the bridge must outlive the TUI", but it leaves the bookkeeping that
 * made the old single-process model workable: who owns the web-UI helper, what to kill on a
 * `stop --all`, and what happens to an agent when its daemon dies. Without a parent, each of those
 * is a process-table scan with a different answer on each platform.
 *
 * So there is one supervisor. It:
 *
 *   - **owns the children it started** (`daemon` per agent, and the web-UI helper), so a clean stop
 *     is one SIGTERM to it and a SIGKILL cannot orphan anything: the children die with it;
 *   - **is the only thing that writes `<root>/supervisor.json`**, so "is there a supervisor" is one
 *     file read rather than a `ps` parse;
 *   - **holds the credential the web UI shares** (see `web-password.ts`), which is what lets the
 *     browser page and this machine's other clients agree on one door.
 *
 * ★ It is not a router and it never proxies. Each daemon keeps its own port, so a desktop or a
 * browser points at a URL and gets exactly that agent — the same shape a user had with one bridge
 * per agent, which is the point.
 *
 * ★ A daemon started with `--no-supervisor` works alone. The supervisor is the happy path, not a
 * prerequisite: a crash in it must leave a usable product, and the daemons it started simply exit
 * with it rather than being adopted by something else.
 */

export interface ServiceRecord {
  pid: number;
  /** Where the service answers, as seen by this machine. */
  host: string;
  /** The service's own HTTP port. Each agent's bridge has its own, listed in `agents`. */
  port: number;
  startedAt: number;
  version: string;
  /** The password the web UI and the credentialed clients use. Never logged. */
  webPassword?: string;
  /**
   * One URL per agent, keyed by the agent's name.
   *
   * ★ opencode's `service.json` holds a single `url`, because its background server is one process
   * with one port. Ours is one process with one port PER AGENT, so the shape is extended rather
   * than changed: `port` above still names the service, and this maps the names a user types
   * (`qwen`, `dsh`) to the bridge that serves them. Everything that only wants "the server" keeps
   * working off `host`/`port`.
   */
  agents?: Record<string, string>;
}

export interface ServiceEntry {
  record: ServiceRecord;
  alive: boolean;
  file: string;
}

/** The supervisor's state directory; `OPENCODE_ACP_CLIENT_STATE` relocates it for tests. */
export function serviceDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env['OPENCODE_ACP_CLIENT_STATE'];
  return override && override.trim() !== ''
    ? override
    : join(homedir(), '.opencode-acp-client');
}

export function servicePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(serviceDir(env), 'service.json');
}

/**
 * The running supervisor, or `undefined`.
 *
 * ★ A record whose pid is gone is removed rather than reported: the supervisor is a single long
 * lived process and its file is the only trace of it, so a stale file is exactly the "it died
 * without cleaning up" signal. Anything reading this can therefore trust a non-undefined answer.
 */
export function findService(env: NodeJS.ProcessEnv = process.env): ServiceEntry | undefined {
  const file = servicePath(env);
  let record: ServiceRecord;
  try {
    record = JSON.parse(readFileSync(file, 'utf8')) as ServiceRecord;
  } catch {
    return undefined;
  }
  if (!record || !isAlive(record.pid)) {
    try {
      rmSync(file, { force: true });
    } catch {
      /* next reader tries again */
    }
    return undefined;
  }
  return { record, alive: true, file };
}

/** Write the record for THIS process. Called once by the supervisor after it is listening. */
export function registerService(
  record: Omit<ServiceRecord, 'pid'>,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const directory = serviceDir(env);
  mkdirSync(directory, { recursive: true });
  // ★ 0600: this file carries the web password in the clear. It is a token the supervisor itself
  // minted (not the user's `--web-password`), but anyone who can read it can open the page — and
  // `~/.opencode-acp-client` may well be group- or world-readable. Windows ignores the mode, which
  // is why the docs say the protection is a Unix one.
  writeFileSync(servicePath(env), `${JSON.stringify({ ...record, pid: process.pid }, undefined, 2)}\n`, {
    mode: 0o600,
  });
}

/** Remove the record — only if it is ours, so a second supervisor cannot delete the first. */
export function unregisterService(env: NodeJS.ProcessEnv = process.env): void {
  const file = servicePath(env);
  try {
    const record = JSON.parse(readFileSync(file, 'utf8')) as ServiceRecord;
    if (record.pid !== process.pid) return;
  } catch {
    return;
  }
  try {
    rmSync(file, { force: true });
  } catch {
    /* the process is going anyway */
  }
}

/** One agent a supervisor is driving. */
export interface ManagedDaemon {
  identity: AgentIdentity;
  /** The HTTP port the daemon listens on. */
  port: number;
  /** The directory it was started for — a session's workspace. */
  directory: string;
  child?: ChildProcess;
  /** The supervisor's own endpoint file for this agent, once it is listening. */
  endpoint?: string;
  startedAt: number;
}

/**
 * Where a daemon advertises itself so a client can attach without guessing a port.
 *
 * One file per agent, named by the agent's slug, inside the supervisor's directory. A client that
 * wants "the daemon for this agent" reads this instead of parsing `ps` output, which is the one
 * lookup that works the same way on three platforms.
 */
export function agentEndpointFile(
  identity: AgentIdentity,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return join(serviceDir(env), 'agents', `${agentSlug(identity)}.json`);
}

export interface AgentEndpoint {
  agent: string;
  command: string;
  args: string[];
  host: string;
  port: number;
  directory: string;
  pid: number;
  version: string;
  startedAt: number;
}

export function readAgentEndpoint(
  identity: AgentIdentity,
  env: NodeJS.ProcessEnv = process.env,
): AgentEndpoint | undefined {
  const file = agentEndpointFile(identity, env);
  try {
    const endpoint = JSON.parse(readFileSync(file, 'utf8')) as AgentEndpoint;
    if (!endpoint || !isAlive(endpoint.pid)) {
      rmSync(file, { force: true });
      return undefined;
    }
    return endpoint;
  } catch {
    return undefined;
  }
}

/**
 * Ask the supervisor to make sure an agent is running, and answer where it is.
 *
 * The negotiation is a plain HTTP POST to the supervisor's own port: the supervisor owns ports and
 * child lifetimes, so it — not the client — decides whether this is a new daemon or an existing
 * one. Doing that in a shared file instead would mean two clients racing to start the same agent.
 */
export async function requestAgent(
  supervisor: ServiceRecord,
  request: {
    command: string;
    args: string[];
    directory: string;
    name?: string;
    /**
     * ★ The session to attach when this daemon starts.
     *
     * `-s` / `-c` used to reach nothing but `BridgeServer`, which only exists when THIS process is
     * the bridge. Once the bridge moved to a daemon those two flags silently started an empty one —
     * measured: `oc-acp-client -c` answered with the directory title instead of the conversation.
     * The intent therefore has to travel with the request.
     */
    resume?: { agentSessionId?: string; visibleSessionId?: string };
  },
  timeoutMs = 30_000,
): Promise<AgentEndpoint> {
  const url = `http://${supervisor.host}:${supervisor.port}/agents`;
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(request),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    throw new Error(`the supervisor answered ${response.status}: ${(await response.text()).slice(0, 200)}`);
  }
  return (await response.json()) as AgentEndpoint;
}

/**
 * Ask the supervisor to make sure the web-UI helper is running, and answer where it is.
 *
 * ★ Lazy on purpose. The helper is a second `opencode serve` (~150 MB measured) and most runs never
 * open a browser; starting it with every daemon would pay for a feature nobody used. The first
 * request for the page is the signal that somebody does want it.
 *
 * ★ It is shared by every daemon under this supervisor, because what it serves — the page and its
 * assets — has nothing to do with which agent is driving the session, only with the opencode
 * version installed.
 */
export async function requestWebHelper(
  supervisor: ServiceRecord,
  timeoutMs = 120_000,
): Promise<{ host: string; port: number }> {
  const response = await fetch(`http://${supervisor.host}:${supervisor.port}/web-helper`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    throw new Error(
      `the supervisor could not start the web-UI helper (${response.status}): ${(await response.text()).slice(0, 200)}`,
    );
  }
  return (await response.json()) as { host: string; port: number };
}

/** Resolve the identity a launch should use, honouring an explicit `--name`. */
export function identityFor(command: string, args: string[], name?: string): AgentIdentity {
  return agentIdentity(command, args, { name });
}

/**
 * Whether a path exists and is a file — used by the supervisor before spawning a program it was
 * handed over HTTP, so a bad request fails cleanly instead of producing a `spawn ENOENT` in a
 * child that has already been recorded.
 */
export function isExecutableFile(path: string): boolean {
  return existsSync(path);
}
