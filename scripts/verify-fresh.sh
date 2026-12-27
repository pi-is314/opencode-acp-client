#!/usr/bin/env bash
#
# Fresh, private three-platform verification for the real agents.
#
# Every invocation gets a brand-new run directory: oc-acp-client, opencode and all 13 agents are
# installed with their latest published versions, every agent gets a private HOME/XDG/config
# tree, and no command falls back to the machine's global install. A cell that comes back
# BLOCKED is a failure here: this is the fresh-environment end-to-end check.
#
# Secrets are never in this file. Put local provider values in scripts/local/agents.env
# (ignored by git); this script sources it before configuring the agents.
#
# Usage:
#   bash scripts/verify-fresh.sh
#   bash scripts/verify-fresh.sh mac,linux,windows claude,codex,...
#   OAC_VERIFY_KEEP=1 bash scripts/verify-fresh.sh   # keep the run directory for inspection
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT" || exit 1

PLATFORMS="${1:-${OAC_VERIFY_PLATFORMS:-mac,linux,windows}}"
AGENTS="${2:-${OAC_VERIFY_AGENTS:-claude,codex,qwen,dsh,gemini,copilot,pi,kimi,agy,qoder,kiro,hermes,opencode}}"
AGENTS="${AGENTS// /,}"
EXPECTED_AGENTS="${OAC_VERIFY_EXPECTED_AGENTS:-$AGENTS}"
EXPECTED_COUNT="$(printf '%s\n' "$EXPECTED_AGENTS" | tr ',' '\n' | sed '/^$/d' | wc -l | tr -d ' ')"
LOCAL_ENV="$ROOT/scripts/local/agents.env"
if [ -f "$LOCAL_ENV" ]; then
  # shellcheck disable=SC1090
  set -a
  . "$LOCAL_ENV"
  set +a
fi

# PLATFORMS is kept as part of the CLI contract; this local entry point runs on the current host.
# The three-platform dispatcher remains verify-all.sh / scripts/verify-fresh.ps1 on Windows.
MAX_ATTEMPTS="${OAC_VERIFY_ATTEMPTS:-3}"
case "$MAX_ATTEMPTS" in
  ''|*[!0-9]*|0) echo "✗ OAC_VERIFY_ATTEMPTS must be a positive integer (got: '$MAX_ATTEMPTS')" >&2; exit 2 ;;
esac
CACHE="${OAC_VERIFY_CACHE:-$HOME/.cache/oac-verify}"
HOST_HOME="${OAC_VERIFY_HOST_HOME:-$HOME}"
STAMP="$(date +%Y%m%d-%H%M%S)"
# Windows: keep the run root short. The default cache path plus the full agent-key prefix plus
# codex.exe / Hermes paths exceeded MAX_PATH and produced spawn ENOENT / Python path failures.
if [ "$(node -p 'process.platform' 2>/dev/null || true)" = "win32" ]; then
  RUN="${OAC_VERIFY_RUN:-C:/oac-fr-$STAMP-$$}"
else
  RUN="${OAC_VERIFY_RUN:-$CACHE/run-fresh-$STAMP-$$}"
fi
export OAC_VERIFY_CACHE="$RUN/cache"
export OAC_VERIFY_RUN="$RUN/run"
export OAC_VERIFY_KEEP="${OAC_VERIFY_KEEP:-0}"
export OAC_VERIFY_OPENCODE_VERSION="${OAC_VERIFY_OPENCODE_VERSION:-latest}"
export OAC_VERIFY_AGENTS="$AGENTS"
export OAC_VERIFY_ALLOW_GLOBAL=0
# Only the installer-backed agents belong in the installer loop; the npm agents come from npm above.
export OAC_VERIFY_INSTALLER_AGENTS="${OAC_VERIFY_INSTALLER_AGENTS:-kimi,agy,qoder,kiro,hermes}"

mkdir -p "$OAC_VERIFY_CACHE" "$OAC_VERIFY_RUN"
fail() { echo "✗ $*" >&2; exit 1; }
say() { echo "  $*"; }

# The verifier owns a private HOME/config tree. Provider values come from scripts/local/agents.env,
# not from the operator's ~/.zshrc or ~/.bashrc.
export HOME="$OAC_VERIFY_RUN/home"
export USERPROFILE="$HOME"
export XDG_CONFIG_HOME="$HOME/.config"
export XDG_STATE_HOME="$HOME/.local/state"
export XDG_DATA_HOME="$HOME/.local/share"
export XDG_CACHE_HOME="$HOME/.cache"
mkdir -p "$HOME" "$XDG_CONFIG_HOME" "$XDG_STATE_HOME" "$XDG_DATA_HOME" "$XDG_CACHE_HOME"
export OPENCODE_ACP_CLIENT_STATE="$OAC_VERIFY_RUN/state"
export OPENCODE_ACP_CLIENT_SESSION_MAP="$OAC_VERIFY_RUN/state/sessions.json"
export OPENCODE_ACP_CLIENT_DAEMONS="$OAC_VERIFY_RUN/state/daemons"
# DSH otherwise resolves profiles from the operator state; keep the server/config path private.
export DSH_HOME="$OAC_VERIFY_RUN/dsh"
mkdir -p "$OPENCODE_ACP_CLIENT_STATE"
export NO_PROXY="${NO_PROXY:-127.0.0.1,localhost,::1}"

render_template() {
  local src="$1" dest="$2"
  mkdir -p "$(dirname "$dest")"
  node - "$src" "$dest" <<'NODE'
const fs = require('node:fs');
const [src, dest] = process.argv.slice(2);
let text = fs.readFileSync(src, 'utf8');
for (const [key, value] of Object.entries(process.env)) {
  text = text.split(`{{${key}}}`).join(value ?? '');
}
fs.writeFileSync(dest, text);
NODE
}
copy_or_write() {
  local dest="$1" src="$2" fallback="$3"
  if [ -f "$src" ]; then
    render_template "$src" "$dest"
    say "config $(basename "$dest") ← scripts/local/${src#"$ROOT/scripts/local/"}"
  elif [ -n "$fallback" ] && [ -f "$fallback" ]; then
    render_template "$fallback" "$dest"
    say "config $(basename "$dest") ← builtin template"
  fi
}

copy_or_write "$HOME/.gemini/settings.json" "$ROOT/scripts/local/configs/gemini/settings.json" "$ROOT/scripts/configs/gemini.settings.json"
copy_or_write "$HOME/.gemini/antigravity-cli/settings.json" "$ROOT/scripts/local/configs/agy/settings.json" "$ROOT/scripts/configs/agy.settings.json"
copy_or_write "$HOME/.pi/agent/settings.json" "$ROOT/scripts/local/configs/pi/settings.json" "$ROOT/scripts/configs/pi.settings.json"
copy_or_write "$HOME/.pi/agent/models.json" "$ROOT/scripts/local/configs/pi/models.json" "$ROOT/scripts/configs/pi.models.json"
copy_or_write "$HOME/.qwen/settings.json" "$ROOT/scripts/local/configs/qwen/settings.json" "$ROOT/scripts/configs/qwen.settings.json"
copy_or_write "$HOME/.codex/config.toml" "$ROOT/scripts/local/configs/codex/config.toml" "$ROOT/scripts/configs/codex.config.toml"
copy_or_write "$HOME/.codex/auth.json" "$ROOT/scripts/local/configs/codex/auth.json" "$ROOT/scripts/configs/codex.auth.json"
copy_or_write "$HOME/.kimi-code/config.toml" "$ROOT/scripts/local/configs/kimi/config.toml" "$ROOT/scripts/configs/kimi.config.toml"
copy_or_write "$HOME/.qoder-cn/settings.json" "$ROOT/scripts/local/configs/qoder/settings.json" "$ROOT/scripts/configs/qoder.settings.json"
# Qoder BYOK still needs a Qoder account identity/credential; keep the copied local auth
# under the ignored scripts/local tree so the fresh HOME never reads or writes ~/.qoder-cn.
if [ -d "$ROOT/scripts/local/configs/qoder/auth" ]; then
  mkdir -p "$HOME/.qoder-cn/.auth"
  cp -a "$ROOT/scripts/local/configs/qoder/auth/." "$HOME/.qoder-cn/.auth/" 2>/dev/null || true
fi
copy_or_write "$HOME/.hermes/config.yaml" "$ROOT/scripts/local/configs/hermes/config.yaml" "$ROOT/scripts/configs/hermes.config.yaml"
copy_or_write "$HOME/.hermes/.env" "$ROOT/scripts/local/configs/hermes/.env" "$ROOT/scripts/configs/hermes.env"

mkdir -p "$HOME/.config/opencode"
if [ -f "$ROOT/scripts/local/configs/opencode/opencode.json" ]; then
  render_template "$ROOT/scripts/local/configs/opencode/opencode.json" "$HOME/.config/opencode/opencode.json"
elif [ -f "$ROOT/scripts/configs/opencode.json" ]; then
  render_template "$ROOT/scripts/configs/opencode.json" "$HOME/.config/opencode/opencode.json"
fi
printf '{"session":{"verbosity":"high"}}\n' > "$HOME/.config/opencode/cli.json"
printf '{"session":{"verbosity":"high"}}\n' > "$HOME/.config/opencode/tui.json"
export OPENCODE_CONFIG_DIR="$HOME/.config/opencode"

global_snapshot() {
  local out="$1"
  {
    echo "## binaries"
    for p in \
      "$HOST_HOME/.opencode/bin/opencode" \
      "$HOST_HOME/.nvm/versions/node/v24.15.0/bin/oc-acp-client" \
      "/usr/local/bin/oc-acp-client" "/opt/homebrew/bin/oc-acp-client" \
      "$HOST_HOME/.local/bin/agy" "$HOST_HOME/.local/bin/qoderclicn" \
      "$HOST_HOME/.kimi-code/bin/kimi" "$HOST_HOME/.local/bin/hermes" \
      "$HOST_HOME/.local/bin/kiro-cli"; do
      [ -e "$p" ] || continue
      node -e 'const fs=require("node:fs"); const p=process.argv[1]; const s=fs.lstatSync(p); console.log(p, s.size, Math.floor(s.mtimeMs), s.isSymbolicLink()?s.readlinkSync():"");' "$p" 2>/dev/null || true
    done
    echo "## npm global"
    npm ls -g --depth=0 --parseable 2>/dev/null | sed 's|.*/||' | sort || true
  } > "$out"
}
RESTORE_RUN_ROOT="${OAC_VERIFY_RUN}"
global_snapshot "$RESTORE_RUN_ROOT/global-before.txt"

attempt=1
status=0
while [ "$attempt" -le "$MAX_ATTEMPTS" ]; do
  say "attempt $attempt/$MAX_ATTEMPTS"
  attempt_root="$OAC_VERIFY_RUN/toolchain-$attempt"
  log="$OAC_VERIFY_RUN/attempt-$attempt.log"
  # Each attempt is a clean run: no cache is reused across attempts.
  export OAC_VERIFY_CACHE="$RUN/cache-$attempt"
  export OAC_VERIFY_RUN="$RUN/run-$attempt"
  mkdir -p "$OAC_VERIFY_RUN" "$OAC_VERIFY_CACHE"
  status=0
  bash "$ROOT/scripts/verify-provision-fresh.sh" "$attempt_root" >"$log" 2>&1 || status=$?
  if [ "$status" -eq 0 ]; then
    # The fresh provisioner writes its prefix into the per-attempt root, so keep the
    # run-time cache lookup pointed at that exact directory. The old path was the outer
    # cache-$attempt directory, which made the matrix fail with "not provisioned".
    export OAC_VERIFY_CACHE="$attempt_root"
    # verify-run.sh removes its RUN at exit unless OAC_VERIFY_KEEP=1. The fresh wrapper still
    # needs matrix-$attempt.log and the per-attempt run directory after that exit (and a failed
    # attempt may be retried), so keep the matrix run long enough to read its result; the outer
    # runner removes the whole RUN below when the caller did not ask to keep it.
    OAC_VERIFY_KEEP=1 bash "$ROOT/scripts/verify-run.sh" matrix >"$OAC_VERIFY_RUN/matrix-$attempt.log" 2>&1 || status=$?
    cat "$OAC_VERIFY_RUN/matrix-$attempt.log" >>"$log"
  fi
  if [ "$status" -eq 0 ]; then
    if grep -qE '[1-9][0-9]* blocked' "$OAC_VERIFY_RUN/matrix-$attempt.log"; then
      echo "✗ fresh verification produced BLOCKED cells; treating them as failure" >&2
      status=1
    elif ! grep -qE "${EXPECTED_COUNT} passed, 0 blocked" "$OAC_VERIFY_RUN/matrix-$attempt.log"; then
      echo "✗ fresh verification did not report ${EXPECTED_COUNT} passed, 0 blocked" >&2
      status=1
    fi
  fi
  if [ "$status" -eq 0 ]; then
    break
  fi
  say "attempt $attempt failed (exit $status); see $log"
  tail -20 "$log" >&2 || true
  attempt=$((attempt + 1))
done

global_snapshot "$RESTORE_RUN_ROOT/global-after.txt"
if ! diff -q "$RESTORE_RUN_ROOT/global-before.txt" "$RESTORE_RUN_ROOT/global-after.txt" >/dev/null 2>&1; then
  echo "✗ global installation changed during the fresh run; refusing to report success:" >&2
  diff -u "$RESTORE_RUN_ROOT/global-before.txt" "$RESTORE_RUN_ROOT/global-after.txt" >&2 || true
  status=1
fi

if [ "$status" -ne 0 ]; then
  echo "✗ fresh ${EXPECTED_COUNT}-agent verification failed (run dir: $RUN)" >&2
  exit "$status"
fi
echo "✓ fresh ${EXPECTED_COUNT}-agent verification passed (run dir: $RUN)"
if [ "$OAC_VERIFY_KEEP" != "1" ]; then rm -rf "$RUN"; fi
exit 0
