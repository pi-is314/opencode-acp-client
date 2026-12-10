#!/usr/bin/env node
// Bundle the pinned upstream `service` surface from `.upstream/` into `dist/upstream/`.
//
// No upstream source is copied into this repository: `scripts/fetch-upstream.mjs` fetches the tag
// recorded in its LOCK, verifies the sha256, and unpacks it under `.upstream/`; this script compiles
// the needed modules with esbuild, substituting our Global (paths) and the build-time version
// constants upstream's bundler would otherwise inject.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync } from "node:fs";

const version = process.env.OAC_UPSTREAM_VERSION ?? '2.5.0';
const repoVersion = JSON.parse(readFileSync('package.json', 'utf8')).version;
const src = `.upstream/opencode-${version}/packages/cli/src`;
mkdirSync('dist/upstream', { recursive: true });
execFileSync(
  'node_modules/.bin/esbuild',
  [
    'src/upstream/entry.ts',
    '--bundle',
    '--format=esm',
    '--platform=node',
    '--target=node22',
    '--outfile=dist/upstream/service-config.js',
    '--alias:@opencode/util/global=./src/upstream/global-shim.ts',
    `--define:OPENCODE_VERSION=${JSON.stringify(JSON.stringify(repoVersion))}`,
    '--define:OPENCODE_CHANNEL=\"latest\"',
    '--define:OPENCODE_ARTIFACT=\"cli\"',
    '--define:OPENCODE_RELEASE_HIGHLIGHTS=\"\"',
    '--external:effect',
    '--external:@effect/*',
    '--external:@opencode/*',
    '--external:@opentunnel/*',
  ],
  { stdio: 'inherit' },
);
