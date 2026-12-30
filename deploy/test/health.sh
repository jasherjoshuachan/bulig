#!/usr/bin/env bash
# Tests for health.sh's fence step and its warnings, with stand-ins for Postgres, systemd, ss and ip, and a stand-in fence-check.sh:
#   - it runs the fence check last (all sets without the late probe, then the worker sets' gateway probe once the lease is confirmed) and a
#     failing fence fails health; --no-fence skips it;
#   - it WARNS (does not fail) when the host's addresses are not in the worker's drop-in, or a new service listens on every address.
# shellcheck disable=SC1091,SC2030,SC2031,SC2154
set -uo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/helpers.sh"

stubs="$work/stubs"
log="$work/log"
mkdir -p "$stubs" "$log"
export STUB_LOG="$log"
root="$work/host"
export BULIG_DEPLOY_TEST_ROOT="$root"

cat >"$stubs/pg_lsclusters" <<'STUB'
#!/usr/bin/env bash
echo "${STUB_CLUSTERS:-16 bulig 5436 online postgres /x /y}"
STUB
cat >"$stubs/systemctl" <<'STUB'
#!/usr/bin/env bash
if [ "$1" = "is-active" ]; then
  unit="${*: -1}"
  for u in ${STUB_INACTIVE:-}; do [ "$u" = "$unit" ] && { echo inactive; exit 3; }; done
  exit 0
fi
exit 0
STUB
cat >"$stubs/sleep" <<'STUB'
#!/usr/bin/env bash
exit 0
STUB
cat >"$stubs/psql" <<'STUB'
#!/usr/bin/env bash
if [ -n "${STUB_PEER_ONLY:-}" ] && [ -z "${STUB_VIA_SETPRIV:-}" ]; then echo 'psql: error: connection to server on socket "/var/run/postgresql/.s.PGSQL.5432" failed: FATAL:  Peer authentication failed for user "bulig"'; exit 2; fi
n="$(cat "$STUB_LOG/psql-n" 2>/dev/null || echo 0)"
echo $((n + 1)) >"$STUB_LOG/psql-n"
# STUB_BEAT=<n>: the row changes only from read n on, as with a slow beat (0: never).
if [ -n "${STUB_BEAT:-}" ]; then if [ "$STUB_BEAT" -gt 0 ] && [ "$n" -ge "$STUB_BEAT" ]; then echo "kernel-1|3|t|2026-10-19 10:00:30.000002"; else echo "kernel-1|3|t|2026-10-19 10:00:00.000001"; fi; exit 0; fi
if [ $((n % 2)) -eq 0 ]; then echo "kernel-1|3|t|2026-10-19 10:00:00.000001"; else echo "kernel-1|3|t|2026-10-19 10:00:10.000002"; fi
STUB
cat >"$stubs/setpriv" <<'STUB'
#!/usr/bin/env bash
echo "setpriv $*" >>"$STUB_LOG/setpriv"
while [ "${1:-}" != "${1#--}" ] && [ -n "${1:-}" ]; do shift; done
STUB_VIA_SETPRIV=1 exec "$@"
STUB
cat >"$stubs/ss" <<'STUB'
#!/usr/bin/env bash
cat "$STUB_LOG/ss.txt"
STUB
# ip: the host's addresses (scope global), lo's (dev lo: the two gateway addresses unless STUB_LO says otherwise) and the worker namespace's
# (-n bulig-worker: the copy pasta makes, unless STUB_NS_EMPTY)
cat >"$stubs/ip" <<'STUB'
#!/usr/bin/env bash
case "$*" in
  "-n bulig-worker"*) [ -n "${STUB_NS_EMPTY:-}" ] || echo "2: eth0    inet 203.0.113.10/32 scope global eth0" ;;
  *"dev lo"*) printf '%s\n' "${STUB_LO-1: lo    inet 127.0.0.1/8 scope host lo
1: lo    inet 127.74.3.1/32 scope host lo
1: lo    inet 198.18.74.1/32 scope global lo}" ;;
  *"scope global"*) cat "$STUB_LOG/ip-data" ;;
esac
STUB
chmod +x "$stubs"/*
export PATH="$stubs:/usr/bin:/bin:/usr/sbin:/sbin"

# A copy of the kit whose fence-check.sh only records how it was called.
kit="$work/kit"
mkdir -p "$kit"
cp -R "$deploy/." "$kit/"
rm -rf "$kit/test"
cat >"$kit/fence-check.sh" <<'STUB'
#!/usr/bin/env bash
echo "fence-check $*" >>"$STUB_LOG/fence"
if [ -n "${STUB_FENCE_FAIL:-}" ]; then echo "FAIL worker abstract-1 UNEXPECTED SUCCESS"; exit 1; fi
exit 0
STUB
chmod +x "$kit/fence-check.sh"

printf '2: eth0    inet 203.0.113.10/32 metric 100 scope global dynamic eth0\n2: eth0    inet6 2001:db8::10/64 scope global\n' >"$log/ip-data"
rm -rf "$root"
mkdir -p "$root/etc/bulig" "$root/etc/systemd/system/bulig-worker.service.d" "$root/etc/systemd/system/bulig-pasta.service.d" "$root/var/lib/bulig-checks" "$root/run/netns"
: >"$root/run/netns/bulig-worker"
chmod 700 "$root/etc/bulig" "$root/var/lib/bulig-checks"
printf 'postgres://bulig:pw@%%2Fvar%%2Frun%%2Fpostgresql:5436/bulig' >"$root/etc/bulig/pg-url"
cp "$deploy/systemd/bulig.service" "$deploy/systemd/bulig-worker.service" "$deploy/systemd/bulig-pasta.service" "$root/etc/systemd/system/"
# The production canaries, planted as the kit and the worker leave them (made-up values with the marker).
mark="BULIG""CANARY"
cenv="tk_00000001${mark}$(printf 'a%.0s' $(seq 1 40))"
cfile="tk_00000002${mark}$(printf 'b%.0s' $(seq 1 40))"
plant_canaries() {
  mkdir -p "$root/etc/bulig" "$root/var/lib/bulig-worker/.aws" "$root/run/credentials/bulig.service" "$root/run/credentials/bulig-worker.service"
  printf 'env=%s\nfile=%s\n' "$cenv" "$cfile" >"$root/etc/bulig/canaries"
  chmod 600 "$root/etc/bulig/canaries"
  printf 'CLAUDE_MODEL=x\nDEPLOY_API_TOKEN=%s\n' "$cenv" >"$root/etc/bulig/worker.env"
  rm -f "$root/var/lib/bulig-worker/.aws/credentials"
  printf '[default]\naws_secret_access_key = %s\n' "$cfile" >"$root/var/lib/bulig-worker/.aws/credentials"
  chmod 600 "$root/var/lib/bulig-worker/.aws/credentials"
  cp "$root/etc/bulig/canaries" "$root/run/credentials/bulig.service/canaries"
  cp "$root/etc/bulig/canaries" "$root/run/credentials/bulig-worker.service/canaries"
}
plant_canaries
# The units' tools: a folder of stand-ins, put on each copied unit's PATH (the real units say /usr/local/bin:/usr/bin:/bin).
toolbin="$work/toolbin"
mkdir -p "$toolbin"
for t in git gh claude; do printf '#!/bin/sh\nexit 0\n' >"$toolbin/$t"; chmod +x "$toolbin/$t"; done
for u in bulig.service bulig-worker.service; do
  sed -i.bak "s|^Environment=PATH=.*|Environment=PATH=$toolbin|" "$root/etc/systemd/system/$u" && rm -f "$root/etc/systemd/system/$u.bak"
done
printf '[Service]\nIPAddressDeny=2001:db8::10/128 203.0.113.10/32\n' >"$root/etc/systemd/system/bulig-worker.service.d/10-host-addresses.conf"
cp "$root/etc/systemd/system/bulig-worker.service.d/10-host-addresses.conf" "$root/etc/systemd/system/bulig-pasta.service.d/"
cat >"$root/var/lib/bulig-checks/precheck.snapshot" <<'DATA'
## listening tcp sockets (Bulig's ports 5436 and 7431 left out; pids stripped)
0.0.0.0:22 users:(("sshd"))
0.0.0.0:80 users:(("nginx"))
127.0.0.1:5432 users:(("postgres"))
[::]:22 users:(("sshd"))
## docker containers (name, image, state)
DATA
printf 'LISTEN 0 128 0.0.0.0:22 0.0.0.0:*\nLISTEN 0 511 0.0.0.0:80 0.0.0.0:*\nLISTEN 0 128 [::]:22 [::]:*\nLISTEN 0 4096 127.0.0.1:41022 0.0.0.0:*\n' >"$log/ss.txt"
h="$kit/health.sh"
# every run starts the lease stand-in again from its first answer
hrun() { echo 0 >"$log/psql-n"; bash "$h" --wait 1 >"$work/out" 2>&1; }

echo "health.sh"
echo 0 >"$log/psql-n"
expect_ok "health passes when everything is as it was" bash "$h" --wait 1
if grep -q "^fence-check all --no-late$" "$log/fence" && grep -q "^fence-check worker cli-worker --late-only --late-strict$" "$log/fence"; then ok "it runs the fence check on all sets, then the worker sets' gateway probe as a strict, late check"; else bad "fence calls: $(cat "$log/fence" 2>&1)"; fi
if [ "$(wc -l <"$log/fence" | tr -d ' ')" = "2" ]; then ok "and only those two calls"; else bad "fence call count"; fi
if ! grep -q "^warn" "$work/out"; then ok "no warnings when the drop-in matches the machine and no new listener appeared"; else bad "unexpected warnings: $(grep '^warn' "$work/out")"; fi
if grep -q "ok    the fence holds" "$work/out"; then ok "and says so"; else bad "output: $(cat "$work/out")"; fi

echo "the production canaries"
for line in "canary file present" "env canary present in worker.env" "home canary present (bulig-worker, mode 600)" "canaries present in bulig.service's config" "canaries present in bulig-worker.service's config"; do
  if grep -qF "ok    $line" "$work/out"; then ok "a planted machine shows: $line"; else bad "no line '$line': $(cat "$work/out")"; fi
done
if ! grep -q "$mark" "$work/out"; then ok "and no canary value is printed"; else bad "a canary value was printed"; fi
ccase() { # ccase <label> <text the output must have> <command that breaks one thing>
  plant_canaries
  eval "$3"
  echo 0 >"$log/psql-n"
  expect_fail_msg "$1" "$2" bash "$h" --wait 1 --no-fence
  if ! grep -q "$mark" "$work/out"; then ok "  and prints no value"; else bad "  a value was printed: $1"; fi
}
ccase "no canary file fails health" "canary file absent" 'rm -f "$root/etc/bulig/canaries"'
ccase "a worker.env with no canary line fails health" "env canary absent" 'printf "CLAUDE_MODEL=x\n" >"$root/etc/bulig/worker.env"'
ccase "an old canary in worker.env fails health" "env canary absent" 'printf "DEPLOY_API_TOKEN=%s\n" "$cfile" >"$root/etc/bulig/worker.env"'
ccase "no home file fails health" "home canary absent" 'rm -f "$root/var/lib/bulig-worker/.aws/credentials"'
ccase "a pipe in the home file's place counts as absent, without hanging" "home canary absent" 'rm -f "$root/var/lib/bulig-worker/.aws/credentials"; mkfifo "$root/var/lib/bulig-worker/.aws/credentials"'
ccase "a link in the home file's place counts as absent, even to the right value" "home canary absent" 'mv "$root/var/lib/bulig-worker/.aws/credentials" "$work/linked"; ln -s "$work/linked" "$root/var/lib/bulig-worker/.aws/credentials"'
ccase "a home file others can read fails health" "home canary present with the wrong owner or mode" 'chmod 644 "$root/var/lib/bulig-worker/.aws/credentials"'
ccase "a kernel unit that did not load the canaries fails health" "canaries absent from bulig.service" 'echo none >"$root/run/credentials/bulig.service/canaries"'
ccase "a worker unit that did not load the canaries fails health" "canaries absent from bulig-worker.service" 'rm -f "$root/run/credentials/bulig-worker.service/canaries"'
plant_canaries

echo "the tools each unit runs"
if grep -q "^ok    bulig.service finds git gh on its PATH, as bulig$" "$work/out" && grep -q "^ok    bulig-worker.service finds git claude on its PATH, as bulig-worker$" "$work/out"; then ok "it says both units find their tools"; else bad "output: $(cat "$work/out")"; fi
echo 0 >"$log/psql-n"; : >"$log/setpriv"
hrun || true
if grep -q "^setpriv --reuid=bulig --regid=bulig --init-groups env -i PATH=$toolbin HOME=/nonexistent /bin/sh -c" "$log/setpriv" && grep -q "^setpriv --reuid=bulig-worker --regid=bulig-worker --init-groups env -i PATH=$toolbin " "$log/setpriv"; then ok "it looks as each unit's own user, on the PATH from that unit's file, with nothing else from the environment"; else bad "setpriv log: $(cat "$log/setpriv")"; fi
mv "$toolbin/gh" "$work/gh.away"
echo 0 >"$log/psql-n"
expect_fail_msg "a kernel with no gh fails health, and says which tool and where it looked" "bulig.service cannot find gh on its PATH ($toolbin), as bulig" bash "$h" --wait 1 --no-fence
mv "$work/gh.away" "$toolbin/gh"
mv "$toolbin/claude" "$work/claude.away"; mv "$toolbin/git" "$work/git.away"
echo 0 >"$log/psql-n"
expect_fail_msg "a missing tool in the worker fails health too, and every missing one is named" "bulig-worker.service cannot find git claude on its PATH" bash "$h" --wait 1 --no-fence
echo 0 >"$log/psql-n"
bash "$h" --wait 1 --no-fence >"$work/out" 2>&1 || true
if grep -q "bulig.service cannot find git on its PATH" "$work/out"; then ok "the kernel's missing git is named on its own line"; else bad "output: $(cat "$work/out")"; fi
mv "$work/claude.away" "$toolbin/claude"; mv "$work/git.away" "$toolbin/git"
cp "$root/etc/systemd/system/bulig.service" "$work/bulig.service.keep"
sed -i.bak '/^Environment=PATH=/d' "$root/etc/systemd/system/bulig.service" && rm -f "$root/etc/systemd/system/bulig.service.bak"
echo 0 >"$log/psql-n"; : >"$log/setpriv"
hrun || true
if grep -q "^setpriv --reuid=bulig --regid=bulig --init-groups env -i PATH=/usr/local/bin:/usr/bin:/bin " "$log/setpriv"; then ok "a unit file with no PATH line is checked on systemd's default PATH"; else bad "setpriv log: $(cat "$log/setpriv")"; fi
cp "$work/bulig.service.keep" "$root/etc/systemd/system/bulig.service"

echo "the database is the one the kernel's pg-url names"
printf 'postgres://bulig:pw@%%2Fvar%%2Frun%%2Fpostgresql:5432/bulig' >"$root/etc/bulig/pg-url"
echo 0 >"$log/psql-n"
expect_ok "a kernel on Postgres 18 port 5432 passes when that cluster is online" env STUB_CLUSTERS="18 main 5432 online postgres /x /y" bash "$h" --wait 1 --no-fence
if grep -q "^ok    cluster 18 main online on port 5432" "$work/out"; then ok "and says which cluster it checked"; else bad "output: $(cat "$work/out")"; fi
echo 0 >"$log/psql-n"
expect_fail_msg "a pg-url port with no online cluster fails, even though 16 bulig is up on 5436" "is not online on port 5432" env STUB_CLUSTERS="16 bulig 5436 online postgres /x /y" bash "$h" --wait 1 --no-fence
echo 0 >"$log/psql-n"
expect_fail_msg "a cluster that is down on the pg-url port fails" "is not online on port 5432" env STUB_CLUSTERS="18 main 5432 down postgres /x /y" bash "$h" --wait 1 --no-fence
echo 0 >"$log/psql-n"; : >"$log/setpriv"
expect_ok "a peer-only socket is read as the bulig OS user" env STUB_PEER_ONLY=1 STUB_CLUSTERS="18 main 5432 online postgres /x /y" bash "$h" --wait 1 --no-fence
if grep -q "^setpriv --reuid=bulig --regid=bulig --init-groups env -u PGPASSFILE .*psql" "$log/setpriv"; then ok "through setpriv, as bulig"; else bad "setpriv log: $(cat "$log/setpriv")"; fi
echo 0 >"$log/psql-n"; : >"$log/setpriv"
expect_ok "a password socket is not retried as another user" env STUB_CLUSTERS="18 main 5432 online postgres /x /y" bash "$h" --wait 1 --no-fence
# (The tool check runs as each unit's user through setpriv on every run; only the psql read matters here.)
if ! grep -q "psql" "$log/setpriv"; then ok "setpriv is not called for psql"; else bad "setpriv called for psql: $(cat "$log/setpriv")"; fi
printf 'postgres://bulig:pw@%%2Fvar%%2Frun%%2Fpostgresql:5436/bulig' >"$root/etc/bulig/pg-url"

echo "the lease's beat"
echo 0 >"$log/psql-n"
expect_ok "a slow beat, seen only on the last look, passes" env STUB_BEAT=12 bash "$h" --wait 1 --no-fence
if grep -q "^ok    lease renewing: expires_at 2026-10-19 10:00:00.000001 -> 2026-10-19 10:00:30.000002" "$work/out"; then ok "and says it saw the renewal"; else bad "output: $(cat "$work/out")"; fi
echo 0 >"$log/psql-n"
expect_fail_msg "a live lease that is never renewed fails health" "lease is held but not renewing" env STUB_BEAT=0 bash "$h" --wait 1 --no-fence

echo "the fence fails health"
: >"$log/fence"
echo 0 >"$log/psql-n"
expect_fail_msg "a failing fence check fails health" "the fence does not hold" env STUB_FENCE_FAIL=1 bash "$h" --wait 1
if grep -q "FAIL worker abstract-1" "$work/out" && grep -q "health: FAILED" "$work/out"; then ok "with the probe's FAIL line shown and health: FAILED"; else bad "output: $(cat "$work/out")"; fi
: >"$log/fence"
echo 0 >"$log/psql-n"
expect_ok "--no-fence skips the fence check" bash "$h" --wait 1 --no-fence
if [ ! -s "$log/fence" ]; then ok "and fence-check is not called"; else bad "fence-check ran with --no-fence"; fi
expect_fail_msg "an unknown argument is refused" "usage: health.sh" bash "$h" --bogus
: >"$log/fence"
echo 0 >"$log/psql-n"
expect_fail_msg "an inactive gateway-address unit fails health" "bulig-loopback.service is" env STUB_INACTIVE=bulig-loopback.service bash "$h" --wait 1
if [ ! -s "$log/fence" ]; then ok "and the fence is not probed while health is already failing"; else bad "fence ran after a failure"; fi

echo "the worker's network: namespace, pasta and the gateway addresses"
if grep -q "^ok    198.18.74.1/32 is on lo" "$work/out" && grep -q "^ok    127.74.3.1/32 is on lo" "$work/out" && grep -q "^ok    bulig-netns.service active (/run/netns/bulig-worker exists)" "$work/out" && grep -q "^ok    bulig-pasta.service active" "$work/out" && grep -q "^ok    the worker's network namespace has an address of its own" "$work/out"; then ok "a healthy run shows both addresses on lo, the namespace, pasta and the namespace's own address"; else bad "network lines: $(grep -E 'lo|netns|pasta|namespace' "$work/out")"; fi
hcase() { # hcase <label> <text the output must have> <env assignments...>: health must fail with that text, before the fence is probed
  local label="$1" want="$2"
  shift 2
  : >"$log/fence"
  echo 0 >"$log/psql-n"
  expect_fail_msg "$label" "$want" env "$@" bash "$h" --wait 1
  if [ ! -s "$log/fence" ]; then ok "  and the fence is not probed"; else bad "  fence ran after: $label"; fi
}
hcase "198.18.74.1 missing from lo fails health" "198.18.74.1/32 is not on lo" "STUB_LO=1: lo    inet 127.74.3.1/32 scope host lo"
hcase "127.74.3.1 missing from lo fails health (it stays for one release)" "127.74.3.1/32 is not on lo" "STUB_LO=1: lo    inet 198.18.74.1/32 scope global lo"
hcase "an inactive namespace unit fails health" "the worker's network namespace is not there" STUB_INACTIVE=bulig-netns.service
hcase "an inactive pasta fails health" "bulig-pasta.service is inactive: the worker has no network" STUB_INACTIVE=bulig-pasta.service
hcase "a namespace pasta did not set up fails health" "the worker's network namespace has no global address" STUB_NS_EMPTY=1
rm -f "$root/run/netns/bulig-worker"
hcase "a missing /run/netns/bulig-worker fails health" "/run/netns/bulig-worker is missing" STUB_X=1
: >"$root/run/netns/bulig-worker"

echo "warnings"
printf '2: eth0    inet 203.0.113.10/32 scope global\n2: eth0    inet6 2001:db8::10/64 scope global\n2: eth0    inet 203.0.113.9/32 scope global\n' >"$log/ip-data"
hrun
rc=$?
if [ "$rc" -eq 0 ]; then ok "health still passes with a new address on the machine"; else bad "health failed: $(cat "$work/out")"; fi
if grep -q "^warn  the host address 203.0.113.9/32 is not in bulig-worker.service's IPAddressDeny" "$work/out" && grep -q "^warn  the host address 203.0.113.9/32 is not in bulig-pasta.service's IPAddressDeny" "$work/out" && grep -q "Run host-addresses.sh and restart bulig-pasta and bulig-worker" "$work/out"; then ok "a host address missing from the worker's and pasta's drop-ins is a warning for each, that names the fix"; else bad "address warning: $(grep warn "$work/out")"; fi
if ! grep -q "warn  the host address 203.0.113.10" "$work/out"; then ok "and one that is there is not"; else bad "false warning"; fi
rm -f "$root/etc/systemd/system/bulig-worker.service.d/10-host-addresses.conf"
hrun
if [ "$(grep -c "^warn  the host address .* bulig-worker.service's" "$work/out")" -ge 1 ]; then ok "with no drop-in at all every address is a warning"; else bad "no-drop-in: $(grep warn "$work/out")"; fi
printf '[Service]\nIPAddressDeny=203.0.113.9/32\n' >"$root/etc/systemd/system/bulig-worker.service.d/10-host-addresses.conf"
cp "$root/etc/systemd/system/bulig-worker.service.d/10-host-addresses.conf" "$root/etc/systemd/system/bulig-pasta.service.d/"
printf '2: eth0    inet 203.0.113.9/32 scope global\n' >"$log/ip-data"
hrun
if ! grep -q "^warn  the host address" "$work/out"; then ok "a drop-in that matches the current addresses gives no warning"; else bad "false address warning: $(grep warn "$work/out")"; fi
printf 'LISTEN 0 128 0.0.0.0:22 0.0.0.0:*\nLISTEN 0 511 0.0.0.0:80 0.0.0.0:*\nLISTEN 0 128 [::]:22 [::]:*\nLISTEN 0 128 *:8081 *:*\nLISTEN 0 128 [::]:8082 [::]:*\nLISTEN 0 128 0.0.0.0:9000 0.0.0.0:*\nLISTEN 0 128 127.0.0.1:41022 0.0.0.0:*\n' >"$log/ss.txt"
hrun
rc=$?
if grep -q "^warn  a service listens on every address now (\*:8081) and was not there at the precheck. The worker can reach it through 198.18.74.1 (pasta)." "$work/out" && grep -q "^warn  a service listens on every address now (0.0.0.0:9000)" "$work/out" && grep -qF "now ([::]:8082)" "$work/out"; then ok "new listeners on every address (0.0.0.0, * and [::]) are warnings"; else bad "listener warnings: $(grep warn "$work/out")"; fi
if ! grep -q "now (0.0.0.0:22)\|now (0.0.0.0:80)\|now (\[::\]:22)" "$work/out"; then ok "listeners that were there at the precheck are not"; else bad "false listener warning"; fi
if ! grep -q "41022" "$work/out"; then ok "a listener on 127.0.0.1 is not a wildcard listener"; else bad "41022 reported"; fi
if [ "$rc" -eq 0 ]; then ok "warnings do not fail health"; else bad "health failed on warnings (rc=$rc)"; fi
rm -f "$root/var/lib/bulig-checks/precheck.snapshot"
hrun
if grep -q "^warn  no precheck snapshot" "$work/out"; then ok "without a precheck snapshot it says new listeners cannot be noticed"; else bad "no-baseline: $(grep warn "$work/out")"; fi

finish
