import { defineConfig } from 'vitest/config';

/**
 * The unit suite drives real HTTP servers on real sockets (and, in the
 * SSE-driven cases, waits for a stream to deliver frames). Vitest's 5s default
 * is a *unit* timeout: it was short enough to fail the permission flow, which
 * is a request/response round trip through a spawned agent rather than a slow
 * assertion. Nothing here is allowed to take 20s in practice — a healthy run of
 * the whole suite is ~3s — so this is headroom, not a licence to hang.
 */
export default defineConfig({
  test: {
    testTimeout: 20_000,
    // ★ HOOKS need their own headroom. `testTimeout` covers the body only; vitest keeps 10 s for
    // `beforeEach`/`afterEach`. Teardown here closes real HTTP servers and disposes spawned agents
    // (SIGTERM → 3 s → SIGKILL), and under the parallel suite that blew 10 s — measured as
    // `Hook timed out in 10000ms` in `tests/scenarios-tools.test.ts`, on a test whose body passed.
    // A teardown is not a behaviour: a busy machine must not fail a test that already passed.
    hookTimeout: 60_000,
    // The bridge writes its session-id map from inside the test process; this points it at a
    // scratch file so the suite can never touch the user's real state directory.
    setupFiles: ['tests/setup-env.ts'],
  },
});
