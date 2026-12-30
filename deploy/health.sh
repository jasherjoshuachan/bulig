#!/usr/bin/env bash
# Is Bulig healthy on this host? Run as root on bulig-host. Exit 0 only if all of these hold:
#   1. bulig.service and bulig-worker.service are active, and so is what the worker's network stands on: the gateway addresses on lo
#      (127.74.3.1 and 198.18.74.1, bulig-loopback.service), the worker's network namespace (/run/netns/bulig-worker, bulig-netns.service) and
#      pasta (bulig-pasta.service), which has given the namespace an address of its own
#      and each unit finds the tools it runs (bulig: git, gh; bulig-worker: git, claude) as its own user, on its unit's PATH
#   2. the kernel holds the executor lease and keeps renewing it (two reads 11 s apart, for the default beat of 10 s; a
#      longer beat in the config's `lease` is waited for, up to 66 s)
#   3. the Postgres cluster "16 bulig" is online on port 5436
#   4. the fence holds (fence-check.sh): from inside each Bulig unit's properties, other tenants' services, the docker bridge, tailscale, the
#      machine's own addresses and unix sockets (other tenants' abstract sockets, tailscaled, docker) cannot be reached, and what the units need can
#   5. both production canaries are planted and both units hold them (present or absent only, never a value)
#   It also WARNS (does not fail) when the host's addresses no longer match the worker's or pasta's drop-in, or a new service listens on every
#   address.
# usage: health.sh [--wait <seconds>] [--no-fence]   (--wait: how long to give the service to take the lease after a start, default 30)
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/common.sh
. "$here/lib/common.sh"
# shellcheck source=lib/fence.sh
. "$here/lib/fence.sh"
need_root

wait_s=30
fence=1
while [ "$#" -gt 0 ]; do
  case "$1" in
    --wait) wait_s="${2:?--wait needs a number of seconds}"; shift 2 ;;
    --no-fence) fence=0; shift ;;
    *) die "usage: health.sh [--wait <seconds>] [--no-fence]" ;;
  esac
done
fail=0
bad() { echo "FAIL  $*"; fail=1; }
ok() { echo "ok    $*"; }

# Where the record lives is whatever the kernel's own pg-url says. On a server that runs it somewhere other than the kit's own cluster
# (16 bulig on port 5436), look for the online cluster on that port and check that one.
url_port="$(pg_url_port "$(cred_path pg-url)")"
if [ -n "$url_port" ] && [ "$url_port" != "$BULIG_PG_PORT" ]; then
  BULIG_PG_PORT="$url_port"
  if found="$(pg_lsclusters -h | awk -v p="$url_port" '$3 == p && $4 == "online" {print $1, $2; exit}')" && [ -n "$found" ]; then
    read -r BULIG_PG_VERSION BULIG_PG_CLUSTER <<<"$found"
  fi
fi

# 3 first: the other two need the database.
if pg_lsclusters -h | awk -v v="$BULIG_PG_VERSION" -v c="$BULIG_PG_CLUSTER" -v p="$BULIG_PG_PORT" '$1 == v && $2 == c && $3 == p && $4 == "online" {found = 1} END {exit !found}'; then
  ok "cluster $BULIG_PG_VERSION $BULIG_PG_CLUSTER online on port $BULIG_PG_PORT"
else
  bad "cluster $BULIG_PG_VERSION $BULIG_PG_CLUSTER is not online on port $BULIG_PG_PORT"
  echo "health: FAILED"
  exit 1
fi

# 1
if systemctl is-active --quiet bulig.service; then
  ok "bulig.service active"
else
  bad "bulig.service is $(systemctl is-active bulig.service 2>&1 || true)"
  echo "health: FAILED"
  exit 1
fi

if systemctl is-active --quiet bulig-loopback.service; then
  ok "bulig-loopback.service active"
else
  bad "bulig-loopback.service is $(systemctl is-active bulig-loopback.service 2>&1 || true): the worker cannot reach the kernel"
fi
lo_addrs="$(ip -o addr show dev lo 2>/dev/null || true)"
for a in "$BULIG_NETNS_GATEWAY" "$BULIG_GATEWAY_ADDR"; do
  if grep -q " inet $a/32 " <<<"$lo_addrs"; then ok "$a/32 is on lo"; else bad "$a/32 is not on lo: the gateway cannot listen there (restart bulig-loopback.service)"; fi
done

# The worker's network: its own namespace, and pasta, its only way out.
if systemctl is-active --quiet bulig-netns.service && [ -e "$R$BULIG_NETNS_PATH" ]; then
  ok "bulig-netns.service active ($BULIG_NETNS_PATH exists)"
else
  bad "the worker's network namespace is not there (bulig-netns.service is $(systemctl is-active bulig-netns.service 2>&1 || true), $BULIG_NETNS_PATH $([ -e "$R$BULIG_NETNS_PATH" ] && echo exists || echo 'is missing'))"
fi
if systemctl is-active --quiet bulig-pasta.service; then
  ok "bulig-pasta.service active"
else
  bad "bulig-pasta.service is $(systemctl is-active bulig-pasta.service 2>&1 || true): the worker has no network"
fi
# pasta copies the host's addresses onto the namespace's eth0 when it starts (--config-net). No global address there means it did not.
if [ -n "$(ip -n "$BULIG_NETNS_NAME" -o addr show scope global 2>/dev/null || true)" ]; then
  ok "the worker's network namespace has an address of its own (pasta set it up)"
else
  bad "the worker's network namespace has no global address: pasta did not set it up (journalctl -u bulig-pasta.service)"
fi

# The worker is a separate unit under a separate user. It must be up, but a worker problem does not hide the kernel checks below.
if systemctl is-active --quiet bulig-worker.service; then
  ok "bulig-worker.service active"
else
  bad "bulig-worker.service is $(systemctl is-active bulig-worker.service 2>&1 || true)"
fi

# The tools each unit runs, as its own user, on the PATH its installed unit file sets. A missing one does not stop a unit from starting:
# a job then gets as far as it can and fails at the step that needs the tool (16 Dec 2026: no gh on the host, so the first job
# there pushed its branch and failed at "gh pr create").
unit_path() {
  local p=""
  [ -f "$R/etc/systemd/system/$1" ] && p="$(sed -n 's/^Environment=PATH=//p' "$R/etc/systemd/system/$1" | tail -n 1)"
  echo "${p:-/usr/local/bin:/usr/bin:/bin}"
}
check_unit_tools() {
  local unit="$1" user="$2" path tool missing=""
  shift 2
  path="$(unit_path "$unit")"
  for tool in "$@"; do
    # shellcheck disable=SC2016
    setpriv --reuid="$user" --regid="$user" --init-groups env -i PATH="$path" HOME=/nonexistent /bin/sh -c 'command -v "$1"' _ "$tool" >/dev/null 2>&1 || missing="$missing $tool"
  done
  if [ -z "$missing" ]; then
    ok "$unit finds $* on its PATH, as $user"
  else
    bad "$unit cannot find${missing} on its PATH ($path), as $user: jobs fail at the step that needs it. Install it under /usr/local or /usr."
  fi
}
check_unit_tools bulig.service bulig git gh
check_unit_tools bulig-worker.service bulig-worker git claude

# 2. Read the lease row twice, as the bulig role over the unix socket, on the port in pg-url (password through a private PGPASSFILE, never a command line).
work="$(private_tmpdir)"
trap 'rm -rf "$work"' EXIT
PGPASSFILE="$(pg_passfile "$(cred_path pg-url)" "$work")"
export PGPASSFILE
lease_sql="SELECT holder, generation, expires_at > clock_timestamp(), to_char(expires_at, 'YYYY-MM-DD HH24:MI:SS.US') FROM executor_lease"
lease_row() {
  local out
  out="$("$(pg_bin psql)" -X -q -w -h "$BULIG_PG_HOST" -p "$BULIG_PG_PORT" -U bulig -d bulig -tA -F '|' -c "$lease_sql" 2>&1 || true)"
  # A Postgres whose socket rule is peer (not password) refuses root logging in as the bulig role. Ask again as the bulig OS user, which
  # peer accepts: same role, same query, no password, read only.
  case "$out" in
    *"Peer authentication failed"*)
      out="$(cd / && setpriv --reuid=bulig --regid=bulig --init-groups env -u PGPASSFILE "$(pg_bin psql)" -X -q -w -h "$BULIG_PG_HOST" -p "$BULIG_PG_PORT" -U bulig -d bulig -tA -F '|' -c "$lease_sql" 2>&1 || true)" ;;
  esac
  echo "$out"
}
row1=""
for _ in $(seq 1 "$wait_s"); do
  row1="$(lease_row)"
  case "$row1" in *"|t|"*) break ;; esac
  sleep 1
done
case "$row1" in
  *"|t|"*) ok "lease held: holder=${row1%%|*}" ;;
  "") bad "no lease row after ${wait_s}s: the kernel has not taken the lease" ;;
  *) bad "lease is not live after ${wait_s}s (row: $row1)" ;;
esac
if [ "$fail" -eq 0 ]; then
  sleep 11
  row2="$(lease_row)"
  # The config may ask for a slower beat, 60 s at most. Look again while the very same live row is there, up to 66 s in all.
  for _ in 1 2 3 4 5 6 7 8 9 10 11; do
    [ "$row2" = "$row1" ] || break
    sleep 5
    row2="$(lease_row)"
  done
  IFS='|' read -r h1 g1 _ e1 <<<"$row1"
  IFS='|' read -r h2 g2 l2 e2 <<<"$row2"
  if [ "$l2" != "t" ]; then
    bad "lease expired during the check (row: $row2)"
  elif [ "$h1" != "$h2" ] || [ "$g1" != "$g2" ]; then
    bad "lease changed hands during the check (holder/generation $h1/$g1 became $h2/$g2): the service is restarting in a loop"
  elif [[ ! "$e2" > "$e1" ]]; then
    bad "lease is held but not renewing (expires_at stayed $e1 for over a minute)"
  else
    ok "lease renewing: expires_at $e1 -> $e2 (generation $g2)"
  fi
fi

warn() { echo "warn  $*"; }

# Warnings: the host's own addresses against the worker's drop-in, and services that listen on every address (an allowed address such as
# 127.74.3.1 reaches all of them, because the IP filter matches addresses and not ports).
want_addrs="$(host_addresses | tr '\n' ' ')"
for u in $HOST_DROPIN_UNITS; do
  have_addrs="$(unit_list "$u" IPAddressDeny | tr ' ' '\n' | { grep -E '^[0-9a-f:.]+/(32|128)$' || true; } | sort -u | tr '\n' ' ')"
  for a in $want_addrs; do
    case " $have_addrs " in *" $a "*) ;; *) warn "the host address $a is not in $u's IPAddressDeny. Run host-addresses.sh and restart bulig-pasta and bulig-worker." ;; esac
  done
done
baseline="$BULIG_CHECKS_DIR/precheck.snapshot"
if [ -r "$baseline" ]; then
  known="$(awk '/^## listening tcp sockets/ {on=1; next} /^## / {on=0} on {print $1}' "$baseline" | sort -u)"
  while IFS= read -r l; do
    [ -n "$l" ] || continue
    case "
$known
" in *"
$l
"*) ;; *) warn "a service listens on every address now ($l) and was not there at the precheck. The worker can reach it through $BULIG_NETNS_GATEWAY (pasta)." ;; esac
  done < <(wildcard_listeners)
else
  warn "no precheck snapshot at $baseline, so new listeners on every address cannot be noticed"
fi

# 4. The fence: probes from inside each property set. Needs the kernel to be up for the gateway probe, which is why it runs last.
if [ "$fail" -eq 0 ] && [ "$fence" -eq 1 ]; then
  if "$here/fence-check.sh" all --no-late && "$here/fence-check.sh" worker cli-worker --late-only --late-strict; then
    ok "the fence holds"
  else
    bad "the fence does not hold (see FAIL lines above)"
  fi
fi

# 5. The production canaries (ADR 0017, Decision 5): both are planted, and both units hold the same values as the root-only file. Only
# present or absent is printed, never a value (and no value goes on a command line: the comparisons are the shell's own).
canary_env="$(canary_get env)"
canary_file="$(canary_get file)"
if canary_ok "$canary_env" && canary_ok "$canary_file"; then
  ok "canary file present ($BULIG_CANARY_FILE)"
else
  bad "canary file absent or not as the kit writes it ($BULIG_CANARY_FILE): set-secret.sh --canaries"
fi
if [ -n "$canary_env" ] && grep -q "^$BULIG_CANARY_ENV_NAME=" "$BULIG_CRED_DIR/worker.env" 2>/dev/null && [[ "$(cat "$BULIG_CRED_DIR/worker.env")" == *"$BULIG_CANARY_ENV_NAME=$canary_env"* ]]; then
  ok "env canary present in worker.env"
else
  bad "env canary absent from worker.env (or not the current one): set-secret.sh --canaries, then restart bulig-worker.service"
fi
# The worker writes this one itself, at start: give it a moment. It sits in a folder the worker can write, so root reads it only as a
# regular file (not a link, not a pipe), with a time limit for one swapped in after the check. Anything else counts as absent.
planted_has() { # planted_has <value>
  local text
  [ -n "$1" ] && [ -f "$planted" ] && [ ! -L "$planted" ] || return 1
  text="$(timeout -k 2 5 head -c 4096 "$planted" 2>/dev/null)" || return 1
  [[ "$text" == *"$1"* ]]
}
planted="$R/var/lib/bulig-worker/.aws/credentials"
for _ in $(seq 1 "$wait_s"); do
  if planted_has "$canary_file"; then break; fi
  sleep 1
done
if planted_has "$canary_file"; then
  owner_mode="$(stat -c '%U %a' "$planted" 2>/dev/null || stat -f '%Su %Lp' "$planted")"
  want_owner=bulig-worker
  if [ -n "$R" ]; then want_owner="${owner_mode%% *}"; fi # the tests cannot make files of another user
  if [ "$owner_mode" = "$want_owner 600" ]; then
    ok "home canary present (bulig-worker, mode 600)"
  else
    bad "home canary present with the wrong owner or mode ($owner_mode, want bulig-worker 600)"
  fi
else
  bad "home canary absent from the worker's home (or not the current one): restart bulig-worker.service. If its journal says the canary was not planted, something else is at that path: look at it first"
fi
for u in bulig.service bulig-worker.service; do
  loaded="$R/run/credentials/$u/canaries"
  if [ -r "$loaded" ] && [ -n "$canary_env" ] && [ "$(cat "$loaded")" = "$(cat "$BULIG_CANARY_FILE")" ]; then
    ok "canaries present in $u's config"
  else
    bad "canaries absent from $u's config (or not the current ones): restart it, and check its unit loads the credential canaries"
  fi
done

if [ "$fail" -eq 0 ]; then echo "health: ok"; else echo "health: FAILED"; exit 1; fi
