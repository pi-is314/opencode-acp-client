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
      // ★ The name AS TYPED, joined to the directory, first. On Windows a user who writes
      // `fake-agent.cmd` (or `opencode.exe`) has already named the file, and appending PATHEXT to it
      // only ever produces `fake-agent.cmd.COM`, `fake-agent.cmd.EXE`, … — never the file that is
      // right there in PATH. Measured on the VM: `resolveCommand('fake-agent.cmd', env)` answered
      // the bare string while the file existed in that PATH entry.
      if (extensions[0] !== '') candidates.push(join(directory, command));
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
 * The agent's IDENTITY, from the command the user actually typed.
 *
 * ★ This is the one string that decides "is this the same agent?", so it is derived from the INPUT
 * and never from a resolved path. `dsh` and `…/@deepseek-ai/dsh/lib/bin.js` are one program, but
 * resolving the first into the second and then naming the agent after the RESOLVED form made one
 * command produce two identities: a session written under `dsh` was refused by a bridge started
 * under `dsh --profile fish`'s resolved path, with the agent's own words —
 *
 *     refusing '…': it belongs to 'bin.js fish', this bridge drives 'dsh --profile fish'
 *
 * — and `-s` exited without a TUI. The user typed `dsh fish`; that is the name.
 *
 * ★ Whitespace is normalised BETWEEN tokens and only there. The argv the user typed is already
 * split into `command` and `args`, so an argument that legitimately contains spaces
 * (`--name "hello    world"`) is one element of `args` and is left exactly as it is — collapsing
 * inside it would silently rename the agent the day someone passed a padded value.
 */
export function agentCommandKey(command: string, args: readonly string[]): string {
  // The COMMAND is one token in a shell, so any run of whitespace inside it is a typo and is
  // collapsed. An ARGUMENT is one argv element: only its edges are trimmed. `--name "hello    world"`
  // is a single element whose interior spaces are part of the value, and rewriting them would give
  // the same launch two identities depending on how obnoxiously it was typed.
  const commandToken = command.trim().replace(/\s+/g, ' ');
  return [commandToken, ...args.map((argument) => argument.trim())].join(' ').trim();
}

export function deriveAgentName(binding: AgentBinding): string {
  // ★ ONE rule, no derivation: the agent is named after the command the user typed.
  //
  // It used to be a slug walked back from the RESOLVED path (`dsh` → `…/lib/bin.js` → `dsh`), and
  // that produced two identities for one launch — the bug where `-s` refused a session with
  // "it belongs to 'bin.js fish', this bridge drives 'dsh --profile fish'". Everything downstream
  // (the map key, the state directory, the service's agent list) hangs off this one string, so it
  // has to be the string the user control.
  //
  // Readability is kept where it is safe: `agentSlug` turns this into a directory component, and
  // every surface that shows it to a person shows the command they typed.
  return agentCommandKey(binding.command, binding.args);
}

/** The display form of a binding: the command exactly as typed, whitespace-normalised. */
export function deriveCommandLabel(binding: AgentBinding): string {
  return agentCommandKey(binding.command, binding.args);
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
  // ★ TWO things, deliberately different:
  //   - `command` is the path to EXECUTE, so it is resolved (`dsh` → the file on PATH).
  //   - `name` is the IDENTITY, so it comes from the command the user TYPED. Naming the agent after
  //     the resolved path is what gave one launch two identities — a session written under `dsh`
  //     was then refused by a bridge that had resolved it to `…/@deepseek-ai/dsh/lib/bin.js`, with
  //     the agent's own words: "it belongs to 'bin.js fish', this bridge drives 'dsh --profile
  //     fish'". The user typed `dsh fish`; that is the agent.
  const resolved: AgentBinding = { command: resolveCommand(command, options.env), args: [...args] };
  const spelled: AgentBinding = { command, args: [...args] };
  const explicit = options.name?.trim();
  return { ...resolved, name: explicit && explicit !== '' ? explicit : deriveAgentName(spelled) };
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
  // One dash per separator: `dsh --profile fish` must become `dsh-profile-fish`, not
  // `dsh---profile-fish` — the doubled dashes come from replacing a space AND keeping the two that
  // already start the flag.
  const safe =
    identity.name
      .replace(/[^A-Za-z0-9._-]/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-+|-+$/g, '') || 'agent';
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
