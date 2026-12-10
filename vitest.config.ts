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
    // ★ 60 s, not 20 s. The suite runs 60 files in parallel and several cases open a real socket,
    // drive HTTP + SSE and a permission round trip; on the Windows VM under a loaded gate two
    // different cases hit the 20 s wall with NO failed assertion (the same tests passed on the
    // very next run, and in isolation). A timeout is a failure-latency knob, not a hang licence:
    // 60 s only changes how long a genuinely stuck test takes to report.
    testTimeout: 60_000,
    // ★ The HOOKS need the same headroom, and they did not have it.
    //
    // `testTimeout` covers the body only: vitest keeps its own 10 s default for `beforeEach` /
    // `afterEach`. Teardown here closes real HTTP servers one at a time (`servers.pop()?.close()`),
    // and with 33 files in parallel one close took longer than 10 s — measured as
    // `Error: Hook timed out in 10000ms` in `tests/scenarios.test.ts`, on the test that spawns a
    // deliberately non-existent agent binary, so teardown was walking a path the rest of the block
    // never reached. It never failed when that file ran alone.
    //
    // Same reasoning as the line above: this is headroom for a real socket, not a licence to hang.
    //
    // ★ Raised past the production timeouts on purpose: a teardown is not a behaviour, and a test
    // must never fail because the machine was busy while it closed sockets. `BridgeServer.close()`
    // now force-closes its connections, so this is the belt to that fix, not the only remedy.
    hookTimeout: 60_000,
    // The bridge writes its session-id map from inside the test process; this points it at a
    // scratch file so the suite can never touch the user's real state directory.
    setupFiles: ['tests/setup-env.ts'],
    // ★ Never collect the build-time upstream checkout: it carries its own test files, and
    // `scripts/fetch-upstream.mjs` unpacks it under `.upstream/` for the service-surface build.
    exclude: ['**/node_modules/**', '**/dist/**', '**/.upstream/**', '**/.cache/**', '**/.git/**'],

  },
});
