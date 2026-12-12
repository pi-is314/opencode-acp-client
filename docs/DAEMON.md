# The daemon: a bridge that outlives its terminal

> [中文版](DAEMON.zh.md)

`oc-acp-client -- <agent>` used to run the bridge inside the TUI's own process. That was fine while
the TUI was the only client and wrong the moment it was not: closing the terminal killed the desktop
connection and the browser page with it.

Now the bridge is a **daemon**, and the TUI connects to it. This page covers what changed, how the
processes relate, and what to use when.

---

## What runs

```
service                        one per machine — **every agent's bridge lives inside it**
 ├── port A -> qwen's   BridgeServer ──▶ qwen --acp
 ├── port B -> claude's BridgeServer ──▶ claude-agent-acp
 └── helper (opencode serve)    started only when someone wants the web UI
```

**One process, one port per agent.** That is the shape opencode itself has: its background server
is one process with one port; ours is one process with a port per agent.

`oc-acp-client service status` lists the service, the agents it serves, and the shared web-UI
helper below them — the helper being the one child with no agent name (`web UI helper  http://…`),
which nothing else could show: `ps` reports it as a bare `opencode serve`, indistinguishable from one
the user started themselves, and `pair` only prints agent bridges.

### Why this shape

**First it was one bridge inside the client's own process** (`oc-acp-client -- <agent>`) — close the
terminal and the desktop's connection and the browser page died with it.

**Then one daemon per agent**, with a supervisor owning the children. The bridge outlived the TUI,
but the shape did not match opencode's background server and there was a layer of process
bookkeeping nobody wanted.

**Now the service holds every bridge.** This was measured before it was built, not assumed: two
`BridgeServer`s in one process — two ports, two directories, two session maps — each reported its
own `location`, neither could see the other's sessions, and no reply crossed over. `BridgeServer`
keeps its state per instance and no code reads `process.cwd()`, so the isolation the old
daemon-per-process model got from the OS is already provided by the objects.

★ **The cost, stated plainly**: an agent crash used to kill its own daemon only; now it can take the
whole service. The service installs process-level guards for that — `unhandledRejection` and
`uncaughtException` are logged (naming the agent) and do **not** exit. They cannot catch a segfault
or an OOM kill; those remain the OS's to decide, and that limit is not being papered over.

### When the service dies, the bridges die

There is no child left behind. The bridges are in the service process, so its death takes them with
it — and `service.json`'s pid check tells the next client to start a new one. The old per-daemon
"poll `kill(ppid, 0)` every 500 ms and shut down when the parent is gone" logic is no longer needed
in this shape.

---

## How you use it

| Command | What it does |
|---|---|
| `oc-acp-client -- <agent>` | gets a daemon for that agent (starting a supervisor if there is none) and starts the TUI against it. **The daemon keeps running when the TUI exits.** |
| `oc-acp-client --server <url>` | attaches the TUI to a bridge that already runs (probed first, version mismatch is a warning) |
| `oc-acp-client --standalone -- <agent>` | a **private** bridge in this process: it ends with the TUI and never disturbs the supervisor's |
| `oc-acp-client serve -- <agent>` | the bridge in the foreground |
| `oc-acp-client service start` / `stop` / `status` | the supervisor: start it, stop it with everything it owns, or see which agents are being served |
| `oc-acp-client pair [-- <agent>]` | the supervisor password and a `?auth_token=` link per running agent |
| `oc-acp-client service status [-- <agent>]` | the supervisor, its agents, and every bridge record |
| `oc-acp-client service stop` | with a supervisor running, **`stop` takes the whole tree** |
| `oc-acp-client daemon -- <agent>` / `supervisor` | internal: what `service` starts, useful for debugging |

★ **`serve` is unchanged.** It still runs a server in the foreground, in this process:
every e2e script, every systemd unit and every "point the desktop at this URL" workflow depends on
it. Turning it into a daemon would have changed their meaning for nobody's benefit.

### What "the same agent" means

The daemon is keyed on the agent, so a second launch for the same agent attaches to the running one
instead of starting another (~150 MB each, measured).

The identity is the command as you typed it, **resolved** first: a bare name is looked up on `PATH`
and the result is `realpath`ed, so `qwen --acp` and `/opt/homebrew/bin/qwen --acp` are one agent and
a symlink and its target agree. Args are left exactly as typed.

Some cases no string rule can settle — a wrapper script and the program it wraps. Those get a name:

```bash
oc-acp-client --name qwen -- ./scripts/qwen-wrapper
```

---

## Upgrading

`oc-acp-client upgrade` **touches nothing that is running** — it runs the package manager and exits.
The files on disk changed; the processes did not. Every open TUI, desktop and browser keeps working,
running the old build.

The switch happens the **next time something needs the service**. A service already running is the
old version, so a version mismatch replaces the tree and says so:

```
0.0.1-old -> 0.3.0; restarting
```

★ **Only bridges the service started are stopped.** A bridge from `serve` or `--standalone` is
registered in the same table (so `ps` shows it) but its lifetime belongs to whoever started it, not
to the service. opencode draws the same line — its `ensure` only ever looks at the one record in
`service.json`, so a standalone server (a private child of one TUI) is invisible to it and is never
replaced by an upgrade. Records carry `supervised: true` for the ones the service may stop; anything
older, or without the marker, is left alone.

★ After the merge this is simpler still: the bridges inside the service are its own objects, so a
restart of the service replaces all of them.

---

## The web UI's helper

**`serve` serves the page** (`oc-acp-client serve`, like opencode's), and **nothing else changes until
somebody asks for it**: the first `GET /` asks the service to start one `opencode serve` and re-serves
the page from it. One helper serves every daemon, because what it serves — a compiled bundle — has
nothing to do with which agent is driving the session.

★ **The user used to start that `opencode serve` themselves** (`--web-proxy` + `--web-password`).
`--web-proxy` is now removed from the CLI entirely: `serve`/`--standalone` start their own helper, and
a service bridge asks the service. The internal `BridgeServer.webProxy` option remains for unit
fixtures. `--web-password` is still accepted as an internal/advanced parameter but is not in help.

The marker for "a supervisor started this" is `--cors oc-acp-client-helper://<supervisor-pid>`,
which appears on the helper's command line. `serve` rejects unknown flags, so a purpose-made one was
not an option, and **environment variables cannot be read back on Windows** (measured: `ps eww`
works on macOS and Linux; nothing does on Windows), which leaves the command line as the only place
that works on all three.

See [WEB-UI.md](WEB-UI.md) for the page itself.

---

## What is not here yet

- **One supervisor per machine, one daemon per agent.** Merging the daemons into one process that
  listens on several ports would change nothing for a desktop user (it already points at a URL per
  agent) and would turn every agent's crash into everyone's. It would also require a multi-tenant
  `BridgeServer`; today's shape reuses the single-tenant one unchanged.
- **Windows: solved, by not needing a Windows service.**

  The first attempt failed there for a reason worth keeping: a supervisor started from an SSH
  session goes down with the session's job object, and so does everything it started —
  `Start-Process`, `start /min cmd /c` and a scheduled task registered from that session all died
  with it.

  ★ The fix was already in opencode, and reading its source beat guessing: its background server is
  spawned with `stdin: "pipe"` and treats **EOF on that pipe as the end of its ownership lease**.
  The OS closes the write end on every kind of parent death — clean exit, SIGKILL, a closed terminal,
  a torn-down job object — so the child reads EOF and shuts down. No service, no administrator
  rights, no poll, no platform branch.

  Measured on both: on macOS `kill -9` the supervisor and the daemon is gone within a second; on
  Windows, a lease holder that `os._exit(9)`s takes its daemon with it (`/api/health` stops
  answering, the pid is gone).

  ★ **What the Windows tests do not cover, said plainly.** They were run over SSH, and an SSH login
  lands in **session 0** — the services session, with no `explorer.exe` and no interactive desktop
  (measured). Processes started there are reaped with the session, which is why every detach
  strategy failed before the pipe existed. A person runs `oc-acp-client` from a terminal on their
  own desktop, which is session 1, and that environment has not been exercised here. The pipe makes
  the failure mode safe either way — if the supervisor goes for any reason, the daemon follows — but
  "the daemon survives a desktop session" is **unverified**, not verified.
