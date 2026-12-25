# Desktop isolation: what the sandbox shares, proxies, and isolates

> [中文](DESKTOP-ISOLATION.zh.md)

`oc-acp-client desktop` launches the installed desktop in a **sandbox profile**. This page is the
contract: which processes exist, what they share with the user's real desktop and TUI, which requests
the bridge proxies to a local `opencode serve`, and what stays outside the sandbox.

The original app is deliberately untouched: double-clicking **OpenCode** opens the normal desktop
with the user's own profile. The sandbox is reached only through the command.

```bash
oc-acp-client desktop [--root <dir>] [--no-open] -- <agent>
```

Default root: `~/.opencode-acp-client/desktop`. The command starts a service for the agent, then
launches the same desktop binary with upstream's `OPENCODE_DESKTOP_TEST_ROOT` and prints the agent's
bridge URL (add it once under **Settings → Servers** in the sandbox).

## 1. Processes and directories

```
sandbox desktop (same OpenCode.app / opencode-desktop binary)
  userData                 <root>/desktop
  XDG_CONFIG_HOME          <root>/config
  XDG_DATA_HOME            <root>/data
  XDG_STATE_HOME           <root>/state
  XDG_CACHE_HOME           <root>/cache
  local opencode service   channel "local" (49375), same roots as above

oc-acp-client service (the sandbox supervisor)
  OPENCODE_ACP_CLIENT_STATE  <root>/acp
  service.json / sessions.json / agents/ / log/  all under <root>/acp

web-UI helper (one `opencode serve` per agent, owned by that service)
  config                    <root>/config          (same as the sandbox desktop)
  state/data/cache          <root>/acp/opencode/agents/<agent-hash>/{state,data,cache}

ACP agent (spawned by the service)
  inherits the service environment; NOT redirected into <root>
```

The helper is a **second** opencode server. It is not the desktop's local service, and it is not the
user's real `opencode serve`.

The service starts one helper **per agent** when that agent's bridge starts (in parallel with the
agent), because project/worktree/fs are proxied to it. That is one extra local `opencode serve`
(~150 MB measured) per agent; the owner accepted that for per-agent project/worktree isolation.
If a helper cannot start, that agent's project/worktree/fs routes return 503; there is no native
fallback. `serve`/`--standalone` keep a single private helper.

## 2. What is shared with the original desktop

Only the **binary/version** and the OS user/machine. Nothing else:

| Item | Original desktop | Sandbox | Shared? |
|---|---|---|---|
| App binary / opencode version | installed app | same binary | ✅ same |
| userData, tabs, project selection | app-managed profile | `<root>/desktop` | ❌ |
| XDG config (settings/plugins/MCP definitions) | `~/.config/opencode` | `<root>/config` | ❌ |
| XDG data/state/cache (DB, logs, auth files) | real opencode data | `<root>/…` | ❌ |
| Local service port / single-instance lock | `latest` (49374) | `local` (49375), separate lock | ❌ |
| `opencode://` protocol registration | registered | disabled in the sandbox | ❌ |
| Bridge / agent process | not involved | `<root>/acp` | ❌ |

The sandbox is a **fresh opencode profile**: it does not inherit the user's settings, plugins,
credentials, sessions or MCP configuration. Conversely, changes made in the sandbox do not affect the
TUI or the original desktop.

## 3. Sharing inside the sandbox

| Between | Shared | Not shared |
|---|---|---|
| sandbox desktop ⇄ helper | `<root>/config` (one config, one set of plugin/MCP definitions) | state/data/cache (separate SQLite DBs) |
| sandbox desktop ⇄ bridge | the server URL the command prints; the session lives in the bridge | profile, config, DB |
| bridge ⇄ helper | proxy target; config/plugin routes (`/api/config`, `/api/plugin`) use `<root>/config`, while `/api/mcp` is ACP-agent-specific and never read from opencode config | service state vs helper state |

`OPENCODE_ACP_CLIENT_HELPER_CONFIG` is what makes the helper and the desktop's local service agree on
config. The bridge honours it in `opencodeConfigBase()` for config/plugin routes. MCP is not read
from opencode config: the TUI/desktop `/api/mcp` route is empty unless the ACP agent exposes a
compatible extension (currently qwen-code's `qwen/status/workspace/mcp`).

## 4. Requests the bridge proxies to the helper

Only routes that are machine-local and that the bridge does not implement itself:

| Route | Methods | Notes |
|---|---|---|
| `/api/vcs*` | GET/POST | git data/actions from the reference helper |
| `/api/fs/read/*`, `/api/fs/list`, `/api/fs/find` | GET | the reference opencode implementation (relative `path` resolved against the location). Helper-only: no native fallback; 503 with a reason if it is unavailable |
| `/api/experimental/fs/write` | POST | raw body forwarded byte for byte |
| `/api/experimental/fs/watch` | POST/DELETE | SSE streamed |
| `/api/pty` | GET/POST | list/create |
| `/api/pty/{id}` | GET/PUT/DELETE | terminal lifecycle |
| `/api/pty/{id}/connect-token` | POST | single-use ticket |
| `/api/pty/{id}/connect` | **WebSocket upgrade** | terminal data, both directions |
| `/api/experimental/persistent-pty*` | all | create/read/update/delete, snapshot, connect-token, connect, handoff, shutdown |
| `/api/config` | GET | sandbox config document; its `info.model` is replaced by the ACP catalog's (or omitted) |
| `/api/config/shell` | GET | the sandbox's shell list |
| `/api/experimental/config` | PATCH | writes the sandbox config |
| `/api/plugin` | GET | sandbox plugin list |
| `/api/plugin/check`, `/api/plugin/gui`, `/api/plugin/update` | POST/GET/POST | sandbox plugin checks/UI/updates |
| `/api/mcp`, `/api/mcp/resource` | GET | **not proxied** to the helper; empty unless the ACP agent exposes MCP state (qwen-code compatibility) |
| `/api/experimental/mcp/{server}` (+ `/connect`, `/disconnect`, `/app/call`, `/app/resource`) | PUT/DELETE/POST | **not proxied** to the helper; MCP belongs to the ACP agent |
| `/api/reference` | GET | sandbox reference search |
| `/api/websearch`, `/api/websearch/provider` | POST/GET | sandbox search provider |
| `/api/location`, `/api/project`, `/api/project/current`, `/api/project/{id}`, `/api/worktree*` | GET/POST/PATCH | this agent's helper project/worktree store; project settings now live with the helper |
| `/api/location/reload` | POST | reload this helper's config/MCP; native 204 only when no helper is available |
| `GET /` and assets | GET | the web page (outside `/api/`) |

The helper is loopback-only; the bridge's password and CORS allowlist run before the proxy, and the
bridge's own `Authorization`/cookie headers are not forwarded. Path, query (including
`location[directory]`) and body are preserved.

## 5. Requests that stay native (or are declared unsupported)

| Route | Why not proxied |
|---|---|
| `/api/shell*` | the TUI's `!command` |
| `/api/session*`, messages, prompt, permission, form, model, agent | the session/agent surface is ours; proxying would answer from opencode's own session store |
| `/api/credential`, `/api/integration*` | empty / declared refusals; these are opencode provider auth and do not drive the ACP models |

Config/plugin/reference/websearch are proxyable to the agent's helper (one helper per agent), while
the config document remains intentionally shared. `GET /api/config` still replaces the helper's
`info.model` with the ACP model. `/api/mcp` is agent-derived and never proxied to opencode in
either mode; it is empty unless the ACP agent exposes a compatible extension (currently qwen's
`qwen/status/workspace/mcp`).

## 6. What is isolated — and what is not

Isolated: desktop profile/userData, all four XDG roots, local-service port and singleton lock,
protocol registration, the sandbox service state, the helper's state/data/cache, and the sandbox's
copy of opencode config.

**Not** isolated:

- the **filesystem and shells** reached through `/api/fs/*` and `/api/pty*` — they operate on the real
  machine by design;
- the **ACP agent process** — it inherits the service environment (real `HOME`, real agent config);
  the sandbox is for opencode/desktop state, not for the agent;
- the OS account, network, and the shared opencode/desktop binaries.

## 7. Can desktop and the TUI share one session?

Yes, **if both point at the same BridgeServer**. Isolation does not isolate the bridge.

```
TUI ──────┐
          ├── one BridgeServer (one agent, one session map, one SSE hub) ── ACP agent
desktop ──┘
```

- Same URL ⇒ same `ses_…` ids, transcript, SSE events and permission queue. Each client keeps its
  own tabs/settings.
- The default `desktop` command starts its **own** sandbox service/bridge; the TUI's service has a
  different one. Those two bridges do not share sessions. Choose one:
  - **A.** add the TUI's bridge URL (from `service status`) to the sandbox desktop's server list;
  - **B.** attach the TUI to the sandbox bridge URL with `--server <url>`;
  - **C.** run one `oc-acp-client serve -- <agent>` and point both clients at it.
- Do **not** open the same ACP session through two **different** bridges: the agent backend is
  one-writer and the second `session/load` fails with `Internal error`.
- Two clients may watch one session safely; only one prompt can run at a time. The second prompt is
  queued/rejected by the bridge/agent, not by the profile isolation.

## 8. Caveats

- `OPENCODE_DESKTOP_TEST_ROOT` is an upstream **test** switch; pin the desktop version you support.
- The sandbox starts from an empty opencode profile; add the server once; it persists in the sandbox
  profile.
- The service must be running for the desktop's server entry to work. The command starts it;
  `service start` starts it alone. Stop it with the env the command prints:
  `OPENCODE_ACP_CLIENT_STATE=<root>/acp OPENCODE_ACP_CLIENT_HELPER_CONFIG=<root>/config oc-acp-client service stop`.
- A packaged desktop's own local service uses the `local` channel (49375) to avoid the usual
  `latest` (49374); do not run another desktop on the same channel.
- The agent process is not sandboxed; do not assume its files/credentials are isolated.
