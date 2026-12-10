// ★ The bridge between this CLI and the upstream `service` command implementation that is compiled
// from the pinned source at build time (see `scripts/fetch-upstream.mjs` / `build-upstream.mjs`).
//
// We deliberately call upstream's own handlers and configuration module rather than reimplementing
// them: `get`/`set`/`unset` are the exact code paths opencode runs (same validation, same output,
// same stop-before-write rule), and `start`/`restart`/`status`/`stop` will follow. Our multi-agent
// product only keeps what upstream has no concept of (per-agent bridges, `ports`, per-agent remote
// routes); those stay in our code.
import { Effect, Layer, Option } from 'effect';
import { NodeServices } from '@effect/platform-node';
import type { ServiceConfigInvocation } from './index.js';
import { readServiceConfig, serviceConfigDir } from './service-config.js';

const optionOf = <T>(value: T | undefined): Option.Option<T> =>
  value === undefined ? Option.none<T>() : Option.some(value);

type Upstream = typeof import('./upstream/service-config.js');
let loaded: Promise<Upstream> | undefined;
/** Load the build-time bundle lazily: the CLI must start even if no `service` command is used. */
export function upstream(): Promise<Upstream> {
  loaded ??= import('./upstream/service-config.js') as Promise<Upstream>;
  return loaded;
}

/** The Effect layers the upstream module needs: our Global paths (Effect service) + Node services. */
async function layers(): Promise<Layer.Layer<unknown>> {
  const { Global } = await upstream();
  return Layer.merge(
    Global.layerWith({ state: serviceConfigDir(), config: `${serviceConfigDir()}/config` }),
    NodeServices.layer,
  );
}

export async function runUpstream<A>(effect: Effect.Effect<A>): Promise<A> {
  return Effect.runPromise(effect.pipe(Effect.provide(await layers())) as Effect.Effect<A>);
}

/**
 * Run upstream's `service get|set|unset` for one of the keys IT owns. `remote` and `ports` are our
 * extensions and never reach this function: upstream's `remote` is a single tunnel route, ours is a
 * route per agent, and `ports` does not exist upstream.
 */
export async function runUpstreamServiceConfig(invocation: ServiceConfigInvocation): Promise<void> {
  const module = await upstream();
  if (invocation.action === 'get') {
    await runUpstream(
      module.get({
        key: optionOf(invocation.key),
        name: optionOf(invocation.name),
      }),
    );
    return;
  }
  if (invocation.action === 'set') {
    // `set env KEY VALUE` arrives here as key='env', name=KEY, envValue=VALUE (our parser's shape);
    // upstream's input is (key, value=KEY, nestedValue=VALUE).
    const input =
      invocation.key === 'env'
        ? {
            key: 'env',
            value: invocation.name ?? '',
            nestedValue: optionOf(invocation.envValue),
          }
        : { key: invocation.key ?? '', value: invocation.value ?? '', nestedValue: Option.none() };
    await runUpstream(module.set(input));
    return;
  }
  await runUpstream(
    module.unset({ key: invocation.key ?? '', name: optionOf(invocation.name) }),
  );
}

/** Read the configuration through upstream's module (the same decode/validation it applies). */
export async function readUpstreamConfig(): Promise<Record<string, unknown>> {
  const module = await upstream();
  const text = await runUpstream(module.ServiceConfig.get(undefined, undefined));
  return JSON.parse(text) as Record<string, unknown>;
}

/** True when `service set disabled true` has been honoured: the launcher must not auto-start. */
export function serviceDisabled(): boolean {
  return readServiceConfig().disabled === true;
}
