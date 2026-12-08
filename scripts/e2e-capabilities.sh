#!/usr/bin/env bash
#
# The COMMAND-SHAPE sweep: every way this product can be started, attached to and stopped, on the
# platform it is run from.
#
# The other e2e scripts each drive one surface deeply (`e2e-smoke.sh` the HTTP contract,
# `e2e-real-tui.sh` the screen, `e2e-web.mjs` the page, `e2e-service.mjs` the service's lifecycle).
# This one exists because the *combinations* had no coverage, and that is where the defects were:
#
#   - `serve` alone, with its own web UI;
#   - a resident service with NO user interface, then a TUI attaching to it later with `--server`;
#   - `--standalone`, which must not register a service at all;
#   - the default command (TUI + service), where the daemon must outlive the TUI;
#   - `service start|restart|status|stop` and the `pair` token;
#   - `-s` / `-c` resolving an agent from the session map with no `-- <agent>`;
#   - an old `sessions.json`, which must still list and resolve after the naming change.
#
# It adapts to the host instead of failing on what the host cannot do:
#   - no `tmux`  → the two TUI cases are skipped (Windows; `e2e-protocol.mjs` covers the TUI there);
#   - no `opencode` binary and no `OPENCODE_BIN` → the page checks assert the fallback instead of a
#     page (that is the designed behaviour: `/api/info` reports the hint and `GET /` answers 404).
#
# ★ Isolation is per case: every case gets its own `OPENCODE_ACP_CLIENT_STATE` (and session map) and
#   ends with `service stop --all` scoped to it, so one case can never touch another — or the
#   developer's own running service. Nothing here kills by name.
#
# Usage:
#   bash scripts/e2e-capabilities.sh [case…]      # default: every case
#   cases: serve daemon attach standalone default lifecycle resume refuse upgrade
#
set -u

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CLI="node $REPO/dist/index.js"
FAKE="$REPO/tests/fake-acp-agent.mjs"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/oac-capabilities-XXXXXX")"
export NO_PROXY="${NO_PROXY:-127.0.0.1,localhost,::1}"

PASS=0
FAIL=0
SKIP=0
NOTES=()

ok()    { PASS=$((PASS + 1)); printf '  ✓ %s\n' "$*"; }
bad()   { FAIL=$((FAIL + 1)); printf '  ✗ %s\n' "$*"; }
skip()  { SKIP=$((SKIP + 1)); printf '  · skip: %s\n' "$*"; }
note()  { NOTES+=("$*"); printf '    note: %s\n' "$*"; }
check() { if [ "$2" = "$3" ]; then ok "$1 ($2)"; else bad "$1 — want $3, got $2"; fi; }
contains() { case "$2" in *"$3"*) ok "$1" ;; *) bad "$1 — want '$3' in: ${2:0:160}" ;; esac; }

toml() { :; }
free_port() {
  node -e 'const n=require("net").createServer();n.listen(0,()=>{const p=n.address().port;n.close(()=>console.log(p))})'
}
# The first field of an object or of `{data: …}` — the service answers both shapes.
field() {
  node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);console.log(j[process.argv[1]]??(j.data??{})[process.argv[1]]??"")}catch{console.log("")}})' "$1"
}
wait_http() {
  local url="$1" i
  for i in $(seq 1 80); do curl -s -o /dev/null --max-time 2 "$url/api/health" && return 0; sleep 0.5; done
  return 1
}
# Wait for a pane to SHOW something. A fixed sleep is the trap docs/E2E-PITFALLS.md warns about:
# the first frame takes far longer under load than the same command does on its own.
wait_pane() {
  local session="$1" pattern="$2" seconds="${3:-60}" i
  for i in $(seq 1 $((seconds * 2))); do
    tmux capture-pane -p -t "$session" 2>/dev/null | grep -qE "$pattern" && return 0
    tmux has-session -t "$session" 2>/dev/null || return 1
    sleep 0.5
  done
  return 1
}
new_state() {
  ST=$(mktemp -d "$WORK/state-XXXXXX")
  export OPENCODE_ACP_CLIENT_STATE="$ST"
  export OPENCODE_ACP_CLIENT_SESSION_MAP="$ST/sessions.json"
}
stop_all() { $CLI service stop --all >/dev/null 2>&1; sleep 1; }

HAVE_TMUX=no
command -v tmux >/dev/null 2>&1 && HAVE_TMUX=yes
OPENCODE_KNOWN=no
if [ -n "${OPENCODE_BIN:-}" ] || command -v opencode >/dev/null 2>&1; then OPENCODE_KNOWN=yes; fi

[ -f "$REPO/dist/index.js" ] || { echo "build first: pnpm build (dist/index.js is missing)"; exit 1; }

# ── cases ───────────────────────────────────────────────────────────────────

# `serve`: the foreground bridge, no TUI, page served from its own helper.
case_serve() {
  echo
  echo "── serve — a foreground bridge, no TUI"
  new_state
  local port dir pid url i
  port=$(free_port)
  dir="$WORK/serve-dir"
  mkdir -p "$dir"
  $CLI serve --port "$port" "$dir" -- node "$FAKE" > "$ST/bridge.log" 2>&1 &
  pid=$!
  url="http://127.0.0.1:$port"
  wait_http "$url" || { bad "serve: the bridge never answered on $port"; kill -TERM "$pid" 2>/dev/null; stop_all; return; }
  check "serve: ready line printed" "$(grep -c '"type":"ready"' "$ST/bridge.log" 2>/dev/null || echo 0)" "1"
  contains "serve: /api/info carries pid" "$(curl -s --max-time 8 "$url/api/info")" '"pid"'
  contains "serve: /api/project is spec-shaped" "$(curl -s --max-time 10 "$url/api/project")" '"sandboxes"'
  local sid
  sid=$(curl -s -X POST "$url/api/session" -H 'content-type: application/json' \
    -d "{\"location\":{\"directory\":\"$dir\"}}" | field id)
  if [ -n "$sid" ]; then ok "serve: a session was created"; else bad "serve: session creation"; fi
  curl -s -X POST "$url/api/session/$sid/prompt" -H 'content-type: application/json' \
    -d '{"parts":[{"type":"text","text":"capabilities-serve"}]}' >/dev/null 2>&1
  sleep 3
  contains "serve: the transcript has the prompt" \
    "$(curl -s --max-time 10 "$url/api/session/$sid/message")" 'capabilities-serve'
  contains "serve: the session row now carries a model" \
    "$(curl -s --max-time 10 "$url/api/session?limit=50")" '"model"'
  if [ "$OPENCODE_KNOWN" = yes ]; then
    check "serve: the page is served" "$(curl -s -o /dev/null -w '%{http_code}' --max-time 40 "$url/")" "200"
  else
    # The designed fallback: no binary → no helper → the page says so, and only the page.
    contains "serve: no opencode → /api/info reports the hint" \
      "$(curl -s --max-time 8 "$url/api/info")" '"version":"2.1.0"'
    check "serve: no opencode → the page answers 404" \
      "$(curl -s -o /dev/null -w '%{http_code}' --max-time 20 "$url/")" "404"
  fi
  kill -TERM "$pid" 2>/dev/null
  wait "$pid" 2>/dev/null
  stop_all
}

# A resident service with no UI, then every surface attaching to it.
case_daemon() {
  echo
  echo "── service start — a resident daemon, no UI at all"
  new_state
  local dir svc status port url agent
  dir="$WORK/daemon-dir"
  mkdir -p "$dir"
  svc=$($CLI service start 2>/dev/null | tail -1)
  contains "daemon: start prints a URL" "$svc" "http://"
  status=$($CLI service status)
  check "daemon: status' first line is the URL" "$(echo "$status" | head -1)" "$svc"
  if [ "$(echo "$status" | wc -l | tr -d ' ')" = "1" ]; then
    ok "daemon: nothing is listed before an agent is asked for"
  else
    bad "daemon: status already lists agents"
  fi
  agent=$(curl -s -X POST "$svc/agents" -H 'content-type: application/json' \
    -d "{\"command\":\"node\",\"args\":[\"$FAKE\"],\"directory\":\"$dir\",\"name\":\"fake agent\"}")
  port=$(echo "$agent" | field port)
  if [ -n "$port" ]; then ok "daemon: an agent bridge on port $port"; else bad "daemon: agent request — $agent"; fi
  url="http://127.0.0.1:$port"
  wait_http "$url" || bad "daemon: the agent bridge never answered"
  contains "daemon: /api/info" "$(curl -s --max-time 8 "$url/api/info")" '"pid"'
  contains "daemon: status lists the agent" "$($CLI service status)" "fake agent"
  if [ "$OPENCODE_KNOWN" = yes ]; then
    check "daemon: the page is served" "$(curl -s -o /dev/null -w '%{http_code}' --max-time 40 "$url/")" "200"
    contains "daemon: status lists the web UI helper" "$($CLI service status)" "web UI helper"
  else
    skip "daemon: page + helper (no opencode binary on this host)"
  fi
  contains "daemon: pair prints a tokenised link" "$($CLI pair 2>&1)" "auth_token="
  local link code
  link=$($CLI pair 2>&1 | grep -o 'http://[^ ]*auth_token=[^ ]*' | head -1)
  if [ -n "$link" ]; then
    code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 40 "$link")
    check "daemon: the pair link loads the page" "$code" "200"
  fi
  stop_all
  check "daemon: status says stopped afterwards" "$($CLI service status 2>&1 | head -1)" "stopped"
}

case_attach() {
  echo
  echo "── a user interface attaching to a daemon it did not start"
  if [ "$HAVE_TMUX" != yes ]; then skip "attach: no tmux on this host"; return; fi
  new_state
  local dir svc port url
  dir="$WORK/attach-dir"
  mkdir -p "$dir"
  svc=$($CLI service start 2>/dev/null | tail -1)
  port=$(curl -s -X POST "$svc/agents" -H 'content-type: application/json' \
    -d "{\"command\":\"node\",\"args\":[\"$FAKE\"],\"directory\":\"$dir\",\"name\":\"fake agent\"}" | field port)
  url="http://127.0.0.1:$port"
  wait_http "$url" || bad "attach: the agent bridge never answered"
  tmux kill-session -t oac-cap-attach 2>/dev/null
  tmux new-session -d -s oac-cap-attach -x 150 -y 45 \
    "cd $dir && XDG_STATE_HOME=$ST/tui-state XDG_DATA_HOME=$ST/tui-data opencode --server $url"
  if wait_pane oac-cap-attach "Ask anything|shift\+tab agents|Fake-Acp"; then
    ok "attach: the TUI started against the daemon"
  else
    bad "attach: the TUI did not start — $(tmux capture-pane -p -t oac-cap-attach 2>/dev/null | grep -vE '^$' | tail -2 | tr '\n' ' ')"
  fi
  tmux kill-session -t oac-cap-attach 2>/dev/null
  check "attach: the bridge outlives the TUI" \
    "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$url/api/info")" "200"
  contains "attach: status still lists the agent" "$($CLI service status)" "fake agent"
  stop_all
}

case_standalone() {
  echo
  echo "── --standalone — a private bridge in the launcher's own process"
  if [ "$HAVE_TMUX" != yes ]; then skip "standalone: no tmux on this host"; return; fi
  new_state
  local dir
  dir="$WORK/standalone-dir"
  mkdir -p "$dir"
  tmux kill-session -t oac-cap-stand 2>/dev/null
  tmux new-session -d -s oac-cap-stand -x 150 -y 45 \
    "cd $dir && OPENCODE_ACP_CLIENT_STATE=$ST XDG_STATE_HOME=$ST/s XDG_DATA_HOME=$ST/d $CLI --standalone $dir -- node $FAKE"
  if wait_pane oac-cap-stand "shift\+tab agents|Ask anything|Fake-Acp"; then
    ok "standalone: the TUI runs"
  else
    bad "standalone: the TUI did not start — $(tmux capture-pane -p -t oac-cap-stand 2>/dev/null | grep -vE '^$' | tail -2 | tr '\n' ' ')"
  fi
  check "standalone: it registered no service" "$($CLI service status 2>&1 | head -1)" "stopped"
  tmux kill-session -t oac-cap-stand 2>/dev/null
  stop_all
}

case_default() {
  echo
  echo "── the default command — TUI plus the background service"
  if [ "$HAVE_TMUX" != yes ]; then skip "default: no tmux on this host"; return; fi
  new_state
  local dir
  dir="$WORK/default-dir"
  mkdir -p "$dir"
  tmux kill-session -t oac-cap-default 2>/dev/null
  tmux new-session -d -s oac-cap-default -x 150 -y 45 \
    "cd $dir && OPENCODE_ACP_CLIENT_STATE=$ST OPENCODE_ACP_CLIENT_SESSION_MAP=$ST/sessions.json XDG_STATE_HOME=$ST/s XDG_DATA_HOME=$ST/d $CLI $dir -- node $FAKE"
  if wait_pane oac-cap-default "shift\+tab agents|Ask anything|Fake-Acp"; then
    ok "default: the TUI started"
  else
    bad "default: the TUI did not start — $(tmux capture-pane -p -t oac-cap-default 2>/dev/null | grep -vE '^$' | tail -2 | tr '\n' ' ')"
  fi
  contains "default: a service was registered" "$($CLI service status | head -1)" "http://"
  tmux kill-session -t oac-cap-default 2>/dev/null
  sleep 2
  contains "default: the daemon outlived the TUI" "$($CLI service status)" "node"
  stop_all
}

case_lifecycle() {
  echo
  echo "── service start / restart / status / stop"
  new_state
  local first second out
  first=$($CLI service start 2>/dev/null | tail -1)
  contains "lifecycle: start" "$first" "http://"
  second=$($CLI service restart 2>/dev/null | tail -1)
  contains "lifecycle: restart" "$second" "http://"
  check "lifecycle: status after restart" "$($CLI service status | head -1)" "$second"
  $CLI service stop >/dev/null 2>&1
  sleep 1
  check "lifecycle: stopped" "$($CLI service status 2>&1 | head -1)" "stopped"
  check "lifecycle: exit code while stopped" "$($CLI service status >/dev/null 2>&1; echo $?)" "1"
  out=$($CLI service stop 2>&1)
  check "lifecycle: stop with nothing running is silent" "$out" ""
  stop_all
}

case_resume() {
  echo
  echo "── -s / -c resolve the agent from the session map"
  new_state
  local dir svc port url sid cont
  dir="$WORK/resume-dir"
  mkdir -p "$dir"
  svc=$($CLI service start 2>/dev/null | tail -1)
  port=$(curl -s -X POST "$svc/agents" -H 'content-type: application/json' \
    -d "{\"command\":\"node\",\"args\":[\"$FAKE\"],\"directory\":\"$dir\",\"name\":\"fake agent\"}" | field port)
  url="http://127.0.0.1:$port"
  wait_http "$url" || bad "resume: the agent bridge never answered"
  sid=$(curl -s -X POST "$url/api/session" -H 'content-type: application/json' \
    -d "{\"location\":{\"directory\":\"$dir\"}}" | field id)
  curl -s -X POST "$url/api/session/$sid/prompt" -H 'content-type: application/json' \
    -d '{"parts":[{"type":"text","text":"capabilities-resume"}]}' >/dev/null 2>&1
  sleep 3
  contains "resume: session list shows it" "$($CLI session list 2>&1)" "$sid"
  # `-c` starts a TUI; what is asserted here is that it RESOLVES without `-- <agent>`, which is what
  # the map is for. It exits as soon as there is no terminal to draw on.
  cont=$(cd "$dir" && timeout 10 $CLI -c 2>&1 | head -3)
  case "$cont" in
    *"cannot infer"* | *"no session to continue"*) bad "resume: -c could not resolve the agent — $cont" ;;
    *) ok "resume: -c resolved the session's own agent" ;;
  esac
  stop_all
}

case_refuse() {
  echo
  echo "── words this product does not implement are answered, not guessed"
  new_state
  local out
  out=$($CLI ps 2>&1)
  contains "refuse: ps is refused BY NAME with the replacement" "$out" "service status"
  out=$($CLI --help 2>&1)
  case "$out" in
    *"| ps |"* | *"sessions | ps"*) bad "refuse: --help still advertises the removed ps" ;;
    *) ok "refuse: --help does not advertise ps" ;;
  esac
  # `daemon`/`supervisor` existed only on an unreleased branch, so they are ordinary unknown words:
  # help is the honest answer, and nothing pretends to run them.
  out=$($CLI daemon 2>&1)
  contains "refuse: an unknown word gets help" "$out" "USAGE"
  check "refuse: no service was started by a refused word" "$($CLI service status 2>&1 | head -1)" "stopped"
  stop_all
}

case_upgrade() {
  echo
  echo "── an old sessions.json still lists and resolves after the naming change"
  new_state
  local dir real out
  dir="$WORK/upgrade-dir"
  mkdir -p "$dir"
  real=$(node -e 'try{console.log(require("fs").realpathSync(process.execPath))}catch{console.log(process.execPath)}')
  # The three shapes that exist in the wild:
  #   typed       — what every RELEASED version recorded (`args.agentCommand`)
  #   resolved    — what one unreleased build recorded; the migration re-keys it
  #   other-agent — must stay foreign, and be refused rather than adopted
  cat > "$ST/sessions.json" <<JSON
{
  "ses_cap_typed": { "acpSessionId": "cap-a", "directory": "$dir", "title": "typed",
                     "agent": { "command": "node", "args": ["$FAKE"] }, "updatedAt": 3 },
  "ses_cap_resolved": { "acpSessionId": "cap-b", "directory": "$dir", "title": "resolved",
                        "agent": { "command": "$real", "args": ["$FAKE"] }, "updatedAt": 2 },
  "ses_cap_foreign": { "acpSessionId": "cap-c", "directory": "$dir", "title": "other",
                       "agent": { "command": "definitely-not-an-agent", "args": [] }, "updatedAt": 1 }
}
JSON
  out=$($CLI session list 2>&1)
  contains "upgrade: a typed entry lists" "$out" "ses_cap_typed"
  out=$(cd "$dir" && timeout 10 $CLI -s ses_cap_typed 2>&1 | head -4)
  case "$out" in
    *"belongs to"* | *"cannot infer"*) bad "upgrade: -s refused a typed entry — $out" ;;
    *) ok "upgrade: -s accepted a typed entry" ;;
  esac
  stop_all
}

# ── driver ──────────────────────────────────────────────────────────────────
ALL=(serve daemon attach standalone default lifecycle resume refuse upgrade)
WANTED=("$@")
[ ${#WANTED[@]} -eq 0 ] && WANTED=("${ALL[@]}")

echo "command-shape matrix — $(uname -sr) — $(date '+%Y-%m-%d %H:%M:%S')"
echo "  tmux: $HAVE_TMUX · opencode binary known: $OPENCODE_KNOWN · work dir: $WORK"

for name in "${WANTED[@]}"; do
  case "$name" in
    serve) case_serve ;;
    daemon) case_daemon ;;
    attach) case_attach ;;
    standalone) case_standalone ;;
    default) case_default ;;
    lifecycle) case_lifecycle ;;
    resume) case_resume ;;
    refuse) case_refuse ;;
    upgrade) case_upgrade ;;
    *) bad "unknown case '$name'" ;;
  esac
done

echo
echo "────────────── $PASS passed, $FAIL failed, $SKIP skipped"
if [ ${#NOTES[@]} -gt 0 ]; then printf 'notes:\n'; printf '  · %s\n' "${NOTES[@]}"; fi
if [ "$FAIL" -gt 0 ]; then echo "artifacts: $WORK"; exit 1; fi
rm -rf "$WORK"
exit 0
