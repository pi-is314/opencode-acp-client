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

# ★ The opencode release to verify against — PINNED, not `latest`.
#
# `docs/COMPAT-OPENCODE.md` is the register of versions this project has actually verified, and its
# highest entry is the one a gate should use. A floating `latest` means the gate can go red because
# upstream shipped a new TUI, which is not a regression here and cannot be fixed here without
# understanding that release first. Measured: with `latest` (2.4.3) `e2e-epilogue` failed on macOS
# while every other step passed, and the same step passed 12/12 with the machine's verified 2.4.1 —
# the TUI exited with status 1 and printed nothing, so there was nothing for the harness to read.
#
# Moving this forward is a deliberate act: verify the new release (`pnpm verify:version <v>`), record
# it in COMPAT-OPENCODE.md, then bump this line.
OC_VERSION="${OAC_VERIFY_OPENCODE_VERSION:-2.4.1}"
# Fresh verification deliberately installs latest published versions; the historical cache runner
# keeps its pinned default unless the caller asks for `latest` explicitly.
[ "${OAC_VERIFY_FRESH:-0}" = "1" ] && OC_VERSION=latest

# ★ Which agents can be installed PRIVATELY, and how.
#
# Eight have a real public npm package (measured with `npm view <pkg> version`, 2026-12-02):
#     claude codex qwen dsh gemini copilot pi
# Five do not — the only npm names for them are 0.0.x placeholders from other authors. They use
# their own vendor installer (or, for Hermes, a pinned source checkout) and are private too; they
# are opt-in because the first provision is large. If one is not installed, a run may explicitly
# fall back to the machine's CLI with `OAC_VERIFY_ALLOW_GLOBAL=1`, and says so in the report.
PRIVATE_AGENTS="claude codex qwen dsh gemini copilot pi"
# ★ Five agents ship a vendor installer (or, for Hermes, a source checkout) instead of an npm
# package. They are private too:
#
#   kimi   https://code.kimi.com/kimi-code/install.sh   KIMI_INSTALL_DIR=<dir>
#   agy    https://antigravity.google/cli/install.sh    --dir <dir>
#   qoder  https://qoder.cn/install                     (forwards "$@" to its own `install`, and
#                                                        writes under $HOME → both are redirected)
#   kiro   https://cli.kiro.dev/install                 (no --dir; a fake HOME is the relocation,
#                                                        plus --no-modify-path)
#   hermes https://github.com/NousResearch/hermes-agent (source checkout + uv sync --extra acp;
#                                                        no installer-owned global command)
#
# They are OFF by default (`OAC_VERIFY_INSTALLER_AGENTS=kimi,agy,qoder,kiro,hermes` turns them on)
# because the first provision downloads another ~1.5 GB, and because an installer that decides to
# write outside its flag would be the one thing this harness exists to prevent — the snapshot
# check catches it.
INSTALLER_AGENTS="kimi agy qoder kiro hermes kit"
WANT_INSTALLERS="${OAC_VERIFY_INSTALLER_AGENTS:-kimi agy qoder kiro hermes}"
# Same normalisation as `WANT`: a comma is what a script passes, a space is what a person types.
WANT_INSTALLERS="${WANT_INSTALLERS//,/ }"
# Fallback list: these can be installed privately when opted in above, but a run may also use the
# machine's own CLI with OAC_VERIFY_ALLOW_GLOBAL=1. The matrices skip them when neither is true, and
# always isolate their runtime state (`HERMES_HOME` / `KIRO_HOME`).
GLOBAL_ONLY_AGENTS="qoder kimi agy hermes kiro kit"

ALL_THIRTEEN="claude codex qwen dsh gemini copilot pi kimi agy qoder kiro hermes"
WANT="${OAC_VERIFY_AGENTS:-$PRIVATE_AGENTS}"
[ "${OAC_VERIFY_FRESH:-0}" = "1" ] && [ -z "${OAC_VERIFY_AGENTS:-}" ] && WANT="$ALL_THIRTEEN"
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

# Windows vendor installers are PowerShell (.ps1); the POSIX install.sh entry points reject Windows.
windows_vendor_install() {
  local id="$1"
  local winprefix
  winprefix="$(cygpath -w "$PREFIX" 2>/dev/null || printf '%s' "$PREFIX")"
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$ROOT/scripts/verify-provision-windows.ps1" -Prefix "$winprefix" -Agents "$id" >"$PREFIX/$id-install.log" 2>&1 ||
    { tail -20 "$PREFIX/$id-install.log" >&2; die "the $id installer failed"; }
}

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
AGENT_KEY="$(printf '%s %s' "$WANT" "$WANT_INSTALLERS" | tr ' ' '\n' | sort -u | tr '\n' '-' | sed 's/-$//')"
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
if [ "${OAC_VERIFY_FRESH:-0}" != "1" ] && [ "$REFRESH" = 0 ] && [ -f "$MANIFEST" ] && [ -d "$PREFIX/node_modules" ]; then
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
    # `opencode` is the TUI binary already installed as @opencode/cli; it is also the
    # `opencode acp` agent in the matrix, so it needs no second npm package.
    [ "$id" = "opencode" ] && continue
    # Global-only agents have no private package; they are reported below and wrapped by
    # verify-run.sh only when OAC_VERIFY_ALLOW_GLOBAL=1. Do not fail the provision on them.
    case " $GLOBAL_ONLY_AGENTS " in *" $id "*) continue ;; esac
    pkg="$(package_for "$id")"
    [ -n "$pkg" ] || die "unknown agent '$id' (private ones: $PRIVATE_AGENTS)"
    version="$(resolve_version "$pkg")"
    # pi-acp is only the ACP adapter; it spawns the separate `pi` coding-agent CLI. Keep both in
    # the private prefix so a fresh run never silently borrows a globally installed `pi`.
    if [ "$id" = "pi" ]; then
      pi_version="$(resolve_version @earendil-works/pi-coding-agent)"
      PKGS+=("@earendil-works/pi-coding-agent@$pi_version")
    fi
    # Copilot 1.0.128 ships a native darwin-x64 image that aborts under macOS's
    # 4GB thread-local limit on Intel/Rosetta hosts in this harness. 1.0.127 is the last
    # verified working build; keep the override explicit and local to that package.
    if [ "$id" = "copilot" ] && [ "$version" = "1.0.128" ]; then
      say "copilot 1.0.128 native binary is incompatible with this macOS runner; using 1.0.127"
      version="1.0.127"
    fi
    PKGS+=("$pkg@$version")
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

# ── the three with a self-updating installer ────────────────────────────────
# Run only when the prefix is fresh (or the agent was just added), so a cached run does no network.
for id in $WANT_INSTALLERS; do
  case " $WANT " in *" $id "*) ;; *) continue ;; esac
  case "$id" in
    kimi)
      if [ "$PLATFORM" = "win32" ]; then
        [ -x "$PREFIX/kimi/bin/kimi" ] && { say "kimi already installed"; continue; }
        say "installing kimi (Windows PowerShell installer)"
        windows_vendor_install kimi
        KIMI_EXE="$PREFIX/kimi/bin/kimi.exe"
        [ -x "$KIMI_EXE" ] || KIMI_EXE="$PREFIX/kimi/bin/bin/kimi.exe"
        if [ -x "$KIMI_EXE" ] && [ ! -e "$PREFIX/kimi/bin/kimi" ]; then
          printf '#!/bin/sh\nexec "%s" "$@"\n' "$KIMI_EXE" >"$PREFIX/kimi/bin/kimi"
          chmod +x "$PREFIX/kimi/bin/kimi"
        fi
        continue
      fi
      [ -x "$PREFIX/kimi/bin/kimi" ] && { say "kimi already installed"; continue; }
      say "installing kimi (KIMI_INSTALL_DIR=$PREFIX/kimi)"
      curl -fsSL --max-time 60 https://code.kimi.com/kimi-code/install.sh -o "$PREFIX/kimi-install.sh" ||
        die "could not download the kimi installer"
      # The script documents this variable in its own header; without it the binary lands in
      # `$HOME/.kimi-code`, which is exactly the installation a private run must not touch.
      KIMI_INSTALL_DIR="$PREFIX/kimi" bash "$PREFIX/kimi-install.sh" >"$PREFIX/kimi-install.log" 2>&1 ||
        { tail -10 "$PREFIX/kimi-install.log" >&2; die "the kimi installer failed"; } ;;
    agy)
      [ -x "$PREFIX/antigravity/agy" ] && { say "agy already installed"; continue; }
      if [ "$PLATFORM" = "win32" ]; then
        say "installing agy (Windows PowerShell installer)"
        windows_vendor_install agy
        continue
      fi
      say "installing agy (--dir $PREFIX/antigravity)"
      curl -fsSL --max-time 60 https://antigravity.google/cli/install.sh -o "$PREFIX/antigravity-install.sh" ||
        die "could not download the antigravity installer"
      # `-d/--dir` is documented in `--help`; the default is `$HOME/.local/bin`.
      bash "$PREFIX/antigravity-install.sh" --dir "$PREFIX/antigravity" >"$PREFIX/antigravity-install.log" 2>&1 ||
        { tail -10 "$PREFIX/antigravity-install.log" >&2; die "the antigravity installer failed"; } ;;
    qoder)
      [ -n "$(ls -1 "$PREFIX/qoder/home/.qoder-cn/bin/qoderclicn" 2>/dev/null)" ] &&
        { say "qoder already installed"; continue; }
      if [ "$PLATFORM" = "win32" ]; then
        say "installing qoder (Windows PowerShell installer)"
        windows_vendor_install qoder
        continue
      fi
      say "installing qoder (HOME=$PREFIX/qoder/home)"
      curl -fsSL --max-time 60 https://qoder.cn/install -o "$PREFIX/qoder-install.sh" ||
        die "could not download the qoder installer"
      # This one has no documented directory flag: it downloads a binary and forwards `"$@"` to that
      # binary's own `install`. So both channels are redirected — `HOME` (where it writes:
      # `~/.qoder-cn/…`) and `--dir` (in case the inner installer understands it).
      mkdir -p "$PREFIX/qoder/home"
      # ★ `/usr/sbin` on PATH, or the installer dies with
      #   `Error: Executable not found in $PATH: "sysctl"`
      # (measured: macOS keeps `sysctl` in `/usr/sbin`, and a minimal PATH — which a CI shell has —
      # does not include it). The `--dir` flag is NOT used: this bootstrap forwards `"$@"` to the
      # binary's own `install`, which rejects it. `HOME` is the channel that works, and the
      # installer's own `~/.bashrc` edit lands inside that redirected home.
      if ! PATH="/usr/sbin:/sbin:$PATH" HOME="$PREFIX/qoder/home" bash "$PREFIX/qoder-install.sh" \
          >"$PREFIX/qoder-install.log" 2>&1; then
        tail -10 "$PREFIX/qoder-install.log" >&2
        say "qoder: installer failed — left OUT of the private toolchain (use OAC_VERIFY_ALLOW_GLOBAL=1 to use the global one)"
        continue
      fi ;;
    kiro)
      if [ "$PLATFORM" = "win32" ]; then
        # A previous Windows install may have left a broken kiro-cli wrapper in bin/ instead of
        # the real executable. Reuse only a working command; otherwise repair from the installed
        # copy under AppData or let the vendor installer put it there.
        if [ -x "$PREFIX/kiro/bin/kiro-cli" ] || [ -x "$PREFIX/kiro/bin/kiro-cli.exe" ]; then
          say "kiro already installed"; continue
        fi
        say "installing kiro (Windows PowerShell installer)"
        windows_vendor_install kiro
        [ -x "$PREFIX/kiro/bin/kiro-cli" ] || {
          found="$(find "$PREFIX/kiro" -type f -name 'kiro-cli.exe' 2>/dev/null | head -1)"
          if [ -z "$found" ] && [ -x "$HOME/AppData/Local/Kiro-Cli/kiro-cli.exe" ]; then
            found="$HOME/AppData/Local/Kiro-Cli/kiro-cli.exe"
          fi
          if [ -n "$found" ] && [ "$found" != "$PREFIX/kiro/bin/kiro-cli.exe" ]; then
            mkdir -p "$PREFIX/kiro/bin"
            printf '#!/bin/sh\nexec "%s" "$@"\n' "$found" >"$PREFIX/kiro/bin/kiro-cli"
            chmod +x "$PREFIX/kiro/bin/kiro-cli"
            rm -f "$PREFIX/kiro/bin/kiro-cli.exe" 2>/dev/null || true
          fi
        }
        continue
      fi
      KIRO_SRC="$PREFIX/kiro/home/.local/bin/kiro-cli"
      # A previous run may have installed the binary but not the stable wrapper (or the wrapper may
      # have been removed during a cleanup); repair it instead of downloading 142 MB again.
      if [ -x "$PREFIX/kiro/bin/kiro-cli" ] || [ -x "$KIRO_SRC" ]; then
        if [ ! -x "$PREFIX/kiro/bin/kiro-cli" ]; then
          mkdir -p "$PREFIX/kiro/bin"
          { printf '#!/bin/sh\n'; printf 'exec "%s" "$@"\n' "$KIRO_SRC"; } >"$PREFIX/kiro/bin/kiro-cli"
          chmod +x "$PREFIX/kiro/bin/kiro-cli"
        fi
        say "kiro already installed"; continue
      fi
      say "installing kiro (HOME=$PREFIX/kiro/home)"
      curl -fsSL --max-time 60 https://cli.kiro.dev/install -o "$PREFIX/kiro-install.sh" ||
        die "could not download the kiro installer"
      # No --dir: the installer always writes `$HOME/.local/bin`. A fake HOME is the relocation (the
      # same channel qoder uses), and --no-modify-path keeps it out of any shell rc.
      mkdir -p "$PREFIX/kiro/home" "$PREFIX/kiro/bin"
      # ★ The vendor CDN throttles/stalls a single long curl: measured twice at 32 MB and 88 MB of
      # the 142 MB package, after which the installer waited forever. When python3 is available,
      # put a tiny curl wrapper in front of the installer and fetch the zip in eight ranges. The
      # installer still verifies the manifest's SHA-256 and does the actual install.
      KIRO_INSTALL_PATH="$PATH"
      if command -v curl >/dev/null 2>&1 && command -v python3 >/dev/null 2>&1; then
        mkdir -p "$PREFIX/kiro/tools"
        cp "$ROOT/scripts/kiro-fetch.py" "$PREFIX/kiro/tools/fetch.py"
        REAL_CURL="$(command -v curl)"
        cat >"$PREFIX/kiro/tools/curl" <<EOF
#!/bin/sh
REAL_CURL="$REAL_CURL"
URL=""; OUT=""; prev=""
for arg in "\$@"; do
  [ "\$prev" = "-o" ] && OUT="\$arg"
  case "\$arg" in -*) ;; *) URL="\$arg" ;; esac
  prev="\$arg"
done
case "\$URL" in
  *.zip) [ -n "\$OUT" ] && exec python3 "$PREFIX/kiro/tools/fetch.py" "\$URL" "\$OUT" ;;
esac
exec "\$REAL_CURL" "\$@"
EOF
        chmod +x "$PREFIX/kiro/tools/curl"
        KIRO_INSTALL_PATH="$PREFIX/kiro/tools:$PATH"
      fi
      if ! HOME="$PREFIX/kiro/home" PATH="$KIRO_INSTALL_PATH" bash "$PREFIX/kiro-install.sh" \
          --no-modify-path >"$PREFIX/kiro-install.log" 2>&1; then
        tail -20 "$PREFIX/kiro-install.log" >&2
        die "the kiro installer failed"
      fi
      if [ ! -x "$KIRO_SRC" ]; then
        KIRO_SRC="$(find "$PREFIX/kiro/home" -type f -name kiro-cli -perm -u+x 2>/dev/null | head -1)"
      fi
      [ -n "$KIRO_SRC" ] && [ -x "$KIRO_SRC" ] || die "the kiro installer produced no kiro-cli"
      { printf '#!/bin/sh\n'; printf 'exec "%s" "$@"\n' "$KIRO_SRC"; } >"$PREFIX/kiro/bin/kiro-cli"
      chmod +x "$PREFIX/kiro/bin/kiro-cli" ;;
    kit)
      [ -x "$PREFIX/kit/bin/kit" ] && { say "kit already installed"; continue; }
      # Kit publishes prebuilt binaries for macOS arm64 and Linux x64/arm64; there is no Windows
      # or Intel-macOS release. Do not fail a whole provision on a platform Kit does not support.
      case "$PLATFORM/$ARCH" in
        darwin/arm64|linux/x64|linux/arm64) ;;
        *) say "kit: no prebuilt for $PLATFORM/$ARCH; skipped"; continue ;;
      esac
      say "installing kit (KIT_INSTALL_DIR=$PREFIX/kit)"
      curl -fsSL --max-time 60 https://raw.githubusercontent.com/speakeasy-api/kit/main/install.sh -o "$PREFIX/kit-install.sh" ||
        die "could not download the kit installer"
      KIT_INSTALL_DIR="$PREFIX/kit" bash "$PREFIX/kit-install.sh" >"$PREFIX/kit-install.log" 2>&1 ||
        { tail -20 "$PREFIX/kit-install.log" >&2; die "the kit installer failed"; }
      [ -x "$PREFIX/kit/bin/kit" ] || die "the kit installer produced no kit binary" ;;
    hermes)
      [ -x "$PREFIX/hermes/bin/hermes" ] && { say "hermes already installed"; continue; }
      if [ "$PLATFORM" = "win32" ]; then
        say "installing hermes (Windows npm package)"
        mkdir -p "$PREFIX/hermes/bin" "$PREFIX/hermes/home"
        npm_config_cache="$NPM_CACHE" npm install --prefix "$PREFIX" --no-audit --no-fund --prefer-offline --loglevel=error hermes-agent@latest >"$PREFIX/hermes-install.log" 2>&1 ||
          { tail -20 "$PREFIX/hermes-install.log" >&2; die "the hermes npm installer failed"; }
        [ -f "$PREFIX/node_modules/hermes-agent/bin/hermes.js" ] || die "hermes npm package produced no bin/hermes.js"
        printf '#!/bin/sh\nexec node "%s/node_modules/hermes-agent/bin/hermes.js" "$@"\n' "$PREFIX" >"$PREFIX/hermes/bin/hermes"
        chmod +x "$PREFIX/hermes/bin/hermes"
        continue
      fi
      if ! command -v uv >/dev/null 2>&1; then
        say "uv not found; installing it privately under $CACHE/uv"
        mkdir -p "$CACHE/uv"
        if ! curl -LsSf https://astral.sh/uv/install.sh | UV_INSTALL_DIR="$CACHE/uv" sh >"$PREFIX/uv-install.log" 2>&1; then
          tail -20 "$PREFIX/uv-install.log" >&2
          die "could not install uv for hermes (https://docs.astral.sh/uv/)"
        fi
        PATH="$CACHE/uv:$PATH"
      fi
      command -v uv >/dev/null 2>&1 ||
        die "uv is required to install hermes privately (https://docs.astral.sh/uv/)"
      say "installing hermes (source checkout + ACP extra)"
      rm -rf "$PREFIX/hermes"
      mkdir -p "$PREFIX/hermes/home" "$PREFIX/hermes/bin"
      if ! git clone --depth 1 --branch "${OAC_VERIFY_HERMES_VERSION:-v0.23.6}" \
          https://github.com/NousResearch/hermes-agent.git "$PREFIX/hermes/agent" \
          >"$PREFIX/hermes-clone.log" 2>&1; then
        tail -20 "$PREFIX/hermes-clone.log" >&2
        die "could not clone hermes-agent"
      fi
      if ! ( cd "$PREFIX/hermes/agent" && UV_NO_CONFIG=1 uv sync --python 3.14 --frozen --extra acp ) \
          >"$PREFIX/hermes-sync.log" 2>&1; then
        tail -20 "$PREFIX/hermes-sync.log" >&2
        die "the hermes dependency sync failed"
      fi
      HERMES_SRC="$PREFIX/hermes/agent/.venv/bin/hermes"
      [ -x "$HERMES_SRC" ] || die "hermes sync produced no hermes command"
      { printf '#!/bin/sh\n'; printf 'exec "%s" "$@"\n' "$HERMES_SRC"; } >"$PREFIX/hermes/bin/hermes"
      chmod +x "$PREFIX/hermes/bin/hermes"
      # The gateway refuses to start until the dependency environment is stamped; this is the same
      # repair a source install needs. It writes inside the private home, never the operator's.
      if ! HERMES_HOME="$PREFIX/hermes/home" "$HERMES_SRC" pm repair \
          >"$PREFIX/hermes-pm.log" 2>&1; then
        tail -20 "$PREFIX/hermes-pm.log" >&2
        die "hermes pm repair failed"
      fi
      say "hermes: $("$PREFIX/hermes/bin/hermes" acp --version 2>&1 | head -1)" ;;
    *) say "unknown installer agent '$id' — known: $INSTALLER_AGENTS" ;;
  esac
done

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
      case "$id" in
        kiro) gname="kiro-cli" ;;
        qoder) gname="qoderclicn" ;;
        *) gname="$id" ;;
      esac
      if [ "$ALLOW_GLOBAL" = 1 ] && command -v "$gname" >/dev/null 2>&1; then
        say "$id: using the GLOBAL CLI ($gname; OAC_VERIFY_ALLOW_GLOBAL=1)"
      else
        say "$id: skipped (not privately installed; set OAC_VERIFY_INSTALLER_AGENTS=$id for a private install, or OAC_VERIFY_ALLOW_GLOBAL=1 for the global one)"
      fi ;;
  esac
done

for id in $WANT_INSTALLERS; do
  case "$id" in
    kimi) bin="$PREFIX/kimi/bin/kimi" ;;
    agy) bin="$PREFIX/antigravity/agy" ;;
    qoder) bin="$(ls -1 "$PREFIX/qoder/home/.qoder-cn/bin/qoderclicn"/qoderclicn-* 2>/dev/null | tail -1)" ;;
    kiro) bin="$PREFIX/kiro/bin/kiro-cli" ;;
    hermes) bin="$PREFIX/hermes/bin/hermes" ;;
    kit) bin="$PREFIX/kit/bin/kit" ;;
  esac
  if [ -n "${bin:-}" ] && [ -x "$bin" ]; then
    say "$id: $bin ($("$bin" --version 2>/dev/null | head -1))"
  else
    say "$id: NOT installed privately"
  fi
done

echo "✓ provisioned $PREFIX"
