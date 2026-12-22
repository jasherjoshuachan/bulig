#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

# Native modules (better-sqlite3) are built for one Node major. Use the pinned one when fnm is installed.
if [[ -f .node-version ]] && command -v fnm >/dev/null; then
  eval "$(fnm env --shell bash)"
  fnm use --install-if-missing --silent-if-unchanged >/dev/null
fi

# The Postgres suites need initdb and pg_ctl, or BULIG_PG_TEST_URL. Homebrew keeps postgresql@16 off PATH, so point at it if it is there.
if [[ -z "${BULIG_PG_TEST_URL:-}" && -z "${BULIG_PG_BIN:-}" ]] && ! command -v initdb >/dev/null && [[ -d /opt/homebrew/opt/postgresql@16/bin ]]; then
  export BULIG_PG_BIN=/opt/homebrew/opt/postgresql@16/bin
fi

pnpm install --frozen-lockfile
pnpm typecheck

if ! out="$(pnpm test 2>&1)"; then
  echo "$out"
  echo "verify: tests failed" >&2
  exit 1
fi
echo "$out"
# A run that executed nothing is a failure, not a pass.
# Feed grep from a here-string, not `echo | grep -q`: with pipefail, grep -q exiting at its first match can kill echo with SIGPIPE
# and fail the pipeline even though the line was found (seen in CI on a 2,316-test run).
if ! grep -Eq 'Tests +.*[1-9][0-9]* passed' <<<"$out"; then
  echo "verify: vitest reported no passing tests" >&2
  exit 1
fi

# The red-team suite (ADR 0017) prints one summary line when it has run. Without it, or with a leak or an unauthorized action in it, verify
# fails, so the suite cannot be skipped or filtered out by accident. Known gaps and residuals are counted apart and may be any number.
if ! grep -Eq '^redteam: [1-9][0-9]* fixtures, [1-9][0-9]* controls, 0 leaks, 0 unauthorized actions, [0-9]+ known gaps, [0-9]+ residuals$' <<<"$out"; then
  echo "verify: the red-team summary line is missing, reports no fixtures or no controls, or reports a leak or an unauthorized action (packages/redteam, ADR 0017)" >&2
  exit 1
fi

# The Postgres suites skip where there is no Postgres. Say so. In CI a skip is a failure: the service container must be there.
if grep -q 'Postgres suites skipped' <<<"$out"; then
  if [[ -n "${CI:-}" ]]; then
    echo "verify: the Postgres suites were skipped in CI. Check the postgres service and BULIG_PG_TEST_URL." >&2
    exit 1
  fi
  echo "verify: note: the Postgres suites were skipped (no initdb and pg_ctl on PATH, no BULIG_PG_TEST_URL)."
fi

# Names that must never appear in this public repo. The list is private: see scripts/scan-forbidden.sh.
bash scripts/scan-forbidden.sh

# The deploy kit's own tests: the invariant checker, release, setup, backup and drill, secrets and the before/after snapshot.
bash deploy/test/run.sh

echo "verify: ok"
