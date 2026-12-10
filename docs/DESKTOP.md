# Driving opencode desktop from this bridge

> [中文版](DESKTOP.zh.md)

opencode desktop speaks the same HTTP/SSE surface as the TUI, so it can talk to this bridge
instead of to opencode's own server. **Everything about using the desktop — adding a server,
adding a project, opening a conversation, the terminal tab, `/agent`, the model picker — is the
desktop's own and is not described here.** This page covers only what belongs to the bridge: how to
start one for a desktop, what it can and cannot do in that role, and how to stop it.

---

## Start a bridge

```bash
oc-acp-client serve --port 8765 ~/project -- <agent command>
```

`serve` implies `serve`, so no terminal UI is drawn; the bridge prints one ready line
carrying the URL it is serving, and that is the address to point the desktop at.

| Flag | Why a desktop run needs it |
|---|---|
| `serve --port <n>` | picks the port; without it the bridge takes a free one and the address changes each run |
| `serve --hostname <addr>` | only when the desktop runs on **another machine** — see the warning below |
| `OPENCODE_ACP_CLIENT_LOG=<file>` | writes the request log somewhere you can read; there is no terminal to watch |

★ **One bridge drives one agent.** Sessions multiplex over a single ACP connection, and the bridge
lays out its state per agent. Two agents need two bridges on two ports, which is also how the
desktop shows two servers.

★ **`serve --hostname 0.0.0.0` has no authentication of its own, but `serve` always generates a
password** (recorded in `service.json`, overridable with `--web-password` /
`OPENCODE_WEB_PASSWORD`). Anything that is not this machine must present it — as `Authorization:
Basic` with the username `opencode`, which is the form the desktop's add-server dialog sends once
you type it into the **password** field. Keep the default host (`127.0.0.1`) for a desktop on the
same machine (loopback never presents the password), and when the desktop is on another machine use
an SSH tunnel or type the password in. "Use a pairing link" is the other spelling: it carries
`?auth_token=` and is what `oc-acp-client pair` prints.

★ **The CORS preflight is answered without the password, on purpose.** A browser never sends
`Authorization` on an `OPTIONS` preflight — it asks whether it may — so gating the preflight made
every authenticated call from the desktop's page impossible (`oc://renderer` is a different origin):
the preflight got `401` with no CORS headers, the browser refused the request that followed, and the
add-server dialog reported a connection failure with the correct password. The request the preflight
authorises still passes the password rule on its own credentials. Regression:
`tests/api-auth.test.ts` ("a browser client on another origin can authenticate").

---

## Launch the sandbox desktop

The original app is untouched: double-clicking **OpenCode** opens the normal desktop with the user's
own profile. The sandbox is reached only through this command:

```bash
oc-acp-client desktop [--root <dir>] [--no-open] -- <agent>
```

There is deliberately **no second icon**. The command is the sandbox's entry point: it prints the
agent's bridge URL, which is added once under **Settings → Servers** and then stored in the sandbox
profile, so later invocations of the same command reconnect to it.

The full isolation/proxy/shared-session contract is [DESKTOP-ISOLATION.md](DESKTOP-ISOLATION.md).

The sandbox uses upstream's `OPENCODE_DESKTOP_TEST_ROOT`: desktop's userData (tabs, project
selection, its own local service) and all four XDG roots live under the profile (default
`~/.opencode-acp-client/desktop`). The web-UI helper is given the **same config directory**
(`OPENCODE_ACP_CLIENT_HELPER_CONFIG`) but its own state/data under `<root>/acp/opencode`, because two
opencode servers must not share one SQLite database. So config/plugin panels mean the same thing in
the sandbox desktop and in the helper, while the user's real desktop / TUI configuration is never
read or written.

`--no-open` prepares everything and prints the launch line instead of spawning the app; `--root`
selects another sandbox; `OPENCODE_DESKTOP_BIN` overrides the app path. The isolated launch also asks
for channel `local` (49375) so it does not collide with the usual `latest` (49374), and disables
`opencode://` registration.

Caveats: `OPENCODE_DESKTOP_TEST_ROOT` is an upstream test switch (pin the desktop version you
support); the service must be running for the desktop's server entry to work (the command starts it;
`oc-acp-client service start` starts it alone); add the server once per profile.

## What the bridge answers for a desktop

The TUI exercises a narrow part of the surface; the desktop decodes more of it, and the difference
is where the defects were. All of these are implemented, and each has a story — see the commit
history around `318a5e7`:

| Route | What the desktop does with it |
|---|---|
| `/api/project` | builds the project tree. The published `Project` is `{id, canonical, sandboxes, time}` **with `additionalProperties: false`**, and a real `opencode serve` 2.4.1 sends exactly those four (measured). ★ The desktop's own type is `Partial<Project> & {worktree: string}` and it reads `sandboxes` unguarded, so desktop support needs `worktree`/`directory`/`expanded` on top — which the schema forbids, so they arrive as a registered exception in `scripts/check-openapi.py`'s ALLOWED table, together with the desktop work. **They are deliberately not in this build** (see that table's note); on this branch the desktop can add the server but the project list is the spec's four fields |
| `/api/config` | reads the config document; an empty array is valid JSON and still broke session creation |
| `/api/session` | lists conversations; a session needs a `model` for the desk to decode it |
| `/api/model` | fills the model picker |
| `/api/agent` | lists the ACP modes as agents |
| `/api/health` and `/api/info` | the "Add server" card probes both |

★ **A client that renders less is not a client that is easier to satisfy.** The TUI ignored
`sandboxes`; the desktop read it unguarded and threw. When a route is added or a field changes,
check it against a real `opencode serve` before assuming the bridge's answer is complete.

---

## Stopping it

A bridge started with `serve` serves whoever connects, so **nothing tells it when the
desktop closes** — it keeps running, with its agent, until you stop it.

```bash
oc-acp-client service status            # the bridges running right now: pid, state, age, agent, directory, URL
oc-acp-client service stop          # the only live one; refuses and lists them when several are running
oc-acp-client service stop <pid>    # that one
oc-acp-client service stop --all    # every live one
oc-acp-client service status forget records whose process is already gone
```

★ **`stop` sends SIGTERM and waits for the exit.** The bridge's own shutdown closes the server,
forgets its record and **kills the agent it spawned**. A SIGKILL skips all three, and the agent
survives as an orphan holding the workspace lock — which is what makes a later `session/load` fail
with "Internal error" while the new bridge's own log looks healthy.

★ `ps` shows `stale` for a record whose process is gone (a crash, a `kill -9`, a reboot). Those are
harmless but they accumulate — one per crashed run — and `service status` skips the dead ones.

---

## What a desktop conversation looks like in the bridge

Nothing special: the desktop is one more client of the HTTP surface, so a turn behaves as it does
in the TUI. Two things are worth knowing when reading the bridge's log:

- **The desktop sends its own `session.agent` before every prompt** once it has a selection, so
  `[bridge] mode -> …` lines appear where the TUI would show nothing.
- **It subscribes to `/api/event` and reconnects after a pause**; several `GET /api/event` lines in
  a row are a reconnect, not a leak.

---

## The harness

`scripts/e2e-desktop.mjs` drives a **source** build over CDP and is not part of `pnpm verify` — it
needs the opencode repository next to this one, and it starts an Electron app. It covers the paths
this page does not describe (adding a server, opening a conversation, a tool card, the agent
picker, the plan surface) because those are the desktop's own; the reason it exists is to prove the
bridge answers them.

```bash
node scripts/e2e-desktop.mjs            # the conversation path
MODE=permission node scripts/e2e-desktop.mjs   # the approval dialog, which blocks a turn
```

`BRIDGE_HOST` is required: the harness binds the bridge to a **non-loopback** address on purpose,
because the desktop's project picker is the in-app dialog only for a server that is not
`localhost`/`127.0.0.1` (for those it opens a native macOS panel, which CDP cannot drive). That also
means the bridge is serving under its password rule, so the harness picks one itself
(`BRIDGE_PASSWORD`, default `desktop-e2e-pw`), starts the bridge with it, types it into the
add-server dialog, and signs its own probes with it. Before that, the run failed at its first
`POST /api/session` with `401`. A bridge started some other way can be used with
`BRIDGE_PASSWORD=<its password>`.

★ It runs against the **dev** desktop only (`ai.opencode.desktop.dev`); the installed app is never
touched.
