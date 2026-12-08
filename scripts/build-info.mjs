/**
 * Write `dist/build-info.json` — the commit this build came from.
 *
 * Why a file and not a compile-time constant: `dist/` is what ships (package.json `files`), and the
 * version number alone cannot distinguish two builds of `0.4.0-alpha.1`. During one evening that
 * ambiguity sent an investigation after a "version skew" that could not be seen from `--version`.
 *
 * Never fails the build: a checkout without git (a tarball, a CI image) records `unknown`.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const OUT = join(ROOT, 'dist', 'build-info.json');

const git = (args) => {
  try {
    return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
};

const info = {
  commit: git(['rev-parse', '--short', 'HEAD']) || 'unknown',
  dirty: git(['status', '--porcelain']) !== '',
  builtAt: new Date().toISOString(),
};

if (!existsSync(join(ROOT, 'dist'))) mkdirSync(join(ROOT, 'dist'), { recursive: true });
writeFileSync(OUT, `${JSON.stringify(info, null, 2)}\n`);
process.stdout.write(`  build-info: ${info.commit}${info.dirty ? ' (dirty)' : ''}\n`);
