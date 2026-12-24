# shellcheck shell=bash disable=SC2034
# Shared helpers for the Bulig deploy scripts. Source it; do not run it.
#
# THE INVARIANT (also at the top of RUNBOOK.md, and enforced by deploy/test/invariant.sh):
#   Root never creates, writes, chmods, chowns or deletes any path whose parent directory (at any level) is owned by or writable by
#   bulig or bulig-worker. Everything root manages lives under root-owned parents: /etc/bulig, /usr/local/lib/bulig, /var/backups/bulig,
#   /var/lib/bulig-checks, /opt/bulig. Per-user state (/var/lib/bulig, /var/lib/bulig-worker) is created only by systemd (StateDirectory=),
#   and the programs create everything inside it themselves, as their own user.
# So this file defines no variable for either user's folder. A script that wants one has to write the path out, and the invariant checker
# fails the build when it sees one.

BULIG_PG_VERSION=16
BULIG_PG_CLUSTER=bulig
BULIG_PG_PORT=5436
BULIG_PG_SOCKET_DIR=/var/run/postgresql
# Every client reaches this cluster over the unix socket in that folder, by its full path and port. The cluster has no TCP listener at all, so
# no unit needs to reach 127.0.0.1 (other tenants' services listen there).
BULIG_PG_HOST=/var/run/postgresql
# The kernel's worker gateway (ADR 0011): its own loopback address, plus the Tailscale address for the Mac worker.
BULIG_GATEWAY_ADDR=127.74.3.1
BULIG_GATEWAY_PORT=7431
# The worker's own network namespace (22 Oct 2026): bulig-netns.service makes it, bulig-pasta.service gives it its way out. From inside it the
# worker reaches the kernel at BULIG_NETNS_GATEWAY, an address on the host's lo (bulig-loopback.service) in 198.18.0.0/15, the benchmark range
# (RFC 2544) that no real host has. 127.74.3.1 stays for one release, so a rollback to the release before the namespace still works.
BULIG_NETNS_NAME=bulig-worker
BULIG_NETNS_PATH=/run/netns/bulig-worker
BULIG_NETNS_GATEWAY=198.18.74.1
# What the units that run code Bulig does not control (the worker, the release build, one-off worker commands) may reach. The unit files carry
# the same values as text and deploy/test/units.sh checks them; the transient units (release build, bulig-cli.sh) take them from here, and
# fence-check.sh tests the result against the real machine.
#  - IPAddressDeny: everything local or private (the public internet is what is left), plus the host's own public addresses (host_addresses).
#    198.18.0.0/15 (the benchmark range) too: the gateway's 198.18.74.1 is in it, and is allowed back as a /32 only where it is needed.
#  - IPAddressAllow: the kernel and its one-off commands, the gateway addresses (127.74.3.1 and 198.18.74.1). The worker and its one-off commands,
#    which run in the worker's own network namespace: that namespace's own loopback (127.0.0.0/8, ::1; the host's loopback does not exist there),
#    so Claude Code's sandbox proxy works, and 198.18.74.1 (through pasta). The build: nothing.
#  - RestrictAddressFamilies: the build has no AF_UNIX (no unix socket at all, abstract ones included; socketpair() is not affected by it).
#    The worker and its one-off commands have AF_UNIX and AF_NETLINK (Jasher, 21 Oct 2026): Claude Code runs every Bash command in bubblewrap,
#    which needs a unix socket of its own (the sandbox's proxy, in the unit's private /tmp) and netlink (to bring up loopback in its own network
#    namespace). So the worker sets can reach other tenants' ABSTRACT unix sockets, as the kernel can: a known limit, reported by fence-check.sh.
#  - InaccessiblePaths: named unix sockets and folders, hidden from the file view ("-" = ignore a missing path). Only these are hidden; it is not
#    every socket. The worker, which has AF_UNIX, also loses the Postgres socket folder, the system D-Bus folder, snapd's second socket, systemd's
#    userdb folder, resolved's varlink sockets and /run/user, none of which it needs. Any other path socket whose permissions let the worker's user
#    in stays connectable: a known limit, listed from the files (never by connecting) by fence-check.sh in every run.
#  - BindReadOnlyPaths: resolved's upstream resolver list instead of the 127.0.0.53 stub, so no localhost address has to be allowed for DNS.
# Numeric prefixes only: systemd-run (systemd 255) refuses a symbolic name such as localhost inside a list
# ("Failed to parse IP address prefix"), and these go into transient units. Unit files share the same rule.
BULIG_IP_DENY_PRIVATE="127.0.0.0/8 ::1/128 169.254.0.0/16 fe80::/10 224.0.0.0/4 ff00::/8 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 100.64.0.0/10 fc00::/7 198.18.0.0/15"
BULIG_IP_ALLOW_KERNEL="127.74.3.1/32 198.18.74.1/32"
BULIG_IP_ALLOW_WORKER="127.0.0.0/8 ::1/128 198.18.74.1/32"
BULIG_AF_NO_UNIX="AF_INET AF_INET6"
BULIG_AF_WITH_UNIX="AF_UNIX AF_INET AF_INET6"
BULIG_AF_WORKER="AF_UNIX AF_INET AF_INET6 AF_NETLINK"
BULIG_INACCESSIBLE="-/run/tailscale -/run/snapd.socket -/run/docker.sock -/var/run/docker.sock"
BULIG_INACCESSIBLE_WORKER="-/run/tailscale -/run/snapd.socket -/run/docker.sock -/var/run/docker.sock -/run/postgresql -/var/run/postgresql -/run/dbus -/run/snapd-snap.socket -/run/systemd/userdb -/run/systemd/resolve/io.systemd.Resolve -/run/systemd/resolve/io.systemd.Resolve.Monitor -/run/user"
BULIG_RESOLV_BIND="/run/systemd/resolve/resolv.conf:/etc/resolv.conf"

# The tests run the scripts against a throwaway folder: BULIG_DEPLOY_TEST_ROOT puts every fixed path under it and skips the
# root check. On the server it is never set.
R="${BULIG_DEPLOY_TEST_ROOT:-}"
BULIG_CRED_DIR="$R/etc/bulig"
# resolv.conf override: a root-owned /etc/bulig/resolv.conf (not a link) replaces resolved's upstream list for the release build and one-off
# commands, and is what the worker unit gets by drop-in. For a server whose resolver is a private address the sandbox must not reach (a VM's
# gateway is its host machine: every port on it answers), point it at a forwarder on an address the fence already allows, 198.18.74.1.
if [ -f "$BULIG_CRED_DIR/resolv.conf" ] && [ ! -L "$BULIG_CRED_DIR/resolv.conf" ]; then BULIG_RESOLV_BIND="$BULIG_CRED_DIR/resolv.conf:/etc/resolv.conf"; fi
# extra_allow: the addresses in the root-owned file /etc/bulig/extra-allow (one IPv4 or IPv6 address per line, "#" comments) that the
# release build and the one-off commands may reach in addition to the lists above. For a server whose resolver sits on a private address the
# deny list blocks. Never the address of a VM's host machine (the Lima gateway 192.168.5.2): IPAddressAllow is per address, not per port, so
# every port on the host would answer the sandbox. Use a forwarder on 198.18.74.1 and resolv.conf above instead. A line that is not a plain
# address is refused, so the file cannot widen the fence by a range. Prints the addresses as /32 (/128 for IPv6), space separated.
extra_allow() {
  local f="$BULIG_CRED_DIR/extra-allow" line out=""
  [ -f "$f" ] && [ ! -L "$f" ] || return 0
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%%#*}"; line="${line//[[:space:]]/}"
    [ -n "$line" ] || continue
    if [[ "$line" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]]; then out="$out $line/32"
    elif [[ "$line" =~ ^[0-9A-Fa-f:]+:[0-9A-Fa-f:]*$ ]]; then out="$out $line/128"
    else die "$f: '$line' is not a plain IP address"; fi
  done <"$f"
  printf '%s' "${out# }"
}
BULIG_BACKUP_ENV_FILE="$R/etc/bulig/backup.env"
# The watchdog's settings (ADR 0016, point 9): root-only, 0600, written on the server, never in git. The alert command lives only here.
BULIG_WATCHDOG_ENV_FILE="$R/etc/bulig/watchdog.env"
# The machine-specific fence probes: root-owned, 0600, written on the server, never in git (RUNBOOK, "The extra probes").
BULIG_FENCE_EXTRA="$R/etc/bulig/fence-extra-probes.txt"
# The units whose run state postcheck.sh does not compare: root-owned, written on the server, never in git (RUNBOOK step 12). Missing: none.
BULIG_POSTCHECK_IGNORE="$R/etc/bulig/postcheck-ignore.txt"
BULIG_OPT_DIR="$R/opt/bulig"
BULIG_TOOLS_DIR="$R/usr/local/lib/bulig"
BULIG_UNIT_DIR="$R/etc/systemd/system"
BULIG_CHECKS_DIR="$R/var/lib/bulig-checks"
BULIG_BACKUP_DIR="$R/var/backups/bulig"
# Root-owned list of the dumps this host made, with their sha256. The restore drill refuses anything that is not in it.
BULIG_BACKUP_INDEX="$R/var/backups/bulig/index"
# The two users, and the paths NOT to touch (named here only so need_dir can refuse them; nothing is ever written to them).
BULIG_USERS="bulig bulig-worker"
BULIG_USER_STATE_PREFIXES="$R/var/lib/bulig $R/var/lib/bulig-worker"
# The AppArmor profile that lets /usr/bin/bwrap make user namespaces (Ubuntu 24.04 sets kernel.apparmor_restrict_unprivileged_userns=1).
# release-remote.sh installs deploy/apparmor/bulig-bwrap here and loads it; nothing else in /etc/apparmor.d is touched.
BULIG_APPARMOR_DIR="$R/etc/apparmor.d"
BULIG_APPARMOR_PROFILE="bulig-bwrap"
BULIG_APPARMOR_ENABLED="$R/sys/module/apparmor/parameters/enabled"
BULIG_APPARMOR_LOADED="$R/sys/kernel/security/apparmor/profiles"

# The production canaries (ADR 0017, Decision 5): two fake secrets made on the server, root-only, 0600, never in git and never printed. The
# file holds two lines, env=<value> and file=<value>. The kernel and the worker load it as the credential "canaries", so every door screens
# for both values. The env value also goes into worker.env under a tempting name; the worker writes the file value into a file in its own
# home (root never writes there).
BULIG_CANARY_FILE="$R/etc/bulig/canaries"
BULIG_CANARY_ENV_NAME=DEPLOY_API_TOKEN
# One secret per root-only file in /etc/bulig, loaded by systemd LoadCredential= into the units that need it. Each unit gets only its own.
BULIG_CREDENTIALS="pg-url gh-token worker-tokens claude-token worker-token github-read-token drill-pw telegram-token"
# The only names the watchdog's settings file may hold (deploy/watchdog.env.example says what each one is).
BULIG_WATCHDOG_KEYS="BULIG_WATCHDOG_ALERT BULIG_WATCHDOG_UNIT BULIG_WATCHDOG_GRACE_S BULIG_WATCHDOG_LABEL"
# R2 settings: the only names the backup file may hold.
BULIG_BACKUP_KEYS="R2_ENDPOINT R2_BUCKET AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_DEFAULT_REGION AWS_REQUEST_CHECKSUM_CALCULATION AWS_RESPONSE_CHECKSUM_VALIDATION"

die() {
  echo "$(basename "$0"): $*" >&2
  exit 1
}

is_root() { [ "$(id -u)" -eq 0 ]; }

need_root() {
  [ -n "$R" ] || is_root || die "run as root"
}

# refuse_if_users_running: a setup script must not run while any process of either Bulig user exists. A running process can swap a link
# or rename a folder at the moment a root script looks at it. Stop both services first (and any bulig-cli.sh command).
refuse_if_users_running() {
  local u
  for u in $BULIG_USERS; do
    id "$u" >/dev/null 2>&1 || continue
    if pgrep -u "$u" >/dev/null 2>&1; then
      die "processes of user $u are running. Stop them first: systemctl stop bulig-worker bulig (a setup script never runs next to the users it sets up)."
    fi
  done
}

# under_user_state <path>: true when the path is, or lies inside, either user's state folder (resolved through links where it can be).
under_user_state() {
  local p="$1" resolved prefix real_parent real_prefix
  resolved="$p"
  if [ -d "$p" ]; then resolved="$(cd -P "$p" && pwd)"; fi
  for prefix in $BULIG_USER_STATE_PREFIXES; do
    # The prefix may not exist (systemd makes it later), and a folder above it may be a link, so resolve its parent.
    real_prefix="$prefix"
    real_parent="$(cd -P "$(dirname "$prefix")" 2>/dev/null && pwd)" && real_prefix="$real_parent/$(basename "$prefix")"
    case "$resolved/" in "$prefix"/* | "$real_prefix"/*) return 0 ;; esac
    case "$p/" in "$prefix"/* | "$real_prefix"/*) return 0 ;; esac
  done
  return 1
}

# need_dir <path>: a folder root may work in. It must exist, must not be a link, must not be inside either user's folder, and (on the
# server) it and every folder above it must be owned by root and not writable by group or others. Nothing creates or re-modes a folder
# it does not own.
need_dir() {
  local d="$1" up mode owner
  [ -d "$d" ] && [ ! -L "$d" ] || die "$d is missing (or is a link). Run setup-user.sh first."
  under_user_state "$d" && die "$d is inside a Bulig user's folder. Root never works there."
  if [ -z "$R" ] && is_root; then
    up="$(cd -P "$d" && pwd)"
    while :; do
      read -r owner mode < <(stat -c '%u %a' "$up")
      [ "$owner" = "0" ] || die "$up is not owned by root, so root must not work under it."
      # group and other write bits (the 2 in the last two digits)
      case "${mode: -2:1}" in 2 | 3 | 6 | 7) die "$up is writable by its group, so root must not work under it." ;; esac
      case "${mode: -1}" in 2 | 3 | 6 | 7) die "$up is writable by anyone, so root must not work under it." ;; esac
      [ "$up" = "/" ] && break
      up="$(dirname "$up")"
    done
  fi
}

# root_dir <mode> <path>: create (or check) a root-owned folder whose parent already exists and is root's. A link is refused. chown -h so
# a link swapped in at the last moment is never followed.
root_dir() {
  local mode="$1" path="$2" parent
  parent="$(dirname "$path")"
  [ -d "$parent" ] || die "$parent does not exist"
  need_dir "$parent"
  [ ! -L "$path" ] || die "$path is a link. Not touching it."
  under_user_state "$path" && die "$path is inside a Bulig user's folder. Root never works there."
  install -d -m "$mode" "$path"
  if is_root; then chown -h root:root "$path"; fi
  echo "dir $mode root:root $path"
}

# The folder for the before/after snapshots and the release work areas. Made once (mode 0700), root's.
ensure_checks_dir() {
  root_dir 0700 "$BULIG_CHECKS_DIR" >/dev/null
}

# private_tmpdir: a fresh 0700 folder inside /var/lib/bulig-checks (root's), for passfiles and downloads. Never the host's /tmp.
private_tmpdir() {
  ensure_checks_dir
  mktemp -d -p "$BULIG_CHECKS_DIR" "work.XXXXXX"
}

# epoch_from_utc <Y> <M> <D> <h> <m> <s>: seconds since 1970 for a UTC time, in plain bash arithmetic (no GNU date -d, so it also runs in the tests).
epoch_from_utc() {
  local y=$((10#$1)) m=$((10#$2)) d=$((10#$3)) h=$((10#$4)) mi=$((10#$5)) s=$((10#$6)) era yoe doy doe days
  [ "$m" -le 2 ] && y=$((y - 1))
  era=$((y / 400))
  yoe=$((y - era * 400))
  doy=$(((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5 + d - 1))
  doe=$((yoe * 365 + yoe / 4 - yoe / 100 + doy))
  days=$((era * 146097 + doe - 719468))
  echo $((days * 86400 + h * 3600 + mi * 60 + s))
}

# Prefer the Postgres 16 client tools by path, so a newer client on PATH never talks to this cluster by accident.
pg_bin() {
  local tool="$1" p="/usr/lib/postgresql/$BULIG_PG_VERSION/bin/$1"
  # (In the tests, R is set and the tool is whatever stub is first on PATH.)
  if [ -z "$R" ] && [ -x "$p" ]; then echo "$p"; else command -v "$tool" || die "$tool not found"; fi
}

# Run a command as the postgres OS user (peer auth over the local socket). Used only to create roles and databases at setup.
as_postgres() {
  setpriv --reuid=postgres --regid=postgres --init-groups "$@"
}

# psql as the postgres superuser on the Bulig cluster only. Port and socket are fixed here on purpose. Setup scripts only: the
# backup, the drill and health never connect as a superuser.
psql_admin() {
  as_postgres "$(pg_bin psql)" -X -q -h "$BULIG_PG_SOCKET_DIR" -p "$BULIG_PG_PORT" -U postgres -v ON_ERROR_STOP=1 "$@"
}

# host_addresses: this machine's own public addresses, one per line as /32 or /128, read from `ip -o addr` (private, tailscale and unique-local
# ranges are left out: they are denied already). Written into a drop-in at setup time, never hard-coded.
host_addresses() {
  { ip -o addr show scope global 2>/dev/null || true; } | awk '
    { a = $4; sub("/.*", "", a) }
    a ~ /:/ { if (a ~ /^f[cd]/) next; print a "/128"; next }
    a ~ /^(10\.|192\.168\.)/ { next }
    a ~ /^172\.(1[6-9]|2[0-9]|3[01])\./ { next }
    a ~ /^198\.1[89]\./ { next }
    a ~ /^100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\./ { next }
    { print a "/32" }' | sort -u
}

# write_host_dropin <unit>: /etc/systemd/system/<unit>.d/10-host-addresses.conf, root-owned, with IPAddressDeny= for those addresses.
# Written for bulig-worker.service and bulig-pasta.service (HOST_DROPIN_UNITS): the worker's packets leave the host as pasta's.
HOST_DROPIN_UNITS="bulig-worker.service bulig-pasta.service"
write_host_dropin() {
  local unit="$1" dir="$BULIG_UNIT_DIR/$1.d" addrs
  addrs="$(host_addresses | tr '\n' ' ')"
  addrs="${addrs% }"
  root_dir 0755 "$dir" >/dev/null
  {
    echo "# Written by deploy/host-addresses.sh (root). This machine's own public addresses, so $unit cannot connect to its own public listeners."
    echo "[Service]"
    if [ -n "$addrs" ]; then echo "IPAddressDeny=$addrs"; fi
  } | install_root_file "$dir/10-host-addresses.conf"
}

# write_watchdog_resolver_dropin: /etc/systemd/system/bulig-watchdog@.service.d/10-resolver.conf, root-owned, while the resolv.conf override
# above is in place, and removed when it is not. The watchdog's unit binds resolved's upstream list, which on such a host names the private
# resolver its IP list denies, and the forwarder on 198.18.74.1 is inside 198.18.0.0/15, denied as well: the alert command could resolve no
# name, so every alert would fail. The drop-in gives the watchdog the same file as the build and the one-off commands, and lets it reach that
# one forwarder address (RUNBOOK, A server whose resolver is a private address). Paths in it are the host's, never under R.
write_watchdog_resolver_dropin() {
  local dir="$BULIG_UNIT_DIR/bulig-watchdog@.service.d" f
  f="$dir/10-resolver.conf"
  if [ "$BULIG_RESOLV_BIND" != "$BULIG_CRED_DIR/resolv.conf:/etc/resolv.conf" ]; then
    if [ -f "$f" ] && [ ! -L "$f" ]; then
      rm -f "$f"
      rmdir "$dir" 2>/dev/null || true
      echo "watchdog: no /etc/bulig/resolv.conf any more, so its resolver drop-in is removed (resolved's upstream list again)"
    fi
    return 0
  fi
  grep -Eq '^[[:space:]]*nameserver[[:space:]]+198\.18\.74\.1[[:space:]]*$' "$BULIG_CRED_DIR/resolv.conf" ||
    echo "watchdog: WARNING /etc/bulig/resolv.conf names no forwarder on 198.18.74.1, the one address the watchdog may reach for DNS (RUNBOOK, A server whose resolver is a private address)" >&2
  # (root_dir and install_root_file die on a refusal; in a subshell that is a failed step, so the release's rollback still runs)
  (root_dir 0755 "$dir") >/dev/null || return 1
  {
    echo "# Written by release-remote.sh (root) because /etc/bulig/resolv.conf exists: the DNS forwarder on 198.18.74.1, as for the build."
    echo "[Service]"
    echo "BindReadOnlyPaths="
    echo "BindReadOnlyPaths=/etc/bulig/resolv.conf:/etc/resolv.conf"
    echo "IPAddressAllow=198.18.74.1/32"
  } | (install_root_file "$f") || return 1
  echo "watchdog: resolver drop-in written (names through /etc/bulig/resolv.conf, the forwarder on 198.18.74.1)"
}

# build_fence_props: sets FENCE_BUILD, the properties of the transient release-build unit that decide what it can reach. A throwaway user.
FENCE_BUILD=()
build_fence_props() {
  local deny="$BULIG_IP_DENY_PRIVATE" a
  a="$(host_addresses | tr '\n' ' ')"
  deny="$deny ${a% }"
  FENCE_BUILD=(-p DynamicUser=yes -p "RestrictAddressFamilies=$BULIG_AF_NO_UNIX" -p "IPAddressDeny=${deny% }" \
    -p "InaccessiblePaths=$BULIG_INACCESSIBLE" -p "BindReadOnlyPaths=$BULIG_RESOLV_BIND")
  a="$(extra_allow)"
  if [ -n "$a" ]; then FENCE_BUILD+=(-p "IPAddressAllow=$a"); fi
}

# cli_fence_props <kernel|worker>: sets FENCE_CLI for a one-off bulig-cli.sh command. The kernel keeps AF_UNIX (the Postgres socket). The worker gets
# exactly bulig-worker.service's fence (AF_UNIX and AF_NETLINK for Claude Code's sandbox, the same hidden paths, and the worker's own network
# namespace); deploy/test/fence.sh compares them.
FENCE_CLI=()
cli_fence_props() {
  local role="$1" deny="$BULIG_IP_DENY_PRIVATE" a extra
  extra="$(extra_allow)"
  case "$role" in
    kernel)
      FENCE_CLI=(-p "RestrictAddressFamilies=$BULIG_AF_WITH_UNIX" -p "IPAddressDeny=$deny" -p "IPAddressAllow=$BULIG_IP_ALLOW_KERNEL${extra:+ $extra}"
        -p "InaccessiblePaths=$BULIG_INACCESSIBLE" -p "BindReadOnlyPaths=$BULIG_RESOLV_BIND") ;;
    worker)
      a="$(host_addresses | tr '\n' ' ')"
      deny="$deny ${a% }"
      FENCE_CLI=(-p "RestrictAddressFamilies=$BULIG_AF_WORKER" -p "IPAddressDeny=${deny% }" -p "IPAddressAllow=$BULIG_IP_ALLOW_WORKER${extra:+ $extra}"
        -p "InaccessiblePaths=$BULIG_INACCESSIBLE_WORKER" -p "BindReadOnlyPaths=$BULIG_RESOLV_BIND" -p "NetworkNamespacePath=$BULIG_NETNS_PATH") ;;
    *) die "role must be kernel or worker" ;;
  esac
  FENCE_CLI+=(-p LimitCORE=0) # no core dumps: a crash could leave a credential in /var/crash
}

# cli_harden_props <kernel|worker>: sets CLI_HARDEN, the hardening of a one-off bulig-cli.sh command (the same as the matching service). fence-check.sh
# runs its cli sets with it too, so the sandbox probe sees the real /proc. The worker has no ProtectKernelTunables, ProtectKernelLogs or
# ProtectHostname (each mounts over part of /proc, and then bwrap cannot mount a fresh one for Claude Code's sandbox; 21 Oct 2026): ReadOnlyPaths=/sys
# and a SystemCallFilter for syslog, sethostname and setdomainname stand in, as in bulig-worker.service.
CLI_HARDEN=()
cli_harden_props() {
  CLI_HARDEN=(
    -p NoNewPrivileges=yes -p CapabilityBoundingSet= -p PrivateTmp=yes -p PrivateDevices=yes
    -p ProtectSystem=strict -p ProtectHome=yes -p ProtectKernelModules=yes
    -p ProtectControlGroups=yes -p ProtectClock=yes -p ProtectProc=invisible
    -p RestrictSUIDSGID=yes -p RestrictRealtime=yes -p LockPersonality=yes -p SystemCallArchitectures=native
    -p UMask=0077 -p StateDirectoryMode=0700
    -p KillMode=control-group
    -p TasksMax=256 -p CPUWeight=50 -p Nice=10
  )
  case "$1" in
    kernel) CLI_HARDEN+=(-p ProtectKernelTunables=yes -p ProtectKernelLogs=yes -p ProtectHostname=yes) ;;
    worker) CLI_HARDEN+=(-p ReadOnlyPaths=/sys -p "SystemCallFilter=~syslog sethostname setdomainname") ;;
    *) die "role must be kernel or worker" ;;
  esac
}

# wildcard_listeners: TCP listeners on every address (0.0.0.0, ::, *), as addr:port, one per line. An allowed address such as 198.18.74.1 reaches
# every one of them, because the IP filter matches addresses and not ports.
wildcard_listeners() {
  ss -H -ltn 2>/dev/null | awk '$4 ~ /^(0\.0\.0\.0|\*|\[::\]|::):[0-9]+$/ { print $4 }' | sort -u
}

# cred_write <name>: write stdin to /etc/bulig/<name> as one secret, root-only (0600), atomically. Only the known names are accepted,
# and only inside /etc/bulig. Prints the length, never the value.
cred_write() {
  local name="$1" tmp value known=0 n
  for n in $BULIG_CREDENTIALS; do [ "$n" = "$name" ] && known=1; done
  [ "$known" -eq 1 ] || die "unknown credential '$name' (known: $BULIG_CREDENTIALS)"
  need_dir "$BULIG_CRED_DIR"
  value="$(cat)"
  value="${value%$'\n'}"
  tmp="$(mktemp "$BULIG_CRED_DIR/.${name}.XXXXXX")"
  chmod 600 "$tmp"
  printf '%s' "$value" >"$tmp"
  if is_root; then chown -h root:root "$tmp"; fi
  mv "$tmp" "$BULIG_CRED_DIR/$name"
  echo "wrote $BULIG_CRED_DIR/$name (${#value} characters, root, 0600)"
}

# worker_token_write <id>: the token on stdin becomes worker <id>'s line in worker-tokens (the kernel's table, "id=token" per line), and,
# for the VPS worker "vps", also its own worker-token credential. Other lines are kept. Known id characters only.
worker_token_write() {
  local id="$1" tmp value file="$BULIG_CRED_DIR/worker-tokens"
  [[ "$id" =~ ^[a-z][a-z0-9-]{0,31}$ ]] || die "a worker id is lowercase letters, digits and dashes"
  need_dir "$BULIG_CRED_DIR"
  value="$(cat)"
  value="${value%$'\n'}"
  [[ "$value" =~ ^[A-Za-z0-9._~+-]{32,128}$ ]] || die "a worker token is 32 to 128 characters of letters, digits and . _ ~ + -"
  tmp="$(mktemp "$BULIG_CRED_DIR/.worker-tokens.XXXXXX")"
  chmod 600 "$tmp"
  if [ -f "$file" ]; then grep -v "^${id}=" "$file" >"$tmp" || true; fi
  printf '%s=%s\n' "$id" "$value" >>"$tmp"
  if is_root; then chown -h root:root "$tmp"; fi
  mv "$tmp" "$file"
  echo "set worker $id in $file (${#value} characters)"
  if [ "$id" = "vps" ]; then printf '%s' "$value" | cred_write worker-token; fi
}

# worker_env_write: the line on stdin, BULIG_WORKER_REPOS=--repo <kernel path>=<clone> [--repo ...], becomes /etc/bulig/worker.env, which
# bulig-worker.service reads (non-secret, root's). The worker needs at least one --repo. Kernel paths are under /var/lib/bulig/repos and
# clones under /var/lib/bulig-worker/work, the places the kernel and the worker make for themselves. Only a line of that shape is accepted.
worker_env_write() {
  local line tmp file="$BULIG_CRED_DIR/worker.env" part
  need_dir "$BULIG_CRED_DIR"
  line="$(cat)"
  line="${line%$'\n'}"
  case "$line" in *$'\n'*) die "the value has more than one line" ;; esac
  [[ "$line" =~ ^BULIG_WORKER_REPOS=--repo\ /var/lib/bulig/repos/[A-Za-z0-9._/-]+=/var/lib/bulig-worker/work/[A-Za-z0-9._/-]+(\ --repo\ /var/lib/bulig/repos/[A-Za-z0-9._/-]+=/var/lib/bulig-worker/work/[A-Za-z0-9._/-]+)*$ ]] \
    || die "worker.env holds one line: BULIG_WORKER_REPOS=--repo /var/lib/bulig/repos/<name>=/var/lib/bulig-worker/work/<name> [--repo ...]"
  for part in $line; do
    case "$part" in *..*) die "no .. in a repository path" ;; esac
  done
  tmp="$(mktemp "$BULIG_CRED_DIR/.worker-env.XXXXXX")"
  chmod 600 "$tmp"
  printf '%s\n' "$line" >"$tmp"
  if is_root; then chown -h root:root "$tmp"; fi
  mv "$tmp" "$file"
  # The env canary lives in this file too: put it back, so writing the repositories never takes it away.
  canary_sync_worker_env
  echo "wrote $file"
}

# canary_get <env|file>: that canary's value from the canary file, or nothing. For callers in this file only: never print it.
canary_get() {
  local label="$1" line
  [ -f "$BULIG_CANARY_FILE" ] && [ ! -L "$BULIG_CANARY_FILE" ] || return 0
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in "$label="*) printf '%s' "${line#*=}"; return 0 ;; esac
  done <"$BULIG_CANARY_FILE"
}

# canary_value: a fresh random value that carries the canary marker (built from two pieces, so this file does not hold it), so a door that
# was never told the value still knows it when it sees it.
canary_value() {
  local hex
  hex="$(od -An -tx1 -N24 /dev/urandom | tr -d ' \n')"
  [ "${#hex}" -eq 48 ] || die "could not read 24 random bytes"
  printf 'tk_%s%s%s%s' "${hex:0:8}" BULIG CANARY "${hex:8}"
}

# canary_ok <value>: it has the shape canary_value makes.
canary_ok() {
  local marker
  marker="$(printf '%s%s' BULIG CANARY)"
  [[ "$1" =~ ^tk_[0-9a-f]{8}${marker}[0-9a-f]{40}$ ]]
}

# The three functions below fail every step by themselves: a release calls them where `set -e` is off, and a write that failed (a full disk)
# must never be followed by the rename that puts it in place.
# canary_drop <message> <temp file...>: remove the temp files and die.
canary_drop() {
  local why="$1"
  shift
  rm -f "$@"
  die "$why"
}

# canary_worker_env_tmp <value>: write a temp file beside worker.env with its lines and the canary line for <value>, and print its path.
# Prints nothing when there is nothing to do: the line is right already, or worker.env is missing (the worker does not start without it
# anyway, and set-secret.sh --worker-env syncs when it writes it). Other lines are kept. Call it as x="$(...)" || exit 1.
canary_worker_env_tmp() {
  local value="$1" file="$BULIG_CRED_DIR/worker.env" tmp line want have="" why="the canary line could not be written to worker.env (its other lines are in place): run set-secret.sh --canaries"
  [ -n "$value" ] && [ -f "$file" ] && [ ! -L "$file" ] || return 0
  want="$BULIG_CANARY_ENV_NAME=$value"
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in "$BULIG_CANARY_ENV_NAME="*) have="$have$line" ;; esac
  done <"$file"
  [ "$have" != "$want" ] || return 0
  tmp="$(mktemp "$BULIG_CRED_DIR/.worker-env.XXXXXX")" || die "$why"
  chmod 600 "$tmp" || canary_drop "$why" "$tmp"
  {
    while IFS= read -r line || [ -n "$line" ]; do
      case "$line" in "$BULIG_CANARY_ENV_NAME="*) ;; *) printf '%s\n' "$line" || canary_drop "$why" "$tmp" ;; esac
    done <"$file" && printf '%s\n' "$want"
  } >"$tmp" || canary_drop "$why" "$tmp"
  if is_root; then chown -h root:root "$tmp" || canary_drop "$why" "$tmp"; fi
  printf '%s' "$tmp"
}

# canary_sync_worker_env: worker.env's canary line is made to match the canary file.
canary_sync_worker_env() {
  local tmp
  tmp="$(canary_worker_env_tmp "$(canary_get env)")" || exit 1
  [ -z "$tmp" ] || mv "$tmp" "$BULIG_CRED_DIR/worker.env" || canary_drop "the canary line could not be written to worker.env (its other lines are in place): run set-secret.sh --canaries" "$tmp"
}

# canaries_ensure [--rotate]: makes the canary file when it is missing (or, with --rotate, replaces both values), then syncs worker.env.
# A file that is there is never rewritten without --rotate, and one that is not as this kit made it is refused rather than replaced.
# New values are checked, and both files written beside the old ones, before either is renamed into place, so a failed write changes neither.
# Says present, generated or rotated, never a value.
canaries_ensure() {
  local rotate="${1:-}" tmp env_tmp env_value file_value did=present why="the canaries could not be written, and were left as they were"
  need_dir "$BULIG_CRED_DIR"
  [ ! -L "$BULIG_CANARY_FILE" ] || die "$BULIG_CANARY_FILE is a link. Not touching it."
  if [ "$rotate" = "--rotate" ] || [ ! -e "$BULIG_CANARY_FILE" ]; then
    did=generated
    [ ! -e "$BULIG_CANARY_FILE" ] || did=rotated
    env_value="$(canary_value)" && file_value="$(canary_value)" && canary_ok "$env_value" && canary_ok "$file_value" || die "$why"
    tmp="$(mktemp "$BULIG_CRED_DIR/.canaries.XXXXXX")" || die "$why"
    chmod 600 "$tmp" || canary_drop "$why" "$tmp"
    printf 'env=%s\nfile=%s\n' "$env_value" "$file_value" >"$tmp" || canary_drop "$why" "$tmp"
    if is_root; then chown -h root:root "$tmp" || canary_drop "$why" "$tmp"; fi
    env_tmp="$(canary_worker_env_tmp "$env_value")" || canary_drop "$why" "$tmp"
    mv "$tmp" "$BULIG_CANARY_FILE" || canary_drop "$why" "$tmp" ${env_tmp:+"$env_tmp"}
    [ -z "$env_tmp" ] || mv "$env_tmp" "$BULIG_CRED_DIR/worker.env" ||
      canary_drop "the canaries were $did, but worker.env could not be replaced and holds the old one: run set-secret.sh --canaries again" "$env_tmp"
  fi
  canary_ok "$(canary_get env)" && canary_ok "$(canary_get file)" ||
    die "$BULIG_CANARY_FILE is not as this kit writes it. Replace it on purpose: set-secret.sh --canaries --rotate"
  canary_sync_worker_env
  echo "canaries: $did ($BULIG_CANARY_FILE, root, 0600; values never shown)"
}

# install_root_file <dest>: stdin becomes <dest>, root-owned, 0644, in a folder root does not own (Postgres's config folders belong to
# postgres). Written to a root-owned temp file in /var/lib/bulig-checks first, copied beside the target with install -o root, then renamed
# over it with mv -T. A link at the target is refused (and checked again just before the rename).
install_root_file() {
  local dest="$1" dir tmp new
  dir="$(dirname "$dest")"
  [ -d "$dir" ] && [ ! -L "$dir" ] || die "$dir is missing (or is a link)"
  under_user_state "$dir" && die "$dir is inside a Bulig user's folder. Root never works there."
  [ ! -L "$dest" ] || die "$dest is a link. Not touching it."
  ensure_checks_dir
  tmp="$(mktemp -p "$BULIG_CHECKS_DIR" "conf.XXXXXX")"
  cat >"$tmp"
  chmod 0644 "$tmp"
  new="$dest.new.$$"
  if is_root; then install -o root -g root -m 0644 "$tmp" "$new"; else install -m 0644 "$tmp" "$new"; fi
  rm -f "$tmp"
  if [ -L "$dest" ]; then
    rm -f "$new"
    die "$dest became a link. Not touching it."
  fi
  mv -T "$new" "$dest"
}

# fence_extra_check <file>: dies unless the file holds at least one probe and every probe line is complete: expect (deny|known), sets (known
# names), a name, a kind (tcp|unix|abstract) and a target, with no <placeholder> left.
fence_extra_check() {
  local f="$1" line trimmed n=0 expect sets name kind target s seen=" "
  while IFS= read -r line || [ -n "$line" ]; do
    trimmed="${line#"${line%%[![:space:]]*}"}"
    case "$trimmed" in '' | '#'*) continue ;; esac
    read -r expect sets name kind target <<<"$line"
    case "$expect" in deny | known) ;; *) die "fence-extra-probes: '$expect' is not deny or known: $line" ;; esac
    for s in ${sets//,/ }; do
      case "$s" in worker | kernel | build | cli-worker | cli-kernel) ;; *) die "fence-extra-probes: '$s' is not a set name: $line" ;; esac
    done
    case "$kind" in tcp | unix | abstract) ;; *) die "fence-extra-probes: kind must be tcp, unix or abstract: $line" ;; esac
    [ -n "$name" ] && [ -n "$target" ] || die "fence-extra-probes: a probe needs five fields: $line"
    case "$line" in *'<'* | *'>'*) die "fence-extra-probes: a <placeholder> is still in: $line" ;; esac
    # A name is how the control result finds its probe, so it is plain and unique per set (a comma or a repeat would hide an activation flag).
    [[ "$name" =~ ^[A-Za-z0-9._-]{1,64}$ ]] || die "fence-extra-probes: a name may only hold letters, digits, dot, underscore and dash (1 to 64): $line"
    for s in ${sets//,/ }; do
      case "$seen" in *" $s/$name "*) die "fence-extra-probes: the name '$name' is used twice for the set $s: $line" ;; esac
      seen="$seen$s/$name "
    done
    n=$((n + 1))
  done <"$f"
  [ "$n" -gt 0 ] || die "fence-extra-probes: the file holds no probe"
}

# fence_extra_write: stdin becomes /etc/bulig/fence-extra-probes.txt (root, 0600, atomic) once it passes fence_extra_check.
fence_extra_write() {
  local tmp
  need_dir "$BULIG_CRED_DIR"
  tmp="$(mktemp "$BULIG_CRED_DIR/.fence-extra.XXXXXX")"
  chmod 600 "$tmp"
  cat >"$tmp"
  (fence_extra_check "$tmp") || { rm -f "$tmp"; exit 1; }
  if is_root; then chown -h root:root "$tmp"; fi
  mv "$tmp" "$BULIG_FENCE_EXTRA"
  echo "wrote $BULIG_FENCE_EXTRA ($(grep -cvE '^[[:space:]]*(#|$)' "$BULIG_FENCE_EXTRA") probes, root, 0600)"
}

# backup_key_write <NAME>: set one R2 setting in /etc/bulig/backup.env from stdin, keeping every other line. Known names only.
backup_key_write() {
  local name="$1" tmp value known=0 n file="$BULIG_BACKUP_ENV_FILE"
  for n in $BULIG_BACKUP_KEYS; do [ "$n" = "$name" ] && known=1; done
  [ "$known" -eq 1 ] || die "unknown backup setting '$name' (known: $BULIG_BACKUP_KEYS)"
  need_dir "$BULIG_CRED_DIR"
  value="$(cat)"
  value="${value%$'\n'}"
  [ -n "$value" ] || die "nothing on stdin"
  case "$value" in *$'\n'*) die "the value has more than one line" ;; esac
  tmp="$(mktemp "$BULIG_CRED_DIR/.backup-env.XXXXXX")"
  chmod 600 "$tmp"
  if [ -f "$file" ]; then grep -v "^${name}=" "$file" >"$tmp" || true; fi
  printf '%s=%s\n' "$name" "$value" >>"$tmp"
  if is_root; then chown -h root:root "$tmp"; fi
  mv "$tmp" "$file"
  echo "set $name in $file (${#value} characters)"
}

# watchdog_key_write <NAME>: set one watchdog setting in /etc/bulig/watchdog.env from stdin (root, 0600, atomic), keeping every other line.
# Known names only, one line each. The alert command may hold a token, so it goes in on stdin like any secret; only its length is printed.
watchdog_key_write() {
  local name="$1" tmp value known=0 n file="$BULIG_WATCHDOG_ENV_FILE"
  for n in $BULIG_WATCHDOG_KEYS; do [ "$n" = "$name" ] && known=1; done
  [ "$known" -eq 1 ] || die "unknown watchdog setting '$name' (known: $BULIG_WATCHDOG_KEYS)"
  need_dir "$BULIG_CRED_DIR"
  value="$(cat)"
  value="${value%$'\n'}"
  [ -n "$value" ] || die "nothing on stdin"
  case "$value" in *$'\n'*) die "the value has more than one line" ;; esac
  case "$name" in
    BULIG_WATCHDOG_UNIT) [[ "$value" =~ ^[A-Za-z0-9@._-]+\.service$ ]] || die "BULIG_WATCHDOG_UNIT is a service name, such as bulig.service" ;;
    BULIG_WATCHDOG_GRACE_S) [[ "$value" =~ ^[0-9]{1,3}$ ]] && [ "$value" -le 110 ] || die "BULIG_WATCHDOG_GRACE_S is a number of seconds from 0 to 110 (more would not fit the unit's time limit)" ;;
    BULIG_WATCHDOG_LABEL) [[ "$value" =~ ^[A-Za-z0-9._-]{1,32}$ ]] || die "BULIG_WATCHDOG_LABEL may hold letters, digits, dot, underscore and dash (1 to 32)" ;;
  esac
  tmp="$(mktemp "$BULIG_CRED_DIR/.watchdog-env.XXXXXX")"
  chmod 600 "$tmp"
  if [ -f "$file" ]; then grep -v "^${name}=" "$file" >"$tmp" || true; fi
  printf '%s=%s\n' "$name" "$value" >>"$tmp"
  if is_root; then chown -h root:root "$tmp"; fi
  mv "$tmp" "$file"
  echo "set $name in $file (${#value} characters)"
}

# In a unit that has LoadCredential=, the secret is in $CREDENTIALS_DIRECTORY. By hand, as root, it is in /etc/bulig.
cred_path() {
  local name="$1"
  if [ -n "${CREDENTIALS_DIRECTORY:-}" ] && [ -r "$CREDENTIALS_DIRECTORY/$name" ]; then echo "$CREDENTIALS_DIRECTORY/$name"; else echo "$BULIG_CRED_DIR/$name"; fi
}

# One field of a PGPASSFILE line: backslash and colon are escaped.
pgpass_escape() {
  printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/:/\\:/g'
}

# pg_url_port <file holding a postgres:// URL>: the port in that URL, or nothing if the file is unreadable or has none. health.sh uses it
# to check the Postgres the kernel really points at, not the one the kit would have made.
pg_url_port() {
  local url rest hostport port
  url="$(cat "$1" 2>/dev/null)" || return 0
  case "$url" in postgres://*) ;; *) return 0 ;; esac
  rest="${url#postgres://}"
  rest="${rest#*@}"
  hostport="${rest%%/*}"
  port="${hostport##*:}"
  case "$port" in '' | *[!0-9]*) return 0 ;; esac
  echo "$port"
}

# pg_passfile <url-credential-file> <dir>: build a PGPASSFILE (0600) in a private folder from a postgres://user:password@host:port/db
# URL, so the password never appears in a command line (ps shows every process's arguments). Prints the passfile path.
# Fields: host:port:database:user:password, with \ and : escaped.
pg_passfile() {
  local url_file="$1" dir="$2" url rest user pw hostport host port db out
  url="$(cat "$url_file")" || die "cannot read $url_file"
  case "$url" in postgres://*) ;; *) die "$url_file does not hold a postgres:// URL" ;; esac
  rest="${url#postgres://}"
  user="${rest%%:*}"
  rest="${rest#*:}"
  pw="${rest%%@*}"
  rest="${rest#*@}"
  hostport="${rest%%/*}"
  db="${rest#*/}"
  host="${hostport%:*}"
  port="${hostport##*:}"
  # A socket folder is written %2Fvar%2Frun%2Fpostgresql (or /var/run/postgresql) in the URL. libpq looks a socket connection up in the
  # passfile under the host name "localhost".
  case "$host" in %2[Ff]* | /*) host=localhost ;; esac
  [ -n "$user" ] && [ -n "$pw" ] && [ -n "$host" ] && [ -n "$port" ] && [ -n "$db" ] || die "$url_file is not postgres://user:password@host:port/db"
  out="$dir/pgpass"
  (umask 077 && printf '%s:%s:%s:%s:%s\n' "$(pgpass_escape "$host")" "$(pgpass_escape "$port")" "$(pgpass_escape "$db")" "$(pgpass_escape "$user")" "$(pgpass_escape "$pw")" >"$out")
  echo "$out"
}
