# Roadmap — what we know we owe, and where each item stands

> 中文版：[ROADMAP.zh.md](ROADMAP.zh.md)

> The point of this page: write down what we know we owe, and **why it is not being done now**.
> Each item carries "where it stands today" and "what must be re-confirmed before starting", so
> the next person does not have to redo the research from scratch.
>
> Status: **1 done** (opencode desktop, since 2026-11-28); 2 and 3 **not started**.

---

## 1. opencode desktop — deferred until the panels are complete (v0.4.0-alpha.0)

**Where it stands:** desktop holds a conversation against the bridge, and `scripts/e2e-desktop.mjs`
proves it (15 checks, including a tool card, the agent picker, the plan surface, the terminal
surface and the approval dialog). How to run one is in [DESKTOP.md](DESKTOP.md).

The questions this section used to raise are answered:

| Question | Answer |
|---|---|
| Does desktop find a state directory over HTTP? | Not needed. Isolation is per **bridge**, not per client: one bridge drives one agent, and its state layout is already per agent |
| Which routes must be implemented? | The ones it actually decodes — `/api/project`, `/api/config`, `/api/session`, `/api/model`, `/api/agent`, `/api/health`, `/api/info`. **Four of them were answering less than the schema requires** and each one crashed the desk in a different place; see `318a5e7` |
| Does the "Add server" card still get stuck on the health probe? | No; both endpoints answer |

★ **The one thing that cannot be fixed here.** A client that keeps its own list of projects (the
desktop does) only shows a project it has been told about, and told about through its own picker.
The bridge cannot add one on its behalf — that is the desktop's model, and the same is true of any
server it points at, not something this bridge introduces. It is a step in the desktop's normal use,
not a limitation to document around.

★ **A note for the next client.** The TUI ignores fields the desktop reads without a guard. A route
that satisfies the TUI can still crash the desk, so "the user interface renders it" is not the bar
for a new route — compare against a real `opencode serve` (DESKTOP.md, "What the bridge answers").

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

## 3. ~~Implement a resident bridge process~~ — SHIPPED in v0.4.0-alpha.0

**Where it stands:** the resident service exists. `oc-acp-client -- <agent>` attaches the TUI to a
background `service` (one process, one bridge per agent, each on its own port, registered in
`service.json`); `service start|stop|status|restart` and `pair` manage it; a version change restarts
the tree, and the service installs process-level guards so an agent crash does not take it down. The
operating notes are in [DAEMON.md](DAEMON.md).

What was hard, kept here because it explains the design: the registration is **per agent** (one ACP
connection per agent program), the agent command a session was created with is part of its identity,
and the directory is fixed per session — see DAEMON.md's "What runs" and SESSION-LIFECYCLE.md.

## 4. NEXT VERSION: complete the web/desktop surfaces

**The rule for this section**: the TUI is fully supported; the web UI and the desktop are
**experimental** until the surfaces they have and the TUI does not are implemented *and* verified
from their own page.

**Measured 2026-12-10** against the published spec (`https://opencode.ai/docs/openapi.json`, OpenAPI
3.1.0; the old `/v2/openapi.json` 301s there): **171 paths / 211 operations**. Issuing every
operation against a running bridge and reading its `unhandled route` log leaves **88 paths (117
operations) answering the shaped empty envelope**; 79 paths are fully answered and 3 partially. That
is a path-level count, so it is not the same number as "what a person will notice" — the groups
below are.

| Group | Routes | What it costs |
|---|---|---|
| `vcs` | status, diff, branch, base, init | **done** in v0.4.0-alpha.0 (real `git`); the panel's remaining polish is UI-side |
| `file` | `fs/read/*` | **done** in v0.4.0-alpha.0 |
| `session` reads | `context`, `permission/{id}` | **done** 2026-12-10; the active context and one pending permission by id |
| `skill` | `/api/skill`, `experimental/skill/{id}/file/*` | **done** 2026-12-10 |
| `provider` | `{providerID}` | **done** 2026-12-10; the settings/providers detail page |
| `permission/saved` | list, update, delete | **done** 2026-12-10 — empty list, and the spec's `PermissionSavedNotFoundError` for a write (this bridge stores no rules) |
| `credential` | list, remove | **done** 2026-12-10 — nothing stored here (the agent owns its auth); remove answers the spec's declared `InvalidRequestError` |
| `websearch` | provider list | **done** 2026-12-10 — empty; `POST /api/websearch` is not implemented |
| `plugin` | check, update, gui | plugin manager is inert |
| `project` | `{projectID}` update | project rename (there is no project store here) |
| `integration` | `{id}` and the `connect/*` flows | account connections |
| `config` | `/api/experimental/config` update | the shell setting does not stick |
| `pty` / `persistent-pty` / `session/{id}/terminal*` | all | the desktop's terminal tab (needs a PTY and a websocket; the largest remaining item) |
| `experimental/*` lab surfaces | artifacts, automation, blob, client-mcp, generate, job, machine, media, push, secret, space, voice, flag, fs watch/write | only the lab/desktop/mobile features use them |
| `pair`, `debug/*` | all | diagnostics |

**The order to take them**: the settings pages first (mostly "answer honestly: empty, 404 or the
declared status"), then pty/terminal, then the lab surfaces. Every added route gets a spec probe, a
unit test, and a web-page assertion — the rule `fs/read`, `vcs` and the 2026-12-10 batch follow.

★ **The desktop path is verified with the password rule ON**: `scripts/e2e-desktop.mjs` passes 16/16
(conversation path) and `MODE=permission` 14/14 — the harness now starts the bridge with a password,
types it into the add-server dialog and signs its own probes, which is what surfaced the CORS
preflight defect (a browser on another origin could never make an authenticated call).

★ **The harness's UI walk is still the fragile part**, not the bridge; two misses (the first-launch
splash, and leaving Settings after adding a server) were measured and hardened. A run that cannot
reach the project list has not verified the conversation path — see [KNOWN-ISSUES.md](KNOWN-ISSUES.md).

**Not planned**: re-implementing opencode's own product features (push notifications, shared spaces,
cloud sessions) — they belong to the agent/server side, not to this bridge.

## 5. Support ACP's HTTP transport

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
