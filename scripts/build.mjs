#!/usr/bin/env node
// `pnpm build`, cross-platform.
//
// The command used to be a shell `&&` chain with `node_modules/.bin/esbuild` and a `chmod`; on
// Windows the `.bin/esbuild` is a POSIX shim (only `.cmd` exists) and `cmd.exe` cannot run it. This
// runs every step through `node` instead, so the Windows gate builds the same artefacts as every
// other platform.
import { execFileSync } from 'node:child_process';
import { chmodSync } from 'node:fs';

const run = (file, args) => execFileSync(file, args, { stdio: 'inherit' });
run(process.execPath, ['scripts/fetch-upstream.mjs']);
run(process.execPath, ['scripts/build-upstream.mjs']);
run(process.execPath, ['node_modules/typescript/bin/tsc', '-p', 'tsconfig.json']);
run(process.execPath, ['scripts/build-info.mjs']);
try {
  chmodSync('dist/index.js', 0o755);
} catch {
  /* chmod is meaningless on Windows */
}
