#!/usr/bin/env bash
#
# One command for the whole three-platform verification: sync, provision, run, report.
#
#   bash scripts/verify-all.sh                 # gate on every reachable platform
#   bash scripts/verify-all.sh agents          # the real-agent matrix instead
#   bash scripts/verify-all.sh gate mac,linux  # pick platforms
#
# What it does, per platform:
#
#   mac      provision (cached) → run the suite
#   linux    sync (git bundle) → pnpm install → pnpm build → provision → run
#   windows  sync (git bundle) → pnpm install → pnpm build → provision → run
#
# ★ The far side BUILDS ITSELF. `dist/` is git-ignored, so shipping it (what a hand-rolled
# `tar | ssh` does) would mean the other machines verify JavaScript that this machine produced —
# and a stale artefact from a deleted source file is exactly the kind of thing the repo has been
# bitten by. The bundle carries source; each platform runs `tsc` on its own.
#
# ★ Every platform uses its own PRIVATE toolchain (`verify-provision.sh`), keyed by a cache
# directory, so a run never touches the `oc-acp-client`, `opencode` or agent installs a person uses
# day to day. The cache survives between runs: the first run downloads, later ones do not.
#
# Configuration (environment):
#   LINUX_SSH, LINUX_DIR     the Linux box            (required for that platform)
#   WIN_SSH, WIN_PORT, WIN_DIR   the Windows VM       (default poet@127.0.0.1:2222 C:/oac)
#   OAC_VERIFY_PLATFORMS     default `mac,linux,windows` (unreachable ones are reported, not fatal)
#   OAC_VERIFY_AGENTS        which agents to provision (default: the eight with public packages)
#   OAC_VERIFY_ALLOW_GLOBAL=1  use the machine's own CLI for agents with no public package
#   OAC_VERIFY_CACHE         cache root (default ~/.cache/oac-verify)
#
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SUITE="${1:-gate}"
PLATFORMS="${2:-${OAC_VERIFY_PLATFORMS:-mac,linux,windows}}"
LINUX_SSH="${LINUX_SSH:-}"
LINUX_DIR="${LINUX_DIR:-/tmp/oac}"
WIN_SSH="${WIN_SSH:-$(whoami)@127.0.0.1}"
WIN_PORT="${WIN_PORT:-2222}"
WIN_DIR="${WIN_DIR:-C:/oac}"
CACHE="${OAC_VERIFY_CACHE:-$HOME/.cache/oac-verify}"
SHA="$(git -C "$ROOT" rev-parse --short HEAD)"
BRANCH="$(git -C "$ROOT" rev-parse --abbrev-ref HEAD)"
RESULTS=()

line() { printf '  %-8s %-4s %s\n' "$1" "$2" "$3"; }

# ── mac (this machine) ──────────────────────────────────────────────────────
run_mac() {
  echo "▸ mac"
  if ! bash "$ROOT/scripts/verify-provision.sh" >/tmp/oac-provision-mac.log 2>&1; then
    tail -12 /tmp/oac-provision-mac.log; RESULTS+=("mac|FAIL|provision"); line mac FAIL "provision (see /tmp/oac-provision-mac.log)"; return; fi
  if bash "$ROOT/scripts/verify-run.sh" "$SUITE" >/tmp/oac-$SUITE-mac.log 2>&1; then
    RESULTS+=("mac|PASS|"); line mac PASS "$SUITE"
  else
    RESULTS+=("mac|FAIL|"); line mac FAIL "$SUITE (see /tmp/oac-$SUITE-mac.log)"; fi
}

# ── remote: sync, install, build, provision, run ────────────────────────────
# The same five steps in the same order on each host, driven by the host's own shell.
remote_script() {
  # $1 = the platform's tag for logs; the body is POSIX-ish bash so it runs under Git bash too.
  cat <<'REMOTE'
set -uo pipefail
cd "$1" || exit 3
if ! git rev-parse --git-dir >/dev/null 2>&1; then echo "not a checkout"; exit 3; fi
echo "▸ at $(git rev-parse --short HEAD)"
echo "▸ install"
if command -v pnpm >/dev/null 2>&1; then
  pnpm install --frozen-lockfile --prefer-offline >/tmp/oac-install.log 2>&1 || pnpm install >/tmp/oac-install.log 2>&1
else
  npm install --no-audit --no-fund >/tmp/oac-install.log 2>&1
fi || { tail -12 /tmp/oac-install.log; exit 4; }
echo "▸ build"
npm run build --silent >/tmp/oac-build.log 2>&1 || { tail -12 /tmp/oac-build.log; exit 5; }
[ -f dist/index.js ] || { echo "build produced no dist/index.js"; exit 5; }
echo "▸ provision"
bash scripts/verify-provision.sh >/tmp/oac-provision.log 2>&1 || { tail -14 /tmp/oac-provision.log; exit 6; }
echo "▸ run $2"
bash scripts/verify-run.sh "$2"
REMOTE
}

run_linux() {
  echo "▸ linux"
  if [ -z "$LINUX_SSH" ]; then RESULTS+=("linux|SKIP|no LINUX_SSH"); line linux SKIP "LINUX_SSH unset"; return; fi
  if ! LINUX_SSH="$LINUX_SSH" LINUX_DIR="$LINUX_DIR" bash "$ROOT/scripts/sync-to-remote.sh" linux >/tmp/oac-sync-linux.log 2>&1; then
    tail -8 /tmp/oac-sync-linux.log; RESULTS+=("linux|FAIL|sync"); line linux FAIL "sync"; return; fi
  remote_script "$LINUX_DIR" "$SUITE" > /tmp/oac-remote-linux.sh
  if scp -q -o ConnectTimeout=15 /tmp/oac-remote-linux.sh "$LINUX_SSH:/tmp/oac-remote.sh" \
     && ssh -o ConnectTimeout=20 "$LINUX_SSH" "bash /tmp/oac-remote.sh '$LINUX_DIR' '$SUITE'" > /tmp/oac-$SUITE-linux.log 2>&1; then
    RESULTS+=("linux|PASS|"); line linux PASS "$SUITE"
  else
    tail -12 /tmp/oac-$SUITE-linux.log 2>/dev/null
    RESULTS+=("linux|FAIL|"); line linux FAIL "$SUITE (see /tmp/oac-$SUITE-linux.log)"; fi
}

run_windows() {
  echo "▸ windows"
  local sshcmd scpcmd
  if command -v sshpass >/dev/null 2>&1 && [ -n "${SSHPASS:-}" ]; then
    sshcmd=(sshpass -e ssh -p "$WIN_PORT" -o StrictHostKeyChecking=no -o PreferredAuthentications=password -o PubkeyAuthentication=no)
    scpcmd=(sshpass -e scp -P "$WIN_PORT" -o StrictHostKeyChecking=no -o PreferredAuthentications=password -o PubkeyAuthentication=no)
  else
    sshcmd=(ssh -p "$WIN_PORT" -o StrictHostKeyChecking=no)
    scpcmd=(scp -P "$WIN_PORT" -o StrictHostKeyChecking=no)
  fi
  if ! WIN_SSH="$WIN_SSH" WIN_PORT="$WIN_PORT" WIN_DIR="$WIN_DIR" bash "$ROOT/scripts/sync-to-remote.sh" windows >/tmp/oac-sync-windows.log 2>&1; then
    tail -8 /tmp/oac-sync-windows.log; RESULTS+=("windows|FAIL|sync"); line windows FAIL "sync"; return; fi
  remote_script "$WIN_DIR" "$SUITE" > /tmp/oac-remote-windows.sh
  # On Windows the remote login is the SSH account (WIN_SSH may be poet@127.0.0.1), not the
  # macOS account running this loop. Use the SSH user for the profile path; `whoami` here is
  # the local host user and made every Windows run fail with "C:/Users/<mac-user>" scp.
  win_user="${WIN_SSH%@*}"
  [ -n "$win_user" ] || win_user="$(whoami)"
  "${scpcmd[@]}" -q /tmp/oac-remote-windows.sh "$WIN_SSH:C:/Users/$win_user/oac-remote.sh" || { RESULTS+=("windows|FAIL|scp"); line windows FAIL "scp"; return; }
  if "${sshcmd[@]}" "$WIN_SSH" "\"C:\\Program Files\\Git\\bin\\bash.exe\" -lc \"bash /c/Users/$win_user/oac-remote.sh '$WIN_DIR' '$SUITE'\"" > /tmp/oac-$SUITE-windows.log 2>&1; then
    RESULTS+=("windows|PASS|"); line windows PASS "$SUITE"
  else
    tail -12 /tmp/oac-$SUITE-windows.log 2>/dev/null
    RESULTS+=("windows|FAIL|"); line windows FAIL "$SUITE (see /tmp/oac-$SUITE-windows.log)"; fi
}

echo "▸ three-platform verification — $BRANCH @ $SHA — suite '$SUITE'"
echo "  cache $CACHE"
for p in ${PLATFORMS//,/ }; do
  case "$p" in
    mac) run_mac ;;
    linux) run_linux ;;
    windows) run_windows ;;
    *) line "$p" SKIP "unknown platform" ;;
  esac
done

echo
echo "────────────── result"
printf '  %-8s %-4s %s\n' platform "" detail
for r in "${RESULTS[@]}"; do IFS='|' read -r a b c <<< "$r"; printf '  %-8s %-4s %s\n' "$a" "$b" "$c"; done

case "$(printf '%s\n' "${RESULTS[@]}" | grep -c '|FAIL|')" in
  0) echo "✓ every reachable platform passed"; exit 0 ;;
  *) echo "✗ at least one platform failed"; exit 1 ;;
esac
