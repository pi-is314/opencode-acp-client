#!/usr/bin/env node
/**
 * `MODE=cancel` for Windows — press Escape twice and prove the turn settles.
 *
 * The agent hangs the turn on purpose and holds a shell tool in flight, so the turn never ends by
 * itself and any interrupt in the bridge log can only have come from the gesture. Three things
 * are asserted, and each could fail independently:
 *   1. the first Escape arms the interrupt (the footer changes to `esc again to interrupt`);
 *   2. the second Escape reaches the bridge as `POST /api/session/<id>/interrupt` and is answered
 *      `200 {interrupted}` (204 was the bug the real client logged as an unhandled rejection);
 *   3. the visible turn really settles: the running footer is gone from the final screen, so the
 *      spinner is not left spinning by the tool's late `failed` update.
 *
 *   node scripts/e2e-cancel-windows.mjs
 */
import { windowsOnly, loadPty, suite, sleep, prepareWork, startBridge, stopBridge, startTui, freePort, cleanup } from './lib/windows-pty.mjs';

windowsOnly('MODE=cancel');
const pty = loadPty();
const { ok, bad, note, done } = suite();

const ENV = {
  // A turn that never ends by itself; without this the client's interrupt command is disabled and
  // the mode would "prove" that Escape does nothing (a false premise the bash mode paid for).
  FAKE_ACP_HANG: '1',
  FAKE_ACP_HANG_TOOL: '1',
  FAKE_ACP_MODELS: '1',
};

async function main() {
  const { work, configDir } = prepareWork('oac-cancel-win-');
  let bridge;
  let tui;

  try {
    console.log('▸ cancel: the agent never answers, so the turn stays running');
    bridge = startBridge({ work, port: await freePort(), env: ENV, tag: 'cancel' });
    if (!(await bridge.ready())) {
      bad('the bridge never came up');
      console.error(bridge.log().slice(-1200));
      return;
    }
    ok('the bridge is up');

    tui = startTui(pty, { url: bridge.url, work, configDir, tag: 'cancel' });
    if (tui.note) note(tui.note);
    (await tui.ready()) ? ok('the TUI became ready for input') : bad('the TUI never became ready for input');

    await tui.say('hang on purpose');
    // The prompt echo is the proof the turn started; the running footer is the proof it is running.
    (await tui.waitFor(/hang on purpose/, 30000, 'the echoed prompt'))
      ? ok('the prompt reached the TUI')
      : bad('the prompt never reached the TUI');
    (await tui.waitFor(/esc interrupt/, 30000, 'the running footer'))
      ? ok('the turn is running (the footer offers `esc interrupt`)')
      : bad('the running turn never showed its footer');
    tui.save('cancel-running');

    // The gesture: the first Escape only arms it (within 5 seconds the second one interrupts).
    await tui.press('escape');
    (await tui.waitFor(/esc again/i, 5000, 'the armed footer'))
      ? ok('the first Escape armed the interrupt (`esc again`)')
      : bad('the first Escape did not arm the interrupt');

    await tui.press('escape');

    const interruptRoute = /POST \/api\/session\/[^/ ]+\/interrupt/;
    let reached = false;
    for (let attempt = 0; attempt < 60 && !reached; attempt += 1) {
      reached = interruptRoute.test(bridge.log());
      if (!reached) await sleep(250);
    }
    reached
      ? ok('the second Escape reached the bridge (POST /api/session/<id>/interrupt)')
      : bad('the double Escape never reached the bridge as an interrupt');

    let answered = false;
    for (let attempt = 0; attempt < 60 && !answered; attempt += 1) {
      answered = /-> 200 POST \/api\/session\/[^/ ]+\/interrupt/.test(bridge.log());
      if (!answered) await sleep(250);
    }
    answered
      ? ok('the bridge answered 200 {interrupted}')
      : bad('the bridge did not answer the interrupt with 200');

    // What settles: the client stops rendering the running footer once the turn's parts close. A
    // late `failed` update for the in-flight tool is exactly what used to keep it spinning.
    (await tui.waitForGone(/esc interrupt/, 30000, 'the running footer to disappear'))
      ? ok('the turn settled: the running footer is gone from the final screen')
      : bad('the turn still looks like it is running (the footer still says `esc interrupt`)');

    // "No spinner line" is the user-visible promise of a settled turn. Assert the words the footer
    // and the composer use while a turn is live, not a private glyph: a glyph differs per release.
    const settled = tui.text();
    !/esc interrupt|esc again to interrupt/i.test(settled)
      ? ok('no interrupt/spinner line is left on the final screen')
      : bad('the final screen still offers the interrupt line');
    tui.save('cancel-settled');
  } catch (error) {
    bad(`unexpected failure: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
  } finally {
    tui?.kill();
    await stopBridge(bridge);
    cleanup(work);
  }
}

await main();
done();
