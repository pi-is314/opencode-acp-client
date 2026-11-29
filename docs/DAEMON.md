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
supervisor                     one per machine
 ├── daemon  (qwen --acp)      one per agent, its own port
 ├── daemon  (claude)          …
 └── helper  (opencode serve)  started only when someone asks for the web UI
```

`oc-acp-client ps` shows the supervisor and the agents it drives above the bridge table.

**The supervisor owns the children.** That is the whole reason it exists: "who stops everything",
"who starts the web-UI helper", and "what happens to an agent when its daemon dies" each become a
process-table scan with a different answer on every platform when nothing owns the children.

### The daemon does not outlive its supervisor

A supervisor that is SIGKILLed would otherwise leave its daemons running — and an orphan holds the
workspace lock that makes the next `session/load` fail with "Internal error" while every log looks
healthy. Each daemon therefore watches its parent (`kill(ppid, 0)` every 500 ms) and shuts itself
down through the normal signal path, which disposes the agent.

Verified: `kill -9` on the supervisor, daemons gone within a second; SIGTERM, all three gone
together.

---

## How you use it

| Command | What it does |
|---|---|
| `oc-acp-client -- <agent>` | gets a daemon for that agent (starting a supervisor if there is none) and starts the TUI against it. **The daemon keeps running when the TUI exits.** |
| `oc-acp-client --server <url>` | attaches the TUI to a bridge that already runs (probed first, version mismatch is a warning) |
| `oc-acp-client --standalone -- <agent>` | a **private** bridge in this process: it ends with the TUI and never disturbs the supervisor's |
| `oc-acp-client serve -- <agent>` | the bridge in the foreground (`--bridge-port` is its old name and still works) |
| `oc-acp-client service start` / `stop` / `status` | the supervisor: start it, stop it with everything it owns, or see which agents are being served |
| `oc-acp-client pair [-- <agent>]` | the supervisor password and a `?auth_token=` link per running agent |
| `oc-acp-client ps [-- <agent>]` | the supervisor, its agents, and every bridge record |
| `oc-acp-client stop` / `stop <pid>` / `stop --all` | with a supervisor running, **`stop` takes the whole tree** |
| `oc-acp-client daemon -- <agent>` / `supervisor` | internal: what `service` starts, useful for debugging |

★ **`--bridge-port` is unchanged.** It still runs a server in the foreground, in this process:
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

`oc-acp-client upgrade` **does not touch anything that is running** — it runs the package manager and
stops there. The files on disk change; the processes do not. Every open TUI, desktop and browser keeps
working, on the old build.

The switch happens the next time something needs a supervisor. A supervisor that is already running
is still the old build, and every daemon it starts inherits that, so a version mismatch stops the
tree and starts a new one, saying so:

```
0.0.1-old -> 0.3.0; restarting
```

★ And on that same start, **daemons a supervisor started** and recorded under a different version
are stopped first. Not housekeeping: a backend allows one writer, so an old daemon still serving the
agent makes the new one's `session/load` answer `Internal error` — measured, with a 19-hour-old
bridge holding a session the new build was asked to resume.

★ **Only daemons.** A `serve` or `--standalone` bridge registers in the same table (so `ps` shows
it) but is not the supervisor's to stop: whoever started it owns its lifetime. opencode draws the
same line — its `ensure` only looks at the one record in `service.json`, so a standalone server, a
private child of one TUI, is invisible to it and is never replaced by an upgrade. The record carries
`supervised: true` for the ones a supervisor may stop; anything older, or anything without the flag,
is left alone.

★ The stop is the ordinary shutdown, awaited: SIGTERM, the children get it. Killing it outright
would leave daemons — and their agents — behind.

---

## The web UI's helper

`--web-password` (or `OPENCODE_WEB_PASSWORD`) turns the page on, and **nothing else changes until
somebody asks for it**: the first `GET /` asks the supervisor to start one `opencode serve` and
re-serves the page from it. One helper serves every daemon, because what it serves — a compiled
bundle — has nothing to do with which agent is driving the session.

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
