import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { removeDirSync } from './remove-dir.js';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { parseArgs, clientArgs, findExecutable, resumeCommand, isolatedTuiRoots, resolveSessionId, epilogueSessionId, firstResolvableSessionId, epilogueLine, epilogueWordmark, newestContinueEntry, printHelp } from '../src/index.js';

function parsed(extra: string[]): ReturnType<typeof parseArgs> {
  return parseArgs([...extra, '--', 'some-agent', '--flag']);
}

describe('launched client arguments', () => {
  it('does not pass --session by default, so the client opens its home screen', () => {
    // With a session forced, the TUI skips home and drops into an empty session.
    expect(clientArgs(parsed([]), 'http://127.0.0.1:4096')).not.toContain('--session');
  });

  it('accepts --standalone, which now means "this process owns the bridge"', () => {
    // ★ It used to be refused: it asked the TUI to start a server of its own, which was exactly
    // what the bridge replaced. With daemons that is a normal thing to want — a private bridge that
    // ends with this process, without disturbing the supervisor's.
    expect(parsed(['--standalone', '--', 'agent']).standalone).toBe(true);
    // Its two contradictions are still refused, with opencode's own wording for the first.
    // `parsed` appends `-- some-agent`, so the no-agent case needs the raw parser.
    expect(() => parseArgs(['--standalone'])).toThrow(/--standalone needs an agent/);
    expect(() => parsed(['--standalone', '--server', 'http://x.test'])).toThrow(
      /cannot be combined/,
    );
  });

  it('keeps the server url and the directory', () => {
    // The bare positional is opencode's own <directory> spelling; the bridge
    // adopts it as its workspace and the TUI receives it as its directory.
    const argv = clientArgs(parsed(['/work']), 'http://127.0.0.1:1');
    expect(argv).toContain('http://127.0.0.1:1');
    expect(argv).toContain('/work');
  });

  it('passes --session when resuming, so the TUI opens that conversation', () => {
    const argv = clientArgs(parsed([]), 'http://x', 'fc892b71-ab44');
    expect(argv).toContain('--session');
    expect(argv[argv.indexOf('--session') + 1]).toBe('fc892b71-ab44');
  });

  it('forwards unknown flags to the TUI verbatim — opencode is the only contract', () => {
    // The owner's rule: anything not ours is opencode's business. `--auto` and
    // `--prompt <text>` are opencode flags we never name in our help.
    const argv = clientArgs(parsed(['--auto', '--prompt', 'hi']), 'http://x');
    expect(argv).toContain('--auto');
    expect(argv).toContain('--prompt');
    expect(argv[argv.indexOf('--prompt') + 1]).toBe('hi');
  });

  it('forwards a subcommand; the bare directory is claimed by the bridge', () => {
    // Only the FIRST bare positional is the workspace; later bare words (a
    // subcommand like `models`) are opencode's business and forward.
    const got = parseArgs(['/work', 'models', '--', 'agent']);
    expect(got.directory).toBe('/work');
    expect(got.passThrough).toEqual(['models']);
  });

  it('refuses opencode\'s subcommands instead of forwarding them', () => {
    // ★ This tool and opencode share a name prefix and nothing else. Forwarding the words
    // meant `oc-acp-client upgrade` upgraded OPENCODE, `auth`/`mcp`/`plugin` managed
    // opencode's local state, and — because it was silent — each one looked like this
    // package answering about itself. They are refused now, with a pointer to opencode.
    // The refusal happens while parsing, before any bridge or TUI could start — that is
    // the point: the word must never reach opencode.
    // ★ `serve` left this list: it is our command now, meaning what it means in opencode (be the
    // bridge in the foreground). The rest still belong to opencode.
    // ★ `session` and `serve` left this list: both are ours now, spelled as opencode spells them
    // (`session list` is the only verb we implement; the rest are refused with the reason).
    for (const word of ['auth', 'mcp', 'plugin', 'run', 'models', 'api', 'acp']) {
      expect(() => parseArgs([word, '--', 'agent']), word).toThrow(/is opencode's command/);
      expect(() => parseArgs([word, '--', 'agent']), word).toThrow(new RegExp(`opencode ${word}`));
    }
    // `serve` takes an agent like any other command that starts a bridge.
    expect(parseArgs(['serve', '--', 'agent']).serveCommand).toBe(true);
  });

  it('owns upgrade and update itself', () => {
    // The word that started this: it used to upgrade the opencode binary.
    expect(parseArgs(['upgrade']).bridgeCommand).toBe('upgrade');
    expect(parseArgs(['update']).bridgeCommand).toBe('upgrade');
    expect(parseArgs(['upgrade', '0.4.0']).upgradeTarget).toBe('0.4.0');
    expect(parseArgs(['upgrade', '--', 'agent']).bridgeCommand).toBe('upgrade');
    expect(parseArgs(['upgrade', '--check']).upgradeCheck).toBe(true);
    expect(parseArgs(['upgrade', '--nope']).unknownUpgrade).toEqual(['--nope']);
  });

  it('still claims a plain directory that is not a subcommand', () => {
    const got = parseArgs(['/work', '--', 'agent']);
    expect(got.nativeCommand).toBe(false);
    expect(got.directory).toBe('/work');
  });

describe('single entry point', () => {
  it('starts the TUI by default — one command from nothing to a working TUI', () => {
    expect(parsed([]).launch).toBe(true);
  });

  it('forwards --launch to the TUI: the passthrough rule replaced the error', () => {
    // `--launch` was once a bridge flag, removed, then an error. Under the
    // passthrough contract an unrecognized word is opencode's business — so it
    // forwards, and the TUI answers for it.
    const got = parsed(['--launch']);
    expect(got.passThrough).toContain('--launch');
  });

  it('refuses the removed --no-tui by name, and points at `serve`', () => {
    // ★ `serve` IS "no TUI", and it prints the ready line `--no-tui` used to exist for. Keeping
    // both meant two names for one behaviour and a flag opencode does not have.
    expect(() => parsed(['--no-tui'])).toThrow(/--no-tui.*gone.*serve/s);
  });
});

});

describe('removed and renamed options', () => {
  // Where opencode and the bridge disagree on a flag's meaning, the bridge's flag
  // is bridge-qualified (the owner's rule): `--port` is opencode's own server, ours
  // is `--bridge-port`. The old unqualified bridge spellings are no longer errors —
  // they forward to the TUI — so the RENAMES are what the tests pin here.
  it("keeps opencode's --port for the TUI at the top level", () => {
    // ★ `--port` belongs to opencode at the TOP level — that has not changed — and `serve --port`
    // is ours because `opencode --help` has no top-level `--port` at all.
    const passthrough = parseArgs(['--port', '1234', '--', 'agent']);
    expect(passthrough.port).toBe(0);
    expect(passthrough.passThrough).toEqual(['--port', '1234']);
    // `--bridge-port` is gone; `serve --port` is the spelling.
    expect(parseArgs(['serve', '--port', '4096', '--', 'agent']).port).toBe(4096);
  });

  it('takes --hostname on `serve`, and nowhere else', () => {
    expect(parseArgs(['serve', '--hostname', '0.0.0.0', '--', 'agent']).host).toBe('0.0.0.0');
    // Without `serve` it is not ours: opencode's own top level has no --hostname, so it forwards.
    expect(parseArgs(['--hostname', '0.0.0.0', '--', 'agent']).passThrough).toContain('--hostname');
  });

  it('leaves a run that names neither untouched', () => {
    expect(parseArgs(['--', 'a']).replacedFlags).toEqual([]);
  });

  it('never forwards --standalone to the TUI', () => {
    // It is OUR flag now: the bridge it asks for is the one this process already is. It must not
    // reach the opencode binary, which would try to start a second server of its own.
    const args = parseArgs(['--standalone', '/work', '--', 'a']);
    expect(args.standalone).toBe(true);
    expect(args.passThrough ?? []).not.toContain('--standalone');
    expect(args.directory).toBe('/work');
  });
});
describe('the exit wordmark', () => {
  const strip = (line: string): string => line.replace(/\x1b\[[0-9;]*m/g, '');

  it('draws the native four-row alphabet, not a narrow font', () => {
    // The TUI's mark is four rows of 4-column glyphs using `_` (background cell)
    // and `^`/`~`; an earlier version used 3-column glyphs and read as a totally
    // different font (owner's screenshots).
    const lines = epilogueWordmark(120);
    expect(lines).toHaveLength(4);
    for (const line of lines) expect(strip(line).length).toBeLessThanOrEqual(120);
    // Every row must be the same width: the epilogue rewrite clears whole rows.
    const widths = lines.map((line) => strip(line).length);
    expect(new Set(widths).size).toBe(1);
  });

  it('degrades to one styled line when the terminal is too narrow', () => {
    // 88 columns is the block form's width; below that the four rows would wrap
    // and break the cursor arithmetic.
    expect(epilogueWordmark(88)).toHaveLength(1);
    expect(epilogueWordmark(88)[0]).toContain('opencode acp client');
  });
});

describe('the help output', () => {
  // ★ `printHelp()` quotes the binary's OWN `--help`, so these assertions depend on a
  // concrete answer. They used to depend on whatever `opencode` this machine happened to
  // have — and CI's windows-latest has none, so three of them failed there for a reason
  // that had nothing to do with the code under test. The fixture is the answer.
  // ★ The fixture is a `.mjs`. A shebang script is executable on POSIX and NOT on Windows,
  // where launching one directly fails with ENOENT — and `printHelp()` turns that into an
  // empty forwarded list, so the three tests below failed there for a reason that had
  // nothing to do with what they assert. A generated shim (`opencode` / `opencode.cmd`)
  // that invokes `node` explicitly runs on both.
  const realBin = process.env['OPENCODE_BIN'];
  const shimDir = mkdtempSync(join(tmpdir(), 'oac-ocbin-'));
  const shim = join(shimDir, process.platform === 'win32' ? 'opencode.cmd' : 'opencode');
  beforeAll(() => {
    const fixture = fileURLToPath(new URL('./fake-opencode-tui.mjs', import.meta.url));
    writeFileSync(
      shim,
      process.platform === 'win32'
        ? `@echo off\r\n"${process.execPath}" "${fixture}" %*\r\n`
        : `#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`,
      { mode: 0o755 },
    );
    process.env['OPENCODE_BIN'] = shim;
  });
  afterAll(() => {
    if (realBin === undefined) delete process.env['OPENCODE_BIN'];
    else process.env['OPENCODE_BIN'] = realBin;
    rmSync(shimDir, { recursive: true, force: true });
  });

  /** What `--help` would print, assembled the same way the command does. */
  const help = (): string => {
    const chunks: string[] = [];
    const original = process.stdout.write.bind(process.stdout);
    (process.stdout as unknown as { write: (s: string) => boolean }).write = (chunk: string) => {
      chunks.push(String(chunk));
      return true;
    };
    try {
      printHelp();
    } finally {
      (process.stdout as unknown as { write: typeof original }).write = original;
    }
    return chunks.join('');
  };

  it('never colours a pipe, and colours a terminal', () => {
    // ★ Under vitest stdout is not a TTY, which is exactly the `--help | grep` case:
    // escapes here would break every script that reads this output.
    const piped = help();
    expect(piped).not.toContain('\u001b[');

    const wasTTY = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
    try {
      Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
      vi.stubEnv('NO_COLOR', undefined as unknown as string);
      vi.stubEnv('TERM', 'xterm-256color');
      const coloured = help();
      expect(coloured).toContain('\u001b[1;36m'); // headings
      expect(coloured).toContain('\u001b[33m'); // flag names
      // Padding is computed on the plain name, so the columns still line up.
      expect(coloured).toContain('--help, -h');
    } finally {
      vi.unstubAllEnvs();
      if (wasTTY) Object.defineProperty(process.stdout, 'isTTY', wasTTY);
      else delete (process.stdout as unknown as { isTTY?: unknown }).isTTY;
    }
  });

  it('honours NO_COLOR even on a terminal', () => {
    const wasTTY = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
    try {
      Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
      vi.stubEnv('NO_COLOR', '1');
      expect(help()).not.toContain('\u001b[');
    } finally {
      vi.unstubAllEnvs();
      if (wasTTY) Object.defineProperty(process.stdout, 'isTTY', wasTTY);
      else delete (process.stdout as unknown as { isTTY?: unknown }).isTTY;
    }
  });

  it('uses opencode\'s own section layout', () => {
    const text = help();
    // opencode: uppercase headings, two-space indent, no colour. Measured against
    // `opencode --help`, which emits no ANSI at all.
    for (const heading of ['DESCRIPTION', 'USAGE', 'FLAGS', 'SUBCOMMANDS', 'ENVIRONMENT']) {
      expect(text, heading).toMatch(new RegExp(`^${heading}$`, 'm'));
    }
    // One FLAGS section, not FLAGS + GLOBAL FLAGS: every flag has the same reader here.
    expect(text.match(/^FLAGS$/gm)).toHaveLength(1);
    expect(text).not.toContain('GLOBAL FLAGS');
  });

  it('describes THIS tool, not opencode\'s command set', () => {
    const text = help();
    expect(text).not.toContain('OpenCode command line interface');
    expect(text).not.toContain('opencode <subcommand>');
    // The paragraph explaining the forwarding rules is gone — the sections say it.
    expect(text).not.toContain('Flags and bare arguments forward');
  });

  it('lists its own subcommands and does NOT advertise the ones it refuses', () => {
    const text = help();
    expect(text).toMatch(/session list\s+History: conversations this tool remembers/);
    // `ps` reads the live process table, not the session map — the two used to be described
    // so alike that a reader could not tell which answered which question.
    expect(text).toMatch(/service <a>\s+start \| stop \| status/);
    expect(text).toMatch(/upgrade, update\s+Move this package/);
    for (const refused of ['manage integrations and credentials', 'Manage MCP', 'Start the v2 API and web server']) {
      expect(text, refused).not.toContain(refused);
    }
    expect(text).not.toContain('Upgrade OpenCode to the latest');
  });

  it('serves the page from `serve` alone — no address, no password on the command line', () => {
    // ★ This is the whole point of the change: opencode's `serve` carries its page, so ours must
    // too. What used to be required here was `--web-proxy <a running opencode serve>` and
    // `--web-password <one you chose>`, which asked a user to know our plumbing and put two flags
    // in the help that opencode does not have. The page now comes from a helper this process
    // starts, and the password is generated per run.
    const args = parseArgs(['serve', '/tmp', '--', 'qwen', '--acp']);
    expect(args.serveCommand).toBe(true);
    expect(args.webProxy).toBeUndefined();
    expect(typeof args.webPassword).toBe('string');
    expect((args.webPassword ?? '').length).toBeGreaterThanOrEqual(16);
    // It is a password, not a placeholder: two runs must not agree.
    const again = parseArgs(['serve', '/tmp', '--', 'qwen', '--acp']);
    expect(again.webPassword).not.toBe(args.webPassword);
  });

  it('still reads --web-proxy for the tests that must inject a helper', () => {
    // Kept as an INTERNAL parameter on purpose: `scripts/e2e-web.mjs` points it at a v1 helper to
    // prove the version gate refuses one, and there is no other way to inject that. Hidden from
    // the help (asserted above), so it is not something a user is offered.
    const args = parseArgs(['serve', '--web-proxy', 'http://127.0.0.1:4096', '/tmp', '--', 'qwen', '--acp']);
    expect(args.webProxy).toBe('http://127.0.0.1:4096');
  });

  it('does not switch the page on for a TUI launch', () => {
    // A TUI launch must stay exactly as it was: no page, no generated password, no helper.
    const args = parseArgs(['--', 'qwen', '--acp']);
    expect(args.serveCommand).toBe(false);
    expect(args.webPassword).toBeUndefined();
  });

  it('keeps the flags it takes over OUT of the forwarded list, in one FLAGS section', () => {
    const text = help();
    const flags = text.slice(text.indexOf('FLAGS'), text.indexOf('SUBCOMMANDS'));
    // ★ Our own flags first — but `--web-proxy` and `--web-password` are NOT among them any more.
    // They were plumbing a user had to supply (a running `opencode serve` and its password), which
    // opencode has no equivalent of because its `serve` owns the page itself. `serve` now starts
    // that helper and generates the password, so both flags became internal: the parser still reads
    // them (the service passes them to the bridges it spawns) but the help must not offer them.
    const ours = flags.indexOf('--standalone');
    const forwardedAt = flags.indexOf('Auto-approve permissions');
    expect(ours).toBeGreaterThan(-1);
    expect(forwardedAt).toBeGreaterThan(ours);
    expect(flags).not.toMatch(/^ {2}--web-proxy/m);
    expect(flags).not.toMatch(/^ {2}--web-password/m);
    // ★ `--server` and `--standalone` are ADVERTISED now: both are ours. That inverts what this
    // test used to assert — they were listed here as "the bridge replaces them, so it ignores
    // them", which stopped being true the moment a bridge could live somewhere else.
    expect(flags).toMatch(/^ {2}--server <url>/m);
    expect(flags).toMatch(/^ {2}--standalone/m);
    // opencode's `--session, -s string` spelling is still not ours: `-s` takes the bridge's own
    // `ses_…` id, so advertising opencode's description would describe the wrong thing.
    expect(flags).not.toMatch(/^ {2}--session, -s string/m);
  });

  it('orders our flags by how often they are used', () => {
    const text = help();
    const section = text.slice(text.indexOf('FLAGS'), text.indexOf('The flags below'));
    // ★ Matched at the START of a row, not anywhere on the line: `-- <cmd>`'s description
    // mentions `-s/-c`, and `--help`'s neighbours mention other flags — a plain `indexOf`
    // finds the prose and reports the wrong order.
    const row = (flag: string): number => {
      const escaped = flag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      // No `\b` after the flag: for `-- <cmd>` the next character is a space, and a word
      // boundary needs word-vs-nonword — it never matches there.
      const match = new RegExp(`^ {2}${escaped}(?=[ ,<\n])`, 'm').exec(section);
      return match ? match.index : -1;
    };
    // `serve` replaces `--bridge-port` in the everyday list: it is the documented spelling now, and
    // the flag survives as its alias one row further down.
    // `serve` is a SUBCOMMAND now, so it is not in the flags order — opencode lists it the same way.
    // `--bridge-port`, `--bridge-host`, `--bridge-log` and `--no-tui` are removed: `serve` replaced
    // them and this list is the everyday flags, so it names what is left.
    const order = ['--help', '-- <cmd>', '--continue', '--session', '--version'];
    const positions = order.map(row);
    // Every one present, and strictly increasing: a flag list is read top-down and
    // abandoned early, so the everyday ones must not sit under the bridge's knobs.
    expect(positions.every((at) => at >= 0), String(positions)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
  });

  it("re-renders opencode's flags in OUR format, not their original padding", () => {
    const text = help();
    // ★ Locate by the FIRST forwarded flag, not by the sentence above it: the sentence is
    // prose that has already been rewritten once, and the test broke reading it as a
    // structural marker.
    const body = text.slice(text.indexOf('--auto'));
    const rows = body.split('\n').filter((line) => /^ {2}--/.test(line));
    const gaps = new Set<number>();
    expect(rows.length).toBeGreaterThanOrEqual(3);
    // ★ opencode pads its own two sections to different widths, so pasting the block
    // verbatim left the columns ragged next to ours. Every row here must be
    // `  <flag><gap><description>` with a gap of AT LEAST two spaces and no long runs of
    // spaces inside the flag — i.e. rendered by the same aligner as the rest of the help.
    for (const row of rows) {  // collect the gap before each description
      expect(row, row).toMatch(/^ {2}--\S.*? {2,}\S/);
      // ★ The gap width must be the SAME on every row: that is what "one aligner" means.
      // opencode's original text padded `--auto` to 24 columns and `--log-level` to 68, so
      // a verbatim paste produced two different gaps in one list.
      // ★ Measured from the RIGHT: `--log-level <all|trace|…|none>` contains spaces of its
      // own, so scanning from the left finds a gap inside the flag and calls it the column
      // separator. The description is the last run of two-or-more spaces on the line.
      const tail = / {2,}(\S[^]*)$/.exec(row);
      expect(tail, row).not.toBeNull();
      const beforeDescription = row.length - tail![0].length;
      gaps.add(beforeDescription);
    }
    // One width for the whole section.
    expect([...gaps]).toHaveLength(1);
  });

  it('refuses the two opencode CLI tools instead of pretending to run them', () => {
    // `--completions`/`--wizard` are opencode's ARGUMENT-PARSER tools, not TUI flags. With
    // no `-- <agent>` they used to fall through to "print help and exit 0" — success that
    // did nothing.
    expect(() => parseArgs(['--completions', 'bash'])).toThrow(/opencode's own CLI tool/);
    expect(() => parseArgs(['--wizard'])).toThrow(/opencode's own CLI tool/);
    expect(() => parseArgs(['--completions', 'bash'])).toThrow(/opencode --completions/);
    // And they are not advertised as TUI flags.
    const text = help();
    expect(text).not.toMatch(/^ {2}--wizard/m);
    expect(text).not.toMatch(/^ {2}--completions/m);
  });

  it('states its own version instead of deferring to opencode', () => {
    const text = help();
    expect(text).toMatch(/--version, -v\s+Show this package's version/);
    expect(text).not.toContain('Show version information');
  });

  it('still documents opencode flags, because those really are forwarded', () => {
    const text = help();
    expect(text).toContain('--auto');
    expect(text).toContain('--prompt');
    expect(text).toMatch(/reach the TUI unchanged/);
  });
});

describe('the flags the bridge refuses', () => {
  it('accepts --server, which now means what it means in opencode', () => {
    // ★ This used to be refused: "this tool IS the server the TUI talks to". With daemons that is
    // no longer true — a bridge runs on its own — so refusing the flag would be refusing the
    // design. `--standalone` keeps its refusal until it is implemented.
    const args = parseArgs(['--server', 'http://x.test']);
    expect(args.serverUrl).toBe('http://x.test');
    expect(parseArgs(['--server=http://x.test']).serverUrl).toBe('http://x.test');
    // `--standalone` is accepted now as well — a private bridge is a real thing to want once more
    // than one bridge can exist.
    expect(parseArgs(['--standalone', '--', 'a']).standalone).toBe(true);
  });

  it('does not let --server\'s URL become the workspace', () => {
    // Measured bug: the value fell through to the directory rule — `chdir '/repo' -> 'http://
    // example.com'`. The flag is accepted now, so this pins the part that never changed: the URL
    // is consumed as the server, and the directory still comes from its own argument.
    const args = parseArgs(['--server', 'http://example.com', '/work', '--', 'echo', 'hi']);
    expect(args.serverUrl).toBe('http://example.com');
    expect(args.directory).toBe('/work');
  });

  it('takes the joined form too', () => {
    const args = parseArgs(['--server=http://x.test', '/work', '--', 'a']);
    expect(args.serverUrl).toBe('http://x.test');
    expect(args.directory).toBe('/work');
  });

  it('leaves a run that names neither untouched', () => {
    expect(parseArgs(['--', 'a']).replacedFlags).toEqual([]);
  });

  it('never forwards --standalone to the TUI', () => {
    // It is OUR flag now: the bridge it asks for is the one this process already is. It must not
    // reach the opencode binary, which would try to start a second server of its own.
    const args = parseArgs(['--standalone', '/work', '--', 'a']);
    expect(args.standalone).toBe(true);
    expect(args.passThrough ?? []).not.toContain('--standalone');
    expect(args.directory).toBe('/work');
  });
});
