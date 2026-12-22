#!/usr/bin/env bash
# The watchdog (ADR 0016, point 9). Every 5 minutes, from outside the kernel: is the kernel's unit active, and is its executor lease
# (ADR 0010) fresh? On a miss it runs the alert command from host config, because the kernel's own channels may be what is down.
# It REPORTS ONLY: it never starts, stops, restarts or signals anything.
#
# Runs from bulig-watchdog@check.service (bulig-watchdog.timer) as a throwaway user (DynamicUser=yes). Its two credentials:
#   pg-url        the kernel's own database URL. The lease is read with one SELECT in a read-only session (default_transaction_read_only),
#                 as the bulig role over the unix socket; the password goes in through a PGPASSFILE in the unit's private RuntimeDirectory.
#   watchdog-env  /etc/bulig/watchdog.env (root, 0600): BULIG_WATCHDOG_ALERT and the optional settings below. Read line by line, never
#                 sourced; only the names in BULIG_WATCHDOG_KEYS are accepted.
# Fresh means the lease row is live (expires_at is after the database's clock_timestamp()). The kernel renews it every 10 s for 30 s, so a
# live row proves a renewal in the last 30 s.
# Debounce: the state ("up" or "down <epoch> <utc>") is kept in the unit's StateDirectory. One alert when an outage starts, one when it ends,
# nothing in between. A miss is checked again after BULIG_WATCHDOG_GRACE_S (default 45: the 30 s lease plus a restart) before it counts, so
# a kernel that restarts on its own is not an outage. If the alert command fails, the state is not moved on, so the next run tries again.
# The alert command's own output is never printed: it may hold a token or an address.
# Time: every step that waits on something else has a hard limit (timeout, then SIGKILL KILL_S later), so one run is at most
#   2 x (SYSTEMCTL_S + KILL_S + PSQL_S + KILL_S) + the grace (at most GRACE_MAX_S) + ALERT_S + KILL_S = 2 x 34 + 110 + 65 = 243 s,
# which fits the unit's TimeoutStartSec (270 s) with room to spare and ends before the timer's next tick (300 s). deploy/test/watchdog.sh
# recomputes this from the numbers below and the unit, and fails if it no longer fits.
#
# usage: watchdog.sh check | test
#   check  the check above (what the timer runs). Exit 0 healthy, 1 a miss (reported now or already known), 3 the alert command failed or
#          the config is unusable.
#   test   sends one TEST alert through the command and changes nothing (systemctl start bulig-watchdog@test.service).
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/common.sh
. "$here/lib/common.sh"

mode="${1:-}"
case "$#:$mode" in 1:check | 1:test) ;; *) die "usage: watchdog.sh check | test" ;; esac

say() { echo "bulig-watchdog: $*"; }
unusable() { say "CONFIG $*" >&2; exit 3; }

# The time limits (seconds). See "Time" above before changing one: the test holds the sum to the unit's TimeoutStartSec.
SYSTEMCTL_S=10
PSQL_S=20
ALERT_S=60
KILL_S=2
ALERT_KILL_S=5
GRACE_MAX_S=110

# --- the settings (host config, never in the repository) ---
BULIG_WATCHDOG_ALERT=""
BULIG_WATCHDOG_UNIT="bulig.service"
BULIG_WATCHDOG_GRACE_S="45"
BULIG_WATCHDOG_LABEL="bulig"
envf="$BULIG_WATCHDOG_ENV_FILE"
if [ -n "${CREDENTIALS_DIRECTORY:-}" ] && [ -r "$CREDENTIALS_DIRECTORY/watchdog-env" ]; then envf="$CREDENTIALS_DIRECTORY/watchdog-env"; fi
[ -r "$envf" ] || unusable "no settings at $envf (names in deploy/watchdog.env.example; set them with set-secret.sh --watchdog-key)"
while IFS= read -r line || [ -n "$line" ]; do
  case "$line" in '' | '#'*) continue ;; esac
  key="${line%%=*}"
  [ "$key" != "$line" ] || unusable "a line in the settings is not NAME=value"
  case " $BULIG_WATCHDOG_KEYS " in *" $key "*) ;; *) unusable "unknown setting '$key' (known: $BULIG_WATCHDOG_KEYS)" ;; esac
  printf -v "$key" '%s' "${line#*=}"
done <"$envf"
[ -n "$BULIG_WATCHDOG_ALERT" ] || unusable "BULIG_WATCHDOG_ALERT is not set, so a miss could not be reported"
[[ "$BULIG_WATCHDOG_UNIT" =~ ^[A-Za-z0-9@._-]+\.service$ ]] || unusable "BULIG_WATCHDOG_UNIT is not a service name"
[[ "$BULIG_WATCHDOG_GRACE_S" =~ ^[0-9]{1,3}$ ]] && [ "$BULIG_WATCHDOG_GRACE_S" -le "$GRACE_MAX_S" ] || unusable "BULIG_WATCHDOG_GRACE_S is not a number of seconds from 0 to $GRACE_MAX_S (more would not fit the unit's time limit)"
[[ "$BULIG_WATCHDOG_LABEL" =~ ^[A-Za-z0-9._-]{1,32}$ ]] || unusable "BULIG_WATCHDOG_LABEL may hold letters, digits, dot, underscore and dash (1 to 32)"
# Without timeout(1) nothing bounds a hung alert command or database, and systemd would kill the run before it could say why.
command -v timeout >/dev/null 2>&1 || unusable "no timeout command on PATH (coreutils), so the run's time limit cannot be kept"

# alert <event> <message>: run the alert command with the message as $1 and on stdin, and BULIG_WATCHDOG_EVENT set (down, recovered or test).
# Its output is dropped (it may echo a token or an address); only its exit status is reported. At most ALERT_S, then SIGKILL ALERT_KILL_S later
# (a command that ignores SIGTERM is still stopped; timeout exits 124 or 137 and that is reported as a failed alert).
alert() {
  local rc=0
  BULIG_WATCHDOG_EVENT="$1" BULIG_WATCHDOG_MESSAGE="$2" timeout -k "$ALERT_KILL_S" "$ALERT_S" /bin/sh -c "$BULIG_WATCHDOG_ALERT" bulig-watchdog "$2" <<<"$2" >/dev/null 2>&1 || rc=$?
  if [ "$rc" -eq 0 ]; then say "sent the $1 alert"; else say "ALERT FAILED: the alert command exited $rc (its output is not shown). The $1 alert was not sent." >&2; fi
  return "$rc"
}

if [ "$mode" = "test" ]; then
  if alert test "$BULIG_WATCHDOG_LABEL watchdog: TEST. This is a test of the alert command; nothing is wrong."; then exit 0; else exit 3; fi
fi

state_dir="${STATE_DIRECTORY:-}"
run_dir="${RUNTIME_DIRECTORY:-}"
[ -n "$state_dir" ] && [ -d "$state_dir" ] || unusable "no StateDirectory (run it through bulig-watchdog@check.service)"
[ -n "$run_dir" ] && [ -d "$run_dir" ] || unusable "no RuntimeDirectory (run it through bulig-watchdog@check.service)"
state_file="$state_dir/state"
umask 077
work="$(mktemp -d "$run_dir/work.XXXXXX")"
trap 'rm -rf "$work"' EXIT

# --- the two checks. probe sets $problem to "" when healthy, or to what is wrong, and $detail to what was seen ---
lease_sql="SELECT holder, generation, expires_at > clock_timestamp(), floor(extract(epoch FROM clock_timestamp() - expires_at))::bigint FROM executor_lease WHERE id"
read_lease() { # the lease row as holder|generation|live|seconds past expiry, or an error line. Never writes: the session is read-only.
  local url_file port pf out rc=0
  url_file="$(cred_path pg-url)"
  if ! pf="$(pg_passfile "$url_file" "$work" 2>&1)"; then echo "ERROR ${pf##*: }"; return 0; fi
  port="$(pg_url_port "$url_file")"
  out="$(PGPASSFILE="$pf" PGCONNECT_TIMEOUT=10 PGOPTIONS='-c default_transaction_read_only=on -c statement_timeout=5000' \
    timeout -k "$KILL_S" "$PSQL_S" "$(pg_bin psql)" -X -q -w -h "$BULIG_PG_HOST" -p "${port:-$BULIG_PG_PORT}" -U bulig -d bulig -tA -F '|' -c "$lease_sql" 2>&1)" || rc=$?
  case "$rc" in
    0) ;;
    124 | 137) out="ERROR the database gave no answer within $PSQL_S s" ;;
    *) out="ERROR $out" ;;
  esac
  rm -f "$pf"
  head -n 1 <<<"$out" # (a here-string, not printf | head: under pipefail head can close the pipe early and fail the run)
}
probe() {
  local st row h g live past e
  problem="" detail=""
  st="$(timeout -k "$KILL_S" "$SYSTEMCTL_S" systemctl is-active "$BULIG_WATCHDOG_UNIT" 2>/dev/null || true)"
  [ "$st" = "active" ] || problem="$BULIG_WATCHDOG_UNIT is ${st:-unknown}"
  row="$(read_lease)"
  case "$row" in
    ERROR*"Peer authentication failed"*) e="the database refused the bulig role's password on its socket (peer only), so the lease cannot be read (RUNBOOK, The watchdog)" ;;
    ERROR*) e="cannot read the executor lease: $(cut -c1-160 <<<"${row#ERROR }")" ;;
    "") e="no executor lease row: the kernel has not taken the lease on this record" ;;
    *)
      IFS='|' read -r h g live past <<<"$row"
      if [ "$live" = "t" ]; then
        detail="lease fresh (generation $g)"
        e=""
      # A lease handed back on a clean stop ran out in 1970 (releaseLease sets expires_at to to_timestamp(0)).
      elif [[ "$past" =~ ^[0-9]+$ ]] && [ "$past" -gt $((86400 * 365 * 20)) ]; then
        e="the executor lease was handed back by a clean stop (holder $h, generation $g)"
      else
        e="the executor lease is stale: it ran out ${past} s ago (holder $h, generation $g)"
      fi ;;
  esac
  if [ -n "$e" ]; then problem="${problem:+$problem; }$e"; fi
  return 0
}

probe
if [ -n "$problem" ] && [ "$BULIG_WATCHDOG_GRACE_S" -gt 0 ]; then
  say "miss: $problem. Looking again in ${BULIG_WATCHDOG_GRACE_S} s before it counts."
  sleep "$BULIG_WATCHDOG_GRACE_S"
  probe
fi

prev="up" since="" since_utc=""
if [ -f "$state_file" ]; then read -r prev since since_utc <"$state_file" || true; fi
case "$prev" in up | down) ;; *) prev="up" ;; esac
[[ "$since" =~ ^[0-9]+$ ]] || since=""
put_state() { printf '%s\n' "$1" >"$state_file.new" && mv -f "$state_file.new" "$state_file"; }
now="$(date -u +%s)"
now_utc="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

if [ -z "$problem" ]; then
  if [ "$prev" = "down" ]; then
    mins=$(((now - ${since:-$now}) / 60))
    if alert recovered "$BULIG_WATCHDOG_LABEL watchdog: RECOVERED after about $mins min (down since ${since_utc:-unknown}). $BULIG_WATCHDOG_UNIT is active and the $detail."; then
      put_state up
    else
      exit 3
    fi
  fi
  say "ok: $BULIG_WATCHDOG_UNIT is active and the $detail"
  exit 0
fi

if [ "$prev" = "down" ]; then
  say "still down since ${since_utc:-unknown} (already reported): $problem"
  exit 1
fi
if alert down "$BULIG_WATCHDOG_LABEL watchdog: DOWN since $now_utc. $problem."; then
  put_state "down $now $now_utc"
  say "DOWN: $problem"
  exit 1
fi
say "DOWN, and not reported: $problem" >&2
exit 3
