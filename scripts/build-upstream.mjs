#!/usr/bin/env node
// Bundle the pinned upstream `service` surface from `.upstream/` into `dist/upstream/`.
//
// No upstream source is copied into this repository: `scripts/fetch-upstream.mjs` fetches the tag
// recorded in its LOCK, verifies the sha256, and unpacks it under `.upstream/`; this script compiles
// the needed modules with esbuild, substituting our Global (paths) and the build-time version
// constants upstream's bundler would otherwise inject.
import { buildSync } from 'esbuild';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const version = process.env.OAC_UPSTREAM_VERSION ?? '2.5.0';
const repoVersion = JSON.parse(readFileSync('package.json', 'utf8')).version;
const src = `.upstream/opencode-${version}/packages/cli/src`;
mkdirSync('dist/upstream', { recursive: true });
// Replace the CLI's handler registry with our identity shim (see src/upstream/runtime-shim.ts).
copyFileSync('src/upstream/runtime-shim.ts', `${src}/framework/runtime.ts`);

// Extract the `service` subtree of upstream's `commands.ts` into a standalone module. We do not
// need the other commands' specs, and compiling the whole file drags the updater/config/npm graph
// in; the extracted text is upstream's own, generated at build time (the file itself lives in
// `.upstream/` and is never committed).
{
  // Keep the pristine file once: this script overwrites `commands.ts` with the extracted module, so
  // a rebuild must not read the generated file back (it has no `Spec.make("service"` any more).
  const pristine = `${src}/commands/commands.ts.upstream`;
  if (!existsSync(pristine)) copyFileSync(`${src}/commands/commands.ts`, pristine);
  const commandsFile = readFileSync(pristine, 'utf8');
  const start = commandsFile.indexOf('    Spec.make("service", {');
  const end = commandsFile.indexOf('    Spec.make("reload"', start);
  if (start < 0 || end < 0) throw new Error('could not locate the service command spec upstream');
  const block = commandsFile.slice(start, end);
  writeFileSync(
    `${src}/commands/commands.ts`,
    `import { Argument } from 'effect/cli'\n` +
      `import { Spec } from '../framework/spec'\n` +
      `export const Commands = { commands: { service: ${block.trim().replace(/,$/, '')} } }\n`,
  );
}
// ★ The programmatic API, not a child process: `node_modules/.bin/esbuild` is a POSIX shim on
// Windows (only `.cmd` exists) and even `esbuild/bin/esbuild` is the NATIVE launcher there, so
// running it through `node` fails with "Invalid or unexpected token". `buildSync` picks the right
// binary for the platform by itself.
buildSync({
  entryPoints: ['src/upstream/entry.ts'],
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  outfile: 'dist/upstream/service-config.js',
  alias: { '@opencode/util/global': './src/upstream/global-shim.ts' },
  define: {
    OPENCODE_VERSION: JSON.stringify(repoVersion),
    OPENCODE_CHANNEL: '"latest"',
    OPENCODE_ARTIFACT: '"cli"',
    OPENCODE_RELEASE_HIGHLIGHTS: '""',
  },
  external: ['effect', '@effect/*', '@opencode/*', '@opentunnel/*'],
});
