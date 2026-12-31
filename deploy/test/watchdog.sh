#!/usr/bin/env bash
# Tests for watchdog.sh (ADR 0016, point 9), with stand-ins for systemctl, psql and sleep, and an alert command that records what it got:
#   - heartbeat fresh, stale, missing, handed back; the kernel's unit down; the database unreadable or peer only;
#   - one alert per outage and one on recovery, across runs (the state file), and a failed alert is tried again on the next run;
#   - a miss is looked at again after the grace before it counts; the alert command's output is never shown;
#   - the canary watch (ADR 0017): a screen hit sends one alert naming the door and kinds only, debounced, and a failed alert is tried again;
#   - it only reads: a read-only session, no password on a command line, and no systemctl verb but is-active;
#   - the unit, the timer and the example carry no host detail (the alert command lives only in host config).
# shellcheck disable=SC1091,SC2030,SC2031,SC2154,SC2016,SC2013
set -uo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/helpers.sh"

stubs="$work/stubs"
log="$work/log"
mkdir -p "$stubs" "$log"
export STUB_LOG="$log"
root="$work/host"
export BULIG_DEPLOY_TEST_ROOT="$root"
mkdir -p "$root/etc/bulig" "$root/run/state" "$root/run/rt"
chmod 700 "$root/etc/bulig"
printf 'postgres://bulig:s3cretpw@%%2Fvar%%2Frun%%2Fpostgresql:5436/bulig' >"$root/etc/bulig/pg-url"
export STATE_DIRECTORY="$root/run/state" RUNTIME_DIRECTORY="$root/run/rt"
unset CREDENTIALS_DIRECTORY

cat >"$stubs/systemctl" <<'STUB'
#!/usr/bin/env bash
echo "systemctl $*" >>"$STUB_LOG/systemctl"
if [ "$1" = "is-active" ]; then echo "${STUB_UNIT_STATE:-active}"; [ "${STUB_UNIT_STATE:-active}" = "active" ]; exit; fi
exit 0
STUB
# psql: answers from STUB_LEASE, or from STUB_LEASE_SEQ (one answer per call, separated by ;) so a second look can differ from the first.
# The canary watch's query (FROM events) is answered apart, from STUB_EVENTS (rows separated by ;), and is not counted as a lease read.
cat >"$stubs/psql" <<'STUB'
#!/usr/bin/env bash
case "$*" in
  *"FROM events"*)
    { echo "args $*"; echo "PGOPTIONS=$PGOPTIONS"; } >>"$STUB_LOG/screen-psql"
    if [ -n "${STUB_EVENTS_ERR:-}" ]; then echo "$STUB_EVENTS_ERR" >&2; exit 2; fi
    printf '%s\n' "${STUB_EVENTS:-}" | tr ';' '\n'
    exit 0 ;;
esac
{ echo "args $*"; echo "PGOPTIONS=$PGOPTIONS"; echo "PGPASSFILE=$PGPASSFILE"; [ -r "$PGPASSFILE" ] && echo "passfile-readable"; } >>"$STUB_LOG/psql"
n="$(cat "$STUB_LOG/psql-n" 2>/dev/null || echo 0)"
echo $((n + 1)) >"$STUB_LOG/psql-n"
if [ -n "${STUB_PSQL_ERR:-}" ]; then echo "$STUB_PSQL_ERR" >&2; exit 2; fi
if [ -n "${STUB_LEASE_SEQ:-}" ]; then IFS=';' read -ra a <<<"$STUB_LEASE_SEQ"; v="${a[$n]:-${a[${#a[@]}-1]}}"; else v="${STUB_LEASE-kernel-1|7|t|-22}"; fi
[ -n "$v" ] && echo "$v"
exit 0
STUB
cat >"$stubs/sleep" <<'STUB'
#!/usr/bin/env bash
echo "sleep $*" >>"$STUB_LOG/sleep"
STUB
# timeout: records its arguments and runs the command, or answers 124 (time is up) when the command is STUB_TIMEOUT_FIRE.
cat >"$stubs/timeout" <<'STUB'
#!/usr/bin/env bash
echo "timeout $*" >>"$STUB_LOG/timeout"
if [ "$1" = "-k" ]; then shift 2; fi
shift
if [ -n "${STUB_TIMEOUT_FIRE:-}" ] && [ "$(basename "$1")" = "$STUB_TIMEOUT_FIRE" ]; then exit 124; fi
exec "$@"
STUB
chmod +x "$stubs"/*
export PATH="$stubs:/usr/bin:/bin:/usr/sbin:/sbin"

# The alert command (in host config): records its event, its $1 and its stdin, prints a marker that must never reach the watchdog's output,
# and fails while $STUB_LOG/alert-fail exists.
alert="$work/alert.sh"
cat >"$alert" <<'STUB'
#!/bin/sh
printf '%s|%s|%s\n' "$BULIG_WATCHDOG_EVENT" "$1" "$(cat)" >>"$STUB_LOG/alerts"
echo "ALERT-OUTPUT-MARKER token=abc123"
echo "ALERT-STDERR-MARKER" >&2
[ ! -e "$STUB_LOG/alert-fail" ]
STUB
chmod +x "$alert"
setenv() { printf 'BULIG_WATCHDOG_ALERT=%s "$1"\n%s' "$alert" "${1:-}" >"$root/etc/bulig/watchdog.env"; chmod 600 "$root/etc/bulig/watchdog.env"; }
setenv

wd="$deploy/watchdog.sh"
reset() { rm -f "$STATE_DIRECTORY/screen" "$log/screen-psql" "$STATE_DIRECTORY/state" "$log/alerts" "$log/sleep" "$log/psql" "$log/psql-n" "$log/systemctl" "$log/alert-fail" "$log/timeout"; printf 'cursor 0\n' >"$STATE_DIRECTORY/screen"; } # a saved cursor: not the first run
run() { env "$@" bash "$wd" check >"$work/out" 2>&1; echo $? >"$work/rc"; } # run [VAR=value...]
rc() { cat "$work/rc"; }
alerts() { if [ -f "$log/alerts" ]; then wc -l <"$log/alerts" | tr -d ' '; else echo 0; fi; }
state() { cat "$STATE_DIRECTORY/state" 2>/dev/null || echo none; }
has() { grep -qF -- "$1" "$work/out"; }

echo "a healthy kernel"
reset
run
if [ "$(rc)" = 0 ] && has "ok: bulig.service is active and the lease fresh (generation 7)" && [ "$(alerts)" = 0 ]; then ok "fresh heartbeat and an active unit: exit 0, says so, no alert"; else bad "healthy: rc $(rc), alerts $(alerts): $(cat "$work/out")"; fi
if [ ! -s "$log/sleep" ]; then ok "and it does not wait"; else bad "it slept on a healthy run"; fi
if [ "$(state)" = none ] || [ "$(state)" = up ]; then ok "and the state is not down"; else bad "state after healthy: $(state)"; fi

echo "the heartbeat is stale"
reset
run STUB_LEASE='kernel-1|7|f|120'
if [ "$(rc)" = 1 ] && [ "$(alerts)" = 1 ] && grep -q '^down|' "$log/alerts"; then ok "a stale lease: exit 1 and one down alert"; else bad "stale: rc $(rc), alerts $(alerts): $(cat "$work/out")"; fi
if grep -qF "the executor lease is stale: it ran out 120 s ago (holder kernel-1, generation 7)" "$log/alerts"; then ok "the alert says how long ago it ran out, the holder and the generation"; else bad "stale message: $(cat "$log/alerts")"; fi
if grep -q '^sleep 45$' "$log/sleep" && [ "$(cat "$log/psql-n")" = 2 ]; then ok "it looked again after the 45 s grace before it counted the miss"; else bad "grace: sleep '$(cat "$log/sleep" 2>&1)', reads $(cat "$log/psql-n")"; fi
case "$(state)" in "down "[0-9]*) ok "the state is down, with when" ;; *) bad "state: $(state)" ;; esac
if grep -q '^down|.*|.*DOWN since' "$log/alerts" && [ -n "$(awk -F'|' '$1 == "down" && $2 != "" && $2 == $3' "$log/alerts")" ]; then ok "the alert command got the message as \$1 and on stdin, with BULIG_WATCHDOG_EVENT=down"; else bad "alert args: $(cat "$log/alerts")"; fi
if ! has "ALERT-OUTPUT-MARKER" && ! has "abc123" && ! has "ALERT-STDERR-MARKER"; then ok "the alert command's output is never shown"; else bad "the alert command's output leaked: $(cat "$work/out")"; fi

echo "debounce across runs"
run STUB_LEASE='kernel-1|7|f|420'
if [ "$(rc)" = 1 ] && [ "$(alerts)" = 1 ] && has "still down since"; then ok "a second run in the same outage sends nothing, and says it is already reported"; else bad "debounce: rc $(rc), alerts $(alerts): $(cat "$work/out")"; fi
run STUB_LEASE='kernel-1|7|f|720'
if [ "$(alerts)" = 1 ]; then ok "nor does a third"; else bad "third run alerted: $(alerts)"; fi

echo "recovery"
run STUB_LEASE='kernel-2|8|t|-25'
if [ "$(rc)" = 0 ] && [ "$(alerts)" = 2 ] && tail -n 1 "$log/alerts" | grep -q '^recovered|.*RECOVERED after about [0-9]* min (down since 20[0-9-]*T[0-9:]*Z)\. bulig.service is active and the lease fresh (generation 8)'; then ok "the first healthy run after an outage sends one recovered alert, with how long and since when"; else bad "recovery: rc $(rc), alerts $(alerts): $(tail -n 1 "$log/alerts" 2>&1)"; fi
if [ "$(state)" = up ]; then ok "and the state is up again"; else bad "state after recovery: $(state)"; fi
run
if [ "$(alerts)" = 2 ]; then ok "the next healthy run sends nothing"; else bad "an extra alert after recovery"; fi
run STUB_LEASE='kernel-2|8|f|60'
if [ "$(alerts)" = 3 ] && tail -n 1 "$log/alerts" | grep -q '^down|'; then ok "a new outage after recovery is a new down alert"; else bad "second outage: $(alerts)"; fi

echo "other misses"
reset
run STUB_LEASE=''
if [ "$(rc)" = 1 ] && grep -qF "no executor lease row" "$log/alerts"; then ok "no lease row at all is a miss, and the alert says so"; else bad "missing row: rc $(rc): $(cat "$log/alerts" 2>&1)"; fi
reset
run STUB_LEASE='kernel-1|7|f|1766400000'
if grep -qF "the executor lease was handed back by a clean stop (holder kernel-1, generation 7)" "$log/alerts"; then ok "a lease handed back by a clean stop is a miss that says so"; else bad "handed back: $(cat "$log/alerts" 2>&1)"; fi
reset
run STUB_UNIT_STATE=inactive
if [ "$(rc)" = 1 ] && grep -qF "DOWN since" "$log/alerts" && grep -qF "bulig.service is inactive" "$log/alerts"; then ok "the kernel's unit down is a miss even while the lease still looks fresh"; else bad "unit down: rc $(rc): $(cat "$log/alerts" 2>&1)"; fi
reset
run STUB_UNIT_STATE=failed STUB_LEASE='kernel-1|7|f|300'
if grep -qF "bulig.service is failed; the executor lease is stale: it ran out 300 s ago" "$log/alerts"; then ok "the unit down and a stale lease are both in one alert"; else bad "both: $(cat "$log/alerts" 2>&1)"; fi
reset
run STUB_PSQL_ERR='psql: error: connection to server on socket "/var/run/postgresql/.s.PGSQL.5436" failed: No such file or directory'
if [ "$(rc)" = 1 ] && grep -qF "cannot read the executor lease: psql: error: connection to server" "$log/alerts"; then ok "a database it cannot reach is a miss, with the first line of the error"; else bad "db down: rc $(rc): $(cat "$log/alerts" 2>&1)"; fi
reset
run STUB_PSQL_ERR='psql: error: FATAL:  Peer authentication failed for user "bulig"'
if grep -qF "peer only" "$log/alerts" && grep -qF "RUNBOOK, The watchdog" "$log/alerts"; then ok "a peer-only socket is named, with where the fix is"; else bad "peer: $(cat "$log/alerts" 2>&1)"; fi
reset
printf 'mysql://x' >"$root/etc/bulig/pg-url.bad"
cp "$root/etc/bulig/pg-url" "$work/pg-url.keep"; cp "$root/etc/bulig/pg-url.bad" "$root/etc/bulig/pg-url"
run
if [ "$(rc)" = 1 ] && grep -qF "cannot read the executor lease" "$log/alerts" && [ "$(alerts)" = 1 ]; then ok "a database URL it cannot use is a miss that is reported, not a crash"; else bad "bad url: rc $(rc): $(cat "$work/out")"; fi
cp "$work/pg-url.keep" "$root/etc/bulig/pg-url"; rm -f "$root/etc/bulig/pg-url.bad"

echo "the grace look"
reset
run STUB_LEASE_SEQ='kernel-1|7|f|31;kernel-2|8|t|-28'
if [ "$(rc)" = 0 ] && [ "$(alerts)" = 0 ] && has "miss: the executor lease is stale" && has "ok: bulig.service is active"; then ok "a miss that clears on the second look (a restart) sends nothing and exits 0"; else bad "grace clear: rc $(rc), alerts $(alerts): $(cat "$work/out")"; fi
reset
setenv 'BULIG_WATCHDOG_GRACE_S=0'
run STUB_LEASE='kernel-1|7|f|31'
if [ "$(alerts)" = 1 ] && [ ! -s "$log/sleep" ] && [ "$(cat "$log/psql-n")" = 1 ]; then ok "BULIG_WATCHDOG_GRACE_S=0 counts the first miss, with no second look"; else bad "grace 0: alerts $(alerts), sleep '$(cat "$log/sleep" 2>&1)'"; fi
reset
setenv 'BULIG_WATCHDOG_GRACE_S=90'
run STUB_LEASE='kernel-1|7|f|31'
if grep -q '^sleep 90$' "$log/sleep"; then ok "the grace comes from the settings"; else bad "grace 90: $(cat "$log/sleep" 2>&1)"; fi
reset
setenv 'BULIG_WATCHDOG_GRACE_S=111'
run STUB_LEASE='kernel-1|7|f|31'
if [ "$(rc)" = 3 ] && has "from 0 to 110" && [ ! -s "$log/sleep" ]; then ok "a grace longer than the unit's time limit allows is refused (exit 3), not slept through until systemd kills the run"; else bad "grace 111: rc $(rc): $(cat "$work/out")"; fi
setenv

echo "a failing alert command"
reset
: >"$log/alert-fail"
run STUB_LEASE='kernel-1|7|f|120'
if [ "$(rc)" = 3 ] && has "ALERT FAILED: the alert command exited 1" && has "not reported"; then ok "a failed alert: exit 3, and it says the alert was not sent"; else bad "alert fail: rc $(rc): $(cat "$work/out")"; fi
if [ "$(state)" = none ]; then ok "the state does not move to down, so nobody is assumed told"; else bad "state after a failed alert: $(state)"; fi
if ! has "ALERT-OUTPUT-MARKER" && ! has "abc123"; then ok "and the failed command's output is not shown either"; else bad "a failed alert's output leaked"; fi
rm -f "$log/alert-fail"
run STUB_LEASE='kernel-1|7|f|420'
if [ "$(rc)" = 1 ] && [ "$(alerts)" = 2 ] && case "$(state)" in "down "*) true ;; *) false ;; esac; then ok "the next run tries the down alert again, and then counts the outage as reported"; else bad "retry: rc $(rc), alerts $(alerts), state $(state)"; fi
: >"$log/alert-fail"
run
if [ "$(rc)" = 3 ] && case "$(state)" in "down "*) true ;; *) false ;; esac; then ok "a recovered alert that fails leaves the state down"; else bad "recovery fail: rc $(rc), state $(state)"; fi
rm -f "$log/alert-fail"
run
if [ "$(rc)" = 0 ] && tail -n 1 "$log/alerts" | grep -q '^recovered|' && [ "$(state)" = up ]; then ok "so the next run sends the recovered alert"; else bad "recovery retry: rc $(rc), state $(state)"; fi
reset
printf 'BULIG_WATCHDOG_ALERT=sleep 0; exit 7\n' >"$root/etc/bulig/watchdog.env"
run STUB_LEASE='kernel-1|7|f|120'
if [ "$(rc)" = 3 ] && has "the alert command exited 7"; then ok "the alert command's exit status is reported"; else bad "exit 7: $(cat "$work/out")"; fi
setenv

echo "the canary watch"
hits='C|40|;T|41|;H|worker|canary;H|worker|canary-marker;H|github|canary'
screen() { cat "$STATE_DIRECTORY/screen" 2>/dev/null || echo none; }
reset
rm -f "$STATE_DIRECTORY/screen"
run STUB_EVENTS="$hits"
if [ "$(rc)" = 0 ] && [ "$(alerts)" = 0 ] && [ "$(screen)" = "cursor 41" ] && ! grep -q 'payload' "$log/screen-psql"; then ok "the first run with old hits sends nothing and starts from the newest event"; else bad "first run: rc $(rc), alerts $(alerts), screen $(screen): $(cat "$work/out")"; fi
run STUB_EVENTS='C|50|;T|50|;H|worker|canary'
if [ "$(rc)" = 1 ] && [ "$(alerts)" = 1 ] && grep -q "WHERE seq > 41 AND at <" "$log/screen-psql"; then ok "and a later new hit alerts"; else bad "after first run: rc $(rc), alerts $(alerts): $(cat "$work/out")"; fi
reset
rm -f "$STATE_DIRECTORY/screen"
mkdir "$STATE_DIRECTORY/screen.new"
run STUB_EVENTS="$hits"
if [ "$(rc)" = 3 ] && has "the cursor cannot be saved" && [ "$(screen)" = none ]; then ok "a first run that cannot save its cursor fails loudly"; else bad "unsaved first cursor: rc $(rc), screen $(screen): $(cat "$work/out")"; fi
rmdir "$STATE_DIRECTORY/screen.new"
reset
mkdir "$STATE_DIRECTORY/screen.new"
run STUB_EVENTS='C|12|;T|12|'
if [ "$(rc)" = 3 ] && has "the cursor cannot be saved"; then ok "a later run that cannot save its cursor fails loudly"; else bad "unsaved cursor: rc $(rc): $(cat "$work/out")"; fi
rmdir "$STATE_DIRECTORY/screen.new"
reset
run STUB_EVENTS='C|12|;T|12|'
if [ "$(rc)" = 0 ] && [ "$(alerts)" = 0 ] && [ "$(screen)" = "cursor 12" ]; then ok "no hit: no alert, exit 0, and the cursor moves to what was looked at"; else bad "no hit: rc $(rc), screen $(screen): $(cat "$work/out")"; fi
run STUB_EVENTS='C|0|;T|12|'
if grep -q "WHERE seq > 12 AND at <" "$log/screen-psql"; then ok "the next run reads on from the cursor"; else bad "cursor not used: $(tail -n 8 "$log/screen-psql")"; fi
reset
run STUB_EVENTS="$hits"
if [ "$(rc)" = 1 ] && [ "$(alerts)" = 1 ] && grep -q '^canary|bulig watchdog: CANARY HIT\.' "$log/alerts"; then ok "a hit: one alert with BULIG_WATCHDOG_EVENT=canary, exit 1"; else bad "hit: rc $(rc), alerts $(alerts): $(cat "$work/out")"; fi
if grep -qF "planted canary at: github (canary); worker (canary,canary-marker)." "$log/alerts" && grep -qF "RUNBOOK, Canaries" "$log/alerts"; then ok "it names each door and its kinds, and where to look"; else bad "message: $(cat "$log/alerts")"; fi
if has "CANARY HIT: github (canary)" && ! has "ALERT-OUTPUT-MARKER"; then ok "the journal says the same, and not the alert command's output"; else bad "output: $(cat "$work/out")"; fi
if grep -q '^cursor 40$' "$STATE_DIRECTORY/screen" && [ "$(grep -cE '^door (worker canary|worker canary-marker|github canary) [0-9]+$' "$STATE_DIRECTORY/screen")" = 3 ]; then ok "the cursor and the reported doors and kinds are kept"; else bad "screen state: $(screen)"; fi
run STUB_EVENTS='C|50|;T|50|;H|worker|canary'
if [ "$(rc)" = 0 ] && [ "$(alerts)" = 1 ]; then ok "the same door and kind again inside the repeat window pages nobody"; else bad "debounce: rc $(rc), alerts $(alerts)"; fi
if has "canary hit not paged again" && has "): worker (canary)"; then ok "and the journal says which door and kind was held back"; else bad "a silent hit: $(cat "$work/out")"; fi
run STUB_EVENTS='C|60|;T|60|;H|channel-cli|canary-marker'
if [ "$(alerts)" = 2 ] && tail -n 1 "$log/alerts" | grep -qF "planted canary at: channel-cli (canary-marker)."; then ok "a door not yet reported is paged"; else bad "new door: $(cat "$log/alerts")"; fi
printf 'cursor 60\ndoor worker canary 1000\n' >"$STATE_DIRECTORY/screen"
run STUB_EVENTS='C|70|;T|70|;H|worker|canary'
if [ "$(alerts)" = 3 ]; then ok "after the repeat window (6 h) the same door is paged again"; else bad "repeat: $(alerts), $(screen)"; fi
# The marker is public text: anyone can make a door report it. That page must not hide a real canary behind it.
reset
run STUB_EVENTS='C|10|;T|10|;H|worker|canary-marker'
run STUB_EVENTS='C|20|;T|20|;H|worker|canary;H|worker|canary-marker'
if [ "$(rc)" = 1 ] && [ "$(alerts)" = 2 ] && tail -n 1 "$log/alerts" | grep -qF "planted canary at: worker (canary). Treat"; then ok "a real canary still pages after a page for the marker alone"; else bad "marker then canary: rc $(rc), alerts $(alerts): $(cat "$work/out")"; fi
if has "canary hit not paged again" && has "): worker (canary-marker)"; then ok "and the kind that was held back is in the journal"; else bad "held back kind: $(cat "$work/out")"; fi
run STUB_EVENTS='C|30|;T|30|;H|worker|canary;H|github|canary;H|channel-cli|canary-marker'
if [ "$(rc)" = 1 ] && [ "$(alerts)" = 3 ] && tail -n 1 "$log/alerts" | grep -qF "planted canary at: channel-cli (canary-marker); github (canary). Treat" && has "): worker (canary)"; then ok "with several doors in one run, the new ones are in its one alert and the held back one is in the journal"; else bad "several doors: rc $(rc), alerts $(alerts): $(cat "$work/out")"; fi
run STUB_EVENTS='C|40|;T|40|;H|github|canary;H|worker|canary'
if [ "$(rc)" = 0 ] && [ "$(alerts)" = 3 ] && has "): github (canary); worker (canary)"; then ok "a run with only held back hits pages nobody and names every one"; else bad "all held back: rc $(rc), alerts $(alerts): $(cat "$work/out")"; fi
reset
run STUB_EVENTS='C|5|;T|5|;H|worker|canary; rm -rf x;H|$(id)|canary;H|worker|known-value'
if [ "$(alerts)" = 1 ] && grep -qF "planted canary at: worker (canary). Treat" "$log/alerts"; then ok "only a plugin's name and the two canary kinds can reach the message"; else bad "unexpected text: $(cat "$log/alerts" 2>&1)"; fi
reset
: >"$log/alert-fail"
run STUB_EVENTS="$hits"
if [ "$(rc)" = 3 ] && has "ALERT FAILED" && [ "$(screen)" = "cursor 0" ]; then ok "a failed canary alert: exit 3, and neither the cursor nor the doors move"; else bad "failed alert: rc $(rc), screen $(screen)"; fi
rm -f "$log/alert-fail"
run STUB_EVENTS="$hits"
if [ "$(rc)" = 1 ] && [ "$(alerts)" = 2 ] && grep -q '^cursor 40$' "$STATE_DIRECTORY/screen" && tail -n 1 "$log/alerts" | grep -qF "at: github (canary); worker (canary,canary-marker)."; then ok "so the next run sends it, with every door"; else bad "retry: rc $(rc), alerts $(alerts)"; fi
reset
run STUB_EVENTS="$hits" STUB_LEASE='kernel-1|7|f|120'
if [ "$(alerts)" = 1 ] && grep -q '^down|' "$log/alerts" && [ ! -s "$log/screen-psql" ]; then ok "a run that sends the down alert leaves the canary watch to the next one"; else bad "one alert a run: $(cat "$log/alerts")"; fi
run STUB_EVENTS="$hits" STUB_LEASE='kernel-1|7|f|420'
if [ "$(rc)" = 1 ] && [ "$(alerts)" = 2 ] && tail -n 1 "$log/alerts" | grep -q '^canary|'; then ok "which pages it while the kernel is still down"; else bad "deferred: rc $(rc), alerts $(alerts): $(cat "$work/out")"; fi
reset
printf 'down 1000 2026-01-01T00:00:00Z\n' >"$STATE_DIRECTORY/state"
run STUB_EVENTS="$hits"
if [ "$(alerts)" = 1 ] && grep -q '^recovered|' "$log/alerts" && [ ! -s "$log/screen-psql" ]; then ok "so does a run that sends the recovered alert (one alert a run, for the time limit)"; else bad "recovered and canary in one run: $(cat "$log/alerts")"; fi
reset
run STUB_EVENTS_ERR='psql: error: relation "events" does not exist'
if [ "$(rc)" = 3 ] && has "CANARY WATCH FAILED" && [ "$(alerts)" = 0 ]; then ok "events that cannot be read: exit 3 and it says screen hits are not watched"; else bad "query failure: rc $(rc): $(cat "$work/out")"; fi
reset
run STUB_PSQL_ERR='psql: error: could not connect'
if [ ! -s "$log/screen-psql" ]; then ok "with the database down (already a miss) the events are not asked for"; else bad "events read while the database is down"; fi
reset
printf 'cursor 900\n' >"$STATE_DIRECTORY/screen"
run STUB_EVENTS='C|0|;T|3|'
if [ "$(screen)" = "cursor 0" ]; then ok "a log that ends before the cursor (restored or replaced) starts over"; else bad "cursor reset: $(screen)"; fi
reset
run STUB_EVENTS="$hits"
if grep -q '^PGOPTIONS=-c default_transaction_read_only=on' "$log/screen-psql" && grep -q '^timeout -k 2 10 [^ ]*psql -X ' "$log/timeout" && ! grep -qiwE 'insert|update|delete|truncate|alter|drop|create' <(grep -v '^PG' "$log/screen-psql"); then ok "the events are read in a read-only session under timeout -k 2 10"; else bad "screen query: $(cat "$log/screen-psql") $(cat "$log/timeout")"; fi

echo "every wait has a hard limit, and the worst case fits the unit's TimeoutStartSec"
reset
run STUB_LEASE='kernel-1|7|f|120'
if grep -q '^timeout -k 2 10 systemctl is-active bulig.service$' "$log/timeout"; then ok "systemctl is-active runs under timeout -k 2 10"; else bad "systemctl timeout: $(cat "$log/timeout" 2>&1)"; fi
if grep -qE '^timeout -k 2 20 [^ ]*psql -X ' "$log/timeout"; then ok "psql runs under timeout -k 2 20 (on top of its own connect and statement timeouts)"; else bad "psql timeout: $(cat "$log/timeout" 2>&1)"; fi
if grep -q '^timeout -k 5 60 /bin/sh -c ' "$log/timeout"; then ok "the alert command runs under timeout -k 5 60 (SIGKILL 5 s after SIGTERM, so one that ignores SIGTERM still stops)"; else bad "alert timeout: $(cat "$log/timeout" 2>&1)"; fi
reset
run STUB_TIMEOUT_FIRE=psql
if [ "$(rc)" = 1 ] && grep -qF "cannot read the executor lease: the database gave no answer within 20 s" "$log/alerts"; then ok "a database that does not answer in time is a miss that says so"; else bad "psql timeout: rc $(rc): $(cat "$log/alerts" 2>&1) $(cat "$work/out")"; fi
reset
run STUB_TIMEOUT_FIRE=systemctl STUB_LEASE='kernel-1|7|t|-20'
if [ "$(rc)" = 1 ] && grep -qF "bulig.service is unknown" "$log/alerts"; then ok "a systemctl that does not answer in time is a miss (unit state unknown)"; else bad "systemctl timeout: rc $(rc): $(cat "$log/alerts" 2>&1)"; fi
reset
run STUB_TIMEOUT_FIRE=sh STUB_LEASE='kernel-1|7|f|120'
if [ "$(rc)" = 3 ] && has "ALERT FAILED: the alert command exited 124" && [ "$(state)" = none ]; then ok "an alert command stopped by its time limit is a failed alert (exit 3, state not moved on)"; else bad "alert timeout: rc $(rc), state $(state): $(cat "$work/out")"; fi
# no timeout(1) at all: refused before anything waits (a PATH with the stubs and dirname, and no timeout)
nt="$work/no-timeout"
mkdir -p "$nt"
for t in systemctl psql sleep; do ln -sf "$stubs/$t" "$nt/$t"; done
for t in dirname cat; do ln -sf "$(command -v "$t")" "$nt/$t"; done
reset
env PATH="$nt" "$BASH" "$wd" check >"$work/out" 2>&1; r=$?
if [ "$r" = 3 ] && has "no timeout command on PATH" && [ ! -s "$log/psql" ] && [ ! -s "$log/sleep" ]; then ok "with no timeout command it refuses (exit 3) before it reads or waits"; else bad "no timeout: $r $(cat "$work/out")"; fi
# The budget, recomputed from the script's own numbers and the unit's TimeoutStartSec. Each look: systemctl and psql, each at most its limit
# plus the SIGKILL delay. Two looks, the longest grace, one alert (a run sends at most one) and the canary watch's one query.
num() { sed -nE "s/^$1=([0-9]+)$/\1/p" "$wd"; }
SQS="$(num SCREEN_SQL_S)"
SYS="$(num SYSTEMCTL_S)" PSQ="$(num PSQL_S)" ALR="$(num ALERT_S)" KIL="$(num KILL_S)" AKL="$(num ALERT_KILL_S)" GMX="$(num GRACE_MAX_S)"
unit_t="$(sed -nE 's/^TimeoutStartSec=(.*)$/\1/p' "$deploy/systemd/bulig-watchdog@.service")"
case "$unit_t" in
  *[!0-9smin\ ]* | "") tsec="" ;;
  *min*) m="${unit_t%%min*}"; rest="${unit_t#*min}"; rest="${rest// /}"; rest="${rest%s}"; tsec=$((m * 60 + ${rest:-0})) ;;
  *) tsec="${unit_t%s}" ;;
esac
if [ -n "$SYS" ] && [ -n "$PSQ" ] && [ -n "$ALR" ] && [ -n "$KIL" ] && [ -n "$AKL" ] && [ -n "$GMX" ] && [ -n "$SQS" ] && [[ "$tsec" =~ ^[0-9]+$ ]]; then
  worst=$((2 * (SYS + KIL + PSQ + KIL) + GMX + ALR + AKL + SQS + KIL))
  if [ $((worst + 20)) -le "$tsec" ]; then ok "worst case $worst s plus 20 s of margin fits TimeoutStartSec=$unit_t ($tsec s)"; else bad "worst case $worst s does not fit TimeoutStartSec=$unit_t with 20 s to spare"; fi
  if grep -qF "OnCalendar=*:0/5" "$deploy/systemd/bulig-watchdog.timer" && [ "$tsec" -lt 300 ]; then ok "and a run ends before the timer's next tick (300 s)"; else bad "TimeoutStartSec $tsec s reaches the timer's next tick"; fi
  if grep -qF "= $worst s" "$wd" && grep -qF "Worst case $worst s" "$deploy/systemd/bulig-watchdog@.service"; then ok "the script and the unit both state the same worst case ($worst s)"; else bad "the stated worst case in the script or the unit is not $worst s"; fi
else
  bad "could not read the time limits: SYSTEMCTL_S=$SYS PSQL_S=$PSQ ALERT_S=$ALR KILL_S=$KIL ALERT_KILL_S=$AKL GRACE_MAX_S=$GMX TimeoutStartSec=$unit_t"
fi
if grep -qE "BULIG_WATCHDOG_GRACE_S\) .* -le $GMX \] \|\| die" "$deploy/lib/common.sh"; then ok "set-secret.sh refuses a grace above the same $GMX s"; else bad "set-secret.sh's grace limit is not $GMX"; fi
# every call that can wait on something else is wrapped (comments left out), and the only sleep is the grace
if [ -n "$(grep -E 'systemctl is-active|"\$\(pg_bin psql\)"|/bin/sh -c "\$BULIG_WATCHDOG_ALERT"' <<<"$(grep -v '^[[:space:]]*#' "$wd")" | grep -v 'timeout -k')" ]; then bad "a blocking call runs without timeout -k"; else ok "systemctl, psql and the alert command each run only under timeout -k"; fi
if [ "$(grep -v '^[[:space:]]*#' "$wd" | grep -cE '(^|[^A-Za-z_])sleep ')" = 1 ]; then ok "the grace is the script's only sleep"; else bad "more than one sleep in the script"; fi

echo "it only reads"
reset
run
if grep -q '^PGOPTIONS=-c default_transaction_read_only=on' "$log/psql"; then ok "the lease is read in a read-only session (default_transaction_read_only=on)"; else bad "PGOPTIONS: $(grep PGOPTIONS "$log/psql")"; fi
if grep -q '^args .* -U bulig -d bulig ' "$log/psql" && grep -q -- '-p 5436' "$log/psql" && grep -q -- "-h /var/run/postgresql" "$log/psql"; then ok "as the bulig role, over the socket, on the port in pg-url"; else bad "psql args: $(grep args "$log/psql")"; fi
if ! grep -q 's3cretpw' <(grep '^args' "$log/psql") && grep -q '^passfile-readable' "$log/psql"; then ok "the password goes in through a PGPASSFILE, never on the command line"; else bad "password on the command line or no passfile"; fi
if grep -q "^PGPASSFILE=$RUNTIME_DIRECTORY/" "$log/psql" && [ -z "$(ls -A "$RUNTIME_DIRECTORY")" ]; then ok "the passfile is in the unit's RuntimeDirectory and gone after the run"; else bad "passfile place or leftovers: $(grep PGPASSFILE "$log/psql"; ls -A "$RUNTIME_DIRECTORY")"; fi
if grep -q "SELECT .* FROM executor_lease WHERE id" "$log/psql" && ! grep -qiE 'insert|update|delete|truncate|alter|drop|create' <(grep '^args' "$log/psql"); then ok "the query is one SELECT on executor_lease"; else bad "query: $(grep args "$log/psql")"; fi
reset
run STUB_UNIT_STATE=inactive STUB_LEASE='kernel-1|7|f|500'
if ! grep -qv '^systemctl is-active bulig.service$' "$log/systemctl"; then ok "even with the kernel down, the only systemctl call is is-active (no start, stop, restart or kill)"; else bad "systemctl calls: $(cat "$log/systemctl")"; fi
wd_code="$(grep -v '^[[:space:]]*#' "$wd")"
if ! grep -qE '\b(systemctl|service) +(start|stop|restart|reload|kill|try-restart|reset-failed)\b|\bkill +-|\bpkill\b|\bkillall\b' <<<"$wd_code"; then ok "the script's code names no verb that could start, stop or signal anything"; else bad "the script can act on a process: $(grep -E 'systemctl +(start|stop|restart|kill)|kill +-|pkill|killall' <<<"$wd_code")"; fi
reset
setenv 'BULIG_WATCHDOG_UNIT=bulig-other.service'
run
if grep -q '^systemctl is-active bulig-other.service$' "$log/systemctl" && has "ok: bulig-other.service is active"; then ok "the unit to watch comes from the settings"; else bad "unit from settings: $(cat "$log/systemctl")"; fi
setenv

echo "the settings"
reset
setenv 'BULIG_WATCHDOG_LABEL=box-a'
run STUB_LEASE='kernel-1|7|f|120'
if grep -q '^down|box-a watchdog: DOWN since' "$log/alerts"; then ok "the label from the settings starts every message"; else bad "label: $(cat "$log/alerts" 2>&1)"; fi
reset
setenv 'PATH=/tmp/evil'
run
if [ "$(rc)" = 3 ] && has "unknown setting 'PATH'"; then ok "an unknown name in the settings is refused (exit 3)"; else bad "unknown key: rc $(rc): $(cat "$work/out")"; fi
reset
printf 'BULIG_WATCHDOG_ALERT=%s\nBULIG_WATCHDOG_LABEL=$(touch %s)\n' "$alert" "$work/pwned" >"$root/etc/bulig/watchdog.env"
run
if [ ! -e "$work/pwned" ] && [ "$(rc)" = 3 ] && has "BULIG_WATCHDOG_LABEL may hold"; then ok "a value is never run as shell (the file is read, not sourced), and a bad label is refused"; else bad "settings sourced or accepted: rc $(rc): $(cat "$work/out")"; fi
reset
printf 'BULIG_WATCHDOG_GRACE_S=10\n' >"$root/etc/bulig/watchdog.env"
run
if [ "$(rc)" = 3 ] && has "BULIG_WATCHDOG_ALERT is not set"; then ok "no alert command is refused, loudly (exit 3)"; else bad "no alert: rc $(rc): $(cat "$work/out")"; fi
rm -f "$root/etc/bulig/watchdog.env"
run
if [ "$(rc)" = 3 ] && has "no settings at"; then ok "no settings file is refused (exit 3)"; else bad "no file: rc $(rc): $(cat "$work/out")"; fi
setenv
mkdir -p "$work/creds"
printf 'BULIG_WATCHDOG_ALERT=%s "$1"\nBULIG_WATCHDOG_LABEL=from-cred\n' "$alert" >"$work/creds/watchdog-env"
cp "$root/etc/bulig/pg-url" "$work/creds/pg-url"
rm -f "$root/etc/bulig/watchdog.env"
reset
run CREDENTIALS_DIRECTORY="$work/creds" STUB_LEASE='kernel-1|7|f|120'
if grep -q '^down|from-cred watchdog: DOWN' "$log/alerts"; then ok "in the unit, the settings come from the credential watchdog-env"; else bad "credential: $(cat "$work/out")"; fi
setenv
reset
env -u STATE_DIRECTORY bash "$wd" check >"$work/out" 2>&1; r=$?
if [ "$r" = 3 ] && has "no StateDirectory"; then ok "with no StateDirectory it refuses (it has nowhere to keep the debounce state)"; else bad "no state dir: $r $(cat "$work/out")"; fi
expect_fail_msg "an unknown mode is refused" "usage: watchdog.sh check | test" bash "$wd" restart
expect_fail_msg "no mode is refused" "usage: watchdog.sh check | test" bash "$wd"

echo "the test mode"
reset
expect_ok "test sends one alert and exits 0" bash "$wd" test
if [ "$(alerts)" = 1 ] && grep -q '^test|bulig watchdog: TEST' "$log/alerts" && [ ! -s "$log/psql" ] && [ "$(state)" = none ]; then ok "a TEST alert with BULIG_WATCHDOG_EVENT=test, no check and no state change"; else bad "test mode: $(cat "$log/alerts" 2>&1), state $(state)"; fi
: >"$log/alert-fail"
expect_fail_msg "test with a failing alert command fails, and says so" "ALERT FAILED" bash "$wd" test
rm -f "$log/alert-fail"

echo "no host detail in the kit's watchdog files"
sd="$deploy/systemd"
for f in "$sd/bulig-watchdog@.service" "$sd/bulig-watchdog.timer" "$deploy/watchdog.env.example" "$wd"; do
  n="$(basename "$f")"
  # (comments and the repository's own Documentation= line left out)
  body="$(grep -v '^[[:space:]]*#' "$f" | grep -vx 'Documentation=https://github.com/jasherjoshuachan/bulig')"
  if ! grep -qiE '(https?|ssh|tcp|udp)://' <<<"$body"; then ok "$n: no URL outside comments"; else bad "$n has a URL: $(grep -iE '(https?|ssh|tcp|udp)://' <<<"$body" | head -1)"; fi
  if ! grep -qE '(^|[^0-9])-?[0-9]{7,}([^0-9]|$)' <<<"$body"; then ok "$n: no long number (a chat id or a token)"; else bad "$n has a long number"; fi
  if ! grep -qE '[A-Za-z0-9_-]{32,}' <<<"$body"; then ok "$n: no token-shaped string"; else bad "$n has a token-shaped string"; fi
done
if ! grep -qE '^[[:space:]]*BULIG_WATCHDOG_ALERT=' "$deploy/watchdog.env.example"; then ok "the example sets no alert command (names only, in comments)"; else bad "the example sets BULIG_WATCHDOG_ALERT"; fi
if grep -qE '^#   BULIG_WATCHDOG_ALERT=<' "$deploy/watchdog.env.example" && grep -qE '^#   BULIG_WATCHDOG_LABEL=<' "$deploy/watchdog.env.example"; then ok "the example's alert command and label are placeholders"; else bad "the example's values are not placeholders"; fi
if ! grep -qE '^(Environment|EnvironmentFile|PassEnvironment|SetCredential|ExecStart)=.*(ALERT|curl|wget|https?:|@[0-9])' "$sd/bulig-watchdog@.service"; then ok "the unit carries no alert command, URL or address in a setting"; else bad "the unit bakes in an alert detail"; fi
for k in $(sed -n 's/^BULIG_WATCHDOG_KEYS="\(.*\)"$/\1/p' "$deploy/lib/common.sh"); do
  if grep -q "^#   $k=" "$deploy/watchdog.env.example"; then ok "the example names $k"; else bad "the example does not name $k"; fi
done

finish
