# How the bridge serves the web UI

opencode v2.2 and later ship a **web UI** — the same interface as the TUI and the desktop, served as
a normal web page. It is worth supporting because it needs nothing installed on the machine a person
is sitting at: open a URL and you are talking to the agent.

The bridge cannot serve it on its own. The page is a compiled bundle, and a bundle shipped inside
this package would be pinned to one opencode release — every upstream change to the interface would
be a release of ours. **So the bridge borrows the bundle from a real `opencode serve` and serves it
from its own origin, next to the routes it already implements.** This page records why that shape was
chosen, what it costs, and the conflicts that had to be settled.

---

## 1. What a real web UI needs from its origin

Measured against `opencode serve` (v2.4.1), listening on a loopback port:

| Request | Answer | Notes |
|---|---|---|
| `GET /` | `200 text/html` | the whole app shell; **no authentication** |
| `GET /_assets/*` | `200`, hashed filenames | the compiled bundle; **no authentication** |
| `GET /site.webmanifest`, `/favicon.ico`, `/robots.txt` | `200` | same public class |
| `GET /api/*` | `200` with `Authorization: Basic …`, **`401` without** | `WWW-Authenticate: Basic realm="Secure Area"` |
| any unknown path | `200 text/html` | SPA fallback — `/ws` and `/pty` answer HTML, not a route |

Two facts decide the design:

★ **The front end talks to `location.origin`.** The bundle resolves its server as
`currentServerUrl: () => location.origin + <prefix>` and its CSP is
`connect-src 'self'`. A page served from `A` therefore cannot be pointed at an API on `B` — no
configuration, no CORS origin, nothing. **The page and the API must share an origin.**

★ **Credentials travel in the URL or the header, never in a cookie.** The server accepts
`Authorization: Basic <base64(user:pass)>` **or** `?auth_token=<the same base64>`
(`packages/server/src/middleware/authorization.ts`); the `opencode pair` link is that query form,
and the bundle strips the parameter once it has read it. Nothing in the exchange is origin-bound
except the page's own `fetch` calls, which are same-origin by construction.

★ **The git panel is real git, not a mirror.** `vcs.status` / `vcs.diff` / `vcs.branch` /
`vcs.base` run `git` in the session's directory (`src/vcs.ts`), and a directory that is not a work tree
answers the spec's `LocationNotFoundError` — the panel says "not a repository" instead of "no changes".
`vcs.init` refuses (`VcsInitNotSupportedError`): creating a repository in a user's directory is not this
bridge's decision to make.

★ **The page's file panel reads bytes, not JSON.** The right-hand file panel and the composer's
file mentions call `GET /api/fs/read/<path>?location[directory]=…` and decode the response as a
`Uint8Array` (`workspaces/files/model.tsx` → `fileContentFromBytes`); a media element takes its `src`
from the same route when the server has a password. The TUI never calls it, so the bridge can serve
every other route the panel needs and still show an empty pane — the route is part of "a real web UI
from its origin", not an optional extra.

Together: **the bridge has to serve the page from its own origin, and it has to forward the
credentials it is given.** That is what it does.

---

## 2. The shape: one more proxy, off by default

```
browser ──GET /──────────▶ bridge ──plain GET──────────▶ opencode serve (loopback, private)
        ──GET /api/*─────▶ bridge  (its own answer — the page's API is OURS)
        ──GET /_assets/*─▶ bridge ──plain GET──────────▶ opencode serve
```

- **`/api/*` session/agent routes are never proxied.** The page is the client; its session API is the
  bridge's own — the same
  routes the TUI and the desktop use. Proxying them would serve opencode's sessions, not the
  agent's, which is the whole point of this product inverted.
- **Everything else is fetched from the helper**, with its body re-served from our origin. There is
  no caching by the bridge beyond what the helper's own `cache-control` says: the filenames are
  content-hashed, so re-fetching costs one round trip per asset per page load and never serves a
  stale build after an upgrade.
- **`serve` is what serves it.** A TUI launch serves no page: a person running the TUI should not have
  an HTTP server with a browser UI on it that they did not ask for. `serve` does, because that is the
  command opencode describes as "Start the v2 API **and web server**".

---

## 3. How the helper is started

```bash
oc-acp-client serve --port 8765 . -- qwen --acp
```

**That is the whole invocation.** No address, no password, no second terminal: `serve` starts an
`opencode serve` the first time somebody asks for the page, borrows its bytes, and re-serves them on
its own address.

★ **It used to be the user's job.** The original design handed the helper to whoever wanted the page
(`--web-proxy <url>` + `--web-password`), on two grounds: spawning it means managing a second
process's lifecycle, port and password, and the `opencode` binary the bridge resolves may not be the
bundle someone wanted. **Both grounds are real, but the price was wrong** — it made the user learn
our plumbing, and it put two flags in the help that opencode does not have at all, while opencode's
own `serve` carries the page and needs neither. Once the service was unified, the "one more process
to manage" was already its job, so:

- **Who starts it**: the service starts one and every bridge shares it; a standalone `serve` starts
  its own, which goes away with it.
- **The port**: `freePort()` picks it, nothing exposes it.
- **The password**: generated per run and recorded beside opencode's own in `service.json`'s
  `password`; loopback never presents it.
- **The version**: `readHelperVersion` still gates it, and a v1 helper is refused with the version it
  found — that concern was not removed by starting it here, it is caught by the check.
- **The state**: each service helper uses
  `<state>/opencode/agents/<agent-hash>/{state,data,cache}`; a standalone `serve`/`--standalone`
  helper uses `<state>/opencode/standalone-<pid>/{state,data,cache}`. No two helpers share an
  `opencode.db`, project/worktree store, auth or caches; config is still shared unless the sandbox
  config root is set.
- **`--web-proxy` is gone from the CLI.** `serve` and `--standalone` start their own local helper;
  a service bridge asks the service. The `BridgeServer` option remains for unit fixtures that inject
  a fake helper, but argv does not expose it.

★ **The helper gets a password for its own API.** It listens on loopback, but its `/api/*` requires
Basic auth (upstream's rule). The service generates one per helper, passes it as
`OPENCODE_PASSWORD`, and records it in a `0600` file `<state>/helper-secret`; the bridges use that
helper only to proxy the local whitelist (file writes/watch, PTY, reference, websearch — see
[DESKTOP-ISOLATION.md](DESKTOP-ISOLATION.md)). The page's static bytes stay public,
and the browser never talks to the helper. The bridge's own port is the one that faces the network,
and it carries its own authentication (below).

---

## 3.5 Reaching it from another machine

Three ways, in the order this project recommends them:

1. **SSH forward** (no port exposed, no password needed — the request arrives over loopback):
   `ssh -N -L 4096:127.0.0.1:<agent port> <host>`, then open `http://127.0.0.1:4096`. The agent's port
   is the one `service status` lists under the agent, not the service's own first line.
2. **Your own proxy** in front of the agent port, then `pair --url https://<your host>` so the link it
   prints names the address you actually reach.
3. **`serve --hostname`** when the port itself must be reachable: `--web-password` is mandatory there
   and it guards `/api/*`, not only the page (see §4.2 — that distinction was a real hole once).

`service set hostname 0.0.0.0` moves the *service-hosted* bridges the same way, with the password
from `service set password …`; it is the persistent form of option 3, and it is what makes "survives a
restart" and "reachable from the LAN" true at the same time.

4. **The provider tunnel** (`service set remote true`, then `service restart`): the service dials out and
   the provider forwards to the agent's loopback port, so nothing has to be reachable and no certificate is
   issued here. `service status` prints the address under its agent and `pair --remote` prints the tokenised
   link. ★ Treat that URL as a password: the tunnel terminates in our own process, so a tunneled request
   arrives as loopback and never meets the password rule — the random route is the only secret.

## 4. The conflicts, settled

### 4.1 Two servers, one origin

The page is served by the bridge; its API calls land on the bridge. Session/agent routes
(`/api/session*`, model, permission, project, …) are always OURS, so "which server answered
`/api/session`" has exactly one answer. A short, machine-local whitelist (fs writes/watch, PTY,
reference, websearch) is proxied to the helper; none of it is session state. The
full list and its sandbox rules are in [DESKTOP-ISOLATION.md](DESKTOP-ISOLATION.md).

### 4.2 Authentication

The page assumes it can authenticate: on a real server every `/api/*` call carries Basic
credentials, and a page that gets `401` shows the sign-in screen. The bridge has no authentication at
all today (see `docs/DESKTOP.md`, `serve --hostname`). **Serving a browser UI on that basis would
publish the agent's execution to anything that can reach the port** — worse than the desktop
situation, because the desktop at least is not a URL a person bookmarks.

So this feature brings a password with it:

- **A password is generated per run** (unless `OPENCODE_WEB_PASSWORD` is set) and recorded in
  `service.json`'s `password` — the same field, in the same place, as opencode's own. It is asked
  only of **non-loopback** requests, which is `opencode serve`'s rule: the TUI, the desktop and a
  browser on this machine all come over loopback and never present it.
- The bridge answers `401` with `WWW-Authenticate: Basic realm="Secure Area"` for `/api/*` unless
  the request carries the password — as Basic, or as `?auth_token=<base64("opencode:<pass>")>`, the
  two forms the page and the pair link already use. Implemented to the same rule as the helper, so
  a bundle that works against `opencode serve` works here unchanged.
- **Scope: `/api/*` only.** Static assets stay public, exactly as they are on a real server, so the
  page can paint its sign-in screen. Nothing in an asset is a secret.

- **opencode v2.1-v2.6 pairing endpoints.** `POST /api/pair` issues a short-lived single-use code;
  `GET /auth/connect/:code` answers a browser with `302` to `/#pair=<code>` plus the bridge cookie
  (legacy v2.x UI ignores the hash and uses the cookie) and answers `Accept: application/json`
  with `{token}` (v2.6 Rune stores it and sends it as the Basic password).
- **Durable cookies.** The browser session cookie lasts 400 days and is minted whenever an accepted
  Basic/pairing credential reaches an API call. A 401 without a presented cookie never clears a
  cookie belonging to another tab. This keeps reloaded `/server/<base64(server)>/session/<id>`
  URLs authenticated, matching native opencode.

### 4.3 The bridge's own clients

The TUI and the desktop **do not send credentials** — they connect over loopback and were verified
that way. Requiring a password for them would break every existing setup.

The line is drawn by where the request came from, not by which client it is:

| Request | Password |
|---|---|
| loopback (`127.0.0.1`, `::1`) | not required |
| anything else | required |

★ That is the same rule the rest of the bridge already lives by: `serve --hostname` defaults to
`127.0.0.1` because there is no auth; the moment it accepts other machines, there is. A TUI on the
same machine keeps working with no configuration, and a browser anywhere else must sign in.

### 4.4 The page's own routes versus ours

The helper answers unknown paths with the SPA fallback (`200 text/html`). The bridge already answers
unknown `/api/*` with a shaped empty envelope — a 200/204 that the TUI expects — and that rule does
not change: **`/api/*` is ours, always.** Outside `/api/*` the fallback is correct and is passed
through; nothing else in the bridge claims those paths.

### 4.5 Streaming

The page opens an event stream. It must be `/api/event` on **our** origin — the bridge's own SSE,
already implemented and already what the TUI and the desktop subscribe to. Nothing to proxy. The
helper's own SSE routes are never reached; the helper still has its own loopback password because the
bridge proxies file/PTY/config routes to it.

★ Verified before relying on it: the bundle's `EventSource` targets the same origin as `fetch`
(`location.origin`), so there is no second, hidden connection to redirect.

---

## 5. Failure behaviour

| Situation | What happens |
|---|---|
| a TUI launch (no `serve`) | no page; every path behaves exactly as before |
| the helper is opencode v1 | **refused at startup**, naming the version it found (a v1 page speaks the v1 API) |
| helper not reachable | `GET /` answers `502` with one line of text; `/api/*` is unaffected — the TUI and the desktop on that bridge keep working |
| helper answers 404 for an asset | that asset is a `404`; the page shows its own broken state |
| helper is a different opencode version | the page loads and talks to **our** API; anything the bundle expects from `/api/*` that we do not answer is the ordinary compatibility question, not this feature's |

★ The third row is deliberate: **a missing helper must not take the bridge down.** The people using
the TUI never asked for a web UI, and the proxy is the part that depends on another process.

---

## 5.5 The one real requirement: the helper must be opencode v2

★ **Measured the expensive way.** A Windows VM's `opencode` was **1.19.6**, and its web UI is a
different program: it asks `/project`, `/session/status`, `/provider`, `/path` — **no `/api/` prefix**
— while this bridge implements the v2 surface. The result was a page that loaded, painted its chrome,
and left `<main>` empty while every request it made answered 200. Hours went into doubting the
browser (Edge, then Chrome), the launcher, the path separators, the directory and the DOM before the
page's own request list gave it away in one line.

The bridge now refuses a v1 helper at startup, with the version in the message:

```
the web UI needs opencode v2, but /path/to/opencode is v1.19.6. Its page speaks the v1 API
(no /api prefix) and this bridge serves v2, so the page would paint its chrome and show
nothing. Install opencode v2 and point OPENCODE_BIN at it.
```

It cannot make a v1 page speak v2, and a page that renders nothing looks exactly like a bridge bug.

★ **Where the check lives, and why there.** The TUI launch already refused a v1 (`launchClient`'s
`version.supported` gate). `serve` now needs opencode on EVERY run, because it serves the page by
default — so the same gate applies there too, in `startLocalWebHelper` and in the service's helper.

★ **A machine with no opencode at all** is the one case worth naming, and it was measured with
`OPENCODE_BIN=/nonexistent/opencode`:

```
GET /api/health  -> 200                                  (the bridge's own work is unaffected)
GET /            -> 404 "not implemented: GET /"
log: [web] could not start the web-UI helper: … spawn /nonexistent/opencode ENOENT
```

The first attempt at this was worse than a 404: the failed `spawn` emits `error` on the child, an
unhandled `error` event on a ChildProcess is a throw, and `serve` died on it — taking `/api/*` with
it. The page's failure must never be the bridge's failure, so the spawn error now rejects the page
request and leaves everything else answering. The reason is in the log rather than on the page,
which is the noisier of the two truths and the one an operator can act on: point `OPENCODE_BIN` at
a v2 install to get the page.

### What that means for the Windows web-UI e2e

The Windows VM still has v1 installed, so its web-UI run reports 8 of 11 — **the harness is correct
and the environment is not**. The same bridge, the same page and the same assertions pass on macOS
(15/15) and Linux (15/15), where v2 is installed. Re-run it after installing opencode v2 there.

## 5.6 Windows once "showed no project row" — that was the ERROR screen, not an empty state

**The bridge was never at fault, and there is no per-platform difference in the page. What was
wrong is one URL the harness handed the browser.**

A long-standing conclusion said that on Windows `/` rendered an empty state and `/project/<dir>`
rendered nothing clickable, and therefore that this was **an interactive check that cannot be
completed headless**. That conclusion was wrong, and the reason is something whose text we never
read:

The page carries its own error screen. `错误详情` ("error details") is a `<label>`, and the stack
trace is the `value` of the `<textarea>` under it — read through `.innerText` it is **empty**, and
that one mistake is the whole of "the details were not there". Read properly:

```
Error: Unrecognised route!
    at ml (.../_assets/current-pI1oTbKy.js:3:25484)     <- the bundle's router
```

**The page was on its own error screen, not an empty state.**

### The cause: an encoding mistake

The harness opened, on Windows only,

```js
`${bridgeUrl}/project/${encodeURIComponent(workDir)}`
```

`encodeURIComponent` turns the whole directory into **one path segment** (`%2FUsers%2Fpoet%2F…`), and
the bundle's router wants real segments: `/project/<dir>` is a route it accepts, the `%2F`-encoded
form is not.

**The product is identical on both platforms.** Measured against a real `opencode serve` (v2.4.3):
`/`, `/project/<dir>` and an **invented** path all answer the **same 9401 bytes** — the SPA fallback,
where the path is read by the router *inside* the document and never by the server. Our bridge
forwards those paths byte-identically.

`scripts/e2e-web.mjs` now opens `/` on every platform and opens the conversation the way the page
does, instead of typing a route at it.

### Three hypotheses it disproved, each by measurement

| Hypothesis | Result |
|---|---|
| backslash / drive-letter spelling | NO — the page normalises separators itself (`replaceAll`) |
| the shape of `/api/project` | NO — correct; `canonical` is a real Windows path |
| headless cannot do it | NO — the same headless Chrome renders home → session row → composer and round-trips a prompt |

**The lesson worth keeping**: the stack trace under `错误详情` is in the `<textarea>`'s `.value`. When
a page "draws nothing", read that before reaching for a platform difference.

## 5.7 The project list in the sidebar is CLIENT state, not `/api/project`

Measured on a live page: `GET /api/project` returned **three** projects, the page's own Network
panel showed all three, and the sidebar still listed **two**. That is not a bridge bug — the sidebar
renders the client's **persisted layout**, and only these three flows ever add to it:

```ts
// packages/app/src/home/projects/controller.tsx — the ONLY caller of home.project.add
pickDirectory({ … onSelect: (result) => home.project.add(conn, homeProjectDirectories(result)) })
// home/model.ts → home/projects/add.ts: addProjects(context, directories) → context.projects.open(item)
// shell/state/layout.tsx: LocalProject = Partial<Project> & { worktree, expanded }; Persist.global("layout")
```

1. the **add-project** picker (the folder+ icon beside the sidebar heading),
2. **Settings → Workspaces → Projects**,
3. adding/editing a server, which seeds the directory you pick.

**Opening a session does not add its project.** The layout is written to `localStorage`, per browser
profile, and it is not re-seeded from the server. Consequences worth knowing before debugging:

| Symptom | Explanation |
|---|---|
| a project exists on the server but not in the sidebar | it was never added **in that browser** (the layout predates it) |
| the same URL in another browser / a private window shows a different list | the layout is per profile — an empty one is normal |
| the project is missing but its **sessions** are listed (with the project's badge) | sessions come from `/api/session`, projects from the layout |
| adding it once makes it stay | that is the intended persistence |

**Self-check, ten seconds**: DevTools → Application → Local Storage → the origin → the `…layout` key.
If the directory is not in it, the sidebar is right and the server is right.

**Nothing to fix in the bridge.** `/api/project` answering every known directory is correct; making
the sidebar auto-show server projects would mean changing opencode's app logic, which this project
deliberately does not do.

## 6. What was measured, and with what

`scripts/e2e-web.mjs` — a real `opencode serve` as the helper, the bridge in front of it, and a
headless browser driving the page: sign in if asked, open a session, send a prompt, read the reply
off the screen. It is not part of `pnpm verify` (it needs an `opencode` binary and a browser), and it
says so when either is missing rather than passing quietly.

The lesson from the desktop harness applies here and is why every check in it is graded from the
**screen**, not from the bridge's log: a request that was answered is not a page that rendered, and
three of the desktop's nine failures were the harness asserting on its own assumptions.
