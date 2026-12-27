# opencode-acp-client

> 中文版：[README.zh.md](README.zh.md)

<img src="docs/images/home-screen.png" alt="The opencode v2 TUI, driving an ACP agent" width="640">

Use the **opencode v2 TUI** as the interface, driving **any ACP agent** (a terminal
**[ACP](https://agentclientprotocol.com) client**).

```
opencode v2 TUI ──HTTP + SSE──▶ opencode-acp-client ──ACP stdio──▶ any ACP agent
   (the interface)
                                  (the ACP client)
                                                                   dsh --profile acp /
                                                                   opencode acp / qwen --acp /
                                                                   claude-acp / codex-acp /
                                                                   gemini --acp / agy acp /
                                                                   pi-acp …
```

**Who it is for**: people who like the opencode v2 TUI — who have learned its keybindings, its
command palette, its session tabs — and want to keep using that interface while driving an agent
that is **not** opencode's own.

## If you already use opencode v2

The command surface is opencode v2's **word for word**, with **one** addition: every command that
starts a context takes `-- <acp agent>` at the end, because there is no built-in agent here. Learn
that one rule and everything you already type keeps working.

| you type today | here |
|---|---|
| `opencode` | `oc-acp-client -- dsh --profile acp` |
| `opencode serve` | `oc-acp-client serve -- qwen --acp` |
| `opencode -c` / `opencode -s ses_…` | `oc-acp-client -c` / `oc-acp-client -s ses_…` — **no `--`**: the agent comes from the session map |
| `opencode service start\|status\|restart\|stop` | identical |
| `opencode pair` | identical (one link per agent, because we serve several) |
| `opencode upgrade`, `session list`, `--server`, `--standalone`, `--auto`, `--prompt`, `--log-level` | identical |

Commands that operate on **opencode's own** server/data (`models`, `api`, `mcp`, `plugin`, `debug`,
`auth`, `session delete|export|import`, …) either do not exist here or are refused **by name with the
reason** — forwarding them would have opencode answer about *its* server, which is a different product.
The row-by-row register is [docs/UPSTREAM-DELTAS.md](docs/UPSTREAM-DELTAS.md).

## The bridge is a resident daemon

`oc-acp-client -- <agent>` does **not** run the bridge inside the TUI's process. It ensures a
background **service** — one process, one bridge per agent, each on its own port — and attaches the
TUI to it:

- **Closing the terminal does not end the conversation.** The agent and its sessions keep running;
  `-s <id>` / `-c` reattach from a new terminal. That is the difference between "an ACP client"
  and "a TUI that happens to speak ACP".
- `service start | status | restart | stop` manage it. `restart` puts every agent back on the port its
  clients are retrying; an attached TUI reconnects, replays the session over ACP and keeps working —
  measured, and now a gate mode (`service-restart`).
- `pair` prints the service password and a tokenised link per agent.
- **`--standalone` opts out**: a private bridge inside the launcher process, for one TUI, gone when
  that TUI exits. That is the pre-daemon (0.3.1) behaviour, kept for exactly that use; its sessions
  still land in the shared map, so they can be resumed by the service later.

## Install

### 1. Install opencode v2 first

This tool **does not ship the TUI**; it drives an **opencode v2** you install yourself
(`>=2.0.0`; the latest release is recommended). **Skip this step if you already have it** (confirm
with `opencode --version` — it must be v2.x); otherwise install it from **<https://opencode.ai/>**,
where every platform's instructions live.

### 2. Install this tool

Needs **Node ≥ 20**.

```bash
# Option 1: from npm (recommended — you get a prebuilt package)
npm install -g opencode-acp-client

# Option 2: straight from source (point at the Git repository; npm fetches and builds it)
npm install -g git+https://github.com/pi-is314/opencode-acp-client.git
```

Two command names are installed, pointing at the same entry: **`opencode-acp-client`** (the
primary name) and **`oc-acp-client`** (a short alias).

When the TUI is not on `PATH`, point at it with `$OPENCODE_BIN`; the version is checked at
startup and reported rather than guessed.

## Use

```bash
oc-acp-client -- dsh --profile acp
oc-acp-client -- opencode acp
oc-acp-client -- agy acp
oc-acp-client -- qwen --acp
```

The commands above are examples. **This client works with any ACP-compatible agent**; the list below only shows agents our test scripts have driven, not the support boundary:

[codex-acp](https://github.com/agentclientprotocol/codex-acp),
[claude-acp](https://github.com/agentclientprotocol/claude-agent-acp),
[pi-acp](https://github.com/svkozak/pi-acp),
[gemini --acp](https://geminicli.com/),
[copilot --acp](https://docs.github.com/en/copilot/how-tos/copilot-cli),
[qodercli --acp](https://qoder.com/cli) (plus the CN build, [qoder.cn/cli](https://qoder.cn/cli)),
[kimi acp](https://www.kimi.com/code),
[hermes acp](https://hermes-agent.nousresearch.com/),
[kiro-cli acp](https://kiro.dev/docs/cli/acp/) and
[kit acp](https://github.com/speakeasy-api/kit#install). For a broader directory of ACP-compatible agents, see <https://agentclientprotocol.com/get-started/agents>.

**Resuming a session:**

```bash
opencode-acp-client -c                  # the most recent one in this directory
opencode-acp-client -s ses_xxxxx        # a specific session
```

`-s` / `-c` do **not** accept `--` with an agent command — which agent to use comes from the session map,
and the CLI starts it for you. Where do session ids come from? The `Continue` line printed when the TUI
exits has been rewritten into a command you can paste:

<img src="docs/images/at-exit.png" alt="The Continue line the TUI prints on exit" width="640">

Alternatively:

```bash
python3 scripts/list-sessions.py            # the newest 20: id, age, title, directory
python3 scripts/list-sessions.py my-project # filter by title/directory/id substring
```

**One client serves one agent.** That is by design, not a gap: the model/provider belong to the
agent, and mixing two agents' tabs into one TUI is exactly where "the new tab shows the other
agent's models" came from. So the TUI's tab layout is isolated per agent
(`~/.opencode-acp-client/opencode/<agent-slug>/`), and a session belonging to another agent is
refused (`404`). `--` is for a **new** session only.

★ `serve --hostname 0.0.0.0` accepts connections from other machines and **has no authentication**;
keep the default `127.0.0.1` unless you know the network is trusted.

### The bridge runs in the background

`oc-acp-client -- <agent>` attaches the TUI to a **service** — one background process that serves
each agent on its own port — so closing the terminal does not end the conversation; an hour later
`-s <id>` still reattaches:

```bash
oc-acp-client -- qwen --acp          # TUI + a service that outlives it
oc-acp-client service status         # what is running: the service, each agent, their URLs
oc-acp-client service stop           # stop the service and every agent inside it
```

The shape is opencode's: one background server, `--standalone` for a private one, `serve` for a
server in the foreground. The difference is `agents` — ACP is one connection per agent program, so
this service answers on one port per agent instead of a single port.

**`serve` is unchanged** — it still runs a server in the foreground, which is what scripts
and systemd units expect. Use it, or `--standalone`, when you want the bridge tied to one process.

A second launch for the same agent reuses the port it already has instead of starting another
(~150 MB each). The agent is identified by the command you typed, resolved first, so `qwen --acp`
and `/opt/homebrew/bin/qwen --acp` are one agent; `--name` settles the cases no rule can (a wrapper
script and its target). See [docs/DAEMON.md](docs/DAEMON.md).

## Web UI and desktop

The bridge serves opencode v2's **Web UI** and accepts **opencode desktop** as clients. In everyday
use you can think of this as opencode v2's usage model: the interface, session, project, permission,
model and agent semantics are the same. The extra rule is the same one as with the TUI — this product
has no built-in agent, so a bridge needs your ACP agent at the end of its command.

### Web UI

The Web UI is opencode v2's browser interface; the bridge reuses the page bundle from a real
`opencode serve` and serves it from the bridge's own origin. It is available through **`serve`**
(and through the per-agent bridge managed by the service), not through the terminal TUI:

```bash
# Start the API + Web UI with an ACP agent
oc-acp-client serve --port 8765 ~/project -- qwen --acp
# Open http://127.0.0.1:8765/ in a browser
```

You can also browse an agent that is already running under the service. `oc-acp-client service status`
prints each agent's URL; `oc-acp-client pair -- <agent>` prints a ready-to-open, authenticated link
(with `?auth_token=`) for that agent's bridge. In both cases the page's `/api/*` calls go to **our
bridge**, not to the helper opencode process.

The Web UI is the same interface as opencode v2's web UI, but there are a few product-specific
points to remember:

- **One agent per bridge.** ACP has one connection per agent program, so a bridge serves one agent.
  Run another bridge on another port for a second agent (or use its service URL from `service status`).
- **The bridge owns authentication.** Keep the default `127.0.0.1` for same-machine use. If the port
  must be reached from another machine, use an SSH tunnel or put a reverse proxy in front; if you use
  `serve --hostname`, set `--web-password` (or `OPENCODE_WEB_PASSWORD`) as required. A
  `?auth_token=` link from `pair` is the browser login form of the same password.
- **The page needs opencode v2.** The helper must be a real opencode v2 binary; a v1 `opencode` is
  rejected with its version in the error instead of showing a blank page.
- The bridge does **not** implement opencode's own service/data commands such as `models`, `api`,
  `mcp`, `plugin`, `debug`, `auth`, or `session delete|export|import`; they are refused by name when
  their meaning would be opencode's server instead of the ACP agent.

### Desktop

opencode desktop speaks the same HTTP/SSE surface as the TUI, so the usage model is the same:
start a bridge, point the desktop at its URL, and use the desktop's own project, session, model,
agent and permission UI as usual.

```bash
# Persistent bridge for the desktop (or simply use `service status` to find an existing one)
oc-acp-client serve --port 8765 ~/project -- qwen --acp
```

For an **isolated sandbox desktop**, use the bridge's desktop command instead of the original app:

```bash
oc-acp-client desktop [--root <dir>] [--no-open] -- <agent>
```

It launches the same opencode desktop binary with an isolated profile (userData and XDG state/data/
config/cache are under `~/.opencode-acp-client/desktop` by default), starts the agent's bridge, and
prints the URL to add once in **Settings → Servers**. Double-clicking the original OpenCode app still
opens the normal desktop and is not touched. Within the sandbox, the bridge and desktop share the
config directory, while the bridge owns the ACP session state.

The points that differ from the original opencode v2 usage are:

- **A bridge is per agent, not per opencode server.** `serve -- <agent>` serves one ACP agent;
  a second agent needs a second bridge/port. `oc-acp-client desktop -- <agent>` starts the service
  and the matching bridge for you.
- **The sandbox is opt-in.** `oc-acp-client desktop` is the isolated profile. Adding a server in the
  desktop is desktop's own UI; the bridge prints the exact URL to use and starts the service it needs.
- **Authentication is the bridge's password rule**, not opencode's local service rule. Loopback is
  password-free; a non-loopback desktop needs the password in the add-server dialog, an SSH tunnel,
  or a pairing link from `oc-acp-client pair`.
- **Stopping is explicit.** A bridge does not exit when the desktop window closes; use
  `oc-acp-client service status` / `service stop` (or stop the specific PID/agent) to end it and its
  agent.

For the complete contracts, see [docs/WEB-UI.md](docs/WEB-UI.md),
[docs/DESKTOP.md](docs/DESKTOP.md) and [docs/DESKTOP-ISOLATION.md](docs/DESKTOP-ISOLATION.md).

## Common options

| Option | Meaning |
|---|---|
| `<directory>` | the working directory (opencode's spelling; `--directory` / `-C` also forward to the TUI) |
| `-s <id>` / `--session <id>` | resume that session |
| `-c` / `--continue` | resume the most recent session in this directory |
| `serve` | serve the HTTP/SSE surface only, without the TUI |
| `serve` | be the bridge in the foreground (no TUI). Takes opencode's `--port` / `--hostname` / `--cors`; `serve` / `serve --hostname` still work as its old spellings |
| `serve --port <n>` | pin the port and run no TUI — the old name for `serve`, still accepted |
| `--server <url>` | attach the TUI to a bridge that is already running |
| `--standalone` | run a private bridge in this process, instead of the shared service |
| `OPENCODE_ACP_CLIENT_LOG=<path>` | where the bridge log goes |
| `$OPENCODE_BIN` | the opencode v2 binary |

**These are the only options that reach the TUI** (with opencode v2's own semantics, not ours):

| Option | How it reaches the TUI |
|---|---|
| `--auto` | forwarded verbatim (auto-approve permissions that are not explicitly denied) |
| `--prompt <text>` | forwarded verbatim (prefill the composer) |
| `--print-logs` | forwarded verbatim |
| `--log-level <level>` | forwarded verbatim |
| `-c` / `--continue` | forwarded verbatim — the TUI reads its own remembered session list |
| `-s <id>` / `--session <id>` | **the bridge resolves it first**: it accepts the `ses_…` you were shown, then hands the TUI a `--session` |

`--server <url>` and `--standalone` are ours and are **not** forwarded:

| Flag | What it does |
|---|---|
| `--server <url>` | attach the TUI to a bridge that is already running. It is probed first (one `/api/health`, 5 s) so a typo says `could not reach a bridge at …` instead of filling the screen with failures. A different opencode version is a **warning**, not a refusal — as in opencode. The password, if the bridge wants one, comes from `OPENCODE_PASSWORD`. |
| `--standalone` | run a **private** bridge in this process instead of the shared service's. It ends when the TUI does, and it never touches the shared one — so a machine already serving an agent is undisturbed. Refused together with `--server`. |

Nothing else goes to the TUI: subcommands like `auth`, `plugin` and `upgrade` pass straight through
to the opencode **binary** instead (see below).

`--help` prints opencode v2's own help first, then this tool's section.

**Subcommands**: `models` / `api` / `session` go through the bridge (the answer belongs to the
agent you attached); the rest (`auth`, `plugin`, `upgrade`, `debug`, …) pass straight through to
opencode.

Our own subcommands, all of them about the background service:

| Command | What it does |
|---|---|
| `serve` | the bridge in the foreground (what `serve` used to be) |
| `service start` / `stop` / `status` | manage the service that owns every agent's bridge. `status` is where you see which agents are being served, and on what port |
| `pair [-- <agent>]` | print the service password and a `?auth_token=` link per running agent |
| `ps [-- <agent>]` | the bridges running right now |
| `stop [<pid> \| --all]` | stop them (with the service running, `stop` takes every bridge it owns) |
| `session list [-- <agent>]` | the conversations this tool remembers (`session list` and `ls` are aliases) |
| `upgrade` | update this package |

Filtering by agent is `-- <agent>`, matched **exactly**, on `ps`, `session list` and `pair`. It used to
accept a fragment (`--agent kimi` finding `kimi acp`), which matched `acp` against every agent at
once; `--agent` is now refused with that explanation, and `grep` does partial matching better.

## Platforms and versions measured

The **whole gate** (typecheck, unit tests, the 52-probe OpenAPI check, and every real-TUI mode in
tmux) has run on **macOS** and on **Debian 12**: **v2.0.0, v2.1.0, v2.2.0, v2.3.0** on both,
plus intermediate releases such as v2.2.7 on macOS. Windows runs typecheck and the unit tests;
its TUI is not measured (no tmux). Sixteen releases are recorded one row each in
[docs/COMPAT-OPENCODE.md](docs/COMPAT-OPENCODE.md).

## Docs

- [docs/DETAILS.md](docs/DETAILS.md) — files it writes, what a resumed session looks like, design rules, known gaps
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — the process model and one turn end to end
- [docs/PROTOCOL.md](docs/PROTOCOL.md) — the opencode v2 surface we implement
- [docs/ACP-MATRIX.md](docs/ACP-MATRIX.md) — the ACP method matrix, event variants, deliberate deviations
- [docs/ACP-COMPAT.md](docs/ACP-COMPAT.md) — the runtime capability degradation rules
- [docs/COMPAT-OPENCODE.md](docs/COMPAT-OPENCODE.md) — version policy and the per-release record
- [docs/WEB-UI.md](docs/WEB-UI.md) — how the bridge serves the opencode web UI
- [docs/DESKTOP.md](docs/DESKTOP.md) — using opencode desktop with the bridge
- [docs/DESKTOP-ISOLATION.md](docs/DESKTOP-ISOLATION.md) — the isolated desktop sandbox
- [docs/SESSION-LIFECYCLE.md](docs/SESSION-LIFECYCLE.md) — sessions, the map, the resume paths
- [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) — development notes and the traps
- [AGENTS.md](AGENTS.md) — the entry point for developing this repository

## License

[Apache-2.0](LICENSE). This project launches the opencode v2 binary as a separate process and
talks to its published HTTP API; it **links no third-party source**, so the licence stands on its
own.
