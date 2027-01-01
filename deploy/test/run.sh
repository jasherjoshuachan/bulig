#!/usr/bin/env bash
# Tests for the deploy kit that can run on the Mac (no root, no server):
#   1. set-secret.sh, precheck.sh and postcheck.sh refuse anything but their fixed files, and never create or re-mode a folder.
#   2. the snapshot ignores Bulig's own changes and catches changes to everything else it lists, end to end through precheck/postcheck.
#   Then the other suites: drill.sh (backup and restore drill), release.sh (the server half of a release), setup.sh (the setup scripts and
#   the root-folder guards), watchdog.sh (the watchdog's checks, alerts and debounce) and invariant.sh (root never writes inside a Bulig
#   user's folder).
# usage: bash deploy/test/run.sh        Exit 0 only if every check passes.
# The scripts run against a throwaway folder (BULIG_DEPLOY_TEST_ROOT) and fake system tools; nothing real is touched.
# shellcheck disable=SC1091,SC2030,SC2031,SC2154
set -uo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/helpers.sh"
export BULIG_TEST_FAILS="$work/fails"

# ---------- 1. set-secret.sh ----------
echo "set-secret.sh"
root="$work/root1"
mkdir -p "$root/etc/bulig" "$root/tmp"
chmod 755 "$root/etc" "$root/tmp"
chmod 700 "$root/etc/bulig"
export BULIG_DEPLOY_TEST_ROOT="$root"
ss="$deploy/set-secret.sh"

expect_ok "credential pg-url is written" bash -c "printf 'postgres://bulig:x@127.0.0.1:5436/bulig\n' | '$ss' --credential pg-url"
if [ "$(cat "$root/etc/bulig/pg-url")" = "postgres://bulig:x@127.0.0.1:5436/bulig" ]; then ok "the value is stored without the newline"; else bad "pg-url content"; fi
if [ "$(mode "$root/etc/bulig/pg-url")" = "600" ]; then ok "the file is mode 600"; else bad "pg-url mode is $(mode "$root/etc/bulig/pg-url")"; fi
# /etc/bulig exists here and pg-url was just written with the same command, so each refusal below is about the name or the arguments only.
expect_fail_msg "unknown credential name is refused" "unknown credential 'bogus'" bash -c "echo v | '$ss' --credential bogus"
expect_fail_msg "a path-like credential name is refused" "unknown credential '../../tmp/evil'" bash -c "echo v | '$ss' --credential ../../tmp/evil"
expect_fail_msg "an absolute path as the name is refused" "unknown credential '/tmp/evil'" bash -c "echo v | '$ss' --credential /tmp/evil"
expect_fail_msg "an old-style NAME FILE call is refused" "usage: set-secret.sh" bash -c "echo v | '$ss' R2_BUCKET '$root/tmp/evil'"
expect_fail_msg "a third argument is refused" "usage: set-secret.sh" bash -c "echo v | '$ss' --credential pg-url '$root/tmp/evil'"
expect_fail_msg "no arguments is refused" "usage: set-secret.sh" bash -c "echo v | '$ss'"
for n in pg-url gh-token worker-tokens claude-token worker-token github-read-token drill-pw telegram-token; do
  expect_ok "the known credential $n is accepted" bash -c "echo v | '$ss' --credential $n"
done
expect_ok "backup key R2_BUCKET is written" bash -c "echo mybucket | '$ss' --backup-key R2_BUCKET"
expect_ok "a second backup key keeps the first" bash -c "echo https://x.example | '$ss' --backup-key R2_ENDPOINT"
if grep -qx 'R2_BUCKET=mybucket' "$root/etc/bulig/backup.env" && grep -qx 'R2_ENDPOINT=https://x.example' "$root/etc/bulig/backup.env"; then ok "both backup keys are in the file"; else bad "backup.env content"; fi
expect_ok "setting a key again replaces it" bash -c "echo other | '$ss' --backup-key R2_BUCKET"
if [ "$(grep -c '^R2_BUCKET=' "$root/etc/bulig/backup.env")" = "1" ] && grep -qx 'R2_BUCKET=other' "$root/etc/bulig/backup.env"; then ok "one R2_BUCKET line, new value"; else bad "R2_BUCKET replace"; fi
expect_fail_msg "an unknown backup key is refused" "unknown backup setting 'PATH'" bash -c "echo v | '$ss' --backup-key PATH"
expect_fail_msg "a multi-line backup value is refused" "more than one line" bash -c "printf 'a\nb\n' | '$ss' --backup-key R2_BUCKET"
# the watchdog's settings: the alert command goes in on stdin (it may hold a token) and only its length is printed
alert_cmd='curl -fsS --data-urlencode text@- https://alerts.example.invalid/<token>'
expect_ok "the watchdog's alert command is written" bash -c "printf '%s\n' '$alert_cmd' | '$ss' --watchdog-key BULIG_WATCHDOG_ALERT"
if grep -qxF "BULIG_WATCHDOG_ALERT=$alert_cmd" "$root/etc/bulig/watchdog.env" && [ "$(mode "$root/etc/bulig/watchdog.env")" = "600" ]; then ok "watchdog.env holds the command as one line, mode 600"; else bad "watchdog.env: $(cat "$root/etc/bulig/watchdog.env")"; fi
if ! grep -qF "alerts.example.invalid" "$work/out"; then ok "and set-secret printed its length, not the command"; else bad "set-secret printed the alert command"; fi
expect_ok "a second watchdog setting keeps the first" bash -c "echo 90 | '$ss' --watchdog-key BULIG_WATCHDOG_GRACE_S"
if grep -qxF "BULIG_WATCHDOG_ALERT=$alert_cmd" "$root/etc/bulig/watchdog.env" && grep -qx 'BULIG_WATCHDOG_GRACE_S=90' "$root/etc/bulig/watchdog.env"; then ok "both watchdog settings are in the file"; else bad "watchdog.env content: $(cat "$root/etc/bulig/watchdog.env")"; fi
expect_fail_msg "an unknown watchdog setting is refused" "unknown watchdog setting 'PATH'" bash -c "echo v | '$ss' --watchdog-key PATH"
expect_fail_msg "a grace that is not a number is refused" "number of seconds" bash -c "echo soon | '$ss' --watchdog-key BULIG_WATCHDOG_GRACE_S"
expect_fail_msg "a grace longer than the unit's 3 minutes allow is refused" "from 0 to 110" bash -c "echo 120 | '$ss' --watchdog-key BULIG_WATCHDOG_GRACE_S"
expect_fail_msg "a unit that is not a service name is refused" "a service name" bash -c "echo 'bulig.service; rm -rf /' | '$ss' --watchdog-key BULIG_WATCHDOG_UNIT"
expect_fail_msg "a label with a space is refused" "BULIG_WATCHDOG_LABEL may hold" bash -c "echo 'my host' | '$ss' --watchdog-key BULIG_WATCHDOG_LABEL"
expect_fail_msg "a multi-line alert command is refused" "more than one line" bash -c "printf 'a\nb\n' | '$ss' --watchdog-key BULIG_WATCHDOG_ALERT"
expect_fail_msg "an empty alert command is refused" "nothing on stdin" bash -c "printf '' | '$ss' --watchdog-key BULIG_WATCHDOG_ALERT"
if [ -z "$(ls -A "$root/tmp")" ]; then ok "nothing was written to the fake /tmp"; else bad "the fake /tmp has files: $(ls -A "$root/tmp")"; fi
if [ "$(mode "$root/etc")" = "755" ] && [ "$(mode "$root/etc/bulig")" = "700" ]; then ok "folder modes are unchanged"; else bad "a folder mode changed"; fi
if [ -z "$(find "$root/etc/bulig" -name '.*' -type f)" ]; then ok "no temp files left behind"; else bad "temp files left in $root/etc/bulig"; fi

rm -rf "$root/etc/bulig"
expect_fail_msg "a missing /etc/bulig is refused" "is missing" bash -c "echo v | '$ss' --credential pg-url"
if [ ! -e "$root/etc/bulig" ]; then ok "and it was not created"; else bad "/etc/bulig was created"; fi

# ---------- 1b. passfile ----------
echo "pg_passfile"
mkdir -p "$work/pw"
printf 'postgres://bulig:ab:c\\d@127.0.0.1:5436/bulig' >"$work/pw/url"
pf="$(. "$deploy/lib/common.sh"; pg_passfile "$work/pw/url" "$work/pw")"
if [ "$(cat "$pf")" = '127.0.0.1:5436:bulig:bulig:ab\:c\\d' ]; then ok "the password line has the host, port, db and user, with : and backslash escaped"; else bad "passfile content: $(cat "$pf")"; fi
printf 'postgres://bulig:pw1@%%2Fvar%%2Frun%%2Fpostgresql:5436/bulig' >"$work/pw/sock"
pf2="$(. "$deploy/lib/common.sh"; pg_passfile "$work/pw/sock" "$work/pw")"
if [ "$(cat "$pf2")" = 'localhost:5436:bulig:bulig:pw1' ]; then ok "a socket-folder URL gives the host localhost, which is what libpq looks up for a unix socket"; else bad "socket passfile: $(cat "$pf2")"; fi
if [ "$(mode "$pf")" = "600" ]; then ok "the passfile is mode 600"; else bad "passfile mode $(mode "$pf")"; fi
printf 'mysql://x:y@h:1/d' >"$work/pw/bad"
expect_fail "a URL that is not postgres:// is refused" bash -c ". '$deploy/lib/common.sh'; pg_passfile '$work/pw/bad' '$work/pw'"
if grep -nE 'pg_dump|pg_restore|psql' "$deploy"/backup-postgres.sh "$deploy"/restore-drill.sh "$deploy"/health.sh | grep -E 'postgres(ql)?://|pg_url|BULIG_PG_URL'; then bad "a script puts the database URL on a command line"; else ok "no script passes the database URL to a postgres tool"; fi

# ---------- 1c. worker tokens ----------
echo "worker tokens"
root="$work/root-wt"
mkdir -p "$root/etc/bulig"
chmod 700 "$root/etc/bulig"
export BULIG_DEPLOY_TEST_ROOT="$root"
tok_a="$(printf 'a%.0s' $(seq 1 40))"
tok_b="$(printf 'b%.0s' $(seq 1 40))"
expect_ok "the vps worker token is written" bash -c "printf '%s\n' '$tok_a' | '$ss' --worker-token vps"
if [ "$(cat "$root/etc/bulig/worker-token")" = "$tok_a" ] && grep -qx "vps=$tok_a" "$root/etc/bulig/worker-tokens"; then ok "the worker has its own token and the kernel has the same one in its table"; else bad "worker token files"; fi
expect_ok "another worker's token is added" bash -c "printf '%s' '$tok_b' | '$ss' --worker-token mac"
if grep -qx "vps=$tok_a" "$root/etc/bulig/worker-tokens" && grep -qx "mac=$tok_b" "$root/etc/bulig/worker-tokens" && [ "$(cat "$root/etc/bulig/worker-token")" = "$tok_a" ]; then ok "the first line and the worker's own token are kept"; else bad "worker-tokens after adding mac"; fi
expect_ok "setting a worker's token again replaces its line" bash -c "printf '%s' '$tok_b' | '$ss' --worker-token vps"
if [ "$(grep -c '^vps=' "$root/etc/bulig/worker-tokens")" = "1" ] && grep -qx "vps=$tok_b" "$root/etc/bulig/worker-tokens"; then ok "one vps line, new token"; else bad "vps replace"; fi
if [ "$(mode "$root/etc/bulig/worker-tokens")" = "600" ] && [ "$(mode "$root/etc/bulig/worker-token")" = "600" ]; then ok "both files are mode 600"; else bad "worker token modes"; fi
expect_fail_msg "a short token is refused" "32 to 128 characters" bash -c "echo short | '$ss' --worker-token mac"
expect_fail_msg "a worker id with a slash is refused" "worker id" bash -c "printf '%s' '$tok_a' | '$ss' --worker-token '../x'"
expect_fail_msg "a token with a newline in the middle is refused" "32 to 128 characters" bash -c "printf '%s\n%s' '$tok_a' '$tok_b' | '$ss' --worker-token mac"

# the worker's repositories
good_env='BULIG_WORKER_REPOS=--repo /var/lib/bulig/repos/sandbox=/var/lib/bulig-worker/work/sandbox'
expect_ok "worker.env takes one repository" bash -c "echo '$good_env' | '$ss' --worker-env"
if [ "$(cat "$root/etc/bulig/worker.env")" = "$good_env" ] && [ "$(mode "$root/etc/bulig/worker.env")" = "600" ]; then ok "worker.env holds that line, mode 600"; else bad "worker.env: $(cat "$root/etc/bulig/worker.env")"; fi
expect_ok "worker.env takes two repositories" bash -c "echo '$good_env --repo /var/lib/bulig/repos/b=/var/lib/bulig-worker/work/b' | '$ss' --worker-env"
expect_fail_msg "worker.env refuses another variable" "worker.env holds one line" bash -c "echo 'PATH=/tmp' | '$ss' --worker-env"
expect_fail_msg "worker.env refuses another variable name even with a good repository" "worker.env holds one line" bash -c "echo 'PATH=--repo /var/lib/bulig/repos/a=/var/lib/bulig-worker/work/a' | '$ss' --worker-env"
expect_fail_msg "worker.env refuses a clone outside the worker's work folder" "worker.env holds one line" bash -c "echo 'BULIG_WORKER_REPOS=--repo /var/lib/bulig/repos/a=/etc/a' | '$ss' --worker-env"
expect_fail_msg "worker.env refuses a kernel path outside the repos folder" "worker.env holds one line" bash -c "echo 'BULIG_WORKER_REPOS=--repo /etc/a=/var/lib/bulig-worker/work/a' | '$ss' --worker-env"
expect_fail_msg "worker.env refuses .. in a path" "no .. in a repository path" bash -c "echo 'BULIG_WORKER_REPOS=--repo /var/lib/bulig/repos/../../../etc=/var/lib/bulig-worker/work/a' | '$ss' --worker-env"
expect_fail_msg "worker.env refuses a second line" "more than one line" bash -c "printf '%s\n%s\n' '$good_env' 'X=1' | '$ss' --worker-env"
expect_fail_msg "worker.env refuses a stray argument" "usage: set-secret.sh" bash -c "echo '$good_env' | '$ss' --worker-env /tmp/x"
# the production canaries (ADR 0017): made here, root-only, never printed, kept across runs
canf="$root/etc/bulig/canaries"
mark="BULIG""CANARY"
value_of() { sed -n "s/^$1=//p" "$canf"; }
printf 'CLAUDE_MODEL=x\n' >"$root/etc/bulig/worker.env"
expect_ok "set-secret --canaries creates the canaries" bash "$ss" --canaries
envc="$(value_of env)" filec="$(value_of file)"
if [[ "$envc" =~ ^tk_[0-9a-f]{8}${mark}[0-9a-f]{40}$ && "$filec" =~ ^tk_[0-9a-f]{8}${mark}[0-9a-f]{40}$ && "$envc" != "$filec" ]] && [ "$(mode "$canf")" = "600" ]; then ok "two different random values that carry the marker, mode 600"; else bad "canary file shape or mode ($(mode "$canf"))"; fi
if ! grep -q "$mark" "$work/out"; then ok "and no value was printed"; else bad "set-secret printed a canary"; fi
if grep -qx "DEPLOY_API_TOKEN=$envc" "$root/etc/bulig/worker.env" && grep -qx 'CLAUDE_MODEL=x' "$root/etc/bulig/worker.env"; then ok "worker.env gets the env canary and keeps its other lines"; else bad "worker.env after --canaries"; fi
expect_ok "a second --canaries run is fine" bash "$ss" --canaries
if [ "$(value_of env)" = "$envc" ] && [ "$(value_of file)" = "$filec" ]; then ok "and does not rotate them"; else bad "a second run rotated the canaries"; fi
expect_ok "worker.env written again keeps the canary line" bash -c "echo '$good_env' | '$ss' --worker-env"
if grep -qx "DEPLOY_API_TOKEN=$envc" "$root/etc/bulig/worker.env" && [ "$(grep -c '^DEPLOY_API_TOKEN=' "$root/etc/bulig/worker.env")" = 1 ]; then ok "exactly one canary line after --worker-env"; else bad "canary line after --worker-env"; fi
expect_ok "--canaries --rotate makes new ones" bash "$ss" --canaries --rotate
if [ "$(value_of env)" != "$envc" ] && [ "$(value_of file)" != "$filec" ] && grep -qx "DEPLOY_API_TOKEN=$(value_of env)" "$root/etc/bulig/worker.env" && ! grep -qF "$envc" "$root/etc/bulig/worker.env"; then ok "both rotated, and worker.env follows"; else bad "rotate"; fi
if ! grep -q "$mark" "$work/out" && grep -q "systemctl restart bulig.service bulig-worker.service" "$work/out"; then ok "it says to restart the units, and prints no value"; else bad "rotate output"; fi
expect_fail_msg "--canaries refuses another argument" "usage: set-secret.sh" bash "$ss" --canaries --force
# A write that fails part way (a full disk) must leave both files as they were, fail the step, leave no temp file and print no value. Each
# case runs the two ways the kit does: set-secret.sh, and the release's subshell, where `|| return 1` switches `set -e` off.
# The full disk is a file size limit: `ulimit -f <KB>`, with its signal ignored so the write gets an error, as it would on a full disk.
fbin="$work/failing"
mkdir -p "$fbin"
cenv="$root/etc/bulig/worker.env"
as_release="$work/as-release.sh"
printf '%s\n' 'set -euo pipefail' ". '$deploy/lib/common.sh'" 'step() { (canaries_ensure "$@") || return 1; }' 'if step "$@"; then exit 0; else exit 1; fi' >"$as_release"
canary_case() { # canary_case <label> <KB limit or unlimited> <stub "<command> <body>" to put first on PATH, or -> <arguments...>
  local label="$1" limit="$2" stub="$3" way rc before after
  shift 3
  for way in "$ss --canaries" "$as_release"; do
    before="$(cat "$canf" "$cenv" 2>/dev/null | cksum)$(ls "$canf" 2>/dev/null)"
    # (through a pipe: the limit is on files, and the output is one)
    (
      trap '' XFSZ
      if [ "$stub" != - ]; then
        printf '#!/bin/sh\n%s\n' "${stub#* }" >"$fbin/${stub%% *}"
        chmod +x "$fbin/${stub%% *}"
        PATH="$fbin:$PATH"
      fi
      ulimit -f "$limit"
      # shellcheck disable=SC2086
      bash $way "$@" 2>&1
    ) | cat >"$work/out"
    rc="${PIPESTATUS[0]}"
    rm -f "$fbin"/*
    after="$(cat "$canf" "$cenv" 2>/dev/null | cksum)$(ls "$canf" 2>/dev/null)"
    if [ "$rc" -ne 0 ] && [ "$before" = "$after" ] && [ -z "$(find "$root/etc/bulig" -name '.*' -type f)" ] && ! grep -q "$mark" "$work/out"; then
      ok "$label (${way##*/}): fails, both files as they were, no temp file, no value printed"
    else
      bad "$label (${way##*/}): rc $rc, files $([ "$before" = "$after" ] && echo same || echo CHANGED), left: $(find "$root/etc/bulig" -name '.*' -type f): $(head -c 300 "$work/out" | sed "s/$mark/<marker>/g")"
    fi
    if [ "$before" != "$after" ]; then restore_canaries; fi
    find "$root/etc/bulig" -name '.*' -type f -delete
  done
}
restore_canaries() { cp "$work/canaries.good" "$canf"; cp "$work/worker-env.good" "$cenv"; }
filler() { printf '# %*s\n' "$1" '' | tr ' ' x; } # a comment line of about <n> characters
set_worker_env() { # set_worker_env <bytes of other lines, about>: with the current env canary first
  { printf 'DEPLOY_API_TOKEN=%s\n' "$(value_of env)"; filler "$1"; printf 'CLAUDE_MODEL=x\n'; } >"$cenv"
  cp "$cenv" "$work/worker-env.good"
}
cp "$canf" "$work/canaries.good"
set_worker_env 100
canary_case "a rotation with no room for the new canary file" 0 - --rotate
canary_case "a rotation whose random bytes cannot be read" unlimited 'od exit 1' --rotate
canary_case "a rotation with no temp file" unlimited 'mktemp exit 1' --rotate
canary_case "a rotation that cannot rename" unlimited 'mv exit 1' --rotate
set_worker_env 2000
canary_case "a rotation with room for the canary file but not for worker.env" 1 - --rotate
set_worker_env 960
canary_case "a rotation with no room for worker.env's last line" 1 - --rotate
{ filler 2000; printf 'DEPLOY_API_TOKEN=old\n'; } >"$cenv"
cp "$cenv" "$work/worker-env.good"
canary_case "a sync of worker.env with no room" 1 -
# One line that fails to be written while the later ones go through: exported, this stands in for the shell's own printf in both ways.
printf() { case "${2:-}" in "#xxx"*) return 1 ;; esac; builtin printf "$@"; }
export -f printf
canary_case "a sync of worker.env that loses one line" unlimited -
export -fn printf
unset -f printf
rm -f "$cenv"
canary_case "a rotation with no room and no worker.env to write" 0 - --rotate
# The two renames cannot be one step. If only the second fails, the step still fails and says what to run, and running it puts it right.
restore_canaries
printf '#!/bin/sh\ncase "$2" in */worker.env) exit 1 ;; esac\nexec /bin/mv "$@"\n' >"$fbin/mv"
chmod +x "$fbin/mv"
expect_fail_msg "a rotation that cannot rename worker.env fails and says what to run" "run set-secret.sh --canaries again" env PATH="$fbin:$PATH" bash "$ss" --canaries --rotate
rm -f "$fbin/mv"
if [ -z "$(find "$root/etc/bulig" -name '.*' -type f)" ]; then ok "and leaves no temp file"; else bad "temp files left after a failed rename"; fi
expect_ok "and that command puts it right" bash "$ss" --canaries
if grep -qx "DEPLOY_API_TOKEN=$(value_of env)" "$cenv"; then ok "worker.env holds the current canary again"; else bad "worker.env after the second rename failed"; fi
# --worker-env writes the repositories first and the canary line after. If the second write fails, the message must not say nothing changed.
printf '#!/bin/sh\ngrep -q "^DEPLOY_API_TOKEN=" "$1" && exit 1\nexec /bin/mv "$@"\n' >"$fbin/mv"
chmod +x "$fbin/mv"
expect_fail_msg "--worker-env that cannot put the canary line back fails and says what to run" "its other lines are in place): run set-secret.sh --canaries" env PATH="$fbin:$PATH" bash -c "echo '$good_env' | '$ss' --worker-env"
rm -f "$fbin/mv"
if [ "$(cat "$cenv")" = "$good_env" ]; then ok "and the repositories are in place"; else bad "worker.env after the canary line failed"; fi
expect_ok "and that command adds the line" bash "$ss" --canaries
if grep -qx "DEPLOY_API_TOKEN=$(value_of env)" "$cenv" && grep -qxF -- "$good_env" "$cenv"; then ok "worker.env holds both again"; else bad "worker.env after --canaries put the line back"; fi
rm -f "$canf"
canary_case "the first canaries with no room for them" 0 -
expect_ok "with room again the same command works" bash "$ss" --canaries
if grep -qx "DEPLOY_API_TOKEN=$(value_of env)" "$cenv"; then ok "and worker.env matches"; else bad "worker.env after the retry"; fi
cp "$canf" "$work/canaries.keep"
printf 'env=short\n' >"$canf"
expect_fail_msg "a canary file that is not the kit's is refused, not overwritten" "canar" bash "$ss" --canaries
if [ "$(cat "$canf")" = "env=short" ]; then ok "and left as it was"; else bad "a malformed canary file was overwritten"; fi
rm -f "$canf"; ln -s "$work/canaries.keep" "$canf"
expect_fail_msg "a link where the canary file belongs is refused" "link" bash "$ss" --canaries
rm -f "$canf"

# ---------- 1d. root folders ----------
echo "root_dir and need_dir"
froot="$work/root-folders"
mkdir -p "$froot/var/lib" "$froot/opt"
chmod 755 "$froot/opt"
out="$(BULIG_DEPLOY_TEST_ROOT="$froot" bash -c ". '$deploy/lib/common.sh'; root_dir 0755 \"\$BULIG_OPT_DIR\"; root_dir 0700 \"\$BULIG_CHECKS_DIR\"")"
if [ "$(mode "$froot/opt/bulig")" = "755" ] && [ "$(mode "$froot/var/lib/bulig-checks")" = "700" ]; then ok "root folders get their modes"; else bad "root_dir modes: $(mode "$froot/opt/bulig") $(mode "$froot/var/lib/bulig-checks")"; fi
if [ ! -e "$froot/var/lib/bulig" ] && [ ! -e "$froot/var/lib/bulig-worker" ]; then ok "the users' folders were not created (systemd makes them)"; else bad "a user folder was created"; fi
chmod 755 "$froot/var/lib/bulig-checks"
BULIG_DEPLOY_TEST_ROOT="$froot" bash -c ". '$deploy/lib/common.sh'; root_dir 0700 \"\$BULIG_CHECKS_DIR\"" >/dev/null
if [ "$(mode "$froot/var/lib/bulig-checks")" = "700" ]; then ok "a second run puts a loosened root folder back"; else bad "mode after re-run is $(mode "$froot/var/lib/bulig-checks")"; fi
expect_fail_msg "a missing parent is refused, not created" "does not exist" env BULIG_DEPLOY_TEST_ROOT="$froot" bash -c ". '$deploy/lib/common.sh'; root_dir 0700 \"\$BULIG_BACKUP_DIR\""
mkdir -p "$froot/var/backups"
rm -rf "$froot/var/lib/bulig-checks" && ln -s "$work" "$froot/var/lib/bulig-checks"
expect_fail_msg "a link where a root folder belongs is refused" "is a link" env BULIG_DEPLOY_TEST_ROOT="$froot" bash -c ". '$deploy/lib/common.sh'; root_dir 0700 \"\$BULIG_CHECKS_DIR\""
# A user's folder is never a place for root to work, even if a path is handed over by mistake.
mkdir -p "$froot/var/lib/bulig/inner" "$froot/var/lib/bulig-worker"
expect_fail_msg "need_dir refuses a folder inside the kernel's home" "inside a Bulig user's folder" env BULIG_DEPLOY_TEST_ROOT="$froot" bash -c ". '$deploy/lib/common.sh'; need_dir '$froot/var/lib/bulig/inner'"
expect_fail_msg "need_dir refuses the worker's home" "inside a Bulig user's folder" env BULIG_DEPLOY_TEST_ROOT="$froot" bash -c ". '$deploy/lib/common.sh'; need_dir '$froot/var/lib/bulig-worker'"
ln -s "$froot/var/lib/bulig/inner" "$froot/var/lib/via-link"
expect_fail_msg "need_dir refuses a link into the kernel's home" "missing (or is a link)" env BULIG_DEPLOY_TEST_ROOT="$froot" bash -c ". '$deploy/lib/common.sh'; need_dir '$froot/var/lib/via-link'"
ln -s "$froot/var/lib/bulig" "$froot/var/lib/via-parent"
expect_fail_msg "need_dir refuses a real folder reached THROUGH a link into the kernel's home" "inside a Bulig user's folder" env BULIG_DEPLOY_TEST_ROOT="$froot" bash -c ". '$deploy/lib/common.sh'; need_dir '$froot/var/lib/via-parent/inner'"
mkdir -p "$work/parent-victim"
ln -s "$work/parent-victim" "$froot/var/lib/link-parent"
expect_fail_msg "root_dir refuses to make a folder under a parent that is a link" "missing (or is a link)" env BULIG_DEPLOY_TEST_ROOT="$froot" bash -c ". '$deploy/lib/common.sh'; root_dir 0700 '$froot/var/lib/link-parent/child'"
if [ -z "$(ls -A "$work/parent-victim")" ]; then ok "and nothing was made in the link's target"; else bad "a folder was made through a link"; fi
mkdir -p "$froot/var/lib/bulig-checks-not-a-user"
expect_ok "a folder whose name only starts like the user's home (bulig-checks-...) is fine" env BULIG_DEPLOY_TEST_ROOT="$froot" bash -c ". '$deploy/lib/common.sh'; need_dir '$froot/var/lib/bulig-checks-not-a-user'"

# ---------- 2. snapshot ----------
echo "snapshot, precheck and postcheck"
stubs="$work/stubs"
mkdir -p "$stubs"
cat >"$stubs/systemctl" <<'STUB'
#!/usr/bin/env bash
d="$STUB_DATA"
case "$1" in
  list-units) if printf '%s ' "$@" | grep -q -- '--state=running'; then awk '$4 == "running"' "$d/units.txt"; else cat "$d/units.txt"; fi ;;
  list-timers) cat "$d/timers.txt" ;;
  list-unit-files)
    # A name after the flags lists only that unit file (any type); --type=service lists only the services.
    pat=""; for a in "${@:2}"; do case "$a" in -*) ;; *) pat="$a" ;; esac; done
    if [ -n "$pat" ]; then awk -v p="$pat" '$1 == p' "$d/unitfiles.txt"
    elif printf '%s ' "$@" | grep -q -- '--type=service'; then awk '$1 ~ /\.service$/' "$d/unitfiles.txt"
    else cat "$d/unitfiles.txt"; fi ;;
  show) if [ -f "$d/show/${!#}" ]; then cat "$d/show/${!#}"; fi ;;
  *) exit 0 ;;
esac
STUB
cat >"$stubs/docker" <<'STUB'
#!/usr/bin/env bash
cat "$STUB_DATA/docker.txt"
STUB
cat >"$stubs/ss" <<'STUB'
#!/usr/bin/env bash
if [ -n "${STUB_SS_FAIL:-}" ]; then echo "ss: cannot open netlink socket" >&2; exit 1; fi
cat "$STUB_DATA/ss.txt"
STUB
cat >"$stubs/pg_lsclusters" <<'STUB'
#!/usr/bin/env bash
cat "$STUB_DATA/clusters.txt"
STUB
cat >"$stubs/getent" <<'STUB'
#!/usr/bin/env bash
cat "$STUB_DATA/$1.txt"
STUB
cat >"$stubs/crontab" <<'STUB'
#!/usr/bin/env bash
if [ -f "$STUB_DATA/crontab.txt" ]; then cat "$STUB_DATA/crontab.txt"; else exit 1; fi
STUB
cat >"$stubs/stat" <<'STUB'
#!/usr/bin/env bash
cat "$STUB_DATA/stat.txt"
STUB
# ip: the addresses on lo (what postcheck looks at once Bulig is removed), from STUB_DATA/lo.txt
cat >"$stubs/ip" <<'STUB'
#!/usr/bin/env bash
case "$*" in *"dev lo"*) cat "$STUB_DATA/lo.txt" 2>/dev/null ;; esac
exit 0
STUB
# A fast stand-in for sha256sum (it only has to change when the content changes): "<cksum> <size>  <name>", same shape as the real output.
cat >"$stubs/sha256sum" <<'STUB'
#!/usr/bin/env bash
if [ "$#" -eq 0 ]; then echo "$(cksum | tr ' ' '-')  -"; exit 0; fi
for f in "$@"; do echo "$(cksum <"$f" | tr ' ' '-')  $f"; done
STUB
chmod +x "$stubs"/*

# The fakes come first on PATH. mode() above ran already, so the fake stat does not matter to it.
export PATH="$stubs:/usr/bin:/bin:/usr/sbin:/sbin"

new_world() {
  # A fresh fake host in $1 with some client production on it.
  local w="$1"
  rm -rf "$w"
  mkdir -p "$w/data" "$w/root/etc/systemd/system/multi-user.target.wants" "$w/root/etc/cron.d" "$w/root/etc/postgresql/16/main" "$w/root/var/lib"
  cat >"$w/data/units.txt" <<'DATA'
nginx.service loaded active running A web server
clientapp.service loaded active running Client app
cron.service loaded active running Cron
DATA
  cat >"$w/data/timers.txt" <<'DATA'
Mon 2026-10-19 10:00:00 UTC 1h left Mon 2026-10-19 09:00:00 UTC 1min ago logrotate.timer logrotate.service
Mon 2026-10-19 11:00:00 UTC 2h left Mon 2026-10-19 10:00:00 UTC 1min ago clientjob.timer clientjob.service
DATA
  cat >"$w/data/unitfiles.txt" <<'DATA'
nginx.service enabled
clientapp.service enabled
cron.service enabled
DATA
  cat >"$w/data/ss.txt" <<'DATA'
LISTEN 0 511 0.0.0.0:80 0.0.0.0:* users:(("nginx",pid=812,fd=6))
LISTEN 0 200 127.0.0.1:5432 0.0.0.0:* users:(("postgres",pid=900,fd=5))
LISTEN 0 4096 127.0.0.1:7070 0.0.0.0:* users:(("modelsrv",pid=60,fd=3)) uid:990 ino:28934 sk:1001 cgroup:/system.slice/modelsrv.service <->
DATA
  # The kernel's ephemeral port range (Linux's default)
  mkdir -p "$w/root/proc/sys/net/ipv4"
  printf '32768\t60999\n' >"$w/root/proc/sys/net/ipv4/ip_local_port_range"
  printf 'clientweb ghcr.io/client/web:1.4 running\nncl-a1-sess-1-k3j agent-session:latest running\nold-migrate client/migrate:2 exited\n' >"$w/data/docker.txt"
  printf '16 main 5432 online postgres /var/lib/postgresql/16/main /var/log/postgresql/postgresql-16-main.log\n' >"$w/data/clusters.txt"
  printf 'root:x:0:0:root:/root:/bin/bash\nclient:x:1000:1000::/home/client:/bin/bash\n' >"$w/data/passwd.txt"
  printf 'root:x:0:\nclient:x:1000:\n' >"$w/data/group.txt"
  printf '0 3 * * * /usr/local/bin/client-backup\n' >"$w/data/crontab.txt"
  printf '755 root root /\n755 root root /etc\n1777 root root /tmp\n755 root root /opt\n755 root root /var/lib\n755 root root /var/backups\n755 root root /run\n' >"$w/data/stat.txt"
  echo "ExecStart=/bin/true" >"$w/root/etc/systemd/system/clientapp.service"
  echo "listen_addresses = '*'" >"$w/root/etc/postgresql/16/main/postgresql.conf"
  echo "0 3 * * * root /usr/local/bin/x" >"$w/root/etc/cron.d/client"
  ln -s /etc/systemd/system/clientapp.service "$w/root/etc/systemd/system/multi-user.target.wants/clientapp.service"
}

take() { # take <world>: print a snapshot of that world
  (
    export STUB_DATA="$1/data" BULIG_DEPLOY_TEST_ROOT="$1/root"
    # shellcheck source=../lib/common.sh
    . "$deploy/lib/common.sh"
    # shellcheck source=../lib/snapshot.sh
    . "$deploy/lib/snapshot.sh"
    snapshot
  )
}

w="$work/w"
new_world "$w"
take "$w" >"$work/base.txt"
if [ -s "$work/base.txt" ]; then ok "a snapshot is produced"; else bad "empty snapshot"; fi
if grep -q 'clientapp.service' "$work/base.txt" && grep -q 'client:x:1000' "$work/base.txt" && grep -q 'clientjob.timer' "$work/base.txt"; then ok "it lists client services, users and timers"; else bad "snapshot misses client things"; fi
# The listener section reads exactly as older kits wrote it (from ss -ltnp), though ss now runs with -e; the uid goes to its own section.
lsec="$(awk '/^## / { on = ($0 ~ /^## listening tcp sockets/); next } on' "$work/base.txt")"
osec="$(awk '/^## / { on = ($0 ~ /^## listener owners/); next } on' "$work/base.txt")"
if [ "$lsec" = "$(printf '%s\n' '0.0.0.0:80 users:(("nginx"))' '127.0.0.1:5432 users:(("postgres"))' '127.0.0.1:7070 users:(("modelsrv"))')" ]; then ok "the listener section is the address and the process only, as before -e"; else bad "listener section: $lsec"; fi
if grep -qxF '127.0.0.1:7070 users:(("modelsrv")) 990' <<<"$osec" && grep -qxF '0.0.0.0:80 users:(("nginx")) -' <<<"$osec"; then ok "the owners section has each listener's uid, and - where ss gives none (root)"; else bad "owners section: $osec"; fi

# Bulig's own additions must not change it.
cat >>"$w/data/units.txt" <<'DATA'
bulig.service loaded active running Bulig kernel
bulig-worker.service loaded active running Bulig worker
postgresql@16-bulig.service loaded active running PostgreSQL 16 bulig
DATA
echo 'Tue 2026-10-20 03:15:00 UTC 17h left n/a n/a bulig-backup.timer bulig-backup.service' >>"$w/data/timers.txt"
printf 'bulig.service enabled\nbulig-worker.service enabled\n' >>"$w/data/unitfiles.txt"
echo 'LISTEN 0 200 127.0.0.1:5436 0.0.0.0:* users:(("postgres",pid=1234,fd=5))' >>"$w/data/ss.txt"
echo 'LISTEN 0 128 100.64.0.9:7431 0.0.0.0:* users:(("node",pid=1300,fd=19))' >>"$w/data/ss.txt"  # scan-forbidden: allow-addresses (a Tailscale test address)
echo '16 bulig 5436 online postgres /var/lib/postgresql/16/bulig /var/log/postgresql/postgresql-16-bulig.log' >>"$w/data/clusters.txt"
printf 'bulig:x:998:998::/var/lib/bulig:/usr/sbin/nologin\nbulig-worker:x:997:997::/var/lib/bulig-worker:/usr/sbin/nologin\n' >>"$w/data/passwd.txt"
printf 'bulig:x:998:\nbulig-worker:x:997:\n' >>"$w/data/group.txt"
# the watchdog's DynamicUser, which nss-systemd lists only while a run is going
printf 'bulig-watchdog:x:61184:61184:Dynamic User:/:/usr/sbin/nologin\n' >>"$w/data/passwd.txt"
printf 'bulig-watchdog:x:61184:\n' >>"$w/data/group.txt"
echo 'Tue 2026-10-20 03:15:00 UTC 3min left n/a n/a bulig-watchdog.timer bulig-watchdog@check.service' >>"$w/data/timers.txt"
echo "x" >"$w/root/etc/systemd/system/bulig.service"
echo "x" >"$w/root/etc/systemd/system/bulig-backup.timer"
ln -s /etc/systemd/system/bulig.service "$w/root/etc/systemd/system/multi-user.target.wants/bulig.service"
# Bulig's drop-in folders: the files inside are called 10-host-addresses.conf, not bulig-anything (postcheck flagged this on the first real run)
mkdir -p "$w/root/etc/systemd/system/bulig-worker.service.d" "$w/root/etc/systemd/system/bulig.service.d" "$w/root/etc/systemd/system/bulig-backup.timer.wants"
echo "IPAddressDeny=203.0.113.10/32" >"$w/root/etc/systemd/system/bulig-worker.service.d/10-host-addresses.conf"
echo "IPAddressAllow=100.101.102.103/32" >"$w/root/etc/systemd/system/bulig.service.d/20-mac-worker.conf"  # scan-forbidden: allow-addresses (a Tailscale test address)
ln -s /etc/systemd/system/bulig-backup.timer "$w/root/etc/systemd/system/bulig-backup.timer.wants/link"
mkdir -p "$w/root/etc/postgresql/16/bulig"
echo "port = 5436" >"$w/root/etc/postgresql/16/bulig/postgresql.conf"
echo "0 0 * * * root true" >"$w/root/etc/cron.d/bulig-x"
take "$w" >"$work/with-bulig.txt"
if diff -u "$work/base.txt" "$work/with-bulig.txt" >"$work/d.txt"; then ok "Bulig's users, units, timers, cluster, port and files do not change the snapshot"; else bad "Bulig's own things show up: $(head -20 "$work/d.txt")"; fi

# Anything else must change it. One change per fresh world.
check_change() { # check_change <label> <command run inside the world folder>
  local label="$1" cmd="$2" cw="$work/cw"
  new_world "$cw"
  take "$cw" >"$work/before.txt"
  (cd "$cw" && eval "$cmd")
  take "$cw" >"$work/after.txt"
  if diff -q "$work/before.txt" "$work/after.txt" >/dev/null; then bad "not caught: $label"; else ok "caught: $label"; fi
}
check_change "a new running service" "echo 'newthing.service loaded active running New' >>data/units.txt"
check_change "a client service stopped" "sed -i.bak 's/clientapp.service loaded active running/clientapp.service loaded inactive dead/' data/units.txt"
check_change "a new timer" "echo 'Tue 2026-10-20 01:00:00 UTC 1h left n/a n/a evil.timer evil.service' >>data/timers.txt"
check_change "a new listening port" "echo 'LISTEN 0 1 0.0.0.0:8080 0.0.0.0:* users:((\"python3\",pid=7,fd=3))' >>data/ss.txt"
check_change "another cluster" "echo '16 other 5437 online postgres /x /y' >>data/clusters.txt"
check_change "a new user" "echo 'mallory:x:1001:1001::/home/mallory:/bin/bash' >>data/passwd.txt"
check_change "a new group" "echo 'wheel2:x:1002:' >>data/group.txt"
check_change "a changed crontab" "echo '* * * * * evil' >>data/crontab.txt"
check_change "a new /etc/cron.d file" "echo '* * * * * root evil' >root/etc/cron.d/evil"
check_change "an edited unit file under /etc/systemd/system" "echo 'ExecStart=/bin/evil' >>root/etc/systemd/system/clientapp.service"
check_change "a drop-in under another service's folder" "mkdir -p root/etc/systemd/system/clientapp.service.d && echo '[Service]' >root/etc/systemd/system/clientapp.service.d/override.conf"
check_change "a drop-in under a folder that only ends in bulig" "mkdir -p root/etc/systemd/system/notbulig.service.d && echo '[Service]' >root/etc/systemd/system/notbulig.service.d/override.conf"
check_change "a drop-in under a folder that only has bulig in the middle" "mkdir -p root/etc/systemd/system/x-bulig-y.service.d && echo '[Service]' >root/etc/systemd/system/x-bulig-y.service.d/override.conf"
check_change "a new unit file under /etc/systemd/system" "echo x >root/etc/systemd/system/evil.service"
check_change "a new enable link under /etc/systemd/system" "ln -s /etc/systemd/system/evil.service root/etc/systemd/system/multi-user.target.wants/evil.service"
check_change "an edited postgresql config of another cluster" "echo 'fsync = off' >>root/etc/postgresql/16/main/postgresql.conf"
check_change "/tmp changed mode" "sed -i.bak 's#^1777 root root /tmp#700 root root /tmp#' data/stat.txt"
check_change "the ephemeral port range changed" "printf '1024\\t65000\\n' >root/proc/sys/net/ipv4/ip_local_port_range"
check_change "/etc changed mode" "sed -i.bak 's#^755 root root /etc\$#700 root root /etc#' data/stat.txt"

# precheck.sh then postcheck.sh, end to end.
new_world "$w"
export STUB_DATA="$w/data" BULIG_DEPLOY_TEST_ROOT="$w/root"
expect_ok "precheck.sh runs" bash "$deploy/precheck.sh"
checks="$w/root/var/lib/bulig-checks"
if [ -f "$checks/precheck.snapshot" ] && [ "$(mode "$checks")" = "700" ]; then ok "it wrote one file in a 0700 folder of its own"; else bad "precheck output"; fi
# The same fixture that makes the no-argument run succeed must make the run with an argument fail, and for the stated reason.
expect_fail_msg "precheck.sh with an argument is refused" "takes no arguments" bash "$deploy/precheck.sh" "$w/root/tmp-elsewhere"
expect_ok "postcheck.sh passes when nothing changed" bash "$deploy/postcheck.sh"
# No Bulig unit is installed in this world (as after the removal in the RUNBOOK): nothing of Bulig's may be left on the host's network.
if grep -q "^postcheck: no Bulig unit is installed, and Bulig left nothing on the host's network" "$work/out"; then ok "with no Bulig unit installed, postcheck also checks the host's network for Bulig's leftovers, and says so"; else bad "removal check line: $(cat "$work/out")"; fi
mkdir -p "$w/root/run/netns"
: >"$w/root/run/netns/bulig-worker"
expect_fail_msg "a worker network namespace left after removal fails postcheck" "the worker's network namespace /run/netns/bulig-worker (ip netns delete bulig-worker)" bash "$deploy/postcheck.sh"
rm -f "$w/root/run/netns/bulig-worker"
printf '1: lo    inet 127.0.0.1/8 scope host lo\n1: lo    inet 198.18.74.1/32 scope global lo\n' >"$w/data/lo.txt"
expect_fail_msg "a gateway address left on lo fails postcheck" "the address 198.18.74.1/32 on lo (ip address del 198.18.74.1/32 dev lo)" bash "$deploy/postcheck.sh"
printf '1: lo    inet 127.0.0.1/8 scope host lo\n1: lo    inet 127.74.3.1/32 scope host lo\n' >"$w/data/lo.txt"
expect_fail_msg "and so does the old one" "the address 127.74.3.1/32 on lo" bash "$deploy/postcheck.sh"
echo "[Unit]" >"$w/root/etc/systemd/system/bulig.service"
expect_ok "while Bulig is installed, its own addresses and namespace are not leftovers" bash "$deploy/postcheck.sh"
if ! grep -q "left nothing on the host's network\|left this on the host's network" "$work/out"; then ok "  and the check is not run"; else bad "  leftover check ran with Bulig installed: $(cat "$work/out")"; fi
rm -f "$w/root/etc/systemd/system/bulig.service" "$w/data/lo.txt"
cp -p "$checks/precheck.snapshot" "$work/precheck.keep"
expect_fail "precheck.sh fails when a command in the snapshot fails (ss here)" env STUB_SS_FAIL=1 bash "$deploy/precheck.sh"
if cmp -s "$checks/precheck.snapshot" "$work/precheck.keep" && [ "$(find "$checks" -type f | wc -l | tr -d ' ')" = "1" ]; then ok "and it leaves the old precheck as it was, and no temp file"; else bad "after a failed precheck: $(ls "$checks")"; fi
expect_fail_msg "postcheck.sh with an argument other than --against is refused" "usage: postcheck.sh [--against <snapshot file>]" bash "$deploy/postcheck.sh" "$w/root/tmp-elsewhere"
expect_fail_msg "and --against with no file" "usage: postcheck.sh [--against <snapshot file>]" bash "$deploy/postcheck.sh" --against
expect_fail_msg "and --against a file that is not there" "no snapshot file at $w/root/tmp-elsewhere" bash "$deploy/postcheck.sh" --against "$w/root/tmp-elsewhere"
if [ ! -e "$w/root/tmp-elsewhere" ]; then ok "neither script touched the path it was given"; else bad "a script created the path it was given"; fi
echo 'LISTEN 0 1 0.0.0.0:8080 0.0.0.0:* users:(("python3",pid=7,fd=3))' >>"$w/data/ss.txt"
expect_fail_msg "postcheck.sh fails after a change, and shows it" "8080" bash "$deploy/postcheck.sh"
if [ "$(find "$checks" -type f | wc -l | tr -d ' ')" = "1" ]; then ok "postcheck left no temp files"; else bad "postcheck left extra files in $checks"; fi
if grep -q "comparing against $checks/precheck.snapshot" "$work/out"; then ok "with no release snapshot it compares against the precheck, and says so"; else bad "baseline line: $(head -3 "$work/out")"; fi

# The baseline: each release takes its own "before" snapshot (release-<sha>.before.snapshot); postcheck uses the newest, and --against any.
echo "postcheck baselines"
save_snap() { # save_snap <file>: snapshot_save of the world $w, as release-remote.sh does it
  ( . "$deploy/lib/common.sh"; . "$deploy/lib/snapshot.sh"; snapshot_save "$1" )
}
save_snap "$checks/release-bbbbbbbbbbbb.before.snapshot"
if [ "$(mode "$checks/release-bbbbbbbbbbbb.before.snapshot")" = "600" ] && [ "$(find "$checks" -type f | wc -l | tr -d ' ')" = "2" ]; then ok "snapshot_save writes one file, mode 600, and no temp file"; else bad "snapshot_save: $(ls -l "$checks")"; fi
expect_ok "postcheck.sh passes against the newest release snapshot, taken after the 8080 listener came" bash "$deploy/postcheck.sh"
if grep -q "comparing against $checks/release-bbbbbbbbbbbb.before.snapshot" "$work/out" && grep -q "matches release-bbbbbbbbbbbb.before.snapshot" "$work/out"; then ok "and it names the snapshot it used"; else bad "baseline line: $(head -3 "$work/out")"; fi
expect_fail_msg "postcheck.sh --against precheck.snapshot still fails on the 8080 listener" "8080" bash "$deploy/postcheck.sh" --against "$checks/precheck.snapshot"
expect_ok "postcheck.sh --against the release snapshot passes" bash "$deploy/postcheck.sh" --against "$checks/release-bbbbbbbbbbbb.before.snapshot"
cp -p "$checks/precheck.snapshot" "$checks/release-aaaaaaaaaaaa.before.snapshot"
touch -t 202001010000 "$checks/release-aaaaaaaaaaaa.before.snapshot"
expect_ok "an older release snapshot is not the one used" bash "$deploy/postcheck.sh"
touch -t 202001010000 "$checks/release-bbbbbbbbbbbb.before.snapshot"
touch "$checks/release-aaaaaaaaaaaa.before.snapshot"
expect_fail_msg "the newest one is, by the time it was written" "8080" bash "$deploy/postcheck.sh"
cp -p "$checks/release-bbbbbbbbbbbb.before.snapshot" "$checks/release-notasha.before.snapshot"
touch "$checks/release-notasha.before.snapshot"
expect_fail_msg "a file that only looks like one (no 12-digit sha) is never the baseline" "comparing against $checks/release-aaaaaaaaaaaa.before.snapshot" bash "$deploy/postcheck.sh"
# keep the newest five, remove the older ones, nothing else
for n in 1 2 3 4 5 6; do cp -p "$checks/precheck.snapshot" "$checks/release-00000000000$n.before.snapshot"; touch -t "20200101000$n" "$checks/release-00000000000$n.before.snapshot"; done
( . "$deploy/lib/common.sh"; . "$deploy/lib/snapshot.sh"; snapshot_prune_releases )
kept="$(cd "$checks" && ls -1 | sort | tr '\n' ' ')"
# (newest first: aaaa, then 6, 5, 4, 3; 2, 1 and bbbb are older)
if [ "$kept" = "precheck.snapshot release-000000000003.before.snapshot release-000000000004.before.snapshot release-000000000005.before.snapshot release-000000000006.before.snapshot release-aaaaaaaaaaaa.before.snapshot release-notasha.before.snapshot " ]; then ok "pruning keeps the newest five release snapshots, and the precheck and other files"; else bad "after pruning: $kept"; fi

# Churn Bulig cannot cause: a service a timer starts changes run state on its own schedule, and an agent starts a container per session.
# postcheck reports those and does not compare them; everything else about them still is. One case per fresh world.
post_case() { # post_case <label> <pass|fail> <text the output must contain> <command run inside the world folder after the precheck> [before it]
  local label="$1" want="$2" text="$3" cmd="$4" pre="${5:-}" pw="$work/pw" rc=0
  new_world "$pw"
  # clientjob: a oneshot its timer (in the timers list) starts. reportjob: systemd says a timer triggers it, but no timer is listed.
  # digestjob: a oneshot with a .timer of the same name among the unit files. plainjob: a oneshot with no timer at all.
  printf 'clientjob.service loaded inactive dead Client job\nreportjob.service loaded inactive dead Report\ndigestjob.service loaded inactive dead Digest\nplainjob.service loaded inactive dead Plain\n' >>"$pw/data/units.txt"
  printf 'clientjob.service static\nreportjob.service static\ndigestjob.service static\nplainjob.service static\ndigestjob.timer disabled\n' >>"$pw/data/unitfiles.txt"
  mkdir -p "$pw/data/show"
  printf 'Type=simple\nTriggeredBy=reportjob-nightly.timer\n' >"$pw/data/show/reportjob.service"
  printf 'Type=oneshot\nTriggeredBy=\n' >"$pw/data/show/digestjob.service"
  printf 'Type=oneshot\nTriggeredBy=plainjob.socket\n' >"$pw/data/show/plainjob.service"
  (
    export STUB_DATA="$pw/data" BULIG_DEPLOY_TEST_ROOT="$pw/root"
    if [ -n "$pre" ]; then (cd "$pw" && eval "$pre"); fi
    bash "$deploy/precheck.sh" >/dev/null 2>&1 || exit 9
    cd "$pw" && eval "$cmd"
    bash "$deploy/postcheck.sh"
  ) >"$work/out" 2>&1 || rc=$?
  if [ "$rc" -eq 9 ]; then bad "$label: precheck did not run"; return; fi
  if [ "$want" = pass ] && [ "$rc" -ne 0 ]; then bad "$label (postcheck failed): $(head -c 400 "$work/out")"; return; fi
  if [ "$want" = fail ] && [ "$rc" -eq 0 ]; then bad "$label (postcheck passed): $(head -c 400 "$work/out")"; return; fi
  if grep -qF -- "$text" "$work/out"; then ok "$label"; else bad "$label (no '$text'): $(head -c 400 "$work/out")"; fi
}
st() { echo "sed -i.bak 's/^$1 loaded inactive dead/$1 loaded $2/' data/units.txt"; } # st <unit> <new active and sub state>
post_case "a timer's oneshot mid-run is info, not a failure" pass "info  clientjob.service: inactive dead -> activating start" "$(st clientjob.service 'activating start')"
post_case "a timer's oneshot whose run failed is a warn that names it, not a failure" pass "warn  clientjob.service is failed now" "$(st clientjob.service 'failed failed')"
post_case "a timer's service running at the postcheck is info" pass "info  clientjob.service: inactive dead -> active running" "$(st clientjob.service 'active running')"
post_case "a service systemd says a timer triggers is info" pass "info  reportjob.service: inactive dead -> activating start" "$(st reportjob.service 'activating start')"
post_case "a oneshot with a .timer of the same name is info" pass "info  digestjob.service: inactive dead -> activating start" "$(st digestjob.service 'activating start')"
post_case "a oneshot with no timer that changed state still fails" fail "+plainjob.service failed failed" "$(st plainjob.service 'failed failed')"
post_case "a service with no timer that stopped still fails" fail "+clientapp.service inactive dead" "sed -i.bak 's/^clientapp.service loaded active running/clientapp.service loaded inactive dead/' data/units.txt"
post_case "a timer's service: its timer is still compared" fail "-clientjob.timer clientjob.service" "$(st clientjob.service 'activating start'); sed -i.bak '/clientjob.timer/d' data/timers.txt"
post_case "a timer's service: its unit file state is still compared" fail "+clientjob.service masked" "$(st clientjob.service 'failed failed'); sed -i.bak 's/^clientjob.service static/clientjob.service masked/' data/unitfiles.txt"
post_case "a timer's service whose unit file vanished still fails" fail "-clientjob.service static" "sed -i.bak '/^clientjob.service/d' data/units.txt data/unitfiles.txt"
post_case "a new container from an image already running is info" pass "info  new container ncl-a1-sess-2-q9z from agent-session:latest" "echo 'ncl-a1-sess-2-q9z agent-session:latest running' >>data/docker.txt"
post_case "a new container from a new image still fails" fail "+evil evil/image:1 running" "echo 'evil evil/image:1 running' >>data/docker.txt"
post_case "a new container from an image that was only stopped at the precheck still fails" fail "+again client/migrate:2 running" "echo 'again client/migrate:2 running' >>data/docker.txt"
post_case "a session container gone while its image still runs in another is info" pass "info  container ncl-a1-sess-1-k3j from agent-session:latest is gone now" "sed -i.bak '/^ncl-a1-sess-1-k3j /d' data/docker.txt; echo 'ncl-a1-sess-3-p0w agent-session:latest running' >>data/docker.txt"
post_case "a session container stopped while its image still runs in another is info" pass "info  container ncl-a1-sess-1-k3j from agent-session:latest is stopped now" "sed -i.bak 's/^ncl-a1-sess-1-k3j agent-session:latest running/ncl-a1-sess-1-k3j agent-session:latest exited/' data/docker.txt; echo 'ncl-a1-sess-3-p0w agent-session:latest running' >>data/docker.txt"
post_case "a container gone with no running container left on its image still fails" fail "-ncl-a1-sess-1-k3j agent-session:latest running" "sed -i.bak '/^ncl-a1-sess-1-k3j /d' data/docker.txt; echo 'ncl-a1-sess-3-p0w agent-session:latest exited' >>data/docker.txt"
post_case "a container stopped with no running container left on its image still fails" fail "+ncl-a1-sess-1-k3j agent-session:latest exited" "sed -i.bak 's/^ncl-a1-sess-1-k3j agent-session:latest running/ncl-a1-sess-1-k3j agent-session:latest exited/' data/docker.txt"
post_case "a session container moved to a new image, while its old image still runs, still fails" fail "+ncl-a1-sess-1-k3j evil/image:1 running" "sed -i.bak 's/^ncl-a1-sess-1-k3j agent-session:latest running/ncl-a1-sess-1-k3j evil\\/image:1 running/' data/docker.txt; echo 'ncl-a1-sess-3-p0w agent-session:latest running' >>data/docker.txt"
post_case "a removed container still fails" fail "-clientweb ghcr.io/client/web:1.4 running" "sed -i.bak '/^clientweb /d' data/docker.txt"
post_case "a stopped container still fails" fail "+clientweb ghcr.io/client/web:1.4 exited" "sed -i.bak 's/^clientweb ghcr.io\/client\/web:1.4 running/clientweb ghcr.io\/client\/web:1.4 exited/' data/docker.txt"
post_case "a known container under a new image still fails" fail "+clientweb agent-session:latest running" "sed -i.bak 's/^clientweb ghcr.io\/client\/web:1.4 running/clientweb agent-session:latest running/' data/docker.txt"
post_case "info lines do not hide a real change elsewhere" fail "8080" "$(st clientjob.service 'failed failed'); echo 'ncl-a1-sess-2-q9z agent-session:latest running' >>data/docker.txt; echo 'LISTEN 0 1 0.0.0.0:8080 0.0.0.0:* users:((\"python3\",pid=7,fd=3))' >>data/ss.txt"
# Transient systemd-run units and template instances that come and go (other tenants' normal work, 114 lines a day on the server).
unit() { echo "echo '$1 loaded $2 x' >>data/units.txt"; } # unit <name> <active and sub state>
post_case "a new transient run-u unit is info" pass "info  run-u123.service: not loaded -> active running (a transient systemd-run unit; not compared)" "$(unit run-u123.service 'active running')"
post_case "a new transient run-p unit that failed is a warn that names it" pass "warn  run-p4242-i4243.service is failed now (not loaded before)" "$(unit run-p4242-i4243.service 'failed failed')"
post_case "a transient unit that went away is info" pass "info  run-u7.service: active running -> not loaded" "sed -i.bak '/^run-u7.service/d' data/units.txt" "$(unit run-u7.service 'active running')"
post_case "a transient unit that changed state is info" pass "info  run-u7.service: active running -> inactive dead" "sed -i.bak 's/^run-u7.service loaded active running/run-u7.service loaded inactive dead/' data/units.txt" "$(unit run-u7.service 'active running')"
post_case "a transient unit's line in the unit files list is info" pass "info  run-u9.service: its unit file line changed" "echo 'run-u9.service transient' >>data/unitfiles.txt"
post_case "a name that only starts with run- is not transient and still fails" fail "+run-backup.service active running" "$(unit run-backup.service 'active running')"
# shw <unit> <show output>: what systemctl show says about it now (printf escapes allowed)
shw() { echo "printf '$2\\n' >'data/show/$1'"; }
post_case "a new template instance is info" pass "info  worker@job-17.service: not loaded -> active running (a template instance that came or went; not compared)" "$(unit worker@job-17.service 'active running'); $(shw worker@job-17.service 'LoadState=loaded\nTriggeredBy=')"
post_case "a new template instance that failed is a warn that names it" pass "warn  worker@job-18.service is failed now (not loaded before)" "$(unit worker@job-18.service 'failed failed'); $(shw worker@job-18.service 'LoadState=loaded\nTriggeredBy=')"
# Socket-activated instances must fail: a connection can start one (a Bulig check did, 20 Oct 2026). Unknown is treated the same (fail closed).
post_case "a new instance a .socket triggers still fails" fail "+echo@3-127.0.0.1:7-127.0.0.1:50000.service active running" "$(unit echo@3-127.0.0.1:7-127.0.0.1:50000.service 'active running'); $(shw echo@3-127.0.0.1:7-127.0.0.1:50000.service 'LoadState=loaded\nTriggeredBy=echo.socket')"
post_case "a new instance of a template that has an Accept=yes socket of its name still fails" fail "+acc@4-10.0.0.1:9-10.0.0.2:1.service active running" "$(unit acc@4-10.0.0.1:9-10.0.0.2:1.service 'active running'); $(shw acc@4-10.0.0.1:9-10.0.0.2:1.service 'LoadState=loaded\nTriggeredBy='); echo 'acc.socket enabled' >>data/unitfiles.txt"
post_case "a new instance with a .socket of its own name still fails" fail "+foo@bar.service active running" "$(unit foo@bar.service 'active running'); $(shw foo@bar.service 'LoadState=loaded\nTriggeredBy='); echo 'foo@bar.socket enabled' >>data/unitfiles.txt"
post_case "a new instance systemd says nothing about still fails (fail closed)" fail "+worker@job-19.service active running" "$(unit worker@job-19.service 'active running')"
post_case "a new instance systemd does not have loaded still fails" fail "+worker@job-20.service active running" "$(unit worker@job-20.service 'active running'); $(shw worker@job-20.service 'LoadState=not-found\nTriggeredBy=')"
post_case "a template instance that went away and that systemd forgot still fails (fail closed)" fail "-worker@a.service active running" "sed -i.bak '/^worker@a.service/d' data/units.txt; $(shw worker@a.service 'LoadState=not-found\nTriggeredBy=')" "$(unit worker@a.service 'active running')"
post_case "a template instance that went away from the running list, still loaded and not socket-started, is info" pass "info  worker@b.service: active running -> not loaded" "sed -i.bak '/^worker@b.service/d' data/units.txt; $(shw worker@b.service 'LoadState=loaded\nTriggeredBy=')" "$(unit worker@b.service 'active running')"
post_case "a template instance that was there before and changed state still fails" fail "+getty@tty1.service inactive dead" "sed -i.bak 's/^getty@tty1.service loaded active running/getty@tty1.service loaded inactive dead/' data/units.txt; $(shw getty@tty1.service 'LoadState=loaded\nTriggeredBy=')" "$(unit getty@tty1.service 'active running')"
post_case "a new template unit file still fails" fail "+worker@.service enabled" "echo 'worker@.service enabled' >>data/unitfiles.txt"
post_case "an enabled instance in the unit files list still fails" fail "+worker@job-1.service enabled" "echo 'worker@job-1.service enabled' >>data/unitfiles.txt"
post_case "transient and instance lines do not hide a real change elsewhere" fail "8080" "$(unit run-u5.service 'active running'); $(unit worker@j.service 'failed failed'); echo 'LISTEN 0 1 0.0.0.0:8080 0.0.0.0:* users:((\"python3\",pid=7,fd=3))' >>data/ss.txt"
# Other tenants' short-lived loopback listeners (24 Oct 2026: a local model server opens a runner on a random loopback port while a model is
# loaded, next to its own fixed port). Info only on a loopback address, in the ephemeral range both snapshots show, next to a lasting
# fixed-port listener of the same process. Everything else about listeners still fails.
# lsn <address:port> <process> [<uid>|root]: a listener line as ss -ltnpe prints it (uid 990, the fixture's model server, by default; root: no uid)
lsn() { local e="uid:${3:-990} ino:4242 sk:1 <->"; if [ "${3:-}" = root ]; then e="ino:4242 sk:1 <->"; fi; echo "echo 'LISTEN 0 4096 $1 0.0.0.0:* users:((\"$2\",pid=77,fd=9)) $e' >>data/ss.txt"; }
unlsn() { echo "awk '\$4 != \"$1\"' data/ss.txt >data/ss.new && mv data/ss.new data/ss.txt"; } # unlsn <address:port>
range() { echo "printf '$1\\t$2\\n' >root/proc/sys/net/ipv4/ip_local_port_range"; } # range <low> <high>
old_kit() { echo "awk '/^## / { skip = (\$0 ~ /^## (ephemeral port range|listener owners)/) } !skip' root/var/lib/bulig-checks/precheck.snapshot >pc.new && mv pc.new root/var/lib/bulig-checks/precheck.snapshot"; }
post_case "an ephemeral loopback listener that appeared next to its process's fixed-port one is info" pass 'info  listener 127.0.0.1:41234 users:(("modelsrv")) (uid 990) appeared' "$(lsn 127.0.0.1:41234 modelsrv)"
post_case "an ephemeral loopback listener that went away while its process's fixed-port one stayed is info" pass 'info  listener 127.0.0.1:41234 users:(("modelsrv")) (uid 990) went away' "$(unlsn 127.0.0.1:41234)" "$(lsn 127.0.0.1:41234 modelsrv)"
post_case "an ephemeral listener on the IPv6 loopback is info too" pass 'info  listener [::1]:40001 users:(("modelsrv")) (uid 990) appeared' "$(lsn '[::1]:40001' modelsrv)"
post_case "a loopback listener on a fixed port below the range still fails" fail '+127.0.0.1:9999 users:(("modelsrv"))' "$(lsn 127.0.0.1:9999 modelsrv)"
post_case "a loopback listener on a port above the range still fails" fail '+127.0.0.1:61000 users:(("modelsrv"))' "$(lsn 127.0.0.1:61000 modelsrv)"
post_case "an ephemeral port on all addresses still fails" fail '+0.0.0.0:41234 users:(("modelsrv"))' "$(lsn 0.0.0.0:41234 modelsrv)"
post_case "an ephemeral port on a private address still fails" fail '+10.0.0.5:41234 users:(("modelsrv"))' "$(lsn 10.0.0.5:41234 modelsrv)"
post_case "an ephemeral port on all IPv6 addresses still fails" fail '+[::]:41234 users:(("modelsrv"))' "$(lsn '[::]:41234' modelsrv)"
post_case "an ephemeral loopback listener of a process with no lasting listener still fails" fail '+127.0.0.1:41234 users:(("newtool"))' "$(lsn 127.0.0.1:41234 newtool)"
post_case "an ephemeral loopback listener whose process's only lasting listener is ephemeral too still fails" fail '+127.0.0.1:45001 users:(("other"))' "$(lsn 127.0.0.1:45001 other)" "$(lsn 127.0.0.1:45000 other)"
post_case "an ephemeral listener that went away with its process's fixed-port one still fails" fail '-127.0.0.1:41234 users:(("modelsrv"))' "$(unlsn 127.0.0.1:41234); $(unlsn 127.0.0.1:7070)" "$(lsn 127.0.0.1:41234 modelsrv)"
post_case "an ephemeral loopback listener of an unnamed process still fails" fail '+127.0.0.1:43999 -' "echo 'LISTEN 0 5 127.0.0.1:43999 0.0.0.0:* uid:1000 ino:7 sk:1 <->' >>data/ss.txt" "echo 'LISTEN 0 5 127.0.0.1:8000 0.0.0.0:* uid:1000 ino:8 sk:1 <->' >>data/ss.txt"
post_case "with no readable port range, an ephemeral loopback listener still fails (fail closed)" fail '+127.0.0.1:41234 users:(("modelsrv"))' "$(lsn 127.0.0.1:41234 modelsrv)" "rm root/proc/sys/net/ipv4/ip_local_port_range"
post_case "a port range that reaches below 1024 counts as none (fail closed)" fail '+127.0.0.1:5000 users:(("modelsrv"))' "$(lsn 127.0.0.1:5000 modelsrv)" "$(range 1000 6999)"
post_case "a port range that changed makes no listener ephemeral" fail '+127.0.0.1:31000 users:(("modelsrv"))' "$(range 30000 60999); $(lsn 127.0.0.1:31000 modelsrv)"
post_case "a port range that changed still fails on its own" fail '+30000 60999' "$(range 30000 60999)"
post_case "a before snapshot from an older kit (no port range) still compares" pass "info  one snapshot has no ephemeral port range" "$(old_kit)"
post_case "and then an ephemeral loopback listener still fails (fail closed)" fail '+127.0.0.1:41234 users:(("modelsrv"))' "$(old_kit); $(lsn 127.0.0.1:41234 modelsrv)"
# The owner must match too (review of #73: a Bulig node listener must never pass behind another tenant's node). Bulig's users: 998 and 997.
bulig_users="printf 'bulig:x:998:998::/var/lib/bulig:/usr/sbin/nologin\\nbulig-worker:x:997:997::/var/lib/bulig-worker:/usr/sbin/nologin\\n' >>data/passwd.txt"
post_case "another tenant's same-uid ephemeral runner next to its fixed port is info" pass 'info  listener 127.0.0.1:45123 users:(("node")) (uid 1000) appeared' "$(lsn 127.0.0.1:45123 node 1000)" "$bulig_users; $(lsn 127.0.0.1:3000 node 1000)"
post_case "a Bulig node listener on its gateway address, next to another tenant's node, still fails" fail '+127.74.3.1:45123 users:(("node"))' "$(lsn 127.74.3.1:45123 node 998)" "$bulig_users; $(lsn 127.0.0.1:3000 node 1000)"
post_case "a listener of the same process name but another uid still fails" fail '+127.0.0.1:45123 users:(("node"))' "$(lsn 127.0.0.1:45123 node 1001)" "$bulig_users; $(lsn 127.0.0.1:3000 node 1000)"
post_case "a listener of Bulig's kernel user still fails, even next to its own fixed port" fail '+127.0.0.1:45123 users:(("node"))' "$(lsn 127.0.0.1:45123 node 998)" "$bulig_users; $(lsn 127.0.0.1:9100 node 998)"
post_case "a listener of Bulig's worker user still fails, even next to its own fixed port" fail '+127.0.0.1:45123 users:(("node"))' "$(lsn 127.0.0.1:45123 node 997)" "$bulig_users; $(lsn 127.0.0.1:9100 node 997)"
post_case "a listener of a dynamic user (the build runs as one) still fails" fail '+127.0.0.1:45123 users:(("node"))' "$(lsn 127.0.0.1:45123 node 61200)" "$(lsn 127.0.0.1:9100 node 61200)"
post_case "a tenant-owned listener on Bulig's 127.74 range still fails" fail '+127.74.9.9:45123 users:(("node"))' "$(lsn 127.74.9.9:45123 node 1000)" "$(lsn 127.0.0.1:3000 node 1000)"
post_case "a root listener (ss gives no uid) still fails" fail '+127.0.0.1:45123 users:(("node"))' "$(lsn 127.0.0.1:45123 node root)" "$(lsn 127.0.0.1:3000 node root)"
post_case "a listener that ss says is uid 0 still fails" fail '+127.0.0.1:45123 users:(("node"))' "$(lsn 127.0.0.1:45123 node 0)" "$(lsn 127.0.0.1:3000 node 0)"
post_case "a fixed-port listener whose owner changed still fails, and is no anchor for its new uid" fail '+127.0.0.1:41234 users:(("modelsrv"))' "sed -i.bak 's/uid:990 ino:28934/uid:991 ino:28934/' data/ss.txt; $(lsn 127.0.0.1:41234 modelsrv 991)"
post_case "ephemeral listeners do not hide a real change elsewhere" fail "8080" "$(lsn 127.0.0.1:41234 modelsrv); echo 'LISTEN 0 1 0.0.0.0:8080 0.0.0.0:* users:((\"python3\",pid=7,fd=3))' >>data/ss.txt"
# The host's own ignore list (/etc/bulig/postcheck-ignore.txt, never in git): units another tenant or the OS starts on its own (24 Oct 2026: the
# OS's daily apt job woke a bus-activated daemon). Only their run state, only when no socket can start them, only from a root-owned file.
ign() { printf "mkdir -p root/etc/bulig && printf '%s' >root/etc/bulig/postcheck-ignore.txt" "$1"; } # ign <file content, printf escapes>
# busd: a bus-activated daemon whose unit file is there all along, and that systemd knows now and no socket starts.
busd() { echo "$(unit busd.service "$1"); $(shw busd.service 'LoadState=loaded\nTriggeredBy=')"; } # busd <active and sub state>
busd_pre="echo 'busd.service static' >>data/unitfiles.txt"
post_case "a unit in the host's ignore list that started is info" pass "info  busd.service: not loaded -> active running (in the host's ignore list" "$(busd 'active running'); $(ign 'busd.service\n')" "$busd_pre"
post_case "a unit in the host's ignore list that stopped is info" pass "info  busd.service: active running -> inactive dead (in the host's ignore list" "sed -i.bak 's/^busd.service loaded active running/busd.service loaded inactive dead/' data/units.txt; $(shw busd.service 'LoadState=loaded\nTriggeredBy='); $(ign 'busd.service\n')" "$busd_pre; $(unit busd.service 'active running')"
post_case "a unit in the host's ignore list that failed is a warn that names it" pass "warn  busd.service is failed now (not loaded before). It is in the host's ignore list" "$(busd 'failed failed'); $(ign 'busd.service\n')" "$busd_pre"
post_case "the list takes comments, blank lines and a comment after a name" pass "info  busd.service: not loaded -> active running" "$(busd 'active running'); $(ign '# woken by the daily package job\n\nother.service\n  busd.service   # bus-activated\n')" "$busd_pre"
post_case "a unit not in the host's ignore list still fails" fail "+busd.service active running" "$(busd 'active running'); $(ign 'other.service\n')" "$busd_pre"
post_case "with no ignore list, a unit that started still fails" fail "+busd.service active running" "$(busd 'active running')" "$busd_pre"
post_case "a unit in the ignore list that a .socket triggers still fails" fail "+busd.service active running" "$(unit busd.service 'active running'); $(shw busd.service 'LoadState=loaded\nTriggeredBy=busd.socket'); $(ign 'busd.service\n')" "$busd_pre"
post_case "a unit in the ignore list that systemd does not know still fails (fail closed)" fail "+busd.service active running" "$(unit busd.service 'active running'); $(ign 'busd.service\n')" "$busd_pre"
post_case "a unit in the ignore list: its unit file state is still compared" fail "+busd.service masked" "$(busd 'active running'); sed -i.bak 's/^busd.service static/busd.service masked/' data/unitfiles.txt; $(ign 'busd.service\n')" "$busd_pre"
post_case "an ignore list that is a link is not used" fail "it is a link or not a plain file" "$(busd 'active running'); $(ign 'busd.service\n'); mv root/etc/bulig/postcheck-ignore.txt root/etc/bulig/real.txt; ln -s real.txt root/etc/bulig/postcheck-ignore.txt" "$busd_pre"
post_case "an ignore list writable by its group is not used" fail "postcheck-ignore.txt is writable by its group" "$(busd 'active running'); $(ign 'busd.service\n'); chmod 620 root/etc/bulig/postcheck-ignore.txt" "$busd_pre"
post_case "an ignore list writable by anyone is not used" fail "postcheck-ignore.txt is writable by anyone" "$(busd 'active running'); $(ign 'busd.service\n'); chmod 602 root/etc/bulig/postcheck-ignore.txt" "$busd_pre"
post_case "an ignore list owned by someone else is not used" fail "bulig is not owned by root" "$(busd 'active running'); $(ign 'busd.service\n'); export BULIG_TEST_OWNER_UID=\$((\$(id -u) + 1))" "$busd_pre"
post_case "an ignore list with a pattern in it is not used at all" fail "line 2 is not one service name (no patterns)" "$(busd 'active running'); $(ign 'busd.service\n*.service\n')" "$busd_pre"
post_case "an ignore list that names a Bulig unit is not used at all" fail "line 2 names a Bulig unit" "$(busd 'active running'); $(ign 'busd.service\nbulig-worker.service\n')" "$busd_pre"
post_case "an ignore list with two names on a line is not used at all" fail "line 1 holds more than one name" "$(busd 'active running'); $(ign 'busd.service other.service\n')" "$busd_pre"
post_case "an ignore list in a folder writable by its group is not used" fail "/etc/bulig is writable by its group" "$(busd 'active running'); $(ign 'busd.service\n'); chmod 775 root/etc/bulig" "$busd_pre"
if [ "$(id -u)" != 0 ]; then
  post_case "an ignore list that cannot be read is not used, and says so" fail "it cannot be read" "$(busd 'active running'); $(ign 'busd.service\n'); chmod 000 root/etc/bulig/postcheck-ignore.txt" "$busd_pre"
fi
post_case "an ignored unit does not hide a real change elsewhere" fail "8080" "$(busd 'active running'); $(ign 'busd.service\n'); echo 'LISTEN 0 1 0.0.0.0:8080 0.0.0.0:* users:((\"python3\",pid=7,fd=3))' >>data/ss.txt" "$busd_pre"
# Bulig's own units are filtered out of every snapshot; even in a hand-made one, a Bulig instance or a Bulig transient-looking name is never churn.
printf '## every service unit and its state (x)\nnginx.service active running\n## service unit files (state)\nnginx.service enabled\n' >"$work/own-b"
printf '## every service unit and its state (x)\nbulig-cli@w1.service active running\nnginx.service active running\nrun-u3.service active running\n## service unit files (state)\nnginx.service enabled\n' >"$work/own-a"
own_out="$(export STUB_DATA="$w/data"; . "$deploy/lib/common.sh"; . "$deploy/lib/snapshot.sh"; snapshot_compare "$work/own-b" "$work/own-a" "$work/own-b2" "$work/own-a2"; diff "$work/own-b2" "$work/own-a2")"
if grep -q '^> bulig-cli@w1.service active running' <<<"$own_out" && ! grep -q '^> run-u3' <<<"$own_out" && grep -q '^info  run-u3.service' <<<"$own_out" && ! grep -q 'info  bulig' <<<"$own_out"; then ok "a Bulig template instance is never counted as churn (it stays in the diff), a transient one next to it is"; else bad "Bulig's own as churn: $own_out"; fi


# A stop while the store is away must fit inside the unit's limit, or systemd kills the kernel and the next start waits for its lease. With
# the slowest heartbeat the runbook gives: two heartbeats and 5 s (storeRetryWindow), 3 s (Telegram's last lines), 10 s (stopWaitMs),
# 5 s (releaseLease), 10 s (storeCloseMs).
beat="$(sed -n 's/^"lease": {.*"heartbeatMs": \([0-9]*\) }$/\1/p' "$deploy/RUNBOOK.md")"
limit="$(sed -n 's/^TimeoutStopSec=\([0-9]*\)$/\1/p' "$deploy/systemd/bulig.service")"
if [ "${beat:-0}" -ge 10000 ] && [ "${limit:-0}" -gt $((beat * 2 / 1000 + 5 + 3 + 10 + 5 + 10)) ]; then ok "a stop while the store is away ($((beat * 2 / 1000 + 33)) s, with the runbook's slow heartbeat) fits in TimeoutStopSec ($limit s)"; else bad "a stop can take $((${beat:-0} * 2 / 1000 + 33)) s and TimeoutStopSec is ${limit:-missing}"; fi

# snapshot_unit_state stops reading at the unit it wants. On a real host the section behind it is far bigger than a pipe, so a lookup that
# quits early kills the writer with SIGPIPE, and under pipefail the whole postcheck died with exit 141 and no message (16 Dec 2026 release).
{ printf '## every service unit and its state (x)\nfirst.service active running\n'; seq -f 'filler%g.service inactive dead' 1 200000; } >"$work/big-snap"
big_out="$(set -euo pipefail; export STUB_DATA="$w/data"; . "$deploy/lib/common.sh"; . "$deploy/lib/snapshot.sh"; snapshot_unit_state "$work/big-snap" first.service)"; big_rc=$?
if [ "$big_rc" = 0 ] && [ "$big_out" = "active running" ]; then ok "a unit near the top of a big snapshot is read without SIGPIPE (exit 0, its state)"; else bad "big snapshot lookup: exit $big_rc, '$big_out'"; fi
# The same trap in a test of a string: `printf ... | grep -q` (or echo, or head) can lose the race to SIGPIPE under pipefail. The kit's scripts
# feed such checks from a here-string instead (comments and the tests left out).
stops_early='(printf|echo) [^|#]*\| *(grep +(-[A-Za-z]*q|--quiet|--silent)|head |sed .*[0-9/$]q([^A-Za-z/]|$)|awk .*([{;] *exit|exit *\}))'
pipe_hits="$(cd "$deploy" && grep -nE "$stops_early" ./*.sh lib/*.sh | grep -vE '^[^:]+:[0-9]+:[[:space:]]*#')"
if [ -z "$pipe_hits" ]; then ok "no printf or echo piped into grep -q, head, or a sed or awk that stops early in the kit's scripts (here-strings, safe under pipefail)"; else bad "a printf or echo piped into a command that stops early: $pipe_hits"; fi
# And the search itself: it finds each way to stop early, and leaves the ones that read to the end alone.
early="$(grep -cE "$stops_early" <<'LINES'
echo "a $x" | grep -Eq a
echo "a $x" | grep --quiet a
echo "a $x" | head -1
echo "a $x" | sed 3q
echo "a $x" | sed '/a/q'
echo "a $x" | awk '{exit 0}'
echo "a $x" | awk '/a/ {print; exit}'
echo "a $x" | awk '{ if (/a/) exit }'
LINES
)"
whole="$(grep -cE "$stops_early" <<'LINES' || true
echo "a $x" | grep -c a
echo "a $x" | sed 's/q/b/'
echo "a $x" | awk '{print $1}'
LINES
)"
if [ "$early" = 8 ] && [ "$whole" = 0 ]; then ok "that search finds all 8 ways to stop early and none of the 3 that read everything"; else bad "the search for early stops found $early of 8, and $whole that read everything"; fi
# The tests too, where one command reads a whole file or section and the next one stops at its first match. Such a line failed CI at random
# (31 Dec 2026), and one that looks for something bad would have passed for the same reason. A single short line in a pipe is safe.
file_hits="$(cd "$deploy" && grep -nE '[^<]"\$[A-Za-z_]+(/[^"]*)?" *\| *grep +(-[A-Za-z]*q|--quiet|--silent)' ./*.sh lib/*.sh test/*.sh | grep -vE '^[^:]+:[0-9]+:[[:space:]]*#|tail -n 1 ')"
if [ -z "$file_hits" ]; then ok "no file read piped into grep -q in the kit's scripts and tests"; else bad "a file read piped into grep -q: $file_hits"; fi


finish
suite_rc=$?
# The other suites: the restore drill and backup (stubbed tools), and the server half of a release (stubbed systemd).
# (BULIG_TEST_ONLY_THIS_FILE=1: mutations.py runs one suite at a time)
if [ -n "${BULIG_TEST_ONLY_THIS_FILE:-}" ]; then exit "$suite_rc"; fi
for suite in drill.sh release.sh setup.sh cluster.sh cli.sh gitcred.sh fence.sh health.sh watchdog.sh scan.sh units.sh invariant.sh; do
  echo
  echo "== $suite"
  bash "$here/$suite" || { suite_rc=1; echo "$suite: failed" >>"$BULIG_TEST_FAILS"; }
done
# The mutation proof itself takes hours and is not run here, but a mutation whose text no longer matches the code would rot unseen until
# then. Checking that every entry still applies takes a second.
echo
echo "== mutations.py --check"
python3 -I "$here/mutations.py" "$deploy" --check || { suite_rc=1; echo "mutations.py --check: failed" >>"$BULIG_TEST_FAILS"; }
# Said again at the end: a caller that keeps only the last lines (a push hook) must still see which check failed.
if [ "$suite_rc" -ne 0 ]; then echo; echo "== what failed"; grep . "$BULIG_TEST_FAILS" 2>/dev/null | head -10; fi
exit "$suite_rc"
