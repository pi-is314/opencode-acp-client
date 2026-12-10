// ★ Build-time replacement for upstream's `framework/runtime.ts` in the fetched tree.
//
// Upstream's file imports `effect/cli`, `Updater`, `Config` and `Npm` only to *register* handlers
// with its CLI runtime. Its `handler` is already an identity function (`(_node, run) => run`), and the
// handlers we reuse are plain `(input) => Effect<void>` functions, so the whole registration graph is
// dead weight here. Keeping this shim means the reused handlers do not drag the CLI's updater/config
// stack (and their network/Bun assumptions) into this product.
export function handler<Run>(_node: unknown, run: Run): Run {
  return run;
}
export function handlers(): never {
  throw new Error('the CLI handler registry is not used here');
}

/** The namespace form the handlers import (`import { Runtime } from …; Runtime.handler(…)`). */
export const Runtime = { handler, handlers };
