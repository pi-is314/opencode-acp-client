# What each agent's missing capabilities cost you here

> 中文版：[AGENT-CAPABILITIES.zh.md](AGENT-CAPABILITIES.zh.md)

> This page records **measured agent capabilities** and the **user-visible consequences** they
> have in this project. The general degradation rules are in [ACP-COMPAT.md](ACP-COMPAT.md); the
> protocol method list is in [ACP-MATRIX.md](ACP-MATRIX.md); the session machinery (two ids,
> resume paths, and the "a failed load never creates" rule) is in [SESSION-LIFECYCLE.md](SESSION-LIFECYCLE.md).

## 0. How to read it (evidence levels)

| Level | Meaning |
|---|---|
| **①** | **Measured here**: the agent was started on this machine, `initialize` was sent, and `agentCapabilities` was read back |
| **②** | **Published source**: the agent's published source was read (a checkout or unpacked package on this machine) |
| **③** | **A survey says so**: only external research claims it; **not re-checked here** |

A cell with no level is **①**. **Capabilities are negotiated, not constant** — an agent upgrade changes them, so re-measure after one.

## 0.5 Identify an agent by `agentInfo`, not by its profile name

dsh's ACP entry point is the built-in ACP app (`@deepseek-ai/dsh-acp-app`), `dsh --profile acp` on
the command line. A profile name can be renamed, deleted, or pointed at another implementation.
**The identity is the `agentInfo` (name + version) and `agentCapabilities` that `initialize`
returns**, not the profile name on the command line.

| agent (identity) | Package / source | `agentInfo` | End-to-end coverage |
|---|---|---|---|
| dsh built-in ACP | `@deepseek-ai/dsh-acp-app` | whatever the agent reports in `initialize` | ✅ full `e2e:dsh-acp` run, repeatedly |
| opencode | the official `opencode acp` subcommand | `OpenCode 2.0.32` | 🟡 initialize, TUI probes, frames; real-model turn pending |
| claude | `@agentclientprotocol/claude-agent-acp` | `0.93.0` (title: Claude Agent) | ⬜ **initialize only** |
| codex | `@agentclientprotocol/codex-acp` | `2.2.2` (title: Codex) | ⬜ **initialize only** |

## 1. The capability table

### 1.0 The thirteen agents covered

| agent | command | who ran it | depth |
|---|---|---|---|
| dsh built-in ACP | `dsh --profile acp` | `e2e:dsh-acp` + `e2e:matrix` | ✅ full flow, repeatedly |
| opencode | `opencode acp` | `e2e:matrix`, `e2e-agent-matrix` | ✅ end to end, across TUI versions |
| agy (Antigravity) | `agy acp` | `e2e:matrix` | ✅ macOS; Linux blocked inside the agent |
| qwen-code | `qwen --acp` | `e2e:matrix`, `e2e-agent-matrix` | ✅ end to end, 3 platforms |
| codex | `@agentclientprotocol/codex-acp` | `e2e:matrix`, `e2e-agent-matrix` | ✅ end to end |
| claude | `@agentclientprotocol/claude-agent-acp` | `e2e:matrix`, `e2e-agent-matrix` | ✅ end to end |
| pi | `pi-acp` | `e2e:matrix` | ✅ all three platforms |
| gemini | `gemini --acp` | `e2e:matrix`, `e2e-agent-matrix` | ✅ end to end (needs a settings file) |
| copilot | `copilot --acp` | `e2e:matrix` | ✅ end to end |
| qoder (CN) | `qoderclicn --acp` | `e2e:matrix` | ✅ end to end |
| kimi | `kimi acp` | `e2e:matrix` | ✅ end to end (upstream turn bug, see 2.11) |
| Hermes Agent | `hermes acp` | `e2e:matrix`, `e2e-agent-matrix` | ✅ 3-turn conversation (2026-12-02) |
| Kiro CLI | `kiro-cli acp` | `e2e:matrix`, `e2e-agent-matrix` | ✅ 3-turn conversation (2026-12-02) |

The table below covers only the **four whose `initialize` reply was read field by field**. For the
other nine the raw reply was never recorded that way, so **their cells are left empty** rather than
turning "it ran" into "every capability was checked".

### 1.1 Capabilities

| capability | dsh built-in ACP | opencode acp | claude-acp | codex-acp |
|---|---|---|---|---|
| `loadSession` (replay history on resume) | **✗** | ✓ | ✓ (①, e2e pending) | ✓ (①, e2e pending) |
| `sessionCapabilities.resume` | ✓ | ✓ | ✓ | ✓ |
| `sessionCapabilities.list` (discover old sessions / titles) | ✓ | ✓ | ✓ | ✓ |
| `sessionCapabilities.close` | ✓ | ✓ | ✓ | ✓ |
| `sessionCapabilities.delete` | **✗** | ✓ | ✓ | ✓ |
| `sessionCapabilities.fork` | ✗ | ✓ | ✓ | ✓ |
| `sessionCapabilities.additionalDirectories` | ✗ | ✓ | ✓ | ✓ |
| `promptCapabilities.image` | **✗ (explicitly false)** | ✓ | ✓ | ✓ |
| `promptCapabilities.embeddedContext` | **✗ (explicitly false)** | ✓ | ✓ | ✓ |
| `session/set_config_option` (switch model) | ✓ | ✓ | ✓ | ✓ |
| `session_info_update` (agent renames a session) | **✗ (0 times measured)** | **✗ (② source)** | ✓ (③) | ✓ (③) |
| `session/list` entries carry `title` | **✗ (no title)** | ✓ (② `withTimestampedFallback`) | unconfirmed | unconfirmed |
| auth methods | none (`authMethods: []`) | `opencode auth login` | `auth.logout` (login is its own channel) | `api-key` / `chat-gpt` |

In one sentence: **dsh's built-in ACP lacks the three big ones (`loadSession`, images, titles)**;
opencode v2 has the fullest surface. claude and codex have had their **initialize** read back, but
end-to-end (a real turn, the TUI, resume) is not yet verified.

## 2. Agent by agent: what you lose here

### 2.1 dsh built-in ACP (`@deepseek-ai/dsh-acp-app`)

```bash
oc-acp-client -- dsh --profile acp      # the profile name is a local example
```

| Missing capability | What it costs you here |
|---|---|
| `loadSession` | **The resume works but shows no history**: `-s` takes `session/resume` (reconnect the same session, no replay), the tab **keeps the real name** (no marker), and the transcript gains a `◈ Notice`: **`Resumed without showing history: this agent "<agent command>" has no session/load capability`**. Whether the context survived is **not guaranteed** — measured both ways on one profile (remembered once after a model switch, not the next time). |
| Titles | It pushes no `session_info_update`, and its `session/list` entries carry no `title` → the title can only be **derived from the first prompt** (which is written to the map, so a resume still shows the real name; a session with no prompt gets the directory name). |
| `promptCapabilities.image` / `embeddedContext` | Image and embedded-context blocks are **dropped and logged**; the text is still sent. |
| `sessionCapabilities.delete` | Deleting in the TUI only removes the local side (map entry + tab); **the agent's session stays**. The bridge tries one `session/delete` in the background; this agent may not even answer, and the timeout logs `agent could not release <id>`. |
| fork / additionalDirectories | Absent; the bridge does not announce them either, so nothing is lost on screen. |


### 2.2 opencode acp

```bash
oc-acp-client -- opencode acp
```

| Capability | What it costs you here |
|---|---|
| `loadSession` ✓ | **Resuming replays the history** — the old conversation is on screen, the opposite of what dsh's built-in `acp` gives you. |
| `session/list` with a title ✓ | The title comes from the list's `title` (`applyBackendTitle`), even when the agent pushes no `session_info_update`. |
| image / embeddedContext ✓ | Attachments and embedded context work. |
| delete / fork / close ✓ | Deleting really reaches the agent side (fork is still limited by the bridge's rule against calling unstable methods). |
| usage | Only the **unstable `usage` in the prompt result** is sent, never `usage_update`; the bridge reads both (see ACP-MATRIX §4). |


A trap on the agent's side, not the bridge's: the `opencode acp` subcommand **has no provider
credentials of its own**, so a turn fails until `opencode auth login` has been run. The error is
carried to the screen as-is.

### 2.3 claude-acp (initialize only, e2e pending)

```bash
oc-acp-client -- npx -y @agentclientprotocol/claude-agent-acp
```

- **initialize measured** (`agentInfo 0.93.0`): announces `loadSession` / `resume` / `list` /
  `close` / `delete` / `fork` / `additionalDirectories` / `systemPrompt` / `image` /
  `embeddedContext` / `auth.logout` / `mcp http+sse`.
- Titles: reported to send `session_info_update` (③, not re-checked here).
- **End-to-end (real turn, TUI, resume) is not fully verified**: the above says "it announces
  this", not "it works in this project". Pending:
  `AGENT="npx -y @agentclientprotocol/claude-agent-acp" bash scripts/e2e-real-agent.sh` plus one
  real TUI turn.

### 2.4 codex-acp (initialize only, e2e pending)

```bash
oc-acp-client -- npx -y @agentclientprotocol/codex-acp
```

- initialize measured (`agentInfo 2.2.2`): equally complete (plus a `subagents` variant). It
  deliberately does **not** send `current_mode_update` (it uses `config_option_update`); this
  bridge handles both, so it makes no difference.
- Auth: both `api-key` and `chat-gpt`.
- **End-to-end not fully verified** (same as above).

### 2.5 `agy acp` (Antigravity) — macOS yes, Linux blocked inside the agent

`agy acp` completes a 3-turn conversation on **macOS** (5/5 TUI versions, `gemini-3.1-pro-low`).
It needs three variables pointing at a gateway — `NO_PROXY`, `GOOGLE_GEMINI_BASE_URL=<host>/antigravity`
and a 36-character `GEMINI_API_KEY` — **plus `modelProvider: "gemini"` in
`~/.gemini/antigravity-cli/settings.json`**. Without the settings key it authenticates against
Google instead and answers `Authentication required` at `session/new`.

**Linux works too, 5/5** — but only when the requests are serialised. `agy` handles
`initialize` and `session/new` CONCURRENTLY (`ACP Request received: session/new` arrives before
`initialize` has finished booting the backend), and a `session/new` that lands during boot is
cancelled: the log reads `Booting backend`, then
`failed to create conversation: canceled: context canceled`. A hand-written probe that pipes both
JSON frames into stdin at once therefore reproduces a failure that the bridge never triggers —
`AcpClient` awaits `initialize()` before `newSession()`. Measured: the same probe writing
`session/new` only after the boot log appears answers `{"id":2}` exactly like macOS.

On Linux it also needs `~/.gemini/antigravity-cli/settings.json` (`modelProvider: "gemini"`) and a
gateway that actually serves `/antigravity` — the Linux box's gateway on the same port does
(`/v1/models` and `/antigravity` both answer there; a probe against the wrong port returns 404 on
`/antigravity` while `/v1/models` still says 200, which reads like "no antigravity here").

### 2.7 `pi-acp` (pi coding agent) — passes on all three platforms

`pi-acp` (0.0.35) is an ACP adapter for `pi` (`@earendil-works/pi-coding-agent`, 1.6.1): it spawns
`pi --mode rpc` and bridges requests and events between the two. It advertises
`loadSession: true`, `promptCapabilities.image`, `sessionCapabilities {list, delete}`, and its
sessions reattach through `~/.pi/pi-acp/session-map.json`.

Measured with `pnpm e2e:matrix --agents pi` — **5 TUI builds × 3 platforms, 15/15 PASS**, every cell
reporting the real catalog `<provider>/<model>` through the LAN proxy, 3 turns, history
intact: macOS 15.8.3, Debian 12, Windows 11.

**Two settings decide whether a pass means anything.** Both live in `~/.pi/agent/settings.json`:

```json
{
  "quietStartup": true,
  "defaultProvider": "<provider>",
  "defaultModel": "deepseek-v4-flash"
}
```

- **`quietStartup: true` is not cosmetic.** Without it `pi-acp` emits pi's startup banner — the pi
  version plus a line per installed skill — as the first turn's text. On this machine that was 27
  `SKILL.md` paths. A cell graded on "did text arrive" therefore PASSES while quoting paths nobody
  asked for; the matrix only noticed once the answer was read rather than counted.
- **`defaultProvider` and `defaultModel` are separate fields.** `defaultModel` is a bare model id,
  not `provider/model`. Writing `"defaultModel": "<provider>/<model>"` leaves the ACP
  `model` configOption at the bundled default (`anthropic/claude-opus-5-5`), so on a machine with
  no Anthropic credential every cell dies in four seconds with no text and no tool call — while
  `pi -p … --model <provider>/<model>` on the same box works, which makes it look like an
  adapter bug.

The provider itself is an ordinary OpenAI-compatible entry in `~/.pi/agent/models.json`:

```json
{
  "$schema": "https://pi.dev/schemas/models.schema.json",
  "providers": {
    "<provider>": {
      "baseUrl": "http://<gateway>/v1",
      "api": "openai-completions",
      "apiKey": "<key>",
      "models": [{ "id": "<model>" }]
    }
  }
}
```

⚠️ `pi` writes its own sessions under `~/.pi/agent/sessions/`; archive them after a real-agent run
the way dsh's are archived.

### 2.6 `gemini --acp` (gemini-cli) — works everywhere, but ONLY with a settings file

★ **`gemini --acp` passes on all three platforms once `~/.gemini/settings.json` is in place.**
That file is not optional: without it the agent sends `topK: 64` from its built-in `chat-base`
preset and a gateway that caps `topK` at 40 answers

    body field generationConfig.topK must less than or equal 40

The fix is a `customAliases` entry whose `generateContentConfig` overrides it:

```json
{
  "security": { "auth": { "selectedType": "gemini-api-key" } },
  "model": { "name": "cm-gemini" },
  "modelConfigs": {
    "customAliases": {
      "cm-gemini": {
        "extends": "chat-base-3",
        "modelConfig": {
          "model": "gemini-3.1-pro",
          "generateContentConfig": { "topK": 40 }
        }
      }
    }
  }
}
```

Measured, one cell of `pnpm e2e:matrix --tui 2.4.1 --agents gemini` per platform:

| platform | gemini-cli | `~/.gemini/settings.json` | result |
|---|---|---|---|
| macOS 15.8.3 | 0.71.1 | yes | **PASS** |
| Debian 12 | 0.70.0 | yes (written during this run) | **PASS** |
| Windows 11 | 0.71.1 | yes (written during this run) | **PASS** |
| Windows 11 | 0.71.1 | **no** | BLOCKED, the `topK` 400 above |

**Check this file first whenever a gemini cell comes back BLOCKED.** It is the agent's own
configuration, not the bridge's: the bridge sends `session/set_config_option` exactly as ACP
defines it, and the agent chooses what to put in the request body.

★ A correction worth recording: an earlier revision of this page claimed the ACP path **ignores**
`customAliases` and applies only the built-in preset. That was wrong — it was inferred from a
bundle fragment that walks `customAliases` to collect valid model NAMES, which is a different use.
The alias does apply under ACP; the failures were a missing file on Linux/Windows and a stale
gateway on macOS.

#### The "20% flaky" report was two mistakes in our own test, not the agent

For a while gemini cells failed roughly one run in four — the same rate on all three platforms,
with the same TUI build sometimes passing and sometimes not. It looked like a startup race, then
like a gateway that dropped `topK`. Both readings were wrong.

What the ACP frames actually showed: gemini-cli **begins a turn by calling an internal
bookkeeping tool** (`update_tactical_intent`, `update_topic`) and, some of the time, ends the
turn there **without ever emitting `agent_message_chunk`**. The turn ran; the tool executed; the
row completed with `time.completed` set and a `tool` part and no text.

Two things in `scripts/e2e-matrix-real.mjs` then turned that into a red cell:

1. **The prompt was ambiguous.** `"In one short sentence: what is a protocol?"` was read as an
   instruction about the session itself about a quarter of the time — the model called
   `update_topic` with the question as the topic. Now it asks for a token to be echoed.
2. **The grading counted text as the only output.** An empty `text` was graded `FAIL` even when
   a tool had run. `rows()` carries a `tools` count now: turn 1 passes on text **or** a tool
   call, and turns 2/3 — which exist to prove recall — report `UNKNOWN` rather than `FAIL` when
   the model said nothing.

Measured after both changes: **10 runs, 9 PASS / 1 UNKNOWN / 0 FAIL** (was 6 PASS / 2 FAIL).

★ The lesson generalises: a cell that fails intermittently *and* passes after unrelated changes
is a signal about **the test**, not the agent. Read the ACP frames before blaming the transport —
`tool_call` frames on the wire said exactly what happened, and the failure log (HTTP polling
only) said nothing.

★ Also needed on every platform: `NO_PROXY` for the gateway's host, `GOOGLE_GEMINI_BASE_URL`
pointing at `<gateway>/antigravity`, a 36-character `GEMINI_API_KEY`, and — for headless runs —
`GEMINI_CLI_TRUST_WORKSPACE=true`, without which the agent refuses an untrusted directory.

### 2.8 `qwen --acp` (qwen-code)

`qwen` ships its own ACP entry point; no adapter package is needed. **It prints startup noise on
stderr** (version, config loading) before the JSON-RPC starts — the bridge reads stdout only, so this
does not affect the protocol.

**Measured** (`e2e:matrix`, 5 TUI builds × 3 platforms): every cell PASS, each reporting the real
model `acp/qwen4-max`, 3 turns, history intact.

★ A trap already hit: an earlier version of the matrix dropped `--acp` when building the agent
command, so qwen started as a plain CLI, never spoke ACP, and every cell timed out waiting for
`initialize` (measured: 117–119 s per cell). It read as "a slow agent"; it was **a missing flag**.
`discoverAgents` now passes the caller's flags through explicitly.

### 2.9 `copilot --acp` (GitHub Copilot CLI)

BYOK goes through the **legacy `COPILOT_PROVIDER_*` environment** (`copilot help providers-env`),
**not** `~/.copilot/providers.json`: on an account without individual-model access the file route
answers `only Copilot Fusion mode is available on your plan`, while the variables work — and need no
GitHub login.

The four variables come from the environment the matrix is launched with, so **no credential lives
in the script**.

**Measured**: covered by `e2e:matrix`, end-to-end PASS.

### 2.10 `qoderclicn --acp` (Qoder CLI, CN build)

The CN `qoderclicn` and the international `qodercli` are **two products with two accounts**: a CN
token is rejected by the international build and vice versa; the CN config lives under `~/.qoder-cn/`.

★ Auth is one variable, no browser. But a **BYOK model must be declared at the TOP LEVEL of
`~/.qoder-cn/settings.json`** (`providers` + `model`) — the `modelConfigs` block the binary's own
schema advertises **does nothing on its own**.

**Measured**: covered by `e2e:matrix`, end-to-end PASS.

### 2.11 `kimi acp` (Kimi Code CLI)

`kimi acp` is the documented ACP entry point. Providers live in `~/.kimi-code/config.toml`:
`[providers.<name>]` with `type = "openai"` and `api_key_env` naming a **variable**, so the key never
has to be written into the file.

★ The installer puts the binary in `~/.kimi-code/bin` and adds it to **`.bashrc`, not PATH** — a GUI
or a script may not inherit it, which is why the matrix calls the command directly.

★ **A known upstream bug**: turns kimi starts itself (autonomous turns) send no `session/update`, and
a prompt sent during one is answered at once with an empty `end_turn`. The upstream issues and two
unmerged fix PRs are recorded in [docs/KNOWN-ISSUES.md](KNOWN-ISSUES.md); **this is not the bridge**,
which forwards what it receives over ACP unchanged.

**Measured**: covered by `e2e:matrix`, end-to-end PASS.

### 2.12 `hermes acp` (Hermes Agent, Nous Research)

`hermes acp` is the official ACP stdio server (logs go to stderr; stdout is JSON-RPC). Provider and
model come from the agent's own `~/.hermes/config.yaml` (`model.provider: custom`, `base_url`,
`default`, `api_key`) or `hermes model`, not from a flag or from this bridge: `hermes acp` accepts
only `--version` / `--check` / `--setup`.

★ The ACP entry point **auto-starts Hermes' gateway daemon** (same `HERMES_HOME`, idle-exit), so the
first turn includes a daemon start; the daemon is a separate process from the `hermes acp` viewer.
If it outlives the run, `hermes gateway stop --all --yes` (scoped to that home) stops it.

★ A source checkout synced with `uv sync --extra acp` needs **`hermes pm repair` once** before the
daemon can start ("no dependency environment is committed for this install"); the official install
script already does this.

**Measured (2026-12-02)**: three turns through the bridge (`e2e:real-conversation`), history intact,
and every row records the real model — `custom:deepseek-v4-pro` served by an OpenAI-compatible
endpoint configured in `~/.hermes/config.yaml`.

★ **Privately installable**: `OAC_VERIFY_INSTALLER_AGENTS=hermes bash scripts/verify-provision.sh`
clones the pinned Hermes source and syncs the ACP extra into the cache (it needs `uv`); the same env
on `verify-run.sh` runs it. If it was not provisioned, the cell is skipped unless
`OAC_VERIFY_ALLOW_GLOBAL=1`; either way the matrix gives it a throwaway `HERMES_HOME` with the
operator's config linked in, so a test never writes the real `~/.hermes` state.

### 2.13 `kiro-cli acp` (Kiro CLI, AWS)

`kiro-cli acp` is the documented ACP entry point (JSON-RPC on stdout). It reuses the CLI's own login:
`kiro-cli login` (browser; the GitHub device-flow path was used here) or `KIRO_API_KEY` for a
headless Pro subscription. `kiro-cli whoami --format json` is the auth check — `{"account":null}`
means signed out.

★ A signed-out `kiro-cli acp` may **hang on `initialize`** instead of answering an auth error, so a
timeout is not proof of a bridge bug; `whoami` decides.

★ It accepts `--agent` / `--model` / `--agent-engine`; the bridge does not send `session/set_model`
(AGENTS.md rule 6), so a cell gets the CLI's default model (Auto). Model choice is limited on a free
license; one real turn is the acceptance, not the catalog size.

★ `KIRO_HOME` moves settings/agents/sessions but **not** the credential store (that stays in
`~/.local/share/kiro-cli`), so the matrix points it at its throwaway workspace and still reuses the
operator's login — no test session lands in their store.

**Measured (2026-12-02)**: three turns through the bridge, history intact, model recorded as
`deepseek-3.2`.

★ **Privately installable**: `OAC_VERIFY_INSTALLER_AGENTS=kiro bash scripts/verify-provision.sh`
runs the vendor installer with a fake `HOME` (the only relocation it supports; when `python3` is
present the provisioner fetches the 142 MB zip in parallel because the CDN stalls a single
connection, and the installer still verifies the manifest's SHA-256) and the same env on
`verify-run.sh` runs it. If it was not provisioned, the cell is skipped unless
`OAC_VERIFY_ALLOW_GLOBAL=1`. Either way the runner links the login store at
`<XDG_DATA_HOME>/kiro-cli` (a reference, not a copy) and the matrix points `KIRO_HOME` at a
throwaway workspace, so the operator's sessions are not touched.

## 3. The general mapping: lose a capability, see what

| agent lacks | still works | example |
|---|---|---|
| `session/load` | resume (same session, context **may** continue) | dsh built-in ACP |
| `resume` as well | new sessions still work | fake agent fixture |
| titles (`session_info_update` and list `title`) | sessions work | dsh built-in ACP |
| `promptCapabilities.image` | text prompts | dsh built-in ACP |
| `promptCapabilities.embeddedContext` | text prompts | dsh built-in ACP |
| `sessionCapabilities.delete` | deleting the local tab | dsh built-in ACP |
| `sessionCapabilities.close` | the session works | not measured |
| `sessionCapabilities.list` | the session works | fake agent |
| `session/set_config_option` | the default model | not measured |

## 4. Check it yourself (one command, no code changes)

```bash
# replace <agent command> with any row above to read back its agentCapabilities
python3 - <<'PY'
import json, subprocess
cmd = ["dsh", "--profile", "acp"]          # e.g. ["opencode", "acp"]
p = subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                     stderr=subprocess.DEVNULL, text=True, cwd="/tmp")
p.stdin.write(json.dumps({"jsonrpc":"2.0","id":1,"method":"initialize",
                          "params":{"protocolVersion":1,"clientCapabilities":{}}}) + "\n")
p.stdin.flush()
print(json.dumps(json.loads(p.stdout.readline()), indent=2, ensure_ascii=False))
p.kill()
PY
```

Read `result.agentInfo` and `result.agentCapabilities` (`loadSession`, `promptCapabilities`,
`sessionCapabilities`). **Check `agentInfo` first** to be sure which agent you are talking to —
the profile name is not reliable.

For the end-to-end layer (real terminal, real turn, assertions on screen):

```bash
bash scripts/e2e-agent-matrix.sh     # eight agents, one full turn each; an agent's own credentials are BLOCKED, not failed
```

★ The `[acp] initialized: {…}` line in the bridge log is **the ground truth for the capability
matrix** — when "some feature does nothing", read it before guessing, and before grepping another
project's source.

## 5. Private installs and BYOK: running the matrix without touching the machine

The matrix is normally run against whatever is installed globally. That is fine for a one-off look,
but two things become hard to separate: **is the bridge failing, or is the machine missing
something?** and **did a test just change the operator's setup?** Both are answered by keeping every
agent out of the global namespace and pointing the matrix at private wrappers.

```bash
mkdir -p ~/oc-private/{bin,hermes}                       # one dir per agent that needs one
npm i --prefix ~/oc-private/hermes hermes-agent          # not `-g`: nothing lands in the global prefix
printf '#!/bin/sh\nexec "%s/oc-private/hermes/node_modules/.bin/hermes" "$@"\n' "$HOME" > ~/oc-private/bin/hermes
chmod +x ~/oc-private/bin/hermes
# ... one wrapper per agent, named exactly as the matrix expects (`hermes`, `kimi`, `kiro-cli`, ...)

PATH="$HOME/oc-private/bin:$PATH" \
OAC_VERIFY_BIN="$HOME/oc-private/bin" OAC_VERIFY_ALLOW_GLOBAL=1 \
node scripts/e2e-matrix-real.mjs --tui <version>
```

`OAC_VERIFY_BIN` is the run's wrapper directory: an agent found there counts as privately installed.
`OAC_VERIFY_ALLOW_GLOBAL=1` keeps the agents that are already on PATH (the TUI itself, and anything
you deliberately installed) in the run. Drop it to get a run that *only* exercises private wrappers.

### 5.1 Per-agent prerequisites, measured (2026-12-06)

Each row is something that reads as "the bridge is broken" and is not.

| Agent | Prerequisite | Symptom when it is missing |
|---|---|---|
| `copilot` | **GitHub CLI, logged in**: its ACP credential source runs `gh auth token` | `Authentication required` — **even right after `copilot login`**. On Windows: `winget install --id GitHub.cli -e`, then `gh auth login`; the spawned bridge must also see it on PATH |
| `kiro` (Windows) | **VC++ 2015-2022 x64 runtime** | the binary exits with `0xC0000135` (`STATUS_DLL_NOT_FOUND`) and prints **nothing at all** — `--version`, `acp` and `login` all look silent, which is easy to misread as "login produced no output" |
| `kiro` (any host) | its **own** login, or its API-key environment variable | `Authentication required. Not logged in.` |
| `hermes` | config in `~/.hermes` (POSIX) or `%LOCALAPPDATA%\hermes` (Windows), and a provider base URL **reachable from that host** | `Internal error` on the first turn, while the same binary starts fine by hand |
| `kimi` | installed to `~/.kimi-code/bin`, which its installer adds to a shell rc but **not to the PATH a spawned bridge sees**; its config names the key variable instead of storing it | `agent not found: kimi acp (ENOENT) — is it installed and on PATH?` |
| `agy`, `gemini`, `copilot` | **BYOK**: `ACP_E2E_GATEWAY` + `ACP_E2E_KEY` exported for the run | those cells come back `BLOCKED` with the agent's own credential error — the correct shape, but it hides whether the *bridge* works |

★ **BYOK is what the matrix is for.** With `ACP_E2E_GATEWAY` and `ACP_E2E_KEY` set, the matrix
injects the provider environment itself (`GOOGLE_GEMINI_*` for the Gemini family,
`COPILOT_PROVIDER_*` for Copilot), so those agents exercise the bridge without a browser login. With
them unset the matrix defaults nothing and the cells go BLOCKED — that is intentional, and it is the
honest answer to "does a user who follows the docs get this working?".

★★ **Never copy an agent's login store between machines.** Measured the hard way: copying one
provider's identity directory to a second host made that provider flag the sign-in as unusual
activity and **temporarily suspend the user id** there, while the original host kept working. Log in
on each machine (`<agent> login --use-device-flow`), or use the agent's API-key variable.

### 5.2 What a green matrix looks like

| Platform | TUI | Result |
|---|---|---|
| Linux | 2.4.2 | **13 / 13 PASS** |
| Windows | 2.1.4 | **13 / 13 PASS** (after the prerequisites above) |
| macOS | 2.4.1 | **12 / 13** — the missing cell was the provider-side suspension, not the bridge |

Every PASS means the cell drove **three real turns** with history intact and a non-placeholder model;
the agent list is the matrix's own, not a hard-coded subset.
