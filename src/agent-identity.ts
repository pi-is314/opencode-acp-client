import { accessSync, constants, realpathSync } from 'node:fs';
import { delimiter, isAbsolute, join, resolve } from 'node:path';

/**
 * What makes two launches "the same agent".
 *
 * A bridge is per agent, and after this change so is a daemon: the identity decides whether
 * `oc-acp-client -- qwen --acp` attaches to the daemon that is already running or starts a second
 * one. Getting it wrong in the cheap direction costs one extra process; getting it wrong in the
 * other direction — two different agents sharing a daemon — is impossible, because the identity is
 * only ever compared for equality.
 *
 * ★ The binding is `{command, args}` as the user typed it, and that alone is too literal:
 * `/opt/homebrew/bin/qwen --acp` and `qwen --acp` are one agent and would be two daemons (measured
 * with the session map, which has the same literal comparison). So the command is resolved before
 * anything else looks at it:
 *
 *   1. a bare name is looked up on PATH, in the same order a shell would;
 *   2. whatever is found (or given, if it was already a path) is `realpath`-ed, so a symlink and
 *      its target are one agent;
 *   3. args are left EXACTLY as typed. They are arguments to one program, order matters, and
 *      rewriting them would be guessing — a flag that gains an `=` form is still the same flag, but
 *      a path inside an arg is not ours to resolve.
 *
 * ★ When the result is ambiguous the user can settle it: `--name`. A named binding is compared by
 * the name alone, so a wrapper script and the program it wraps can be declared to be one agent —
 * something no amount of string normalisation can work out on its own.
 */

export interface AgentBinding {
  /** The resolved program (absolute path when it could be found). */
  command: string;
  args: string[];
}

export interface AgentIdentity extends AgentBinding {
  /**
   * The stable, human-facing name for this agent. `--name` when given, otherwise derived from the
   * binding. It is what `ps` prints, what the state directory is keyed by, and what a second
   * launch compares.
   */
  name: string;
}

/**
 * Resolve one program name the way a shell does: an absolute or relative path is taken as given, a
 * bare name is searched on PATH. Returns the input unchanged when nothing is found — a missing
 * program is a legitimate state (`oc-acp-client -- nonexistent` must still produce a binding to
 * report), and inventing a path would make the same mistake look different each time.
 */
export function resolveCommand(command: string, env: NodeJS.ProcessEnv = process.env): string {
  const candidates: string[] = [];
  if (isAbsolute(command) || command.includes('/') || command.includes('\\')) {
    candidates.push(command);
  } else {
    const path = env['PATH'] ?? '';
    const extensions =
      process.platform === 'win32'
        ? (env['PATHEXT'] ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
        : [''];
    for (const directory of path.split(delimiter).filter(Boolean)) {
      for (const extension of extensions) {
        candidates.push(join(directory, command + extension));
      }
    }
  }
  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK);
      // `realpath` so a symlink and its target are the same agent; a resolver that throws here is
      // a broken link, which is not a candidate at all.
      return realpathSync(candidate);
    } catch {
      /* try the next one */
    }
  }
  return command;
}

/**
 * A name that is safe as a directory component and readable in `ps`.
 *
 * The program's basename loses its extension (`.exe`/`.cmd` on Windows say nothing about which
 * agent this is), and the args are folded in so `qwen --acp` and `qwen --other` stay apart. The
 * result is deliberately short: it goes in a path under the user's home and in a terminal column.
 */
export function deriveAgentName(binding: AgentBinding): string {
  const base = binding.command.split(/[\\/]/).pop() ?? binding.command;
  const program = base.replace(/\.(exe|cmd|bat|js|mjs|cjs)$/i, '') || 'agent';
  // ★ Args are folded in so `qwen --acp` and `qwen --other` stay apart, but they are FILTERED
  //   first: a path-shaped arg (`node /Users/.../agent.mjs`) is not an identity, it is a location,
  //   and letting it through produced a 48-character name made of a home directory (measured).
  //   Flags and plain words are what actually distinguish one agent from another; the order is
  //   kept, and the whole thing is capped.
  const meaningful = binding.args
    .filter((arg) => !arg.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(arg) && !arg.includes('/'))
    .map((arg) => arg.replace(/^--?/, ''))
    .filter((arg) => arg.length > 0);
  const slug = meaningful
    .join('-')
    .replace(/[\\/:*?"<>|]/g, '-')
    .replace(/\s+/g, '-')
    .slice(0, 40);
  return slug ? `${program}-${slug}` : program;
}

/**
 * The identity of a launch: the resolved binding plus the name everything else keys on.
 *
 * `name` is compared, not the binding, when a name was given explicitly — that is the whole point
 * of the flag: a wrapper script and its target are one agent if the user says so.
 */
export function agentIdentity(
  command: string,
  args: string[],
  options: { name?: string; env?: NodeJS.ProcessEnv } = {},
): AgentIdentity {
  const resolved: AgentBinding = { command: resolveCommand(command, options.env), args: [...args] };
  const explicit = options.name?.trim();
  return { ...resolved, name: explicit && explicit !== '' ? explicit : deriveAgentName(resolved) };
}

/** Whether two identities are the same agent. */
export function sameAgent(a: AgentIdentity, b: AgentIdentity): boolean {
  if (a.name !== b.name) return false;
  // An explicit name is the user's declaration that these are one agent, and it is all they asked
  // to be compared — otherwise `--name qwen -- ./qwen --acp` and `--name qwen -- npx qwen` could
  // never be reconciled. Names derived from the binding are already unique per binding.
  return true;
}

/**
 * A state-directory key for this agent.
 *
 * Kept distinct from the display name: the name may contain characters a path cannot (a user's
 * `--name "my agent"`), while this must be a single safe component. A hash suffix keeps two names
 * that sanitise to the same string apart instead of silently sharing a directory.
 */
export function agentSlug(identity: AgentIdentity): string {
  const safe = identity.name.replace(/[^A-Za-z0-9._-]/g, '-').replace(/^-+|-+$/g, '') || 'agent';
  return safe.slice(0, 64);
}

/** Where a daemon for this agent should look for its endpoint record. */
export function agentEndpointPath(directory: string, identity: AgentIdentity): string {
  return join(directory, `${agentSlug(identity)}.json`);
}

/** Turn a directory-like input into an absolute one (the CLI's `directory` handling needs this). */
export function absoluteDirectory(input: string, cwd = process.cwd()): string {
  return isAbsolute(input) ? input : resolve(cwd, input);
}
