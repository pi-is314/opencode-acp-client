/**
 * The service's persistent configuration — opencode's `service get` / `service set` surface.
 *
 * ★ Why a file of our own: opencode stores this in its `service.json`, but OUR `service.json` is the
 * REGISTRATION of a running service (`{id, version, url, password, pid, agents}`), and the two shapes
 * would fight. So the configuration is `service-config.json` beside it, with opencode's keys and
 * opencode's meaning. Registered in `docs/UPSTREAM-DELTAS.md`.
 *
 * The keys are opencode's (`packages/cli/src/services/service-config.ts`):
 * `disabled`, `hostname`, `port`, `password`, `cors`, `env`, `remote`.
 *
 * ★ `hostname` and `port` mean something slightly different here, because one service serves SEVERAL
 * agent bridges where opencode's serves one server:
 *
 *   - `hostname` is the bind address for EVERY agent bridge (the opencode HTTP surface a client or a
 *     browser talks to).
 *   - `port` pins the FIRST agent bridge to that exact port. A second agent cannot share it, so it is
 *     refused rather than silently moved — the whole point of pinning is a stable address.
 *   - The service's own control port (the one `service start` prints) stays loopback: it is the
 *     supervisor's, not a client surface.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const SERVICE_CONFIG_KEYS = [
  'disabled',
  'hostname',
  'port',
  'ports',
  'password',
  'cors',
  'env',
  'remote',
] as const;
export type ServiceConfigKey = (typeof SERVICE_CONFIG_KEYS)[number];

export interface ServiceConfigInfo {
  disabled?: boolean;
  hostname?: string;
  port?: number;
  password?: string;
  cors?: string[];
  /** Pinned ports by agent identity: `service set ports "dsh fish=12305,dsh --profile acp=12306"`. */
  ports?: Record<string, number>;
  env?: Record<string, string>;
  /**
   * Remote access through a tunnel provider. `true` means "the user asked for it"; the route the
   * provider assigns lives beside it (`{route}`), generated and never typed, exactly as opencode
   * stores it.
   */
  /**
   * Remote access through a tunnel provider.
   *
   * `{salt}` makes the per-agent route stable across restarts (see `src/remote.ts`); a legacy
   * `true` is read as "on" and upgraded the next time it is written.
   */
  remote?: boolean | { salt?: string; route?: string };
}

export function serviceConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env['OPENCODE_ACP_CLIENT_STATE'];
  return override && override.trim() !== '' ? override : join(homedir(), '.opencode-acp-client');
}

// ★ The configuration file is upstream's, at the path its `Global` service resolves:
// `<state>/config/service.json`. Upstream's registration is `<state>/service.json`, so the config
// lives in a subdirectory (both files are named service.json). The previous release stored
// `<state>/service-config.json`; `migrateLegacy` moves it once.
export function serviceConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(serviceConfigDir(env), 'config', 'service.json');
}

/** Our extensions upstream has no concept of: per-agent pinned ports and the remote salt. */
interface Extras {
  ports?: Record<string, number>;
  remote?: boolean | { salt?: string };
}

function extrasPath(env: NodeJS.ProcessEnv): string {
  return join(serviceConfigDir(env), 'service-extras.json');
}

function readJsonObject(file: string): Record<string, unknown> | undefined {
  if (!existsSync(file)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function readExtras(env: NodeJS.ProcessEnv): Extras {
  const parsed = readJsonObject(extrasPath(env)) ?? {};
  const extras: Extras = {};
  if (parsed['ports'] && typeof parsed['ports'] === 'object') {
    extras.ports = parsed['ports'] as Record<string, number>;
  }
  if (parsed['remote'] !== undefined) {
    extras.remote = parsed['remote'] as Extras['remote'];
  }
  return extras;
}

function writeRaw(config: Record<string, unknown>, env: NodeJS.ProcessEnv): void {
  const dir = join(serviceConfigDir(env), 'config');
  mkdirSync(dir, { recursive: true });
  writeFileSync(serviceConfigPath(env), `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
}

function writeExtras(extras: Extras, env: NodeJS.ProcessEnv): void {
  const dir = serviceConfigDir(env);
  const file = extrasPath(env);
  if (Object.keys(extras).length === 0) {
    rmSync(file, { force: true });
    return;
  }
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, `${JSON.stringify(extras, null, 2)}\n`, { mode: 0o600 });
}

/**
 * Move `<state>/service-config.json` to upstream's layout, once.
 *
 * Our extensions (`ports`, a per-agent `remote` salt) are not upstream keys; upstream's schema would
 * reject `remote: {salt}` (it wants `{route}`), so they go to `service-extras.json`, and our own
 * readers merge them back. `remote: {route}` (should one exist) stays in the raw file.
 */
function migrateLegacy(env: NodeJS.ProcessEnv): void {
  const dir = serviceConfigDir(env);
  const legacy = join(dir, 'service-config.json');
  if (!existsSync(legacy) || existsSync(serviceConfigPath(env))) return;
  const old = readJsonObject(legacy);
  if (!old) return;
  const raw: Record<string, unknown> = { ...old };
  const extras: Extras = {};
  if (old['ports'] && typeof old['ports'] === 'object') {
    extras.ports = old['ports'] as Record<string, number>;
    delete raw['ports'];
  }
  const remote = old['remote'];
  if (remote !== undefined) {
    const upstreamShape = typeof remote === 'object' && remote !== null && 'route' in remote;
    if (!upstreamShape) {
      extras.remote = remote as Extras['remote'];
      delete raw['remote'];
    }
  }
  writeRaw(raw, env);
  writeExtras(extras, env);
  renameSync(legacy, `${legacy}.migrated`);
}

/** Read it, tolerating a missing or half-written file (a config is advisory, never load-bearing). */
export function readServiceConfig(env: NodeJS.ProcessEnv = process.env): ServiceConfigInfo {
  migrateLegacy(env);
  const raw = (readJsonObject(serviceConfigPath(env)) ?? {}) as ServiceConfigInfo;
  const extras = readExtras(env);
  return {
    ...raw,
    ...(extras.ports ? { ports: extras.ports } : {}),
    ...(extras.remote !== undefined ? { remote: extras.remote } : {}),
  };
}

/** Write the merged view back, splitting upstream's keys from our extras. */
function writeServiceConfig(config: ServiceConfigInfo, env: NodeJS.ProcessEnv = process.env): void {
  const { ports, remote, ...raw } = config as Record<string, unknown> & {
    ports?: Record<string, number>;
    remote?: ServiceConfigInfo['remote'];
  };
  const extras: Extras = {};
  if (ports) extras.ports = ports;
  if (remote !== undefined) {
    const upstreamShape = typeof remote === 'object' && remote !== null && 'route' in remote;
    if (upstreamShape) (raw as Record<string, unknown>)['remote'] = remote;
    else extras.remote = remote as Extras['remote'];
  }
  writeRaw(raw, env);
  writeExtras(extras, env);
}

const fail = (message: string): never => {
  throw new Error(message);
};

/** Coerce one `service set` word into the type opencode's schema declares for that key. */
function coerce(key: ServiceConfigKey, value: string): unknown {
  switch (key) {
    case 'disabled':
    case 'remote':
      if (!/^(true|false)$/i.test(value)) fail(`\`${key}\` takes true or false, not "${value}"`);
      return value.toLowerCase() === 'true';
    case 'port': {
      const port = Number(value);
      if (!Number.isInteger(port) || port < 1 || port > 65_535) fail(`\`port\` takes 1-65535, not "${value}"`);
      return port;
    }
    case 'ports': {
      const ports: Record<string, number> = {};
      for (const pair of value.split(',')) {
        const at = pair.lastIndexOf('=');
        if (at <= 0) fail(`\`ports\` takes "agent=port" pairs, not "${pair.trim()}"`);
        const name = pair.slice(0, at).trim();
        const port = Number(pair.slice(at + 1).trim());
        if (!name) fail('`ports` needs an agent name before "="');
        if (!Number.isInteger(port) || port < 1 || port > 65_535) fail(`port for "${name}" must be 1-65535`);
        ports[name] = port;
      }
      return ports;
    }
    case 'cors': {
      // opencode stores a list; a comma-separated word is the shell's way of writing one. Each entry
      // must be an origin — http(s), no path, no trailing slash — because a CORS match compares
      // origins, and `https://x/` or `https://x/a` would never match what a browser sends.
      const cors = value
        .split(',')
        .map((entry) => entry.trim())
        .filter(Boolean);
      for (const origin of cors) {
        let url: URL | undefined;
        try {
          url = new URL(origin);
        } catch {
          url = undefined;
        }
        if (
          !url ||
          (url.protocol !== 'http:' && url.protocol !== 'https:') ||
          url.origin !== origin
        ) {
          fail(
            `CORS must be a comma-separated list of HTTP(S) origins without paths or trailing ` +
              `slashes, not "${origin}"`,
          );
        }
      }
      return cors;
    }
    case 'hostname':
    case 'password':
      return value;
    case 'env':
      // `service set env NAME value` — the name is the argument, the value is `--env-value`.
      return value;
    default:
      return value;
  }
}

/**
 * `service set <key> [value]`.
 *
 * `env` is opencode's two-part form: `service set env <NAME> --env-value <VALUE>`, because the key's
 * value is a *name*, not the value itself.
 */
export function setServiceConfig(
  key: string,
  value: string | undefined,
  options: { envValue?: string; env?: NodeJS.ProcessEnv } = {},
): ServiceConfigInfo {
  if (!SERVICE_CONFIG_KEYS.includes(key as ServiceConfigKey)) {
    fail(`unknown service setting "${key}" (known: ${SERVICE_CONFIG_KEYS.join(', ')})`);
  }
  const typed = key as ServiceConfigKey;
  // `disabled` is written like any other upstream key; `attachThroughService` refuses to
  // auto-start when it is set (the user manages the service explicitly).
  const config = readServiceConfig(options.env);
  /** `fail` returns never, but a ternary is what narrows the type for the compiler. */
  const required = (given: string | undefined, what: string): string =>
    given === undefined || given === '' ? fail(what) : given;
  if (typed === 'env') {
    const name = required(value, '`service set env` needs a variable name');
    const envValue = required(options.envValue, '`service set env` needs `--env-value <value>`');
    config.env = { ...(config.env ?? {}), [name]: envValue };
  } else {
    const given = required(value, `\`service set ${key}\` needs a value`);
    (config as Record<string, unknown>)[typed] = coerce(typed, given);
  }
  writeServiceConfig(config, options.env);
  return config;
}

/** Merge a partial update into the configuration and write it (used for `remote`'s salt). */
export function patchServiceConfig(patch: Partial<ServiceConfigInfo>, env: NodeJS.ProcessEnv = process.env): ServiceConfigInfo {
  const config = { ...readServiceConfig(env), ...patch } as ServiceConfigInfo;
  writeServiceConfig(config, env);
  return config;
}

/** `service unset <key>` — the whole key, or one variable when the key is `env`. */
export function unsetServiceConfig(key: string, name?: string, env: NodeJS.ProcessEnv = process.env): ServiceConfigInfo {
  if (!SERVICE_CONFIG_KEYS.includes(key as ServiceConfigKey)) {
    fail(`unknown service setting "${key}" (known: ${SERVICE_CONFIG_KEYS.join(', ')})`);
  }
  const typed = key as ServiceConfigKey;
  const config = readServiceConfig(env);
  if (typed === 'env' && name) {
    if (config.env) {
      delete config.env[name];
      if (Object.keys(config.env).length === 0) delete config.env;
    }
  } else {
    delete (config as Record<string, unknown>)[typed];
  }
  if (Object.keys(config).length === 0) {
    rmSync(serviceConfigPath(env), { force: true });
  } else {
    writeServiceConfig(config, env);
  }
  return config;
}

/**
 * A password, generated on first read — opencode's `service get password` does the same.
 *
 * The password is what `pair` hands out and what the bridge checks; generating it lazily means a
 * user can ask for it before the service has ever run, and the value they copy is the one the next
 * start will use.
 */
export function ensureServicePassword(env: NodeJS.ProcessEnv = process.env): string {
  const config = readServiceConfig(env);
  if (config.password) return config.password;
  const password = randomBytes(16).toString('hex');
  writeServiceConfig({ ...config, password }, env);
  return password;
}

/**
 * What `service get [key] [name]` prints, following opencode v2.4.6's `ServiceConfig.get`:
 *
 *   no key    → pretty JSON of the configuration **without the password**, `remote` shown as `{}`
 *               (the route is the unguessable half of the URL; the password is not printed at all)
 *   disabled  → `false` when unset
 *   remote    → `true` / `false`
 *   hostname  → "" when unset
 *   port      → "" when unset
 *   cors      → pretty JSON
 *   env       → pretty JSON, or the one variable when a name is given
 *
 * `password` is handled by the caller with `ensureServicePassword`, so this stays a pure formatter.
 */
export function formatServiceConfig(config: ServiceConfigInfo, key?: string, name?: string): string {
  if (key !== undefined) {
    if (!SERVICE_CONFIG_KEYS.includes(key as ServiceConfigKey)) {
      fail(`unknown service setting "${key}" (known: ${SERVICE_CONFIG_KEYS.join(', ')})`);
    }
    const value = (config as Record<string, unknown>)[key];
    switch (key) {
      case 'disabled':
        return String(config.disabled ?? false);
      case 'remote':
        return String(value !== undefined);
      case 'hostname':
        return config.hostname ?? '';
      case 'port':
        return config.port === undefined ? '' : String(config.port);
      case 'password':
        return config.password ?? '';
      case 'cors':
        return JSON.stringify(config.cors ?? [], null, 2);
      case 'env': {
        const env = config.env ?? {};
        return name === undefined ? JSON.stringify(env, null, 2) : (env[name] ?? '');
      }
      case 'ports':
        // Our extension: pinned ports per agent. `name=port,…` is the same spelling `set` takes.
        if (value && typeof value === 'object') {
          return Object.entries(value as Record<string, number>)
            .map(([agent, port]) => `${agent}=${port}`)
            .join(',');
        }
        return '';
      default:
        return value === undefined ? '' : String(value);
    }
  }
  // No key: the safe copy, exactly as upstream builds it.
  const { password: _password, ...safe } = config;
  return JSON.stringify(safe.remote === undefined ? safe : { ...safe, remote: {} }, null, 2);
}
