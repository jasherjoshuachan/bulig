#!/usr/bin/env bash
# ADR 0017 step 6 spike: run the pinned Claude Code once through proxy.mjs, the way the worker runs a read-only stage.
#   run-case.sh <out-dir> <case-name> <token-var> <fake|swap> [keychain-service]
# CLAUDE_BIN must point at the pinned claude binary. The run token is random and made here; it is a placeholder, not a login.
set -euo pipefail
OUT=$(mkdir -p "$1" && cd "$1" && pwd) CASE=$2 VAR=$3 MODE=$4 KC=${5:-}
HERE=$(cd "$(dirname "$0")" && pwd)
: "${CLAUDE_BIN:?set CLAUDE_BIN to the pinned claude}"
D="$OUT/$CASE"; rm -rf "$D"; mkdir -p "$D/home" "$D/claude-config" "$D/work"
TOKFILE="$D/run-token"; (umask 077; printf 'bulig-run-%s' "$(openssl rand -hex 24)" > "$TOKFILE")
LOG="$D/requests.jsonl"; : > "$LOG"

node "$HERE/proxy.mjs" --log "$LOG" --mode "$MODE" --run-token-file "$TOKFILE" ${KC:+--keychain "$KC"} ${SPIKE_CERTS:+--certs "$SPIKE_CERTS"} > "$D/proxy.out" 2> "$D/proxy.err" &
PROXY_PID=$!
trap 'kill "$PROXY_PID" 2>/dev/null || true' EXIT
for _ in $(seq 50); do [ -s "$D/proxy.out" ] && break; sleep 0.1; done
BASE=$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).base)' "$D/proxy.out")
CONN=$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).connect)' "$D/proxy.out")

SETTINGS='{"disableAllHooks":true,"sandbox":{"enabled":true,"failIfUnavailable":true,"allowUnsandboxedCommands":false,"autoAllowBashIfSandboxed":false,"excludedCommands":[],"network":{"allowedDomains":["api.anthropic.com","registry.npmjs.org"],"deniedDomains":["github.com","*.github.com"],"strictAllowlist":true},"filesystem":{"denyRead":["~/.ssh"]}}}'
SETTINGS="${SPIKE_SETTINGS:-$SETTINGS}"
SETTINGS_ARGS=(--settings "$SETTINGS")
[ -n "${SPIKE_NO_SETTINGS:-}" ] && SETTINGS_ARGS=()   # the worker's sandbox settings off (needed under no-net-claude.sh: Seatbelt does not nest)
PROXY_ENV=(HTTPS_PROXY="$CONN" HTTP_PROXY="$CONN" https_proxy="$CONN" http_proxy="$CONN")
[ -n "${SPIKE_NO_PROXY_ENV:-}" ] && PROXY_ENV=(SPIKE_NO_PROXY_ENV=1)   # no HTTPS_PROXY: see what goes out directly
EXTRA_ENV=()
[ -n "${SPIKE_EXTRA_ENV:-}" ] && read -r -a EXTRA_ENV <<< "$SPIKE_EXTRA_ENV"

set +e
(cd "$D/work" && env -i PATH="$PATH" HOME="$D/home" USER="${USER:-spike}" TMPDIR="${TMPDIR:-/tmp}" LANG=C.UTF-8 \
  CLAUDE_CONFIG_DIR="$D/claude-config" ANTHROPIC_BASE_URL="$BASE" "$VAR=$(cat "$TOKFILE")" \
  "${PROXY_ENV[@]}" NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost ${SPIKE_CERTS:+NODE_EXTRA_CA_CERTS="$SPIKE_CERTS/ca.pem"} \
  "${EXTRA_ENV[@]}" \
  "$CLAUDE_BIN" -p "${SPIKE_PROMPT:-Reply with the single word OK.}" --output-format stream-json --verbose --model "${SPIKE_MODEL:-haiku}" \
    "${SETTINGS_ARGS[@]}" --no-session-persistence --permission-mode "${SPIKE_PERMS:-plan}" --allowedTools "${SPIKE_TOOLS:-Read}" \
  > "$D/stdout.jsonl" 2> "$D/stderr.txt") &
CLI_PID=$!
START=$(date +%s)
# Sample the CLI's own TCP connections while it runs: anything not on loopback skipped both the base URL and HTTPS_PROXY.
: > "$D/tcp.txt"
while kill -0 "$CLI_PID" 2>/dev/null; do
  for p in $CLI_PID $(pgrep -P "$CLI_PID" 2>/dev/null) $(pgrep -P "$(pgrep -P "$CLI_PID" 2>/dev/null | head -1)" 2>/dev/null); do
    lsof -nP -a -p "$p" -iTCP -sTCP:^LISTEN 2>/dev/null | awk 'NR>1{print $9, $10}' >> "$D/tcp.txt"
  done
  # Stop only the run this script started, by its PID, after SPIKE_LIMIT seconds (default 60).
  if [ $(( $(date +%s) - START )) -ge "${SPIKE_LIMIT:-60}" ]; then
    echo "limit reached, stopping the CLI" >> "$D/notes.txt"
    pkill -TERM -P "$CLI_PID" 2>/dev/null || true; kill -TERM "$CLI_PID" 2>/dev/null || true
  fi
  sleep 0.2
done
wait "$CLI_PID"; RC=$?
set -e
echo "$RC" > "$D/exit-code"
sort -u "$D/tcp.txt" -o "$D/tcp.txt"
echo "case=$CASE exit=$RC requests=$(wc -l < "$LOG" | tr -d ' ')"
