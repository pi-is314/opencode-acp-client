// ★ The single entry esbuild bundles from `.upstream/`: the upstream service configuration and its
// seven handlers, plus our Global shim (the same module instance service-config's alias resolves to,
// so the Effect tag it provides is the one the upstream code asks for). Nothing here is upstream
// source; the source lives in `.upstream/` (fetch + sha256 pin, never committed).
export * as ServiceConfig from '../../.upstream/opencode-2.5.0/packages/cli/src/services/service-config';
export { default as start } from '../../.upstream/opencode-2.5.0/packages/cli/src/commands/handlers/service/start';
export { default as restart } from '../../.upstream/opencode-2.5.0/packages/cli/src/commands/handlers/service/restart';
export { default as status } from '../../.upstream/opencode-2.5.0/packages/cli/src/commands/handlers/service/status';
export { default as stop } from '../../.upstream/opencode-2.5.0/packages/cli/src/commands/handlers/service/stop';
export { default as get } from '../../.upstream/opencode-2.5.0/packages/cli/src/commands/handlers/service/get';
export { default as set } from '../../.upstream/opencode-2.5.0/packages/cli/src/commands/handlers/service/set';
export { default as unset } from '../../.upstream/opencode-2.5.0/packages/cli/src/commands/handlers/service/unset';
export { Commands } from '../../.upstream/opencode-2.5.0/packages/cli/src/commands/commands';
export { Global } from './global-shim';
