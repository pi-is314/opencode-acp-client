#!/usr/bin/env node
/**
 * `MODE=restore-tab` for Windows — restart the bridge and reopen the session from the TUI's list.
 *
 * This is the Windows analogue of the bash mode with the same name, and the highest-value one:
 * it is the path the owner actually uses. The bridge is killed, a new one starts over the same
 * session-id map, and the TUI opens the old session through its own list (`ctrl+x` then `l`).
 * Every in-memory transcript is gone by then, so the reply on the captured screen can only have
 * come from the agent's `session/load` replay.
 *
 *   node scripts/e2e-restore-tab-windows.mjs
 *   OPENCODE_BIN='C:\occ21\node_modules\.bin\opencode.cmd' node scripts/e2e-restore-tab-windows.mjs
 */
import { readFileSync } from 'node:fs';
import { windowsOnly, loadPty, suite, sleep, prepareWork, startBridge, stopBridge, startTui, freePort, cleanup } from './lib/windows-pty.mjs';

windowsOnly('MODE=restore-tab');
const pty = loadPty();
const { ok, bad, note, done } = suite();

const PROMPT = 'remember this line';
const REPLY = 'RESTORED_REPLY';
/** What the fixture replays on `session/load`. A reply equal to the prompt would let the user's
 *  own row satisfy the assertion, so the fixture's replay string is deliberately different. */
const REPLAY = 'replayed-from-agent';
const ENV = {
  FAKE_ACP_MODELS: '1',
  FAKE_ACP_CAPS_LOAD_SESSION: '1',
  FAKE_ACP_REPLAY_ON_LOAD: '1',
  FAKE_ACP_REPLY: REPLY,
};

const escapeRe = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

async function main() {
const { work, configDir, map } = prepareWork('oac-restore-win-');
  let first;
  let firstTui;
  let second;
  let secondTui;

  try {
    console.log(`▸ restore-tab: kill the bridge, then reopen the session from the TUI's list`);
    first = startBridge({ work, port: await freePort(), env: ENV, tag: 'first' });
    if (!(await first.ready())) {
      bad('the first bridge never came up');
      console.error(first.log().slice(-1200));
      return;
    }
    ok('the first bridge is up');

    firstTui = startTui(pty, { url: first.url, work, configDir, tag: 'first' });
    if (firstTui.note) note(firstTui.note);
    (await firstTui.ready()) ? ok('the TUI became ready for input') : bad('the TUI never became ready for input');

    await firstTui.say(PROMPT);
    (await firstTui.waitFor(REPLY, 60000, 'the first reply'))
      ? ok('the first run produced a transcript')
      : bad('the first run never rendered the reply');

    const id = /POST \/api\/session\/([^/ ]+)\/prompt/.exec(first.log())?.[1];
    id ? ok(`session ${id}`) : bad('no session id in the first bridge log');
    firstTui.save('restore-tab-first');
    if (!id) return;

    // The pair must be on disk before the bridge dies; this is what the second bridge reads.
    let remembered = false;
    try {
      const entry = JSON.parse(readFileSync(map, 'utf8'))[id];
      remembered = Boolean(entry && typeof entry.acpSessionId === 'string' && entry.agent);
    } catch {
      /* reported below */
    }
    remembered
      ? ok('the session-id map remembers the pair (and the agent that created it)')
      : bad('the session-id map has no entry for the session after the first run');

    // Close the whole program: the TUI first, then the bridge. A bridge that is still alive would
    // answer from memory and the mode would prove nothing.
    firstTui.kill();
    firstTui = undefined;
    await sleep(800);
    await stopBridge(first);
    first = undefined;
    ok('the first bridge is stopped');

    second = startBridge({ work, port: await freePort(), env: ENV, tag: 'second' });
    if (!(await second.ready())) {
      bad('the restarted bridge never came up');
      console.error(second.log().slice(-1200));
      return;
    }
    ok('a second bridge is up over the same workspace and session map');
    secondTui = startTui(pty, { url: second.url, work, configDir, tag: 'second' });
    if (secondTui.note) note(secondTui.note);
    (await secondTui.ready()) ? ok('the restarted TUI became ready for input') : bad('the restarted TUI never became ready');

    let mapLoaded = false;
    for (let attempt = 0; attempt < 60 && !mapLoaded; attempt += 1) {
      mapLoaded = /remembered id\(s\)/.test(second.log());
      if (!mapLoaded) await sleep(250);
    }
    mapLoaded
      ? ok('the second bridge loaded the remembered id from disk')
      : bad('the second bridge did not load the session map');

    // The persisted tab is what asks the fresh bridge for the session (and makes it adopter it);
    // wait for that read before sending the gesture. A key written while the client is still
    // rendering the restored tab is swallowed — the bash mode measured the same and retries.
    let adopted = false;
    for (let attempt = 0; attempt < 120 && !adopted; attempt += 1) {
      adopted = new RegExp(`GET /api/session/${escapeRe(id)}`).test(second.log());
      if (!adopted) await sleep(250);
    }
    adopted
      ? ok('the persisted tab asked the fresh bridge for the session (so the list can offer it)')
      : bad('no tab asked the fresh bridge for the remembered session');

    // The owner's gesture: `ctrl+x` then `l`. It is retried because the key can be swallowed
    // while the client is still settling after its restart (measured in the bash mode: one shot
    // timed out at 30 s and the very next assertions passed). ★ The client persists its tabs, and
    // that is load-bearing here: the restored tab asks the fresh bridge for its remembered id,
    // which is how the bridge learns the session again and can offer it in the list. So TUI #2
    // deliberately keeps the same state root as TUI #1 (the bash mode does the same).
    const listOpened = /Sessions for|delete ctrl\+d/i;
    const offered = new RegExp(`(${escapeRe(id)}|${escapeRe(PROMPT)})`, 'i');
    let listed = false;
    for (let attempt = 1; attempt <= 4 && !listed; attempt += 1) {
      await secondTui.press('ctrl-x');
      await sleep(1000);
      await secondTui.write('l');
      if (await secondTui.waitFor(listOpened, 25000, `the session list to open (attempt ${attempt})`)) {
        ok('the session list opened after a restart');
        listed = await secondTui.waitFor(offered, 25000, `the session in the list (attempt ${attempt})`);
      }
      if (!listed) {
        await secondTui.press('escape');
        await sleep(1000);
      }
    }
    listed
      ? ok('the restarted bridge offers the session in the TUI list')
      : bad(`the restarted bridge's session list never offered ${id}`);
    // The restored tab is what teaches the fresh bridge the id again (the list is built from the
    // bridge's state, not from the map). Say whether the text was already there, so nobody reads
    // the final assertion as proof of something it did not show.
    new RegExp(escapeRe(REPLAY), 'i').test(secondTui.text())
      ? note('the persisted tab had already replayed the transcript; the list path is exercised on top of it')
      : note('the restarted TUI started with no transcript, so the list path is the only source of it');
    secondTui.save('restore-tab-list');
    if (!listed) return;

    // Search by the title (the bridge titles a session from its first message), which is what the
    // upstream search matches; selecting blindly could open the pre-created empty record instead.
    await secondTui.write(PROMPT);
    await secondTui.waitFor(new RegExp(escapeRe(PROMPT), 'i'), 20000, 'the searched row');
    secondTui.save('restore-tab-searched');
    await secondTui.press('enter');

    let restored = await secondTui.waitFor(new RegExp(escapeRe(REPLAY), 'i'), 45000, 'the replayed transcript');
    if (!restored) {
      // ★ First try a REPAINT, not another navigation: the pane is blank while the data path is
      // green (`/message` read, `session/load` replay rebuilt), and a PTY resize forces a full
      // redraw — measured on the Windows VM (run 1 of the gate): two selections and no paint, with
      // every data assertion ✓. A resize costs 1.5 s and cannot hide a data failure (those are
      // asserted separately and had already passed).
      note('the transcript did not paint on the first selection; forcing a repaint');
      const cols = secondTui.term.cols ?? 120;
      const rows = secondTui.term.rows ?? 36;
      secondTui.term.resize(cols + 1, rows);
      await sleep(700);
      secondTui.term.resize(cols, rows);
      await sleep(1500);
      restored = await secondTui.waitFor(
        new RegExp(escapeRe(REPLAY), 'i'),
        20000,
        'the replayed transcript (after a repaint)',
      );
    }
    if (!restored) {
      // ★ Measured on the loaded VM (run 2 of the gate): the bridge side was green (`/message` read,
      // `session/load` replay rebuilt) while the pane still showed the pre-restore screen — a lost
      // repaint, not a lost transcript. Drive the list path once more before failing; the bridge
      // already knows the id from the first attempt, so this only re-asks the client to paint it.
      note('the transcript did not paint on the first selection; re-opening the list once');
      await secondTui.press('escape');
      await sleep(500);
      for (let attempt = 1; attempt <= 2 && !restored; attempt += 1) {
        await secondTui.press('ctrl-x');
        await sleep(1000);
        await secondTui.write('l');
        if (!(await secondTui.waitFor(listOpened, 25000, `the session list to reopen (attempt ${attempt})`))) {
          await secondTui.press('escape');
          continue;
        }
        await secondTui.write(PROMPT);
        await secondTui.waitFor(new RegExp(escapeRe(PROMPT), 'i'), 20000, 'the searched row');
        await secondTui.press('enter');
        restored = await secondTui.waitFor(new RegExp(escapeRe(REPLAY), 'i'), 60000, 'the replayed transcript (retry)');
      }
    }
    restored
      ? ok('selecting the row restored the transcript through session/load')
      : bad('the reopened session showed no replayed transcript (the list path did not restore it)');
    secondTui.save('restore-tab-restored');

    // The other oracle: the reopened tab must read the session from the bridge. A pane that somehow
    // still held the text (a persisted tab) would not produce these on the SECOND bridge's log.
    const log = second.log();
    new RegExp(`GET /api/session/${escapeRe(id)}([?/ ]|$)`).test(log)
      ? ok(`the reopened tab read GET /api/session/${id}`)
      : bad(`the second bridge never answered GET /api/session/${id}`);
    /\/message/.test(log)
      ? ok('the reopened tab read the transcript through /message')
      : bad('the reopened tab never read /message');
    /history: load answered/.test(log)
      ? ok('the bridge rebuilt the transcript through the agent session/load replay')
      : bad('the bridge log has no session/load replay for the restored session');
  } catch (error) {
    bad(`unexpected failure: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
  } finally {
    secondTui?.kill();
    firstTui?.kill();
    await stopBridge(second);
    await stopBridge(first);
    cleanup(work);
  }
}

await main();
done();
