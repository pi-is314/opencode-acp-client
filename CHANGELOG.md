# Changelog

> [中文版](CHANGELOG.zh.md)

Every release, newest first. The project's own rules — what has been measured, what is deliberately
deferred — live in [AGENTS.md](AGENTS.md) and [docs/](docs/); this file is for readers who want to
know what changed.

---
---

## Unreleased

- **`service stop` no longer mistakes a Linux zombie for a live service.** On a container whose
  PID 1 does not reap orphans (measured on the 5090 host), the service was already dead and its
  registration gone, but `kill(pid, 0)` still answered "exists"; `isAlive` now reads the process
  state from `/proc` and treats `Z` as gone.
- **Helper-only features now fail loudly instead of looking empty.** `artifacts`, `blob`, `automation`, `push`,
  `machine` and `space` routes answer `501 UnsupportedFeatureError` with a readable message and an
  `x-oc-acp-client-unsupported` header; the client can show the message instead of an empty list/no-op.
  Plugin RPC remains `{output:null}` because the TUI probes it on session switches.
- **One helper per agent; project and worktree are helper-owned.** The service now starts a
  separate `opencode serve` for each agent, with isolated `state/data/cache` (including its own
  `opencode.db` and worktree store) and the shared config. `/api/location`, `/api/project`,
  `/api/project/current` and `/api/worktree*` are proxied directly to that agent's helper; project
  IDs use opencode's deterministic `sha1("directory:" + canonical)` and sessions use the same IDs,
  so there is no second project registry or ID mapping. Adding a project, listing projects and
  creating/removing/refreshing worktrees are now the helper's own behavior. Config/plugin/MCP
  definitions stay shared; their runtime instances, MCP auth state and provider auth remain
  per-helper. Project/worktree/fs routes return 503 when that agent's helper is unavailable.
- **Project settings and the rest of the local runtime are always helper-owned.** `PATCH
  /api/project/{id}`, `/api/location/reload`, config/plugin/MCP/reference/websearch now always go
  to the per-agent helper (not only in a desktop sandbox). `GET /api/config` keeps the ACP model by
  replacing the helper document's `info.model`; provider auth/credential/integration remain
  unimplemented because they are not ACP credentials.
- **VCS is proxied to the helper.** `/api/vcs*` (status/diff/branch/base/init) now
  comes from the sandbox helper; `src/vcs.ts` and its tests are gone. TUI has no git panel, so this
  is a desktop/web-only change.
- **Helper state is keyed by owner.** Each service helper now lives in
  `<state>/opencode/agents/<agent-hash>/{state,data,cache}` and a standalone
  `serve`/`--standalone` helper in `<state>/opencode/standalone-<pid>/{state,data,cache}`. They do
  not share `opencode.db`, project/worktree stores, auth, locks or caches; config remains shared
  unless the sandbox config root is set.
- **`--web-proxy` is removed from the CLI.** `serve`/`--standalone` start their own helper, and a
  service bridge asks the service; the internal `BridgeServer.webProxy` option stays for unit
  fixtures. `scripts/e2e-web.mjs` now exercises the normal automatic-helper path instead of injecting
  an external server (16 checks, still covering page/API/auth/fs). `--web-password` remains an
  internal/advanced parameter.
- **`--completions <bash|zsh|fish|powershell|sh|pwsh>` is implemented.** It prints a static script
  for this CLI's own command surface (service actions/settings, session list, pair, serve, upgrade,
  and the `--completions` values), registers both `oc-acp-client` and `opencode-acp-client`, and
  exits without an agent. The shell names mirror opencode; the command data is ours because
  opencode's generated script advertises commands this product refuses. `--wizard` remains
  opencode's own tool and is still refused.
- **A restarted service no longer tells the selected tab it cannot restore.** The agent pool was
  visible before `initialize()` resolved, so a second tab reconnecting at the same time saw the
  default `loadSession: false` and printed “Cannot restore: this agent does not support reopening
  an existing session”, while the first tab loaded the same session milliseconds later. Tabs now
  wait for the pooled client's initialization before deciding. Regression test:
  `tests/pooled-agent-init.test.ts`.
- **The local helper starts once and its responses are decoded once.** Concurrent first fs/list
  requests share one helper start; a foreground `serve`/`--standalone` warms it at startup and
  never borrows a background service's helper; the proxy drops the upstream `content-encoding`
  after Node decoded the body. This fixes the TUI's `/cd` directory completion ("Could not search
  directories") and the direct-client `incorrect header check` on gzip/br responses.
- **File read/list/find are helper-only.** The native implementations and the fallback are gone:
  `serve`/`--standalone` start a local helper on demand, the service uses its own, and if no helper
  is available the bridge answers 503 with the reason instead of switching implementations. The
  spec-conformance probe list drops the two bridge-owned fs/read probes (57 probes now).
- **File read/list/find now use the helper's implementation.** The service starts the helper eagerly
  (in parallel with the TUI/agent, ~150 MB extra) and proxies `fs/read`, `fs/list` and `fs/find` to
  it, so TUI/desktop/web share one reference filesystem implementation. `serve`/`--standalone`, or a
  helper that fails to start, fall back to the native routes.
- **Sandbox config/plugin management is proxied to the helper.** With
  `OPENCODE_ACP_CLIENT_HELPER_CONFIG` set (the desktop sandbox), `GET /api/config` returns the
  sandbox document with the ACP model (not opencode's), `PATCH /api/experimental/config` writes it,
  plugin list/check/gui/update, MCP (list/resource/connect/app), reference search and websearch go to
the helper. Normal service/TUI stay native.
- **`oc-acp-client desktop`** launches a **sandbox** desktop; the upstream app keeps its own
  profile and double-click. The sandbox uses upstream's `OPENCODE_DESKTOP_TEST_ROOT` (userData + XDG
  roots), with the web-UI helper on the same config and its own state/data. Experimental; see
  DESKTOP.md.

- **A reachable bridge can be used from a browser page again.** The CORS **preflight** was answered
  `401` before the password check, so a page on another origin could never make an authenticated
  call — a browser does not send `Authorization` on `OPTIONS`. Measured with the desktop's
  add-server dialog against a password-protected bridge: the preflight got `401` with no CORS
  headers, the browser refused the `GET /api/info` that followed, and the dialog reported a
  connection failure with the correct password. The preflight is now answered before the gate
  (it performs no action); the request it authorises still needs the password.
- **`scripts/e2e-desktop.mjs` authenticates.** It binds a non-loopback address on purpose (the
  project picker is only the in-app dialog for a remote server), which puts the bridge under its
  password rule — and the script then failed at its own first `POST /api/session` with `401`. It now
  starts the bridge with a known password, types it into the add-server dialog and signs its own
  probes. Verified with the password rule ON: the conversation path and `MODE=permission` both
  pass (the remaining flake is the walk's exit from Settings, recorded in KNOWN-ISSUES).
- **A reloaded transcript keeps what a turn cost.** `cost`/`tokens` were only ever on
  `session.step.ended`, so a client that reconnected (or reopened the conversation) had no
  `message.tokens` and the context meter showed nothing. They are written onto the assistant row
  when a step ends — both fields the published `Session.Message.Assistant` already declares.
- **The settings reads the web/desktop panels call are served**: `GET /api/provider/:id`,
  `GET /api/permission/saved` (empty; edits answer the spec's `PermissionSavedNotFoundError`),
  `GET /api/credential` (empty; remove answers the spec's declared `InvalidRequestError`),
  `GET /api/websearch/provider` (empty), the bytes of a skill's sibling file through
  `GET /api/experimental/skill/:id/file/*`, `GET /api/session/:id/context` (the active context,
  oldest first) and `GET /api/session/:id/permission/:requestID`. All seven are covered by
  `tests/routes.test.ts` and by the spec probes (69 probes, 45 pass / 24 note / 0 fail).

- **`service` refuses words it cannot honour.** `service status -- dsh` used to answer
  `stopped` and exit 0 (the agent was parsed and never looked at); lifecycle actions now refuse
  `-- <agent>`, extra words and unrelated flags, and `service set` takes exactly one value instead of
  joining extra words into it.
- **The `service` configuration commands are opencode's own code now.** `service get | set | unset`
  run the handlers from a pinned upstream checkout (fetched by tag + sha256 at build time; no upstream
  source is committed), so validation, output, `set env` positionals, password redaction and the
  stop-before-write rule are upstream's. `disabled` is honoured, `port` is the service's own port,
  and the config lives at `<state>/config/service.json` (the old file is migrated once; our
  `ports`/`remote` extensions move to `service-extras.json`).
- **The supervisor is opencode's `@opencode/client` `Service`**: `ensure`/`discover`/`stop`
  (registration, contender, version mismatch, SIGTERM→SIGKILL on POSIX) come from the published
  package; our service answers its `/api/info` probe, and the Windows stop keeps our `taskkill /T`
  because a detached Windows process never runs the shutdown handler.
- **A service restart restores its agents itself.** The recorded endpoint files survive a shutdown
  and the service re-attaches each bridge on its recorded port, so a `service restart` — and the
  automatic version-change restart — keeps a TUI on screen reconnecting without the CLI re-requesting
  the agents.

- **A tool whose first frame carried no name is no longer stuck as `tool`.** The name was frozen at
  first sighting (so a later title cannot rename a shell card); the fallback `"tool"` was frozen too,
  which left 20 background `job_output` calls in one long metabase session drawn as generic
  `✓ tool` rows even though their titles arrived later. The fallback now re-infers on later frames;
  a real name stays fixed.

This is the stable 0.4.0 release. It includes everything from `v0.4.0-rc.0` plus post-RC
compatibility, MCP/helper, replay, Windows-gate and release-verification fixes.

- **opencode v2.6.7 compatibility.** The bridge now supports opencode v2.6 pairing, prompt and
  interrupt flows; registers its service URL in the isolated opencode `service.json`; records the
  real bridge pid and clears stale registrations on `--server`; and keeps the service-control and
  verification harnesses aligned with opencode v2.6.
- **ACP agent MCP state is exposed without reading opencode config.** `/api/mcp` returns real MCP
  state from agents that advertise it (including qwen), while other agents return an empty list;
  helpers no longer proxy opencode config/plugin/MCP routes, and shared reference/websearch
  capabilities remain proxied.
- **Helper isolation.** The service helper no longer inherits fake-TUI test environment variables,
  preventing test runs from confusing the real helper binary with a test stand-in.
- **Replay and attachment fixes.** Replayed staged image attachments are promoted into user
  message files, metadata is preserved, provisional usage snapshots clear on prompt dialect switch,
  and user message images remain available for transcript thumbnails.
- **Windows gate and verification.** The Windows gate now passes on the actual three-platform CI
  path: deterministic Windows service startup, correct remote script paths, repaired vendor cache
  handling, Windows-safe pipe/process cleanup, and isolated/portable unit tests.
- **Service and TUI fixes.** Service stop, continuation titles, explicit user renames, pooled
  initialization, post-load metadata, and the remaining TUI/model-switch edge cases are covered by
  the expanded unit and e2e suites.
- **Verification coverage.** The unit suite now runs 877 tests across 69 files; the OpenAPI
  conformance check has 57 probes (36 pass, 21 notes, 0 fail); smoke/entry/protocol/commands/e2e
  gates pass; and the real-agent verification harness covers fresh 13-agent DeepSeek runs.

## v0.4.0-rc.0 — 2026-12-15

- **Web UI session URLs survive refresh on opencode v2.1–v2.6.** Static pages stay public (API remains password-gated), the bridge cookie lasts 400 days and is minted from any accepted Basic/pairing credential, a cookie-less 401 no longer clears another tab's cookie, and `/server/<base64>/session/<id>` reloads stay authenticated.
- **The new Rust CLI's feature-flag probe gets the spec shape.** `GET /api/experimental/flag`
  answers `{location,data:{full_codemode:false,mcp_apps:false}}` instead of the unknown-route
  `[]`; the new CLI no longer logs an unhandled route, and Code Mode/MCP Apps are not advertised
  until an ACP-backed implementation exists.
- **Mode/model switches confirm at switch time, and queued prompts survive cancel.** A paired
  `POST /agent` + `POST /model` on an existing session now asks Keep/Switch before running the next
  prompt. Keep, Esc and `/interrupt` preserve the agent's model and turn baseline, reconcile the
  TUI/Web picker, and keep an already-delivered queued prompt in the inbox with an explicit notice
  instead of silently dropping it. Mid-turn switches go to capable agents immediately; a rejection
  emits the two-step `session.agent.selected` reconciliation and defers the requested mode until
  turn end. `standardModes` also survives config/model updates for agents that advertise both mode
  surfaces. (PR #39)
- **Brand-new sessions no longer flash “Loading session history…” or eagerly spawn.** `GET
  /api/session/:id/message` on a session whose `session/new`/config reconcile is still in flight
  now returns `200 []` without a synthetic loading notice, and a read-only read of a lazy new
  session no longer creates an ACP session. Failed restores and `--resume` records still load as
  before. Regression coverage: `tests/startup-storm.test.ts`. (PR #40)
- **`service stop` no longer mistakes a Linux zombie for a live service.** On a container whose
  PID 1 does not reap orphans (measured on the 5090 host), the service was already dead and its
  registration gone, but `kill(pid, 0)` still answered "exists"; `isAlive` now reads the process
  state from `/proc` and treats `Z` as gone.
- **“Add project” remembers a directory with no session.** The web UI registers a directory through
  `GET /api/location` and then refreshes `/api/project`; the latter only knew directories from
  sessions/map rows, so a newly opened empty project never appeared in the sidebar. Directories
  resolved by `/api/location` are now stored per agent under the session map's `projects/` directory
  and included (and persisted across restarts) in `/api/project`.
- **Helper state is keyed by owner.** A service helper now lives in
  `<state>/opencode/service/{state,data,cache}` and a standalone `serve`/`--standalone` helper in
  `<state>/opencode/standalone-<pid>/{state,data,cache}`. They no longer share `opencode.db`, auth,
  locks or caches with each other (config remains shared unless the sandbox config root is set).
- **`--web-proxy` is removed from the CLI.** `serve`/`--standalone` start their own helper, and a
  service bridge asks the service; the internal `BridgeServer.webProxy` option stays for unit
  fixtures. `scripts/e2e-web.mjs` now exercises the normal automatic-helper path instead of injecting
  an external server (16 checks, still covering page/API/auth/fs). `--web-password` remains an
  internal/advanced parameter.
- **`--completions <bash|zsh|fish|powershell|sh|pwsh>` is implemented.** It prints a static script
  for this CLI's own command surface (service actions/settings, session list, pair, serve, upgrade,
  and the `--completions` values), registers both `oc-acp-client` and `opencode-acp-client`, and
  exits without an agent. The shell names mirror opencode; the command data is ours because
  opencode's generated script advertises commands this product refuses. `--wizard` remains
  opencode's own tool and is still refused.
- **A restarted service no longer tells the selected tab it cannot restore.** The agent pool was
  visible before `initialize()` resolved, so a second tab reconnecting at the same time saw the
  default `loadSession: false` and printed “Cannot restore: this agent does not support reopening
  an existing session”, while the first tab loaded the same session milliseconds later. Tabs now
  wait for the pooled client's initialization before deciding. Regression test:
  `tests/pooled-agent-init.test.ts`.
- **The local helper starts once and its responses are decoded once.** Concurrent first fs/list
  requests share one helper start; a foreground `serve`/`--standalone` warms it at startup and
  never borrows a background service's helper; the proxy drops the upstream `content-encoding`
  after Node decoded the body. This fixes the TUI's `/cd` directory completion ("Could not search
  directories") and the direct-client `incorrect header check` on gzip/br responses.
- **File read/list/find are helper-only.** The native implementations and the fallback are gone:
  `serve`/`--standalone` start a local helper on demand, the service uses its own, and if no helper
  is available the bridge answers 503 with the reason instead of switching implementations. The
  spec-conformance probe list drops the two bridge-owned fs/read probes (57 probes now).
- **File read/list/find now use the helper's implementation.** The service starts the helper eagerly
  (in parallel with the TUI/agent, ~150 MB extra) and proxies `fs/read`, `fs/list` and `fs/find` to
  it, so TUI/desktop/web share one reference filesystem implementation. `serve`/`--standalone`, or a
  helper that fails to start, fall back to the native routes.
- **Sandbox config/plugin management is proxied to the helper.** With
  `OPENCODE_ACP_CLIENT_HELPER_CONFIG` set (the desktop sandbox), `GET /api/config` returns the
  sandbox document with the ACP model (not opencode's), `PATCH /api/experimental/config` writes it,
  plugin list/check/gui/update, MCP (list/resource/connect/app), reference search and websearch go to
the helper. Normal service/TUI stay native.
- **`oc-acp-client desktop`** launches a **sandbox** desktop; the upstream app keeps its own
  profile and double-click. The sandbox uses upstream's `OPENCODE_DESKTOP_TEST_ROOT` (userData + XDG
  roots), with the web-UI helper on the same config and its own state/data. Experimental; see
  DESKTOP.md.

- **A reachable bridge can be used from a browser page again.** The CORS **preflight** was answered
  `401` before the password check, so a page on another origin could never make an authenticated
  call — a browser does not send `Authorization` on `OPTIONS`. Measured with the desktop's
  add-server dialog against a password-protected bridge: the preflight got `401` with no CORS
  headers, the browser refused the `GET /api/info` that followed, and the dialog reported a
  connection failure with the correct password. The preflight is now answered before the gate
  (it performs no action); the request it authorises still needs the password.
- **`scripts/e2e-desktop.mjs` authenticates.** It binds a non-loopback address on purpose (the
  project picker is only the in-app dialog for a remote server), which puts the bridge under its
  password rule — and the script then failed at its own first `POST /api/session` with `401`. It now
  starts the bridge with a known password, types it into the add-server dialog and signs its own
  probes. Verified with the password rule ON: the conversation path and `MODE=permission` both
  pass (the remaining flake is the walk's exit from Settings, recorded in KNOWN-ISSUES).
- **A reloaded transcript keeps what a turn cost.** `cost`/`tokens` were only ever on
  `session.step.ended`, so a client that reconnected (or reopened the conversation) had no
  `message.tokens` and the context meter showed nothing. They are written onto the assistant row
  when a step ends — both fields the published `Session.Message.Assistant` already declares.
- **The settings reads the web/desktop panels call are served**: `GET /api/provider/:id`,
  `GET /api/permission/saved` (empty; edits answer the spec's `PermissionSavedNotFoundError`),
  `GET /api/credential` (empty; remove answers the spec's declared `InvalidRequestError`),
  `GET /api/websearch/provider` (empty), the bytes of a skill's sibling file through
  `GET /api/experimental/skill/:id/file/*`, `GET /api/session/:id/context` (the active context,
  oldest first) and `GET /api/session/:id/permission/:requestID`. All seven are covered by
  `tests/routes.test.ts` and by the spec probes (69 probes, 45 pass / 24 note / 0 fail).

- **`service` refuses words it cannot honour.** `service status -- dsh` used to answer
  `stopped` and exit 0 (the agent was parsed and never looked at); lifecycle actions now refuse
  `-- <agent>`, extra words and unrelated flags, and `service set` takes exactly one value instead of
  joining extra words into it.
- **The `service` configuration commands are opencode's own code now.** `service get | set | unset`
  run the handlers from a pinned upstream checkout (fetched by tag + sha256 at build time; no upstream
  source is committed), so validation, output, `set env` positionals, password redaction and the
  stop-before-write rule are upstream's. `disabled` is honoured, `port` is the service's own port,
  and the config lives at `<state>/config/service.json` (the old file is migrated once; our
  `ports`/`remote` extensions move to `service-extras.json`).
- **The supervisor is opencode's `@opencode/client` `Service`**: `ensure`/`discover`/`stop`
  (registration, contender, version mismatch, SIGTERM→SIGKILL on POSIX) come from the published
  package; our service answers its `/api/info` probe, and the Windows stop keeps our `taskkill /T`
  because a detached Windows process never runs the shutdown handler.
- **A service restart restores its agents itself.** The recorded endpoint files survive a shutdown
  and the service re-attaches each bridge on its recorded port, so a `service restart` — and the
  automatic version-change restart — keeps a TUI on screen reconnecting without the CLI re-requesting
  the agents.

- **A tool whose first frame carried no name is no longer stuck as `tool`.** The name was frozen at
  first sighting (so a later title cannot rename a shell card); the fallback `"tool"` was frozen too,
  which left 20 background `job_output` calls in one long metabase session drawn as generic
  `✓ tool` rows even though their titles arrived later. The fallback now re-infers on later frames;
  a real name stays fixed.

## v0.4.0-alpha.0 — 2026-12-09

> **First published alpha of the resident bridge.** The change is large — one resident service, one
> bridge per agent, sessions that survive the terminal — so it ships as an alpha, and it supports
> exactly what the TUI exercises. The gate covers it on three platforms.

### Highlights

#### One bridge, four ways to run it

The same `BridgeServer` serves the TUI (default: attach to the resident service), `serve`
(foreground), `--standalone` (private, in-process) and `service` (one process, one bridge per agent,
each on its own port, registered in `service.json`). One implementation, one session map, one
agent-binding rule — a session created by one client is the session another client sees, and
closing a terminal does not kill it.

#### Session semantics that match native opencode

A failed `session/load` or `session/resume` **never creates a conversation**: the tab stays
remembered but unbound, its title is untouched, and a notice says why; the first prompt is the only
thing that materialises it. Per-frame ownership on the pooled ACP connection means an unbound tab
cannot take another session's replay; deleting one session releases only that session (the pooled
client stays alive for its siblings); and loading a transcript no longer restamps its
`time.updated` to "now", so `/resume` keeps real dates.

#### A transcript that renders while it streams

`session.text.*` / `session.reasoning.*` now carry the protocol's `ordinal`, so intermediate prose
appears as it streams instead of at the end of the turn. Open text and reasoning parts are flushed
before a permission or form dialog opens (the prose above the modal is visible), and out-of-turn
wakeups (background tasks, timers) settle on their own instead of being folded into a finished
message. Child sessions are real `SessionRecord`s: `<Subagent>` cards, the SubagentsTab, a child's
transcript and its tool calls, per-child interrupt and Back-to-parent all work.

An empty `agent_message_chunk` no longer opens an assistant row. Measured on a qwen session:
three empty frames arrived after a turn, each created a message and was closed by the 300 ms
out-of-turn settle, and the TUI drew three extra `Qwen Code · model · 300 ms` lines under the reply.
A frame with no text is not a message now — nothing is created, and the session does not go busy.

#### The HTTP surface grew where a real client needed it

`GET /api/fs/read/*` (byte-exact file reads, which the composer's file mentions use) and `GET /api/vcs/{status,diff,branch,base}` plus `POST /api/vcs/init` (real `git` data for the
git panel). Both are groundwork; this release claims no client support beyond the TUI.

#### `service get | set | unset`, aligned with opencode v2.4.6

The configuration half of the `service` command now behaves like upstream's: `service get` prints
pretty JSON **without the password** (the remote route is redacted to `{}`), `get remote` answers
`true`/`false`, `get env NAME` prints one variable, `set env KEY VALUE` takes the three positionals
upstream takes (`--env-value` remains an alias), `cors` only accepts http(s) origins, and `set` /
`unset` **stop the running service** before writing so the next start uses the value — a changed
`port` used to be written while the old service kept serving the old one. The password in
`service-config.json` is now the one the service itself uses, so `pair`, `get password` and the
bridges cannot disagree. Registered differences: `disabled` is refused (no auto-start switch),
`ports` pins several agents, `port` is the default **agent** port, and `remote` stores a per-agent
salt.

#### Verification you can read

The unit suite is **790 tests / 60 files / 0 skipped**; the real-TUI step drives **25 modes**
(screen-level) including `delete`, `cancel`, `subagent`, `restore-tab`, `restore-turn`, `cd`,
`epilogue`, `patrol`, and the daemon's two lifecycles: `service-restart` (a TUI attached to the
daemon survives `service restart` from another shell — it reconnects, the new bridge re-attaches the
agent on the same port, replays the session over ACP, and a prompt afterwards runs) and `standalone`
(`--standalone` is a private bridge inside the launcher: no `service.json`, the bridge's pid is the
launcher's, quitting the TUI closes the port, and the session still resumes through the service
because the map is shared); the service step runs **17 checks** (two agents on two ports in one process, a
second client seeing the first's session, killing one agent's ACP child and proving the other still
answers); the command surface has its own
step (**31 checks**: `service start|stop|status|restart` idempotency, `pair`, the refusals, a dead
registration). Spec conformance is 59 probes: **38 pass / 21 note / 0 fail** on this line.

The gate is green on **all three platforms** — macOS (twice, sequentially), Debian 12 and Windows 11 —
and, separately, **against opencode v2.4.6** on macOS (`pnpm verify:version 2.4.6`: same 790 unit
tests, all 23 TUI modes on 2.4.6's own screens, `/usage` included). Windows runs 14 steps: the eleven
above minus tmux-only ones, plus `protocol`, the four PTY modes (`todo`, `permission`, `cancel`,
`restore-tab`) and a check that no bridge, agent or fake TUI from the run is still alive.

### Two more real agents in the verification matrix

`hermes acp` (Hermes Agent) and `kiro-cli acp` (Kiro CLI) are now cells in both real-agent
matrices — the screen-based `scripts/e2e-agent-matrix.sh` and the cross-TUI
`scripts/e2e-matrix-real.mjs`. Both were driven end to end: three turns each through the bridge,
history intact, and the real model recorded on every row. The README and
[docs/AGENT-CAPABILITIES.md](docs/AGENT-CAPABILITIES.md) carry their setup notes: Hermes reads its
provider from `~/.hermes`, Kiro reuses `kiro-cli login` (or `KIRO_API_KEY`), and a signed-out Kiro
may hang on `initialize` rather than answer an auth error.

Both are **privately installable** in the verification harness (`OAC_VERIFY_INSTALLER_AGENTS`), and
the matrices isolate their state with a throwaway `HERMES_HOME` / `KIRO_HOME`.

### Test infrastructure

The scenario suite was split into four parallel domain files (155 tests, ~25s instead of ~75s); a
written **sleep policy** replaced the last "wait for a duration" assertions that had cost six gate
runs; every parallel gate slot gets its own HOME and state root; and three harness defects were
fixed that the load exposed (a readiness probe that accepted a foreign server's 404, an epilogue
capture that raced the rewrite, and a headless Chrome that leaked 462 process groups).

---


### Two more real agents in the verification matrix

`hermes acp` (Hermes Agent) and `kiro-cli acp` (Kiro CLI) are now cells in both real-agent
matrices — the screen-based `scripts/e2e-agent-matrix.sh` and the cross-TUI
`scripts/e2e-matrix-real.mjs`. Both were driven end to end on 2026-12-02: three turns each through
the bridge, history intact, and the real model recorded on every row (`custom:deepseek-v4-pro` for
Hermes, `deepseek-3.2` for Kiro). The README and [docs/AGENT-CAPABILITIES.md](docs/AGENT-CAPABILITIES.md)
carry their setup notes: Hermes reads its provider from `~/.hermes`, Kiro reuses `kiro-cli login`
(or `KIRO_API_KEY`), and a signed-out Kiro may hang on `initialize` rather than answer an auth error.

Both are **privately installable** in the verification harness: add `hermes` and/or `kiro` to
`OAC_VERIFY_INSTALLER_AGENTS` (Hermes clones a pinned source checkout and syncs the ACP extra; Kiro
runs the vendor installer with a fake `HOME`, fetching the zip in parallel when `python3` is
available because the CDN stalls a single connection). A private run that did not provision them skips the
cell unless `OAC_VERIFY_ALLOW_GLOBAL=1`, so it never falls through to the machine's global CLI. When
they run, the matrices isolate their state with a throwaway `HERMES_HOME` / `KIRO_HOME` and share the
operator's config/login by reference, so the real agent state is not written.

---

## v0.4.0-alpha.1 (internal build, never published) — 2026-12-07

> Superseded by `v0.4.0-alpha.0` above; kept as the record of the build that came before it.

> **Pre-release.** Not published to `latest`; the stable line stays at v0.3.1.

### Highlights

#### One process serves every agent

The `supervisor` and the per-agent daemons are now **one `service` process**. It holds one bridge
per agent, each answering on its own port, and lists them in `service.json` as `agents`. The file
keeps opencode's own five fields (`id`, `version`, `url`, `password`, `pid`) verbatim, so a reader
that already understands opencode's `service.json` needs no new code.

Both `--standalone` and `serve` remain independent servers in their own process, exactly as
opencode's do. Everything else attaches to the shared service.

The price is real and written down: an agent crash can now take the whole service, which is why it
installs process-level guards that log and never exit. A segfault and an OOM kill are still the
OS's.

#### `serve` carries its own web UI

opencode's `serve` **is** the web server — the page ships in its binary — so it never needed a flag
for "where does the page come from". Ours did, and those two flags (`--web-proxy`, `--web-password`)
were the only ones in our help that opencode does not have.

`serve` now serves the page by itself: it starts an `opencode serve` for the bytes (one per machine
when a service is running, one of its own otherwise), picks the port, and generates the password into
`service.json`. Loopback callers never present it — `opencode serve`'s own rule – so the TUI, the
desktop and a local browser just work.

**The help now contains no flag that opencode does not have.** The two remain parseable as internal
parameters, because the service uses them to tell each bridge where the page comes from and the web
test uses them to inject a v1 helper and prove the version gate refuses one.

### Also fixed

- `oc-acp-client daemon -- <agent>` announced a bridge for an agent named `node-no-tui`: it pushed
  the removed `--no-tui` onto argv, and the parser read the stray word as the agent.
- `--standalone -s <id>` refused to start at all. `-s` forbids `-- <agent>` (the session fixes the
  agent) while `--standalone` demanded one, so the two were mutually exclusive and every
  resume-shaped private launch died on its first line. The agent now comes from the session map.
- A missing `opencode` binary took the whole `serve` down with it: a failed `spawn` emits `error` on
  the child, and an unhandled `error` event is a throw. The page now fails on its own and `/api/*`
  keeps answering.

### Verification

The full gate, on macOS: typecheck, **566 unit tests / 0 skipped**, 355 doc links, spec conformance
(32 pass / 20 note / 0 fail), smoke (20 scenarios), entry, the service end-to-end step (**17
checks**, including killing one agent's ACP child and proving the other still answers), the web UI in
a headless browser (15 checks), all real-TUI modes, and the epilogue (12/0). A real-agent matrix
against 9 agents passed with 0 failures.

---

## v0.3.1

### Highlights

#### Tool cards actually show their contents

Writing a file used to render an empty `1` line; an edit rendered a heading with no diff; a read
dropped its `:start-end`; a shell command lost its `$ command` line — and after a restart the whole
transcript collapsed into plain text rows. All of it is fixed for the agents that trigger it:
anything sending PascalCase argument keys (`Path`, `Content`, `Target`, `Replacement`, …) or a
standard ACP `diff` block, which is most agents other than opencode itself
(PR #8, by [@poppyer9](https://github.com/poppyer9)).

#### A mode switch can no longer freeze the session

Picking `yolo` (or any mode) on `qwen --acp` left the session frozen. qwen advertises its modes
**twice** — as ACP `modes` and as an opencode-shaped `configOptions` entry — and it never answers
`session/set_config_option` for the second one. The bridge preferred the config option, so the
request hung, `session/prompt` was never sent, and the turn produced nothing at all.

Whenever an agent advertises `modes`, that is now the route taken (`session/set_mode`), with the
config option kept as a fallback. Measured against the real agent: after switching to `yolo`, turns
ran **2 tool calls with 0 permission requests**.

#### An abandoned start no longer becomes a session

`oc-acp-client -- qwen --acp`, type nothing, Ctrl-C — and `oc-acp-client ls` listed an empty
session. Warm-starting the agent (so the model list is ready before the first prompt) creates a
real ACP session, and that was being presented as a conversation you had.

`ls` now omits a session that has never been typed into, judged by the timestamps it already kept:
only an accepted prompt advances one. A session that was actually used still appears.

#### A reasoning variant survives a restart

`Ctrl+T` → `· max` stayed on the Home screen and vanished the moment a prompt was sent; reopening
the session lost it again. The variant now travels with the session through creation, a model
switch, and a restart (PR #11, by [@poppyer9](https://github.com/poppyer9)).

#### The real-agent matrix covers eleven agents

`agy`, `gemini`, `copilot`, `qoder` and `kimi` joined it. **11 agents × 5 TUI builds × 3 platforms
= 165 cells, 0 failed.**

### Other fixes

- **the mode list** now names the mode the agent is actually in, first, with its real label
- **model selection** reads the agent's `currentModelId`, not only a config option
- **tool names** are rendered under the name the TUI knows, inferred from what the agent sent
  (measured across seven agents)
- **`/api/project`** carries `sandboxes`, without which the TUI's own `/open` dialog crashes

### Removed

- **`ps` and `stop`** — they exist to manage a resident bridge, which ships on its own branch
- **`worktree` / `expanded` / `directory`** on `/api/project` — desktop-only additions the
  published schema does not have

### Documentation

- the README names the **eleven agents** this repository has actually driven, each linked to its
  own home page
- `docs/AGENT-CAPABILITIES.md` covers all eleven, each with the detail that cost time to learn

### Known limits

- **`agy` cannot be told which model to use over ACP.** Three routes were tried and none works;
  it runs on its own default.
- **The matrix does not grade the model name** — a cell proves three turns with intact history,
  not that the model is the one requested.


---

## v0.3.0

### Highlights

#### ACP mode switching

`Shift+Tab` and `/agents` now switch the ACP agent's own modes (`plan`, `accept-edits`, `auto`,
`yolo`, …) instead of doing nothing. `agy acp` starts in `default` and used to ask permission for
every tool call with no way out; `claude`, `codex`, `opencode acp` and `gemini --acp` all expose
modes too. The selection is remembered per session, so `-c`, `--session` and reopening a tab put
you back in the mode you left (PR #4, by [@poppyer9](https://github.com/poppyer9)).

Both ACP surfaces are supported — `configOptions` and the older `SessionModeState` — and
`configOptions` wins when an agent advertises both, which is what the spec says is coming.

#### pi + pi-acp, measured on all three platforms

[pi](https://github.com/badlogic/pi-mono) through the [pi-acp](https://github.com/svkozak/pi-acp)
adapter is now in the matrix: **5 TUI builds × macOS 15.8.3 / Debian 12 / Windows 11, 15/15 PASS**.

#### Usage accounting stops losing turns

`PromptResponse.usage` is the agent's per-turn total. It was being emitted verbatim, so
`session.get().tokens` fell back to whichever of two consecutive turns was smaller, and a mid-turn
`usage_update` (with output and cache zeroed) wiped the accumulated cache reads. Totals accumulate
now. Turns that exceeded the context window are no longer dropped — they used to vanish from the
usage plugins entirely. The documented cost: the built-in context meter can read past 100% until a
smaller turn settles (PR #5, by [@poppyer9](https://github.com/poppyer9)).

#### Files you `@`-mention are forwarded

Picking a file or a directory from the TUI's `@` menu used to fail with `400 attachment not
supported` — which also made a home-screen submit read as "Failed to create session". Non-image
`file://` URIs now travel as ACP `resource_link` blocks, which every agent must accept (PR #6, by
[@poppyer9](https://github.com/poppyer9)).

#### A cold `GET /api/agent` answers with real modes

It used to fall back to a synthetic primary agent until some session happened to be warm, so a
freshly started client saw no modes at all (PR #4).

### Fixed

- **A restored session no longer spins on a tool-only reply**: some agents open a turn with an
  internal bookkeeping tool and end it there; the matrix now counts that as a turn rather than a
  failure.
- **`/api/project` and `/api/location` carry `worktree`**, which is what opencode desktop groups
  sessions by.

### Verified

| Platform | The gate | Real-agent matrix |
|---|---|---|
| macOS 15.8.3 | ✅ | 5 builds × 8 agents |
| Debian 12 | ✅ | **40/40 PASS** |
| Windows 11 | ✅ | 39 PASS / 1 UNKNOWN |

480 unit tests, 0 skipped.

---

## v0.2.1

### Fixed

- **A restored session no longer spins forever.** `usage_update` and `session_info_update` frames
  arriving after a `session/load` were treated as conversation output, which opened a turn that
  nothing would ever close. Only real agent output starts one now (PR #3, by
  [@poppyer9](https://github.com/poppyer9)).
- **The model catalog is announced when it finally arrives.** `/api/model` could answer the
  `acp/default` placeholder while a `session/load` was still in flight; the catalog is now
  announced after every path that can produce one.
- **`/api/command` no longer replays every remembered session** in the directory to discover the
  agent's slash commands — it starts one.
- **Replayed transcripts keep their tool results**: failed and cancelled historical calls render as
  errors, and replayed reasoning carries a time instead of spinning.

---

## v0.2.0

### Highlights

#### Windows works now

1. **Every launch rule lives in one place**: `.mjs` / `.cmd` / `.bat` script files, a bare command
   name resolved through `PATHEXT`, and images used as given. `agent command not found: node` was
   the `PATHEXT` gap; `spawn EFTYPE` was a script file handed to `spawn` directly.
2. **`pnpm verify:win`**: the same gate through a Windows door — typecheck, the unit suite, the
   e2e smoke run, and the protocol round-trip.
3. **Nine Windows unit failures, two JSON-escaping assertions, and a `--help` that lost its whole
   forwarded-flags section** (opencode answers with CRLF there, and npm installs it as a `.cmd`
   that `execFileSync` cannot launch).

#### The official ACP SDK

1. **No hand-written wire protocol** — it rides `@agentclientprotocol/sdk`.
2. **Every frame is validated against the published schema** (`tests/acp-schema.test.ts`), so a
   misspelled field fails in the suite instead of at the first real agent.

#### Thinking and reasoning effort are wired through

1. **`/thinking`'s `model.variant` now reaches the agent's effort option.**
2. **The effort option an agent reports shows up in the picker.**
3. ★ Recorded because it cost a day: **dsh's official `acp` profile names that option
   `reasoning_effort`**, not `effort`.

#### Double-Esc now really stops the turn

Pressing Escape twice used to leave the spinner running. The root cause was a
`session.tool.failed` carrying an empty `content: []`: the client rewrites tool content on
v2.3+, threw on the empty array, and swallowed the interrupt event behind it.

#### Session history and resume

1. **A restored session keeps its historical timestamps** (PR #2, by
   [@poppyer9](https://github.com/poppyer9)) — old conversations no longer pile up under "Today".
2. **The model list refreshes after a resume**, so the footer and the transcript cards agree.
3. **The agent's own private sessions are no longer imported as `ses_acp_…` ghost tabs.**

#### A nicer exit wordmark, and a logo

The wordmark gained the four letters it never had (`a`, `i`, `l`, `t`), and the project has a
`logo.png` / `logo.svg` generated from the same glyph tables (`scripts/make-logo.py`).

#### Real-agent coverage for `agy acp` and `gemini --acp`

The matrix now drives seven agents instead of five.

### Verified

| Platform | The gate | Real-agent matrix |
|---|---|---|
| macOS | ✅ | 34 passed / 1 blocked |
| Linux (Debian 12) | ✅ | 30 passed / 5 blocked |
| Windows 11 | ✅ | 30 passed / 5 blocked |

The matrix is **5 TUI versions × 7 agents** (`opencode acp`, `claude`, `codex`, `qwen`, `dsh`,
`agy`, `gemini`), three real turns per cell.

- **`agy acp`** passes on all three platforms.
- **`gemini --acp`** is BLOCKED in every cell, and the cause is gemini-cli: the gateway caps
  `topK` at 40 while its built-in `chat-base` preset hard-codes 64, and the documented
  `customAliases` workaround **works in CLI mode and is ignored in ACP mode** — the bundle walks
  `modelConfigs.customAliases` only to collect the alias NAMES into `validModels`, never applying
  the alias's config. Details in [docs/AGENT-CAPABILITIES.md](docs/AGENT-CAPABILITIES.md).

### Upgrading

- **No breaking changes.** `~/.opencode-acp-client/sessions.json` keeps its schema, and the
  environment variables are still `OPENCODE_BIN` plus `OPENCODE_ACP_CLIENT_*` — **no aliases**.

---

## v0.1.0

First published version: the opencode v2 TUI driving any ACP agent, with one ACP connection per
agent program and sessions multiplexed over it.
