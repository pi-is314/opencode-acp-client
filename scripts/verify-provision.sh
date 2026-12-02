#!/usr/bin/env bash
#
# Provision the PRIVATE toolchain every verification run uses: `oc-acp-client`, `opencode`, and the
# ACP agents — installed under a cache directory instead of globally, so a verification run never
# reads, writes or upgrades the command you use day to day.
#
#   bash scripts/verify-provision.sh                 # install into the cache (reused next time)
#   bash scripts/verify-provision.sh --refresh       # force a reinstall
#   OAC_VERIFY_AGENTS=claude,qwen bash scripts/…
#
# What "private" means here, in three layers — only two of them are isolated:
#
#   ① binaries   ISOLATED. `oc-acp-client` is a wrapper around THIS checkout's `dist/index.js`;
#                `opencode` and the agents come from `npm install --prefix <cache>/prefix-…`.
#                Nothing is installed with `-g`, and `PATH` is only ever *prepended* inside a run.
#   ② runtime    ISOLATED. `OPENCODE_ACP_CLIENT_STATE`, the session map, logs and the TUI's
#    state      `XDG_STATE_HOME`/`XDG_DATA_HOME` all live under the run's own directory, so a test
#                cannot touch the tabs, the db or the session map of the real installation.
#   ③ config     SHARED, on purpose. `HOME` is NOT redirected, so each agent reads the credentials
#    and creds   and config you already have (`~/.claude`, `~/.codex`, `~/.config/opencode`, …).
#                Isolating them would make every agent BLOCK on auth and prove nothing. Nothing
#                from those files is ever copied, printed or committed.
#
# Caching is the point of the file. Installing eight npm packages (opencode alone is a ~200 MB
# binary) on every run would be slow and rude to the network, so the install lives in
#
#     $OAC_VERIFY_CACHE/prefix-<platform>-<arch>-node<major>-oc<version>-<agents-hash>/
#
# keyed by everything that could change the result. A second run with the same key prints
# `cached` and does no network I/O at all. `--refresh` (or a changed key) reinstalls, and the npm
# cache under `$OAC_VERIFY_CACHE/npm` keeps even that cheap.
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
CACHE="$(posix_path "${OAC_VERIFY_CACHE:-$HOME/.cache/oac-verify}")"
NPM_CACHE="$CACHE/npm"
REFRESH=0
[ "${1:-}" = "--refresh" ] && REFRESH=1
[ "${OAC_VERIFY_REFRESH:-0}" = "1" ] && REFRESH=1

# The opencode release to verify against. `latest` follows npm; pin it (`2.4.1`) for a reproducible
# run, which is what `verify:version` does for a single release.
OC_VERSION="${OAC_VERIFY_OPENCODE_VERSION:-latest}"

# ★ Which agents can be installed PRIVATELY, and which cannot.
#
# Measured with `npm view <pkg> version` (2026-12-02): the eight below have a real public package.
# `qoder`, `kimi` and `agy` do not — the only names on npm for them are 0.0.x placeholders from
# other authors, and installing a squatted package to "prove" an agent works would be a lie. Those
# three are therefore OFF by default and can be opted into with `OAC_VERIFY_ALLOW_GLOBAL=1`, which
# uses the CLI you already have and says so in the report.
PRIVATE_AGENTS="claude codex qwen dsh gemini copilot pi"
GLOBAL_ONLY_AGENTS="qoder kimi agy"

WANT="${OAC_VERIFY_AGENTS:-$PRIVATE_AGENTS}"
# Both spellings are accepted (`claude,qwen` and `claude qwen`): the default above is a space list
# because that is how a person writes it in a shell, and a comma is what a script usually passes.
WANT="${WANT//,/ }"
ALLOW_GLOBAL="${OAC_VERIFY_ALLOW_GLOBAL:-0}"


die() { echo "✗ $*" >&2; exit 1; }
say() { echo "  $*"; }

command -v node >/dev/null 2>&1 || die "node is required"
command -v npm >/dev/null 2>&1 || die "npm is required"

NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
PLATFORM="$(node -p 'process.platform')"
ARCH="$(node -p 'process.arch')"

# The package (and how to run it) for each agent id. A `node <entry>` form is used where the
# package ships a library entry instead of a shim: measured, that is what the existing matrix does
# too (it resolved `<prefix>/<pkg>/<entry>` and ran it with `process.execPath`).
package_for() {
  case "$1" in
    claude) echo '@agentclientprotocol/claude-agent-acp' ;;
    codex) echo '@agentclientprotocol/codex-acp' ;;
    qwen) echo '@qwen-code/qwen-code' ;;
    dsh) echo '@deepseek-ai/dsh' ;;
    gemini) echo '@google/gemini-cli' ;;
    copilot) echo '@github/copilot' ;;
    pi) echo 'pi-acp' ;;
    *) echo '' ;;
  esac
}

KEY_BASE="$PLATFORM-$ARCH-node$NODE_MAJOR-oc$OC_VERSION"
AGENT_KEY="$(printf '%s' "$WANT" | tr ' ' '\n' | sort -u | tr '\n' '-' | sed 's/-$//')"
KEY="$KEY_BASE-$AGENT_KEY"
PREFIX="$CACHE/prefix-$KEY"
MANIFEST="$PREFIX/.manifest.json"
mkdir -p "$CACHE" "$NPM_CACHE"

echo "▸ private toolchain"
say "cache    $CACHE"
say "key      $KEY"
say "opencode $OC_VERSION"
say "agents   $WANT${ALLOW_GLOBAL:+ }$([ "$ALLOW_GLOBAL" = 1 ] && echo "(+ global-only: $GLOBAL_ONLY_AGENTS)")"

# ── install (or reuse) ──────────────────────────────────────────────────────
if [ "$REFRESH" = 0 ] && [ -f "$MANIFEST" ] && [ -d "$PREFIX/node_modules" ]; then
  say "installed already — reusing (no network)"
  INSTALLED=1
else
  INSTALLED=0
  say "installing into $PREFIX (this is the only step that uses the network)"
  rm -rf "$PREFIX"
  mkdir -p "$PREFIX"
  # ★ Every package is installed at a RESOLVED version, never at `*`.
  #
  # Measured on the Linux host: `npm install @deepseek-ai/dsh` fails with
  # `No matching version found for @deepseek-ai/dsh@*`, because every published version of that
  # package is a PRERELEASE (`0.2.2-rc.5`) and `*` does not match prereleases — while
  # `npm view @deepseek-ai/dsh version` happily reports it. Pinning the version npm reports keeps
  # the install working AND makes the run reproducible, which a floating range would not.
  resolve_version() {
    local spec="$1" out
    out="$(npm_config_cache="$NPM_CACHE" npm view "$spec" version 2>/dev/null | tail -1)"
    [ -n "$out" ] || die "no published version for $spec (npm view returned nothing)"
    printf '%s' "$out"
  }
  if [ "$OC_VERSION" = "latest" ]; then
    OC_PIN="$(resolve_version @opencode/cli)"
  else
    OC_PIN="$OC_VERSION"
  fi
  PKGS=("@opencode/cli@$OC_PIN")
  for id in $WANT; do
    pkg="$(package_for "$id")"
    [ -n "$pkg" ] || die "unknown agent '$id' (private ones: $PRIVATE_AGENTS)"
    PKGS+=("$pkg@$(resolve_version "$pkg")")
  done
  say "packages ${PKGS[*]}"
  # `--prefix` installs HERE, not globally; the npm *cache* is shared so a refresh is cheap.
  # Postinstall scripts run (npm's default, unlike pnpm's) — `@opencode/cli`'s is what copies the
  # ~200 MB binary in, and a skipped postinstall leaves a 229-byte shim that only fails when run.
  # ★ Retried twice: a ~250 MB download over a VM's NAT fails for network reasons, not for ours.
  # Measured on the Windows VM: `npm error code ECONNRESET / network aborted` on the first attempt,
  # and the same command succeeded on the next one. `--prefer-offline` makes the retry cheap — the
  # packages that already arrived come from the npm cache.
  installed_ok=0
  for attempt in 1 2 3; do
    if npm_config_cache="$NPM_CACHE" npm install --prefix "$PREFIX" --no-audit --no-fund \
        --prefer-offline --loglevel=error "${PKGS[@]}" >"$PREFIX/install.log" 2>&1; then
      installed_ok=1
      break
    fi
    say "install attempt $attempt failed; retrying"
    sleep 2
  done
  if [ "$installed_ok" = 0 ]; then
    tail -20 "$PREFIX/install.log" >&2
    die "npm install failed after 3 attempts (log: $PREFIX/install.log)"
  fi
  node -e '
    const { readFileSync, writeFileSync, readdirSync, statSync } = require("node:fs");
    const { join } = require("node:path");
    const prefix = process.argv[1];
    const out = { installedAt: new Date().toISOString(), node: process.version, packages: {} };
    const dir = join(prefix, "node_modules");
    for (const name of readdirSync(dir)) {
      if (name.startsWith(".")) continue;
      const pkgDir = join(dir, name);
      const manifest = join(pkgDir, "package.json");
      try {
        const pkg = JSON.parse(readFileSync(manifest, "utf8"));
        out.packages[pkg.name] = pkg.version;
      } catch {
        for (const inner of readdirSync(pkgDir)) {
          try {
            const pkg = JSON.parse(readFileSync(join(pkgDir, inner, "package.json"), "utf8"));
            out.packages[pkg.name] = pkg.version;
          } catch { /* not a package */ }
        }
      }
    }
    writeFileSync(join(prefix, ".manifest.json"), JSON.stringify(out, null, 2) + "\n");
  ' "$PREFIX"
fi

# ── the opencode binary is a real binary, not a shim ────────────────────────
OC_BIN="$PREFIX/node_modules/.bin/opencode"
[ -e "$OC_BIN" ] || die "opencode was not installed ($OC_BIN missing)"

# ★ Prove it by RUNNING it, not by its size.
#
# The first version checked the file was >1 MB, because a skipped postinstall leaves a 229-byte shim
# that exists and only fails when executed. That heuristic is right on macOS/Linux and WRONG on
# Windows, where `.bin/opencode` is a 288-byte POSIX wrapper by design and the real binary lives
# inside the package — measured: the Windows run aborted with "only 288 bytes" while
# `opencode --version` worked perfectly. A version probe has one meaning everywhere, and it is also
# the check that matters: the bridge gates on the major version anyway.
OC_VERSION_OUT="$("$OC_BIN" --version 2>/dev/null | head -1)"
OC_MAJOR="$(printf '%s' "$OC_VERSION_OUT" | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -1 | cut -d. -f1)"
if [ -z "$OC_MAJOR" ]; then
  die "opencode at $OC_BIN does not answer --version (output: '${OC_VERSION_OUT:-none}') — its postinstall did not copy the binary in"
fi
if [ "$OC_MAJOR" -lt 2 ]; then
  die "opencode at $OC_BIN is v$OC_MAJOR — this product needs v2 (policy: >=2.0.0)"
fi
say "opencode $OC_VERSION_OUT ($OC_MAJOR.x) at $OC_BIN"

# ── report what can and cannot be private ──────────────────────────────────
for id in $GLOBAL_ONLY_AGENTS; do
  case ",$WANT," in
    *",$id,"*)
      if [ "$ALLOW_GLOBAL" = 1 ] && command -v "$id" >/dev/null 2>&1; then
        say "$id: using the GLOBAL CLI (no public package; OAC_VERIFY_ALLOW_GLOBAL=1)"
      else
        say "$id: skipped (no public package; set OAC_VERIFY_ALLOW_GLOBAL=1 to use the global one)"
      fi ;;
  esac
done

echo "✓ provisioned $PREFIX"
