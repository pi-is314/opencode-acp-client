// ★ Build-time shim for `@opencode/util/global`, aliased in by `scripts/build-upstream.mjs`.
//
// The upstream service surface reads its directories from this service; left alone it would use
// opencode's own XDG roots (`~/.local/state/opencode`, `~/.config/opencode`) and write OUR service
// registration into the real opencode's config — the two products would then believe they own the
// same service. This shim keeps the same Effect service shape but points it at this product's
// state root, with the config file in a `config/` subdirectory (upstream's config and registration
// are both named `service.json`, so they cannot share one directory).
import { Context, Effect, Layer } from 'effect';
import { existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface Interface {
  home: string;
  data: string;
  cache: string;
  config: string;
  state: string;
  tmp: string;
  bin: string;
  log: string;
  repos: string;
}

export class Service extends Context.Service<Service, Interface>()('@opencode/Global') {}

function base(): Interface {
  const state =
    process.env['OPENCODE_ACP_CLIENT_STATE']?.trim() || join(homedir(), '.opencode-acp-client');
  return {
    home: homedir(),
    data: state,
    cache: join(state, 'cache'),
    config: join(state, 'config'),
    state,
    tmp: state,
    bin: join(state, 'bin'),
    log: join(state, 'log'),
    repos: join(state, 'repos'),
  };
}

export const Path = base();

export function make(input: Partial<Interface> = {}): Interface {
  return { ...base(), ...input };
}

export const layerWith = (input: Partial<Interface> = {}) =>
  Layer.effect(
    Service,
    Effect.sync(() => {
      const service = make(input);
      for (const dir of [service.state, service.config, service.log]) {
        if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      }
      return service;
    }),
  );

export const Global = { Service, Path, make, layerWith };
