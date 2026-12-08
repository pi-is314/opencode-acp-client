/**
 * Remote access through a tunnel provider — opencode's `service set remote` / `pair --remote`.
 *
 * ★ The mechanism, and why it is not "just bind a public port": the service dials OUT to the
 * provider and keeps that connection. The provider terminates TLS with a wildcard certificate and
 * forwards to `127.0.0.1:<agent port>`, so nothing has to be reachable from the internet and no
 * certificate has to be issued here. The address is `<route>.<provider hostname>`, and the route is
 * a random label this file derives — the tunnel hostname appears in public certificate logs, the
 * route does not, which is what keeps the address unguessable.
 *
 * ★ The SDK is imported LAZILY, in one place. `serve`, `service status` and every local launch must
 * keep working when the package is absent or the network is down; a missing tunnel is a feature
 * that is off, never a service that will not start.
 */
import { createHash, randomBytes } from 'node:crypto';

/** `https://<route>.<provider hostname>` — the only spelling a browser gets. */
export function remoteUrl(route: string, hostname: string): string {
  return `https://${route}.${hostname}`;
}

/**
 * A route label: 16 lowercase hex characters.
 *
 * Unguessable (64 bits) and DNS-safe (a label cannot carry anything else). Not a secret in the way
 * the password is — but it IS the unguessable half of the address, which is why `service get` hides
 * it the way opencode hides its own.
 */
export function newRoute(): string {
  return randomBytes(8).toString('hex');
}

/**
 * The route for one agent, derived from a stored salt.
 *
 * ★ Deterministic on purpose: a restart must not change the address, or every link handed out
 * yesterday stops working. The salt lives in the configuration (`service-config.json`), so the
 * mapping is stable per installation and still unguessable from the outside.
 */
export function routeFor(salt: string, agent: string): string {
  return createHash('sha256').update(`${salt}\n${agent}`).digest('hex').slice(0, 16);
}

/** The salt that makes `routeFor` stable; 32 bytes, generated once. */
export function newSalt(): string {
  return randomBytes(32).toString('hex');
}

export interface TunnelHandle {
  /** The provider's hostname, e.g. `…opentunnel.xyz`. */
  hostname: string;
  /** Replace the route table (adding a route re-attaches the bridge). */
  setRoutes(routes: Record<string, string>): Promise<void>;
  close(): Promise<void>;
}

interface OpentunnelClient {
  tunnel: {
    get(): Promise<{ hostname: string } | undefined>;
    ensure(options?: { onProgress?(stage: string): void }): Promise<{ hostname: string }>;
    connect(options: { routes: Record<string, string> }): Promise<{
      tunnel: { hostname: string };
      setRoutes(routes: Record<string, string>): Promise<void>;
      close(): Promise<void>;
    }>;
  };
  dispose(): Promise<void>;
}

let cached: OpentunnelClient | undefined;

/**
 * Load the SDK, or say why it is unavailable.
 *
 * The message names the package and the two decisions it brings (a tunnel provider, and the
 * `effect` peer), because a user who removed it deserves to know what they are giving up rather
 * than reading `Cannot find package`.
 */
async function loadClient(): Promise<OpentunnelClient> {
  if (cached) return cached;
  try {
    const module = (await import('@opentunnel/client')) as unknown as {
      create(): OpentunnelClient;
    };
    cached = module.create();
    return cached;
  } catch (error) {
    throw new Error(
      `remote access needs the tunnel provider SDK (@opentunnel/client): ${String(error)}\n` +
        '  Reinstall this package, or reach the bridge another way (see `oc-acp-client --help`).',
    );
  }
}

/** Close the cached client. Called on service shutdown so the tunnel does not outlive us. */
export async function closeRemote(): Promise<void> {
  const client = cached;
  cached = undefined;
  await client?.dispose().catch(() => {});
}

/**
 * Make sure this installation HAS a tunnel (creating one can take a minute: the provider issues a
 * certificate on first use). Returns the provider hostname.
 *
 * ★ Called only from `service set remote true`, in the foreground, exactly as opencode does — the
 * wait is visible and interruptible there, while a background retry loop would leave the user
 * guessing whether it worked.
 */
export async function ensureTunnel(onProgress?: (stage: string) => void): Promise<string> {
  const client = await loadClient();
  const identity = await client.tunnel.ensure(onProgress ? { onProgress } : {});
  return identity.hostname;
}

/** The provider hostname this installation already has, if any (no network). */
export async function tunnelHostname(): Promise<string | undefined> {
  const client = await loadClient();
  const existing = await client.tunnel.get();
  return existing?.hostname;
}

/**
 * Attach the tunnel and forward its routes to local targets.
 *
 * `routes` maps a route label to `host:port` — the agent bridges this service hosts. Adding a route
 * later (a second agent) re-attaches through `setRoutes`, which the SDK documents as cheap.
 */
export async function openTunnel(
  routes: Record<string, string>,
  hooks: { onUrl?(url: string): void; onLog?(line: string): void } = {},
): Promise<TunnelHandle> {
  const client = await loadClient();
  const connection = await client.tunnel.connect({ routes });
  const hostname = connection.tunnel.hostname;
  hooks.onUrl?.(`https://${Object.keys(routes)[0] ?? ''}.${hostname}`);
  hooks.onLog?.(`[remote] tunnel up: ${hostname} -> ${Object.keys(routes).join(', ')}`);
  return {
    hostname,
    async setRoutes(next) {
      await connection.setRoutes(next);
      hooks.onLog?.(`[remote] routes: ${Object.keys(next).join(', ')}`);
    },
    async close() {
      await connection.close().catch(() => {});
      hooks.onUrl?.('');
    },
  };
}
