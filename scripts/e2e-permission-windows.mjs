#!/usr/bin/env node
/**
 * `MODE=permission` for Windows — the permission footer card, on the captured screen.
 *
 * The fake agent asks for a tool permission and WAITS, so the dialog can only close if the
 * keystrokes really reached it. The interesting assertion is not "the card appeared" (that is
 * one flag) but that the answered choice travelled back: the fixture renders the option id the
 * client sent (`PERM {"outcome":"selected","optionId":"reject-once"}`), so `reject-once` on the
 * screen proves the choice, and its absence would catch the old bug where Reject silently fell
 * back to options[0] (`allow-once`).
 *
 *   node scripts/e2e-permission-windows.mjs
 */
import { windowsOnly, loadPty, suite, sleep, prepareWork, startBridge, stopBridge, startTui, freePort, cleanup } from './lib/windows-pty.mjs';

windowsOnly('MODE=permission');
const pty = loadPty();
const { ok, bad, note, done } = suite();

const ENV = {
  FAKE_ACP_PERMISSION: 'allow',
  FAKE_ACP_PERMISSION_OPTIONS: 'always',
  FAKE_ACP_PERMISSION_RICH: '1',
  FAKE_ACP_MODELS: '1',
};

async function main() {
  const { work, configDir } = prepareWork('oac-permission-win-');
  let bridge;
  let tui;

  try {
    console.log('▸ permission: the footer card, the answer, and the agent receiving it');
    bridge = startBridge({ work, port: await freePort(), env: ENV, tag: 'permission' });
    if (!(await bridge.ready())) {
      bad('the bridge never came up');
      console.error(bridge.log().slice(-1200));
      return;
    }
    ok('the bridge is up');

    tui = startTui(pty, { url: bridge.url, work, configDir, tag: 'permission' });
    if (tui.note) note(tui.note);
    (await tui.ready()) ? ok('the TUI became ready for input') : bad('the TUI never became ready for input');

    await tui.say('do something risky');
    if (!(await tui.waitFor(/Permission required/, 60000, 'the permission footer'))) {
      bad('the agent asked for permission and the TUI never showed the footer');
      return;
    }
    ok('the permission footer rendered');

    // The footer sits at the very BOTTOM of the screen; a capture that stops early misses it
    // entirely (that is how the bash mode first concluded it was absent). The 42-row screen model
    // keeps it, and each part is asserted separately because they come from different fields.
    const card = tui.text();
    card.includes('△ Permission required')
      ? ok('the card carries the `△ Permission required` heading')
      : bad('the card heading is missing its `△ Permission required` form');
    card.includes('Allow once') ? ok('the `Allow once` option rendered') : bad('`Allow once` is missing');
    card.includes('Always allow') ? ok('the `Always allow` option rendered') : bad('`Always allow` is missing');
    card.includes('Reject') ? ok('the `Reject` option rendered') : bad('`Reject` is missing');
    tui.save('permission-asked');

    // Reject is two options to the right of the default; answering it (instead of pressing Enter on
    // the default `Allow once`) is what makes the assertion about the choice meaningful.
    await tui.press('right');
    await sleep(300);
    await tui.press('right');
    await sleep(1200);
    await tui.press('enter');

    const replyRoute = /POST \/api\/session\/[^/ ]+\/permission\/[^/ ]+\/reply/;
    let replied = false;
    for (let attempt = 0; attempt < 60 && !replied; attempt += 1) {
      replied = replyRoute.test(bridge.log());
      if (!replied) await sleep(250);
    }
    replied
      ? ok('the TUI posted the answer to the bridge')
      : bad('answering the footer sent no reply to the bridge');

    (await tui.waitForGone(/Permission required/, 20000, 'the permission footer to close'))
      ? ok('the footer closed after the answer')
      : bad('the footer stayed up after the answer');

    (await tui.waitFor(/reject-once/, 30000, 'the rejected outcome on screen'))
      ? ok('the agent received the choice (reject-once rendered)')
      : bad('the rejection never reached the agent (no reject-once on screen)');
    tui.text().includes('allow-once')
      ? bad('the agent received allow-once even though Reject was chosen')
      : ok('the agent did not receive allow-once');

    tui.save('permission-answered');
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
