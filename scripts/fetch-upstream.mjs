#!/usr/bin/env node
// Fetch the pinned upstream opencode source, verify it, and unpack it under `.upstream/`.
//
// ★ Why this exists instead of copying the code into this repository: the parts we reuse (the
// `service` command surface and its configuration semantics) are not exported by the published
// `@opencode/cli` package, so they have to be compiled from source. We do NOT vendor that source:
// the build fetches the exact tag, checks its sha256, and compiles it from `.upstream/` (gitignored).
// The npm package we publish therefore contains the compiled result, and this repository's history
// contains only the adapter and the pin below.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The one place the upstream version is pinned. Bump both fields together. */
const LOCK = {
  tag: 'v2.5.0',
  sha256: 'db0a2058e44a694dad241f471f0bbd32944f690b5fd56fe02ea1718c8e8c9adf',
};

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const version = LOCK.tag.replace(/^v/, '');
const dest = join(root, '.upstream', `opencode-${version}`);
const tarball = join(root, '.cache', 'upstream', `opencode-${version}.tar.gz`);
// Accept the tag-named form too (`opencode-v2.5.0.tar.gz`), so a cache prepared either way is used
// instead of hitting GitHub.
const taggedTarball = join(root, '.cache', 'upstream', `opencode-${LOCK.tag}.tar.gz`);
if (!existsSync(tarball) && existsSync(taggedTarball)) copyFileSync(taggedTarball, tarball);

if (existsSync(join(dest, 'packages', 'cli', 'src', 'services', 'service-config.ts'))) {
  process.stderr.write(`  upstream ${LOCK.tag} already at ${dest}\n`);
  process.exit(0);
}
mkdirSync(dirname(tarball), { recursive: true });
if (!existsSync(tarball)) {
  process.stderr.write(`  fetching opencode ${LOCK.tag}…\n`);
  execFileSync('curl', [
    '-sSL',
    '-o',
    tarball,
    `https://github.com/anomalyco/opencode/archive/refs/tags/${LOCK.tag}.tar.gz`,
  ]);
}
const actual = createHash('sha256').update(readFileSync(tarball)).digest('hex');
if (actual !== LOCK.sha256) {
  rmSync(tarball, { force: true });
  throw new Error(`opencode ${LOCK.tag}: sha256 ${actual} does not match the pin ${LOCK.sha256}`);
}
rmSync(dest, { recursive: true, force: true });
mkdirSync(dest, { recursive: true });
execFileSync('tar', ['-xzf', tarball, '-C', dest, '--strip-components=1']);
writeFileSync(join(dest, '.pinned'), `${LOCK.tag} ${LOCK.sha256}\n`);
process.stderr.write(`  upstream ${LOCK.tag} ready at ${dest}\n`);
