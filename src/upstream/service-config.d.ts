// Types for the esbuild bundle at `dist/upstream/service-config.js` (built from the pinned upstream
// source by `scripts/build-upstream.mjs`). Keep this in step with `src/upstream/entry.ts`.
import type { Effect, Layer, Option } from 'effect';
import type { Interface as GlobalInterface } from './global-shim.js';

export interface UpstreamGlobal {
  Service: unknown;
  layerWith(input?: Partial<GlobalInterface>): Layer.Layer<unknown>;
}

export interface ServiceConfigNamespace {
  get(key?: string, name?: string): Effect.Effect<string>;
  set(key: string, value: string, nestedValue?: string): Effect.Effect<void>;
  unset(key: string, name?: string): Effect.Effect<void>;
  options(input?: { checkVersion?: boolean }): Effect.Effect<{
    file: string;
    version?: string;
    env?: Record<string, string>;
    command: string[];
  }>;
  registrationFile(): Effect.Effect<string>;
}

export declare const Global: UpstreamGlobal;
export declare const Commands: { commands: { service: { commands: Record<string, unknown> } } };
export declare const ServiceConfig: ServiceConfigNamespace;
export declare const start: (input?: unknown) => Effect.Effect<void>;
export declare const restart: (input?: unknown) => Effect.Effect<void>;
export declare const status: (input?: unknown) => Effect.Effect<void>;
export declare const stop: (input?: unknown) => Effect.Effect<void>;
export declare const get: (input: {
  key: Option.Option<string>;
  name: Option.Option<string>;
}) => Effect.Effect<void>;
export declare const set: (input: {
  key: string;
  value: string;
  nestedValue: Option.Option<string>;
}) => Effect.Effect<void>;
export declare const unset: (input: {
  key: string;
  name: Option.Option<string>;
}) => Effect.Effect<void>;
