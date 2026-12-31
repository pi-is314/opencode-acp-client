# Where our command surface differs from opencode's

> [中文版](UPSTREAM-DELTAS.zh.md)

The command surface is meant to mirror opencode's: same words, same flags, same meanings. This page
is the register of every place it **deliberately does not**, with the reason and what a user will
notice. [COMMAND-DESIGN.md](../COMMAND-DESIGN.md) holds the design and the decisions behind it;
this page holds only the deltas, so "is this a bug or a decision?" has one answer to look up.

★ **Read this before reporting a divergence as a bug**, and add a row here whenever one is
introduced on purpose. An entry that has no measurement or no reason is not a decision, it is drift.

★ **The standing audit lives at the bottom of this page** — every subcommand and flag of opencode
v2.4.1, each with one of three outcomes: aligned, refused by name, or absent. When opencode ships a
new release, that table is what to re-run against `--help`; it is the checklist, and the numbered
register above is only the interesting part of it.

---

## The one structural cause

Almost every row below comes from a single fact: **ACP is one connection per agent program**, and the
agent is a separate process that owns its own session store.

opencode's background server **is** the agent — sessions live in one SQLite database
(`~/.local/share/opencode/opencode-local.db`, measured 15 MB on this machine), and every server
process reads that same file. Its `--standalone` therefore means "a server that does not talk to the
background one", not "a separate world".

Here the agent is outside us. A bridge holds an ACP connection to one agent program; the
**conversations live in the agent's own store**, and the bridge keeps only the id pairing in
`sessions.json`. So a second bridge is a second agent process, and an agent backend allows one writer
per session.

---

## The register

| # | opencode | us | Why | What a user notices |
|---|---|---|---|---|
| 1 | `--session/-s <id>` **creates** the session when the id is unknown | `-s <id>` must exist in `sessions.json`, and must not be given `-- <agent>` | The agent is fixed by the session, and only the map knows which one. A made-up id has no agent to drive, and inventing one is how an empty tab wearing a real conversation's name happened before. | `-s` on an unknown id fails with "not in the session map; start a new session with `-- <agent>`" instead of silently opening a blank conversation. |
| 2 | `--standalone -s <id>` works; `-s` alone names the session | `--standalone -s <id>` works **because** the map supplies the agent; a bare `--standalone` still requires `-- <agent>` | A private bridge must know whom to drive. `-s` already answers that (`agent: {command, args}` in the map), so the requirement is "an agent is known", not "an agent was typed". | Identical to opencode for `--standalone -s`; a bare `--standalone` refuses, where opencode would start a server with no agent at all. |
| 3 | `--standalone` = a server that skips the background service; **conversations are shared** through the db | `--standalone` = a **separate agent process** with its own in-memory state | See "the one structural cause". There is no shared store to join: the conversations are the agent's. | A `--standalone` launch costs another agent process (~150 MB), and **the same session cannot be open in two bridges at once** — the second `session/load` gets `Internal error` from a one-writer backend. |
| 4 | `-s <id>` alone opens that session | Some commands take `-- <agent>`; `-s`/`-c` **refuse** it | One client, one agent: the session fixes the agent, so passing a command alongside is either redundant or the old ambiguity. | `oc-acp-client -s ses_x -- qwen --acp` is an error, not a preference. |
| 5 | One background server, one port | One **service** process, **one port per agent** (`service.json` → `agents`) | Same cause: a port is an ACP connection. | `service status` lists several URLs where opencode prints one. |
| 6 | `serve` starts the server that owns everything; **it runs with no arguments at all** (measured: `server listening on http://127.0.0.1:4096`) | `serve` is a foreground bridge **for one agent** (`serve ... -- <agent>`); **without an agent it prints help and exits 0** rather than answering | Same object as a bridge inside the service, just run directly - and a bridge needs an ACP peer. opencode does not, because its server *is* the agent. | `oc-acp-client serve &` in a script "succeeds" (exit 0) and starts nothing, so whatever waited for the port fails later; the same line with opencode leaves a listening port. |
| 7 | Session store: `opencode-local.db` | `sessions.json` (id pairing only) | The conversations belong to the agent. The file records only what the client was shown, the agent's id behind it, the directory, and the command that created it. | Deleting `sessions.json` loses the tabs, **not** the conversations — the agent still has them, and a new id can find them through its own store. |

---

## Deltas that are gone

**`--web-proxy` / `--web-password` (v0.3.x, removed once the service was unified)**

opencode's `serve` **is** the web server — the page is in its binary — so it has no parameter for
"where does the page come from". We had two, because our bridge was not that server and borrowed the
page. They were the only flags in the help that opencode does not have.

`serve` serves the page by default now: the service starts an `opencode serve` for the bytes (a
standalone `serve` starts its own), picks the port itself, generates the password per run and records
it as `service.json`'s `password`. **`--web-proxy` is removed from the CLI**; only the internal
`BridgeServer.webProxy` fixture option remains. `--web-password` is still accepted as an internal
parameter, but neither appears in help.

**The result: the help no longer contains a single flag that opencode does not have.**

---

## The full audit, subcommand by subcommand

opencode v2.4.1's surface was enumerated with `--help` on every subcommand and compared with ours.
Three outcomes are possible per row, and only one of them is allowed to be silent:

- **aligned** — same word, same meaning;
- **refused by name, with the reason** — we do not implement it, and saying so is the answer;
- **absent** — opencode has it and we do not, and the command does not exist here at all.

### Subcommands

| opencode | us | Outcome | Why |
|---|---|---|---|
| `upgrade` / `update` | ✅ | aligned | — |
| `serve` | ✅ | aligned | incl. `--service`, which is how opencode starts its own background server |
| `service start` / `restart` / `status` / `stop` | ✅ | aligned | `restart` is stop-then-start |
| `service get` / `set` / `unset` | ✅ | upstream's own handlers | These are now opencode's handlers, compiled from a pinned upstream checkout at build time (`.upstream/`, fetched by tag + sha256; nothing is copied into this repository). Output, validation, `set env` positionals, the password redaction and the stop-before-write rule are upstream's. `disabled` is honoured (a launch refuses to auto-start when set). Bare `service` commands refuse `-- <agent>`, extra words and unrelated flags rather than silently ignoring them (upstream's parser accepts some of these and ignores them; a word that changes nothing is a bug here). Deliberate deltas: `port` means the **service's own** port (as upstream), while per-agent ports are the `ports` extension; `remote` is per-agent routes (an upstream single route cannot address several bridges); the service supervisor is upstream's `@opencode/client` `Service` (POSIX stop included); the Windows stop keeps our tree-kill because SIGTERM there skips the shutdown handler; both extensions live in `service-extras.json`, while upstream's config stays schema-valid at `<state>/config/service.json` (the old `service-config.json` is migrated once). |
| `session list` | ✅ | aligned | — |
| `session sync -- <agent>` | ✅ | added | explicit one-shot `session/list` import into `sessions.json` (`--dry-run`, `--match`, `--exclude`, `--limit`, `--directory`, `--json`); avoids auto-adopting private agent sessions inside `GET /api/session` |
| `session delete` / `export` / `import` | ❌ refused | not implemented | they manage **opencode's** session store, not the agent's |
| `pair` | ✅ | aligned | prints one link per agent, because we serve several |
| `acp`, `api`, `debug`, `auth`, `mcp`, `plugin`, `models`, `stats`, `mini`, `run`, `reload`, `machine`, `uninstall` | — | absent | every one of them operates on opencode's own server and data; this product has neither |

**Refused is not the same as absent.** A name opencode ships and we do not is answered with a
sentence saying so — the alternative, forwarding it, would have opencode answer about *its* server,
which is a different product answering a question nobody asked.

### Flags

| opencode | us | Outcome | Why |
|---|---|---|---|
| `--standalone`, `--server`, `--auto`, `-c`, `-s`, `--prompt` | ✅ | aligned | — |
| `--log-level`, `--print-logs` | ✅ | aligned | the latter requires `--standalone` upstream too |
| `serve --service` | ✅ | aligned | how the background service is started |
| `serve --stdio` | ❌ refused | not implemented | speaks the API over stdio; this bridge **is** the HTTP surface the TUI talks to, and a second transport is not implemented |
| `pair --url <base>` | ✅ | added | builds the links against an address you reach (a proxy, your own tunnel) |
| `pair --remote` / `service set remote` | ✅ | added | same provider SDK as upstream (`@opentunnel/client` + its `effect@4` peer): the service dials OUT and the provider forwards `127.0.0.1:<agent port>`. Differences: one tunnel carries a route PER AGENT (this service hosts several bridges), each derived as `sha256(salt + agent)` from a salt in `service-config.json`, so an address survives a restart; `service status` prints the address under its agent, and `pair --remote` prints the tokenised link. ★ The public address is a bearer credential: the tunnel terminates in our own process, so a tunneled request arrives as loopback and does not meet the password rule — treat the URL like a password. `--yes` / `-y` stay refused (they answer a prompt this CLI does not have). |
| `--completions <bash|zsh|fish|powershell|sh|pwsh>` | ✅ | aligned | same shell names and static-script shape; the command data is this product's (opencode's script would advertise commands we refuse) |
| `--wizard` | ❌ refused | not implemented | opencode's command builder, not the TUI's |

### Layout

| | opencode | us | Note |
|---|---|---|---|
| log files | `<data>/log/<timestamp>.log` | `<state>/log/<timestamp>.log` | same idea: one file per run, the name sorts, `ls -t \| head -1` is the newest. Ours lives in a temp-adjacent state dir because it holds our session map too |
| service record | `service.json` | `service.json` | opencode's five fields verbatim, plus `agents` — see the register above |
| configuration | `XDG_CONFIG_HOME` | **the same files** | deliberately NOT redirected: a TUI setting is one edit away from applying to both clients |

---

## Things that look like deltas but are not

- **`-- <agent>`.** opencode has no such flag because its agent is built in. Everywhere else the
  surface is the same word for the same meaning.
- **`pair` and `service status` printing several agents.** opencode's `pair` prints one link because
  it serves one thing; ours prints one per agent it is serving. Same command, the answer has more
  parts.
- **`--print-logs` requiring `--standalone`.** opencode's own help says the same
  ("server logs require `--standalone`").

---

## Adding a row

A new row needs three things, or it is not a decision:

0. ★ **checked against the source, not against memory.** The numbered rows were audited by
   enumerating `--help` on every subcommand of the real binary (v2.4.1) and reading
   `packages/cli/src/` for the parts help does not print — how its service is started
   (`serve --service`), what `Mode` it has. A remembered difference is how `supervisor` survived
   here for months while opencode had never had the word;

1. **the opencode behaviour**, measured — quote the command and its output, or the source line;
2. **ours**, and why the difference is forced (not preferred);
3. **what a user notices**, in terms of what they see or what stops working.

If the difference is not forced — if it is a preference — argue it in
[COMMAND-DESIGN.md](../COMMAND-DESIGN.md) instead. This page is the record of what *cannot* match,
not of what we chose not to.

| Tabs are grouped by `cwd` (`tui.json` → `tabs.scope`, default `"cwd"`) | ✅ | aligned | `-s <id>` resolves the session GLOBALLY (as `findSession` does upstream) and the API `location` becomes the session's own directory, while the tab is filed under the directory the command was typed in (`paths.cwd`). Measured upstream: `app.tsx` sets `cwd: process.cwd()`, `session-tabs.tsx` keys `store.cwd[paths.cwd]`. **Not a defect — the launcher prints a note naming both directories**, because the behaviour is right and reads as a bug the first time. |
