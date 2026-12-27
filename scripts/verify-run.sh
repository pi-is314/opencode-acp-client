#!/usr/bin/env bash
#
# Run a verification suite against the PRIVATE toolchain, and prove it stayed private.
#
#   bash scripts/verify-run.sh gate              # scripts/verify.sh  (or verify-windows.mjs)
#   bash scripts/verify-run.sh capabilities      # scripts/e2e-capabilities.sh
#   bash scripts/verify-run.sh matrix            # scripts/e2e-matrix-real.mjs   (spends tokens)
#   bash scripts/verify-run.sh agents            # scripts/e2e-agent-matrix.sh   (spends tokens)
#   bash scripts/verify-run.sh smoke             # scripts/e2e-smoke.sh
#
# Prerequisites: `bash scripts/verify-provision.sh` once (it caches; see that file).
#
# ★ This script exists to make two promises checkable rather than asserted:
#
#   1. **Every command resolves inside the private toolchain.** `$RUN/bin` is prepended to PATH and
#      holds `oc-acp-client` (a wrapper around THIS checkout) plus one wrapper per installed agent
#      and `opencode`. Before anything runs, each of those names is resolved and must land under
#      `$RUN/bin` or the cache — a name that falls through to the system PATH is a HARD FAILURE,
#      not a warning, because that is exactly how a "private" run silently becomes a global one.
#
#   2. **Nothing global changed.** A snapshot is taken before and after (the global
#      `oc-acp-client`, `~/.opencode/bin/opencode`, `npm ls -g --depth=0`, and the real state
#      directory `~/.opencode-acp-client`). Any difference fails the run and is printed. This is
#      the definition of "it does not affect my daily use": not a promise in a comment, a diff.
#
# Credentials and config are deliberately NOT isolated — `HOME` is untouched, so each agent reads
# the account you already have. Nothing is copied out of those files, and this script never prints
# a value it finds there.
#
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# ★ Windows gives paths in `C:/…` form, and Git bash reads that as a RELATIVE path: `mkdir -p
# "C:/x"` creates `./C:/x` instead of `C:/x`, so the bin directory the wrappers go into never lands
# on PATH and every command falls through to the global one. Measured: the first Windows private run
# reported "oc-acp-client does not resolve at all" and `gemini/copilot/pi-acp` resolving to
# `~/AppData/Roaming/npm`. `cygpath -u` is the conversion Git bash ships for exactly this.
posix_path() {
  if command -v cygpath >/dev/null 2>&1; then cygpath -u "$1" 2>/dev/null || printf '%s' "$1"
  else printf '%s' "$1"; fi
}
SUITE="${1:-gate}"
CACHE="$(posix_path "${OAC_VERIFY_CACHE:-$HOME/.cache/oac-verify}")"
# ★ These two lists and their DEFAULTS must be identical to `verify-provision.sh`'s, because the
# cache key is the agent set: a default that differs by one name means the run looks for a prefix
# that was never built. Measured — the first three-platform attempt failed on all three hosts with
# `not provisioned: …-agy-claude-…-qoder-qwen` because this file counted the three installer-backed
# agents and the provisioner did not.
#
# Thirteen agents are privately installable (eight from npm, five from a vendor installer or a
# source checkout). The five installer-backed ones are opt-in, because turning them on adds
# ~1.5 GB to the FIRST provision:
#     OAC_VERIFY_INSTALLER_AGENTS=kimi,agy,qoder,kiro,hermes bash scripts/verify-provision.sh
#     OAC_VERIFY_INSTALLER_AGENTS=kimi,agy,qoder,kiro,hermes bash scripts/verify-run.sh matrix
# A private run skips an installer agent that was not provisioned, unless the caller explicitly
# opts into the machine's own CLI with OAC_VERIFY_ALLOW_GLOBAL=1.
WANT="${OAC_VERIFY_AGENTS:-claude codex qwen dsh gemini copilot pi kimi agy qoder kiro hermes}"
INSTALLERS="${OAC_VERIFY_INSTALLER_AGENTS:-kimi agy qoder kiro hermes}"
INSTALLERS="${INSTALLERS//,/ }"
WANT="${WANT//,/ }"
# ★ The installer agents must be wrapped like the npm ones, or the matrix's bare command falls
# through to the machine's PATH. The cache key already names them separately, so adding them to
# WANT here does not change the key (the next line de-duplicates both lists).
for id in $INSTALLERS; do
  # Only include installer agents that were explicitly requested. A fresh single-agent run
  # must not silently add agy/kimi/hermes and turn into a multi-agent (or BLOCKED) run.
  case " $WANT " in *" $id "*) ;; *) if [ -z "${OAC_VERIFY_AGENTS:-}" ]; then WANT="$WANT $id"; fi ;; esac
done
GLOBAL_ONLY="qoder kimi agy hermes kiro kit"
ALLOW_GLOBAL="${OAC_VERIFY_ALLOW_GLOBAL:-0}"
KEEP="${OAC_VERIFY_KEEP:-0}"
RUN="$(posix_path "${OAC_VERIFY_RUN:-$CACHE/run-$(git -C "$ROOT" rev-parse --short HEAD 2>/dev/null || echo nogit)-$$}")"


fail() { echo "✗ $*" >&2; FAILED=1; }
die()  { echo "✗ $*" >&2; exit 1; }
ok()   { echo "  ✓ $*"; }
say()  { echo "  $*"; }
FAILED=0

# ── find the provisioned prefix ─────────────────────────────────────────────
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
PLATFORM="$(node -p 'process.platform')"
ARCH="$(node -p 'process.arch')"
# ★ The same default as `verify-provision.sh`, and for the same reason: a pin applied to only
# one of the two scripts is not a pin. Measured — the gate kept running 2.4.3 (its pane headers
# said `v2.4.3`, and the run wrapper exec'd a `prefix-…-oclatest-…` binary) while the provision
# log said `opencode 2.4.1`; the isolation check only compared PATHS, so it printed
# "✓ opencode → the provisioned binary" for a wrapper pointing at the wrong prefix.
OC_VERSION="${OAC_VERIFY_OPENCODE_VERSION:-2.4.1}"
[ "${OAC_VERIFY_FRESH:-0}" = "1" ] && OC_VERSION="${OAC_VERIFY_OPENCODE_VERSION:-latest}"
AGENT_KEY="$(printf '%s %s' "$WANT" "$INSTALLERS" | tr ' ' '\n' | sort -u | tr '\n' '-' | sed 's/-$//')"
PREFIX="$CACHE/prefix-$PLATFORM-$ARCH-node$NODE_MAJOR-oc$OC_VERSION-$AGENT_KEY"
[ -d "$PREFIX/node_modules" ] || die "not provisioned: $PREFIX
  run: bash scripts/verify-provision.sh"

[ -f "$ROOT/dist/index.js" ] || die "dist/index.js is missing — run: pnpm build"

mkdir -p "$RUN/bin" "$RUN/state" "$RUN/xdg/state" "$RUN/xdg/data" "$RUN/xdg/cache"

# ── the private bin directory ───────────────────────────────────────────────
# A wrapper, not a symlink: `oc-acp-client` must run THIS checkout's build with the current node,
# and on Windows a `.cmd` shim cannot be spawned by name anyway.
wrapper() {
  local name="$1"; shift
  local target="$RUN/bin/$name"
  {
    printf '#!/bin/sh\n# private toolchain wrapper — see scripts/verify-run.sh\n'
    printf 'exec %s\n' "$*"
  } > "$target"
  chmod +x "$target"
}

wrapper oc-acp-client "$(command -v node)" "$ROOT/dist/index.js" '"$@"'
wrapper opencode "$PREFIX/node_modules/.bin/opencode" '"$@"'

# ★ A wrapper is the BARE program — no flags.
#
# The suites pass their own (`qwen --acp`, `dsh --profile acp`, `gemini --acp`). Baking them in here
# would double them at the call site (`dsh --profile acp --profile acp`), which is a class of bug
# that looks like "the agent refused to start" rather than "the harness is wrong". The name is what
# the suite types; the path is what makes it private.
agent_cmd() {
  case "$1" in
    claude)   echo "$(command -v node) $PREFIX/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js" ;;
    codex)    echo "$(command -v node) $PREFIX/node_modules/@agentclientprotocol/codex-acp/dist/index.js" ;;
    qwen)     echo "$(command -v node) $PREFIX/node_modules/@qwen-code/qwen-code/cli-entry.js" ;;
    dsh)      echo "$(command -v node) $PREFIX/node_modules/@deepseek-ai/dsh/lib/bin.js" ;;
    gemini)   echo "$(command -v node) $PREFIX/node_modules/@google/gemini-cli/bundle/gemini.js" ;;
    copilot)  echo "$PREFIX/node_modules/.bin/copilot" ;;
    pi)       echo "$PREFIX/node_modules/.bin/pi-acp" ;;
    # The three with a self-updating installer (see verify-provision.sh). The wrapper NAME is what
    # the suites type — `qoderclicn --acp`, `kimi acp`, `agy …` — and the path is what makes it
    # private.
    kimi)     echo "$PREFIX/kimi/bin/kimi" ;;
    agy)      echo "$PREFIX/antigravity/agy" ;;
    qoder)    found="$(ls -1 "$PREFIX/qoder/home/.qoder-cn/bin/qoderclicn"/qoderclicn-* 2>/dev/null | tail -1)"
              [ -n "$found" ] && echo "$found" || echo '' ;;
    kiro)     [ -x "$PREFIX/kiro/bin/kiro-cli" ] && echo "$PREFIX/kiro/bin/kiro-cli" || echo '' ;;
    hermes)   [ -x "$PREFIX/hermes/bin/hermes" ] && echo "$PREFIX/hermes/bin/hermes" || echo '' ;;
    kit)      [ -x "$PREFIX/kit/bin/kit" ] && echo "$PREFIX/kit/bin/kit" || echo '' ;;
    *) echo '' ;;
  esac
}

PRIVATE_NAMES="oc-acp-client opencode"
for id in $WANT; do
  # `opencode` is also a matrix agent id, but its wrapper is installed above as the TUI binary.
  [ "$id" = "opencode" ] && continue
  cmd="$(agent_cmd "$id")"
  if [ -z "$cmd" ]; then
    # A globally-installed agent the user opted into: wrapped only if the flag allows it.
    if [ "$ALLOW_GLOBAL" = 1 ]; then
      case "$id" in
        kiro) gname="kiro-cli" ;;
        qoder) gname="qoderclicn" ;;
        *) gname="$id" ;;
      esac
      if command -v "$gname" >/dev/null 2>&1; then
        wrapper "$gname" "$(command -v "$gname")" '"$@"'
        PRIVATE_NAMES="$PRIVATE_NAMES $gname"
        say "$gname: global CLI, explicitly allowed"
      else
        say "$id: skipped (not privately installable, and not on PATH)"
      fi
    else
      say "$id: skipped (not privately installable)"
    fi
    continue
  fi
  name="$id"
  [ "$id" = "pi" ] && name="pi-acp"       # the matrix types `pi-acp`
  [ "$id" = "qoder" ] && name="qoderclicn" # …and `qoderclicn`
  [ "$id" = "kiro" ] && name="kiro-cli"    # …and `kiro-cli`
  # shellcheck disable=SC2086
  wrapper "$name" $cmd '"$@"'
  PRIVATE_NAMES="$PRIVATE_NAMES $name"
  if [ "$id" = "pi" ]; then
    # pi-acp spawns the `pi` CLI by name; point that name at the copy installed in this private
    # prefix instead of letting a fresh run borrow ~/.nvm or an operator's global install.
    pi_cli="$PREFIX/node_modules/.bin/pi"
    [ -x "$pi_cli" ] || die "pi-acp is installed but the private pi CLI is missing ($pi_cli)"
    wrapper pi "$pi_cli" '"$@"'
    PRIVATE_NAMES="$PRIVATE_NAMES pi"
  fi
done

# ★ Global-only agents that are NOT in `WANT` (the default): the matrices still name them, so a
# private run with `OAC_VERIFY_ALLOW_GLOBAL=1` must resolve them to a wrapper under `$RUN/bin`, not
# to the machine's PATH. Without the flag no wrapper is made and the matrices skip them.
if [ "$ALLOW_GLOBAL" = 1 ]; then
  for id in $GLOBAL_ONLY; do
    case "$id" in
      hermes) gname="hermes" ;;
      kiro) gname="kiro-cli" ;;
      qoder) gname="qoderclicn" ;;
      *) gname="$id" ;;
    esac
    case " $PRIVATE_NAMES " in *" $gname "*) continue ;; esac
    gbin="$(command -v "$gname" 2>/dev/null || true)"
    [ -n "$gbin" ] || continue
    wrapper "$gname" "$gbin" '"$@"'
    PRIVATE_NAMES="$PRIVATE_NAMES $gname"
    say "$gname: global CLI, explicitly allowed"
  done
fi

# ── the environment a run gets ──────────────────────────────────────────────
export PATH="$RUN/bin:$PATH"

# ★ On Windows, `OPENCODE_BIN` must be the EXECUTABLE IMAGE, not a wrapper.
#
# Measured: a `#!/bin/sh` wrapper works when bash launches it and fails with `spawn ENOENT` when
# Node does (the web-UI suite starts `opencode serve` directly). npm's own `.bin/opencode` is a POSIX
# script too, so pointing at either one hides a working install behind a launcher Node cannot start.
# The real binary is inside the package.
if node -e 'process.exit(process.platform === "win32" ? 0 : 1)'; then
  OPENCODE_BIN="$(node -e '
    const { existsSync } = require("node:fs");
    const { join } = require("node:path");
    const prefix = process.argv[1];
    const guesses = [
      join(prefix, "node_modules", "@opencode", "cli", "bin", "opencode.exe"),
      join(prefix, "node_modules", ".bin", "opencode.exe"),
    ];
    for (const guess of guesses) if (existsSync(guess)) { console.log(guess); process.exit(0); }
    console.log(join(prefix, "node_modules", ".bin", "opencode"));
  ' "$PREFIX")"
else
  OPENCODE_BIN="$RUN/bin/opencode"
fi
export OPENCODE_BIN
# ★ Several suites read `OC`, not `OPENCODE_BIN` (`e2e-real-tui.sh` and `e2e-epilogue.sh` default to
# `$HOME/.opencode/bin/opencode`). Measured on the Linux gate: the isolation check said
# "✓ opencode → the provisioned binary" while every TUI pane was headed
# `tui: /home/…/.opencode/bin/opencode (v2.4.2)` — the GLOBAL binary, one minor version behind the
# private one. `OC` is the suites' documented override, so a private run must set it too; otherwise
# the run proves things about an installation it claims not to use.
export OC="$OPENCODE_BIN"
# On Windows, codex-acp spawns the native codex.exe. Point it at the provisioned binary
# explicitly; its own package resolution can resolve through a long path (or junction realpath)
# and hit ENOENT even though the file exists.
if [ "$(node -p 'process.platform')" = "win32" ]; then
  CODEX_BUNDLE="$PREFIX/node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe"
  if [ -f "$CODEX_BUNDLE" ] && [ -z "${CODEX_PATH:-}" ]; then
    export CODEX_PATH="$(cygpath -w "$CODEX_BUNDLE" 2>/dev/null || printf '%s' "$CODEX_BUNDLE")"
  fi
fi
export OPENCODE_ACP_CLIENT_STATE="$RUN/state"
export OPENCODE_ACP_CLIENT_SESSION_MAP="$RUN/state/sessions.json"
export XDG_STATE_HOME="$RUN/xdg/state"
export XDG_DATA_HOME="$RUN/xdg/data"
export XDG_CACHE_HOME="$RUN/xdg/cache"
# Kiro's login store is anchored to XDG_DATA_HOME (`$XDG_DATA_HOME/kiro-cli`; without XDG that is
# the familiar `~/.local/share/kiro-cli`), and this run moves that directory. Link the operator's
# store into the run (a reference, never a copy) when the global Kiro CLI is explicitly allowed;
# otherwise Kiro would look signed out here. Measured: the CLI looks at `<XDG>/kiro-cli`, not at
# `<XDG>/.local/share/kiro-cli`.
if { [ -x "$PREFIX/kiro/bin/kiro-cli" ] || [ "$ALLOW_GLOBAL" = 1 ]; } \
   && [ -d "$HOME/.local/share/kiro-cli" ]; then
  # `ln -sfn` into an existing directory would put the link INSIDE it; remove first so a re-used
  # run dir cannot leave an empty store that makes a logged-in CLI look signed out (measured).
  rm -rf "$RUN/xdg/data/kiro-cli"
  ln -s "$HOME/.local/share/kiro-cli" "$RUN/xdg/data/kiro-cli"
  say "kiro-cli: credential store linked into the private XDG data dir"
fi
export npm_config_cache="$CACHE/npm"
export NO_PROXY="${NO_PROXY:-127.0.0.1,localhost,::1}"
export OAC_VERIFY_SESSION_MAP="$OPENCODE_ACP_CLIENT_SESSION_MAP"
# ★ The suite scripts resolve agents through this instead of `command -v` / `npx -y`: it points at
# the private `node_modules`, so `e2e-matrix-real.mjs` and `e2e-agent-matrix.sh` use the provisioned
# copies rather than whatever the machine has installed globally.
export OAC_VERIFY_PREFIX="$PREFIX"
# The matrices read these to decide whether an installer agent was really provisioned (and thus
# must run) or would fall through to the machine's PATH (and thus is skipped). `OAC_VERIFY_BIN` is
# the run's wrapper directory; a resolved command under it is private by construction.
export OAC_VERIFY_BIN="$RUN/bin"
export OAC_VERIFY_ALLOW_GLOBAL="$ALLOW_GLOBAL"
# `HOME` is NOT touched: the agents read the credentials you already have.

echo "▸ private run"
say "suite    $SUITE"
say "run dir  $RUN"
say "prefix   $PREFIX"

# ── promise 1: every command is privately resolved ──────────────────────────
for name in $PRIVATE_NAMES; do
  resolved="$(command -v "$name" 2>/dev/null || true)"
  [ -n "$resolved" ] || { fail "$name does not resolve at all"; continue; }
  case "$resolved" in
    "$RUN/bin/"*) ok "$name → $resolved" ;;
    *) fail "$name resolved to $resolved — NOT the private toolchain (that is a global one)" ;;
  esac
done
# The TUI a run spawns must also be the private one: several suites call `opencode` directly.
case "$(command -v opencode 2>/dev/null)" in
  "$RUN/bin/opencode") ok "opencode → the provisioned binary" ;;
  *) fail "opencode is not the provisioned binary" ;;
esac
[ "$FAILED" = 0 ] || die "refusing to run: the toolchain is not private"

# ── promise 2: snapshot the global installation before/after ────────────────
# What the user's own machine looks like from outside this run: the two binaries they invoke, the
# packages npm knows about globally, and the state directory a real run writes. Ages are recorded as
# `mtime + size` rather than a bare path so an upgrade or a rewrite shows up as a diff.
snapshot() {
  local out="$1"
  {
    echo "## the binaries a person runs"
    # ★ `node` and not `stat`: `stat -f` means "filesystem" on Linux (block and inode counts, which
    # change whenever anything else writes) and "format" on BSD, so the same shell snippet reported
    # a global change on every Linux run. `fs.statSync` has one meaning everywhere.
    node -e '
      const { statSync, existsSync } = require("node:fs");
      const { join } = require("node:path");
      const home = process.env.HOME;
      const { lstatSync, readlinkSync } = require("node:fs");
      for (const p of [
        join(home, ".opencode", "bin", "opencode"),
        join(home, ".nvm", "versions", "node", "v24.15.0", "bin", "oc-acp-client"),
        "/usr/local/bin/oc-acp-client",
        "/opt/homebrew/bin/oc-acp-client",
        // The installer-backed agents live in well-known global places; a private run must
        // leave all of them alone.
        join(home, ".local", "bin", "agy"),
        join(home, ".local", "bin", "qoderclicn"),
        join(home, ".kimi-code", "bin", "kimi"),
        join(home, ".local", "bin", "hermes"),
        join(home, ".local", "bin", "kiro-cli"),
      ]) {
        if (!existsSync(p)) continue;
        // A SYMLINK is described by where it points, never by the mtime of its target: the install is a
        // link into this checkout, so every `pnpm build` gives the target a new mtime — which is
        // not the harness touching the user installation (measured: that false positive failed a
        // whole gate run).
        const s = lstatSync(p);
        if (s.isSymbolicLink()) {
          console.log(`${p} -> ${readlinkSync(p)}`);
        } else {
          console.log(`${p} ${s.size} ${Math.floor(s.mtimeMs)}`);
        }
      }
    '
    echo "## npm global packages (names + versions)"
    npm ls -g --depth=0 --parseable 2>/dev/null | sed 's|.*/||' | sort
    # ★ Everything below is the user's LIVE state: `service.json`, `sessions.json`, `logs/` change
    # whenever they use this tool, which is not this run touching anything. Recorded and reported,
    # never part of the pass/fail comparison — a gate that fails because the owner opened a session
    # while it ran is measuring the owner, not the code. Measured: exactly that happened, and it
    # turned an all-green run into GATE=1.
    echo "## informational: the user's live state (not compared)"
    echo "## the real state directory"
    ls -1 "$HOME/.opencode-acp-client" 2>/dev/null | sort
    echo "## its records"
    ls -1 "$HOME/.opencode-acp-client/agents" 2>/dev/null | sort
    echo "## and the service record's mtime"
    node -e '
      const { statSync, existsSync } = require("node:fs");
      const { join } = require("node:path");
      const p = join(process.env.HOME, ".opencode-acp-client", "service.json");
      if (existsSync(p)) { const s = statSync(p); console.log(`${p} ${s.size} ${Math.floor(s.mtimeMs)}`); }
    '
  } > "$out" 2>&1
}

echo "▸ global snapshot (before)"
snapshot "$RUN/global-before.txt"
say "$(wc -l < "$RUN/global-before.txt" | tr -d ' ') lines recorded"

# ── run the suite ───────────────────────────────────────────────────────────
echo "▸ $SUITE"
START=$(date +%s)
SUITE_STATUS=0
case "$SUITE" in
  gate)
    if [ "$(node -p 'process.platform')" = "win32" ]; then
      node "$ROOT/scripts/verify-windows.mjs" || SUITE_STATUS=$?
    else
      bash "$ROOT/scripts/verify.sh" || SUITE_STATUS=$?
    fi ;;
  capabilities) bash "$ROOT/scripts/e2e-capabilities.sh" || SUITE_STATUS=$? ;;
  smoke)        bash "$ROOT/scripts/e2e-smoke.sh" || SUITE_STATUS=$? ;;
  matrix)
    # The fresh prefix contains the exact opencode TUI. Discovery defaults to /tmp/oc-<version>
    # (or C:/oc-<version> on Windows), which does not exist in a fresh run; pass the private
    # binary explicitly so every platform tests the provisioned build.
    if [ -z "${OPENCODE_TUI_VERSION_DIRS:-}" ]; then
      TUI_VERSION="$(node -e 'const fs=require("node:fs"); const p=process.argv[1]; try { console.log(JSON.parse(fs.readFileSync(p, "utf8")).version); } catch { process.exit(1); }' "$PREFIX/node_modules/@opencode/cli/package.json" 2>/dev/null || true)"
      if [ -n "$TUI_VERSION" ] && [ -n "${OPENCODE_BIN:-}" ] && [ -x "$OPENCODE_BIN" ]; then
        export OPENCODE_TUI_VERSION_DIRS="$TUI_VERSION=$OPENCODE_BIN"
        say "TUI        $TUI_VERSION ($OPENCODE_BIN)"
      fi
    fi
    node "$ROOT/scripts/e2e-matrix-real.mjs" --agents "$WANT" || SUITE_STATUS=$? ;;
  agents)       bash "$ROOT/scripts/e2e-agent-matrix.sh" || SUITE_STATUS=$? ;;
  *) die "unknown suite '$SUITE' (gate|capabilities|smoke|matrix|agents)" ;;
esac
ELAPSED=$(( $(date +%s) - START ))

# ── promise 2, checked ──────────────────────────────────────────────────────
echo "▸ global snapshot (after)"
snapshot "$RUN/global-after.txt"
# The hard promise: the installation this person uses (binaries + global packages).
sed '/^## informational: /,$d' "$RUN/global-before.txt" > "$RUN/global-hard-before.txt"
sed '/^## informational: /,$d' "$RUN/global-after.txt" > "$RUN/global-hard-after.txt"
# The soft part: their live session/service state. Printed when it moved, never fatal.
diff -u <(sed -n '/^## informational: /,$p' "$RUN/global-before.txt") \
        <(sed -n '/^## informational: /,$p' "$RUN/global-after.txt") > "$RUN/global-live-diff.txt" 2>&1 \
  && rm -f "$RUN/global-live-diff.txt"
if diff -u "$RUN/global-hard-before.txt" "$RUN/global-hard-after.txt" > "$RUN/global-diff.txt" 2>&1; then
  ok "the global installation is byte-identical before and after"
  if [ -f "$RUN/global-live-diff.txt" ]; then
    say "note: your live state moved during the run (expected if you used the tool); not a failure"
    sed 's/^/    /' "$RUN/global-live-diff.txt" | head -12
  fi
elif [ "${OAC_VERIFY_GLOBAL_MAY_CHANGE:-0}" = 1 ]; then
  # ★ An escape hatch that has to be asked for by name.
  #
  # The snapshot exists to prove a private run does not touch what a person uses. There are
  # legitimate reasons for the global installation to change deliberately — pointing the machine's
  # `oc-acp-client` at a new build, upgrading opencode on purpose — and without this flag the run
  # would report its own operator's action as a harness failure. It must be explicit: a silent pass
  # would make promise #2 meaningless.
  echo "  --- the global installation changed, and OAC_VERIFY_GLOBAL_MAY_CHANGE=1 was set:"
  sed 's/^/  /' "$RUN/global-diff.txt" | head -20
  ok "the global installation changed deliberately (OAC_VERIFY_GLOBAL_MAY_CHANGE=1)"
else
  echo "  --- the global installation CHANGED:"
  sed 's/^/  /' "$RUN/global-diff.txt" | head -30
  fail "a private run modified the global installation"
fi

echo
if [ "$SUITE_STATUS" = 0 ] && [ "$FAILED" = 0 ]; then
  echo "✓ $SUITE passed in ${ELAPSED}s (private toolchain, global installation untouched)"
else
  echo "✗ $SUITE failed in ${ELAPSED}s (suite exit $SUITE_STATUS, isolation failures $FAILED)"
  echo "  artifacts kept in $RUN"
  exit 1
fi

[ "$KEEP" = 1 ] || rm -rf "$RUN"
exit 0
