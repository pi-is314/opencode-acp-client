# Roadmap — three things we know we owe, and deliberately do **not** do in this version

> 中文版：[ROADMAP.zh.md](ROADMAP.zh.md)

> The point of this page: write down what we know we owe, and **why it is not being done now**.
> Each item carries "where it stands today" and "what must be re-confirmed before starting", so
> the next person does not have to redo the research from scratch.
>
> Status: all three **not started**.

---

## 1. Verify and complete support for opencode desktop

**Where it stands:** the documentation **does not recommend any non-TUI client**, and the
`--bridge-port` section no longer mentions desktop either.

The reason is **specific and verified**, not "we never tried":

| Fact | Where it comes from |
|---|---|
| The bridge isolates the TUI's state roots per agent | `XDG_STATE_HOME` / `XDG_DATA_HOME` / `OPENCODE_DB` are set on the child we spawn (`tuiEnv` in `src/index.ts`) |
| **No other client can be given them** | A client's storage roots are decided **when it starts**; an HTTP server cannot change them |
| Consequence | A second client against the same bridge has tabs that are **not separated per agent** — exactly the mixing the isolation exists to prevent |

★ That isolation came out of **fixing a bug** (two agents' tabs mixed together, the model picker
answered for the wrong one), so it is not an optional optimisation — it is the correct behaviour.

**Questions to answer before starting:**

1. Does desktop recognise a state directory that is **communicated over HTTP**? (If it reads one
   from Settings, the user could perhaps be guided to change it.)
2. Desktop consumes a wider surface than the TUI (`/api/fs/list`, provider, integration and other
   routes) — **which of them must be implemented**?
3. Its "Add server" card gets stuck on the **health probe** (that is why both `/api/health` and
   `/api/info` are served) — has the probe endpoint moved again since v2?
4. Once isolation is possible, **`--bridge-port` and the "not yet" paragraph in the README have to
   be changed back together** (`git log --grep "stop recommending other v2 clients"` finds that
   commit).

**How it would be accepted**: to the same standard as the TUI — **asserted against the screen**,
not "the endpoint answered" (AGENTS.md rule 8). If desktop's behaviour can only be judged by hand,
the documentation must say "not automated" outright rather than hint that it works.

### 1a. What was measured on 2026-11-24 (macOS, OpenCode.app 2.0.32 → 2.4.1)

★ **desktop WORKS against this bridge.** Driven end to end through CDP: add server → open a session
→ send a prompt → the reply renders. So question 3 above ("stuck on the health probe") is **no
longer true** — `/api/health` + `/api/info` are enough.

★ **How to drive it** (this is the automation base):

```
/Applications/OpenCode.app/Contents/MacOS/OpenCode --remote-debugging-port=9223
```

`--remote-debugging-port` must go on the **command line**. `environment.ts` only reads
`OPENCODE_DESKTOP_REMOTE_DEBUGGING_PORT` when `!app.isPackaged`, and the shipped app IS packaged.
One CDP target: `oc://renderer/index.html`. Adding a server: 设置 → 服务器 → the page's top-right
添加服务器 → menu 添加服务器 → URL → 添加服务器 (**password may be left empty**). The menu items
only open on `pointerdown`+`pointerup`+`click`; a bare `.click()` does nothing.

★ **The local server is desktop's OWN opencode**, not the bridge: it runs
`opencode-cli serve --service` from `~/Library/Application Support/ai.opencode.desktop/cli/`, and
its sessions are native opencode data. A failure there is **fatal** (the window shows an error page
and the app quits); there is no "external server only" mode.

★ **Why isolation is still blocked, precisely.** Three of the four switches are gated on
`!app.isPackaged`:

| Switch | Effect on a packaged desktop |
|---|---|
| `OPENCODE_DESKTOP_TEST_ROOT` | ✗ `createTestRoot` returns undefined when packaged |
| `OPENCODE_DESKTOP_ISOLATED_SERVER=1` | ✗ it is what adds `serve --port 0`; measured `args=["serve","--service"]` |
| `--user-data-dir` | ✗ `app.setPath("userData", …)` overwrites it |
| `OPENCODE_TEST_ONBOARDING=1` | ⚠ only this one survives, and it **moves XDG roots** (+`OPENCODE_DB=:memory:`) while leaving the PORT alone |

**The port is the wall.** `defaultPort()` (`packages/cli/src/services/service-config.ts`) is
`0xc0de` = **49374** for channel `latest` (what a release desktop runs), `0xc0df` for `local`, and a
hash-derived 10000..60000 otherwise. Two desktops therefore cannot run at once, and an isolation
attempt collides with the user's own instance:

    Managed service port 49374 on 127.0.0.1 is already in use by another process.

`opencode service set port <n>` is the documented escape — **but it edits the USER's global service
registry**, so a test must never call it (it was called once during this investigation and had to be
reverted).

⟹ **A packaged desktop cannot be tested in isolation. Testing it means running desktop from source**
(`packages/desktop`, `bun run dev`), which sets `OPENCODE_CHANNEL=local` (port 49375) **and**
`OPENCODE_DESKTOP_ISOLATED_SERVER=1` (random `--port 0`) with `isPackaged === false` — every switch
above then works. Until that harness exists, the per-agent tab isolation question (the one this
section has always been about) stays open.

★ **Two real bridge defects were found by this work and fixed** (commit `e6781f6`):

1. `GET /api/project` answered a hard-coded `[]`. The TUI never asks for it, so nothing caught the
   defect; a client that builds its project list from that route sees no project at all. The route
   now lists the sessions' directories (plus the launch one), deduplicated.
2. `location.project.id` hashed the raw launch string while `projectIdFor()` — used by every other
   surface — hashes `realpath()`. On macOS `/var/...` is `/private/var/...`, so the same workspace
   produced `proj_d94b…` from one route and `proj_f4e4…` from the other; a client that looks the
   location's id up in `/api/project` finds nothing.

★ **What still does not work, measured 2026-11-26**: a dev desktop launched moments ago asks for
`/api/project`, `/api/location` and `/api/vcs`, draws the added server in its sidebar, and then
**never sends `GET /api/session`** — so no conversation is listed. One occurrence did list the
session, on a desktop that had already been running; the same click on a fresh one did not, and
settling 15 s+ did not change it. Dead server entries were ruled out. `scripts/e2e-desktop.mjs`
(`pnpm e2e:desktop`) is the harness for this: its first eight checks pass, the last two fail, and
it is deliberately **not** in `pnpm verify`.

★ **Cleanup trap, learned twice**: `pkill -f "OpenCode.app/Contents/MacOS/OpenCode"` kills the app
but **not the `opencode-cli serve --service` child it spawned**. That orphan holds 49374 and every
later desktop launch dies with the port error. After any desktop experiment:
`ps aux | grep "[o]pencode-onboarding"` must be empty.

---

## 2. Implement ACP v2

**Where it stands:** only **ACP v1 (stable, schema v1.25.0)** is implemented.
`docs/ACP-MATRIX.md` records, method by method, which v1 methods we advertise and implement.

**v2 has been published:**

- Docs: <https://agentclientprotocol.com/protocol/v2/overview.md> (append `.md` for plain text)
- **There is a dedicated migration guide**: <https://agentclientprotocol.com/protocol/v2/migration.md>
- Its schema release is named differently from v1: the URL `schema-v2.0.0` **is a 404**, so before
  starting, find where the v2 schema actually lives via `meta.json` or `llms.txt`.

★ **Known changes** (read from the v2 overview; the migration page is the authority when work
begins):

- `initialize` is followed by an **authentication flow** (`auth/login`), either an Agent method or
  the terminal route of "start it and reconnect";
- session setup is `session/new` **or `session/resume`** (in v1 `resume` is capability-gated; v2
  puts it on the main path);
- **Session Delete**, **Slash Commands** and **Errors** are new or have their own pages.

**Questions to answer before starting:**

1. **We advertise v1 — does v2 require supporting both?** Does the spec define version
   negotiation?
2. Does v2 **remove** anything we depend on? (What do v1's 14 `session/update` variants become in
   v2?)
3. **opencode v2's surface (`/api/*`) does not change** — it is only the UI adapter layer and is
   independent of the ACP version. So the boundary is clear: **only `src/acp/**` and the
   translation layer move**, but the translation layer is "the single most central file".
4. `docs/ACP-MATRIX.md` for v1 was built by **measuring every row**; v2 needs the same measurement
   redone, not its conclusions copied.

**Risk**: the translation layer is a single point — changing it touches every rendering path.
Per AGENTS.md rule 6, **check the spec first, then write code**; per rule 8, **every change is
accepted on the real TUI, against the screen**.

---

## 3. Implement a resident bridge process

**Where it stands:** **the bridge is born with the TUI and dies with it.** In the default mode one
process runs both the bridge and the TUI; `--no-tui` runs the bridge on its own, but **in the
foreground**, so making it resident is left to the user's own `&`.

**How opencode does it** (already read; source is `packages/client/src/service-contender.ts`):

| Mechanism | What opencode does |
|---|---|
| A detached process | `spawn(..., { detached: true })` + `child.unref()`, fully cut loose from the parent |
| Finding it again | A **registration file** (in the XDG state directory): `{ id, version, url, pid, password }` |
| **What about upgrades** | `Service.ensure()` compares the `version` in the registration file with its own, and **kills and restarts when they differ** |
| Stopping cleanly | `StopOptions.pty: "clear" \| "handoff"` — persistent terminals can be handed over instead of killed |

**Why it is not being done now** (not "we did not think of it" — the costs are concrete):

1. **The upgrade semantics get harder**: opencode only compares its own version; we would compare
   **two** — the bridge's **and** the agent command it spawned. What happens when the agent changes?
2. **One resident bridge drives one agent** (an architectural consequence: one ACP connection per
   agent program). Switching agents means switching bridges ⇒ the registration file cannot be a
   single file, or it has to be per agent.
3. **Configuration and directory are fixed**: the bridge is bound to one directory and one agent,
   and every client connecting to it has to accept that.
4. **Safety**: an agent can run arbitrary commands, so "resident" means "always running" and the
   exit policy has to be explicit (idle timeout? manual stop?).
5. **A service you cannot stop is a disaster**: it needs a whole set of subcommands —
   `service start/stop/restart/status`.

**One related fact worth knowing**: **the agent child exits when the bridge exits**, so any agent
capability that would have to keep running after the TUI closes (scheduled tasks, background
subagents, long jobs) does not continue. That is not a bug; it is the boundary of the current
architecture.

**Questions to answer before starting:**

1. What goes in the registration file? At minimum the **bridge version** and a **fingerprint of the
   agent command**.
2. The `ensure` rule: when the version/agent differs, **kill and restart** or **let them coexist**?
3. How does a TUI connect to an existing bridge? It needs an entry point like `--attach <url>`
   (there is **none** today).
4. How long idle before it exits? Who reaps a registration file left behind by a crash?

---

## 4. Support ACP's HTTP transport

**What.** Today `oc-acp-client -- <command>` can only drive an agent that **starts as a command and
speaks ACP over stdio** — the bridge treats that process's stdin/stdout as the ACP channel. ACP
defines a second transport (HTTP) which is not implemented here, so an agent that offers only HTTP
cannot be driven.

**Why not now:**

1. **Nearly every ACP agent offers stdio.** ACP's reference client is Zed, which uses stdio, so stdio
   support is the norm on the agent side; all thirteen agents listed in
   [AGENT-CAPABILITIES.md](AGENT-CAPABILITIES.md) are stdio.
2. **A session has ONE transport.** Adding HTTP is not "another pipe" — it is a different connection
   lifecycle (who listens, who reconnects, whether a disconnect ends the session). It does not fit the
   stdio model where "the process is the channel: it lives, the channel lives; it dies, we know at
   once", and the whole error path would have to be rethought.
3. **There is no real HTTP-only agent to verify against.** This repository does not claim a
   capability it has not exercised (`AGENTS.md`, non-negotiable #1).

**Questions to answer first:**

1. Who serves the endpoint — the user (we only connect) or us?
2. The session map behind `-s`/`-c` pairs "the id we showed" with "the id the agent answers to". Does
   HTTP have the same notion?
3. Does a reconnect continue a session, or start another? Does the HTTP transport define resume?
4. When an agent offers both transports, how is one chosen — automatically, or by the user?

**Reference**: <https://agentclientprotocol.com/protocol/v1/overview> (the transport section).

## Outside the list

These three are **independent of each other** and can be taken on separately as needed. If more
items appear later, add them here rather than scattering them across documents —
`KNOWN-ISSUES.zh.md` records **things that happened and are not fixed yet**; this page records
**features not started**.
