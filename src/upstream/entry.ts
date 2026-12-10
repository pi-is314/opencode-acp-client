// ★ The single entry esbuild bundles from `.upstream/`: the upstream service configuration module
// plus our Global shim (the same module instance service-config's alias resolves to, so the Effect
// tag it provides is the one the upstream code asks for). Nothing here is upstream source.
export * as ServiceConfig from '../../.upstream/opencode-2.5.0/packages/cli/src/services/service-config';
export { Global } from './global-shim';
