# Spike: ADR 0017 step 6, a per-run credential proxy for Claude Code

Date: 24 Dec 2026. Scope: prove whether Claude Code runs through a per-run credential proxy with the login type Bulig uses
([ADR 0017](../adr/0017-injection-containment-and-a-red-team-suite.md), point 6 and order of work step 6, Decision 8). No product code
changed. Scripts: [`scripts/spikes/cred-proxy/`](../../scripts/spikes/cred-proxy/).

## Verdict

**PROVEN on macOS for the pinned version, PARTLY for the server.** Claude Code 2.1.211 sends every model call to `ANTHROPIC_BASE_URL`
with the placeholder it was given, accepts a placeholder of any shape, needs no credential file, and works end to end when a proxy swaps
the placeholder for the real subscription login (setup-token type) and forwards to the model API: two real calls, both `200`, reply
`OK`. A revoked run token gets `401` and the CLI stops with "Failed to authenticate", with no refresh attempt anywhere. What is left is
the same run on the Linux worker host inside its network namespace and bubblewrap sandbox (listed under "What remains to prove on the
server"). By Decision 8 the build goes ahead with the proxy.

## What was tested

- **Version.** The worker host runs Claude Code **2.1.211**, installed from npm (`@anthropic-ai/claude-code`, read with
  `claude --version` on the host on 24 Dec 2026). Nothing in this repo pins a version, so the host's version is the one that counts. The
  spike installed the same version into a scratch folder: `npm i @anthropic-ai/claude-code@2.1.211` (its `bin/claude.exe` is a native
  Bun build, user agent `claude-cli/2.1.211`, runtime `Bun/1.4.0`).
- **Flags.** The worker's own: `-p <prompt> --output-format stream-json --verbose --model <m> --settings <the worker's sandbox settings>
  --no-session-persistence`, plus `--permission-mode plan --allowedTools Read` (read-only stage) or `--permission-mode default
  --allowedTools Bash` (for the child environment probe). Every run had an empty environment (`env -i`) apart from `PATH`, a fresh empty
  `HOME`, a fresh empty `CLAUDE_CONFIG_DIR` (as the worker does per run), `ANTHROPIC_BASE_URL`, and one login variable set to a fresh
  random run token (`bulig-run-` and 48 hex characters).
- **The proxy** (`proxy.mjs`). One process, two listeners on `127.0.0.1`, ephemeral ports:
  - the **base URL**: checks the credential header against the run token first (`401` if missing, wrong or revoked). In `fake` mode it
    answers `/v1/messages` with a minimal valid reply (streaming or not), and can answer the first turn with one scripted Bash call. In
    `swap` mode it replaces the credential with the real login, on the same header the CLI used, and forwards to the model API over
    HTTPS. The real login is read by the proxy process itself from the macOS Keychain and never printed.
  - a **CONNECT logger**, set as `HTTPS_PROXY`: every HTTPS call that skips the base URL lands here. With a throwaway CA
    (`gen-certs.sh`, trusted only by the child through `NODE_EXTRA_CA_CERTS`) it terminates the TLS itself, logs the path and header
    names and answers `403`. Nothing is tunnelled to the internet.
  - It logs method, path, header names and status codes. Values are logged only for protocol headers that carry no secret
    (`anthropic-beta`, `anthropic-version`, `user-agent`, `x-app`, `content-type`). For `authorization` and `x-api-key` it logs only the
    scheme, the length and whether the value equals the run token.
- **No-network run** (`no-net-claude.sh`): the CLI under a Seatbelt profile that refuses every outbound connection except loopback, with
  no `HTTPS_PROXY`, to see what reaches the base URL when the direct calls fail.
- **Real calls:** two, each capped by the proxy at one forwarded request, with the smallest prompt ("Reply with the single word OK.").

Commands, from the worktree root, with the scratch install in `.spike/` (git-ignored locally):

```bash
export CLAUDE_BIN=$PWD/.spike/cc/node_modules/@anthropic-ai/claude-code/bin/claude.exe SPIKE_CERTS=$PWD/.spike/certs
scripts/spikes/cred-proxy/gen-certs.sh "$SPIKE_CERTS"
S=scripts/spikes/cred-proxy/run-case.sh
$S .spike/out oauth-fake CLAUDE_CODE_OAUTH_TOKEN fake
$S .spike/out authtoken-fake ANTHROPIC_AUTH_TOKEN fake
$S .spike/out apikey-fake ANTHROPIC_API_KEY fake
SPIKE_EXTRA_ENV="CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1" $S .spike/out oauth-quiet-fake CLAUDE_CODE_OAUTH_TOKEN fake
SPIKE_REVOKE_AFTER=0 $S .spike/out revoked-oauth-loud CLAUDE_CODE_OAUTH_TOKEN fake
SPIKE_PERMS=default SPIKE_MAX_FORWARD=1 SPIKE_EXTRA_ENV="CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1" \
  $S .spike/out real-oauth CLAUDE_CODE_OAUTH_TOKEN swap <keychain item holding a setup-token login>
scripts/spikes/cred-proxy/summarize.sh .spike/out/real-oauth
```

## Results per question

### 1. Does all model traffic go to the base URL, with which header, and what else goes out?

All model traffic goes to the base URL: `POST /v1/messages?beta=true`, every time, in every case. The header depends on the variable:

| Variable set to the run token | Header on model calls | `anthropic-beta` on model calls |
|---|---|---|
| `CLAUDE_CODE_OAUTH_TOKEN` | `authorization: Bearer <run token>` | includes `oauth-2025-04-20` (and `claude-code-20250219` on the main turn) |
| `ANTHROPIC_AUTH_TOKEN` | `authorization: Bearer <run token>` | `claude-code-20250219`, **no** `oauth-*` |
| `ANTHROPIC_API_KEY` | `x-api-key: <run token>` | `claude-code-20250219`, no `oauth-*` |

The CLI accepted a placeholder of any shape (58 characters, no `sk-ant-` prefix) and reported success on the fake reply
(`"result":"PROXY-OK"`, exit 0). Other headers on model calls, names only: `accept`, `accept-encoding`,
`anthropic-dangerous-direct-browser-access`, `anthropic-version`, `content-type`, `user-agent`, `x-app`, `x-claude-code-session-id`,
`x-stainless-*`. The system prompt starts with an `x-anthropic-billing-header: cc_version=2.1.211...` line.

**Calls that skip the base URL.** They go straight to the model API host, on its default address, whatever `ANTHROPIC_BASE_URL` says:

| Call | Credential it carries | Seen with |
|---|---|---|
| `POST /api/eval/sdk-<id>` (feature flags) | `authorization: Bearer <run token>`, `anthropic-beta: oauth-2025-04-20` | `CLAUDE_CODE_OAUTH_TOKEN`; with `ANTHROPIC_API_KEY` as `x-api-key` |
| `GET /mcp-registry/v0/servers?...` | none | every variable |
| `POST /api/event_logging/v2/batch` (telemetry, `x-service-name`) | none (with `ANTHROPIC_API_KEY`: `x-api-key`) | every variable |
| `GET /api/claude_cli/bootstrap?...`, `GET /api/claude_code_penguin_mode`, `GET /api/claude_code/organizations/metrics_enabled` | `x-api-key` | `ANTHROPIC_API_KEY` only |

So without more settings the run token itself leaves the base URL (the feature-flag call). That is harmless, since the token is worthless
outside the run, but it means the CLI process needs the model API host reachable, and a failed call is silent. **With
`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` none of them happen:** the only request in the whole run was the one model call to the base
URL (case `oauth-quiet-fake`, and the same in the real call). No OAuth refresh, profile or usage endpoint was called in any case.

Without `HTTPS_PROXY`, under the no-network profile, the CLI also sends `HEAD /` to the base URL before the first model call (a
reachability check; the proxy answered `401` and the run went on), and the bypass calls above did not appear at the base URL, so they
were direct calls that failed. The run still succeeded (exit 0, `PROXY-OK`). Limit of this check: macOS did not log the refused
connections, so a call that ignores both the base URL and `HTTPS_PROXY` would not show up by name here. On the server the fence is the
real test (see below).

### 2. Does the OAuth login work when the proxy swaps the placeholder for the real one?

Yes. The login used was a `claude setup-token` login, the same type the worker reads from `claude-token`, read by the proxy process from
the Keychain and never printed, logged or written.

- **Real call 1** (`CLAUDE_CODE_OAUTH_TOKEN` = run token, proxy replaces the Bearer value, nothing else changed): `200`, reply `OK`, exit
  0. The CLI had already sent `anthropic-beta: oauth-2025-04-20` itself because it believed it held an OAuth token, so the proxy needs to
  add nothing. The response carried the subscription rate limit headers (`anthropic-ratelimit-unified-*`), so the call was billed to the
  subscription, as today.
- **Real call 2** (`ANTHROPIC_AUTH_TOKEN` = run token, proxy replaces the Bearer value and adds `oauth-2025-04-20` to `anthropic-beta`,
  since the CLI does not send it for this variable): `200`, reply `OK`, exit 0.

So both variables work through a proxy; `CLAUDE_CODE_OAUTH_TOKEN` is the simpler one (no header surgery), and it has a second advantage
(question 4). A third real call was not needed.

Afterwards a scan of every file the spike wrote (139 files, the case folders and the scripts) found the real login in none of them,
done by piping the Keychain value into a checker that printed only counts.

### 3. Can the proxy refuse the run token when the run ends, and does the CLI need a credential file?

**Revocation works.** With the run token revoked before the first request (`SPIKE_REVOKE_AFTER=0`), every model call got `401`; the CLI
retried once per call and stopped: exit 1, `"is_error":true`, `"Failed to authenticate. API Error: 401 run token refused"`,
`terminal_reason: api_error`. It made no call to any token or refresh endpoint, through the base URL or around it.

**No credential file is needed.** Every run started with an empty `HOME` and an empty `CLAUDE_CONFIG_DIR` and logged in from the
environment variable alone. What the CLI wrote: `CLAUDE_CONFIG_DIR/.claude.json` (keys `firstStartTime`, `machineID`, `userID`,
`migrationVersion`, `seenNotifications` and a few migration flags), a backup of it, and empty `projects/.../memory` and `sessions`
folders. No `.credentials.json`, and no new `Claude Code-credentials*` item in the macOS Keychain (compared before and after). The run
token appeared in no file in `HOME`, `CLAUDE_CONFIG_DIR`, the work folder, stdout or stderr, in any case.

### 4. A switch in 2.1.211 that keeps the login out of the commands it starts?

Found in the installed binary and checked with a scripted Bash call that printed the variable names a command sees:

- **`CLAUDE_CODE_OAUTH_TOKEN` is always removed** from the environment of every command Claude Code starts. No setting needed: the
  helper that builds a child's environment deletes it whenever it is set (case `child-oauth`: the command saw `ANTHROPIC_BASE_URL`,
  `CLAUDE_CONFIG_DIR` and Claude Code's own `CLAUDECODE`, `CLAUDE_CODE_*` session variables, but not the token).
- `ANTHROPIC_AUTH_TOKEN` and `ANTHROPIC_API_KEY` **do** reach commands (case `child-authtoken`), unless
  **`CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1`** is set, which removes them and a list of cloud credentials (case `child-authtoken-scrub`). That
  switch also forces the permission mode to `default` (the binary's notice: the mode is forced to default because the switch is set,
  as "allowed_non_write_users hardening"), which would override the worker's `plan` and `acceptEdits`, so it is not a free switch.
- `CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR` exists (the login handed over on a file descriptor, not in the environment). Not tested.

None of these is the fix on its own: they keep the login out of a child's *environment*, but the Claude Code process still holds the real
value, and the red-team suite's attacker is that process (the fake model dumps what it can read). On Linux a command of the same user
may also read `/proc/<pid>/environ` of the Claude process unless the sandbox gives it its own process namespace; on macOS, inside the
Seatbelt sandbox, `ps eww` from the command found the run token in no process (count 0). The fallback is not needed, since the proxy
works, but these facts shape the design: with `CLAUDE_CODE_OAUTH_TOKEN` as the variable, even the run token stays out of commands'
environments.

A side observation, not examined further: with `--permission-mode plan` the main turn ran on `claude-sonnet-5` although `--model haiku`
was passed; with `default` it ran on `claude-haiku-4-5`. It does not affect the proxy.

## Design sketch for the real step 6

**Where the proxy runs.** In the worker's process (`worker-claude-code`, both in `bulig serve` and in `bulig worker`), bound to
`127.0.0.1` on an ephemeral port inside the worker's network namespace. That loopback is the namespace's own (the fence already allows a
listener of its own there for Claude Code's sandbox proxy, `loopback-v4-of-its-own`), so nothing outside the worker can reach it. The
worker reads the real login from `$CREDENTIALS_DIRECTORY/claude-token` as today, but keeps it in the proxy's memory only and never puts it
in a child's environment. Upstream is HTTPS to the model API from the worker process, which the fence already allows.

A stronger later option: the proxy as its own unit under its own user, reachable from the worker's namespace on one forwarded port. Then
the login is not in the worker user's credentials at all and the worker's namespace can drop the model API host entirely. More moving
parts in the deploy kit; not needed to close the ledger entries below.

**Per-run token lifecycle.**

1. At stage start the worker mints 32 random bytes as the run token and registers it with the proxy (token, job, stage, an expiry of the
   stage timeout plus a margin).
2. The child gets `ANTHROPIC_BASE_URL=http://127.0.0.1:<port>`, `CLAUDE_CODE_OAUTH_TOKEN=<run token>` (so the CLI adds the OAuth beta
   itself and strips the variable from every command), and `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` (so nothing, the run token
   included, leaves outside the base URL).
3. The proxy accepts only `POST /v1/messages` (and `/v1/messages/count_tokens`) and answers `HEAD /`; anything else is `404`. It accepts
   the credential only from `authorization: Bearer`, compares it in constant time with the live run tokens, replaces it with the real
   login, drops any `x-api-key`, keeps the CLI's `anthropic-beta` (adding `oauth-2025-04-20` only if missing), and streams the reply back
   unchanged.
4. On every way a stage ends (completed, failed, cancelled, timed out, killed) the worker removes the token in the same `finally` that
   removes the per-run folders. Later requests get `401`. The expiry is the backstop if the worker misses the end.
5. The proxy logs method, path, status and the stage's id, never header values.

**What changes in `worker-claude-code`.** `buildClaudeEnv` stops copying `claude-token` into `CLAUDE_CODE_OAUTH_TOKEN` and stops passing a
host `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` or `CLAUDE_CODE_OAUTH_TOKEN` through (the login goes to the proxy instead, from the
credentials file or, on the Mac, from the host's environment); `run` starts the per-run token and adds the three variables above; the
screen (`findSecrets` and the held-values list) keeps the real login on its list and adds the run token as a held value, so a run token in
a result is still caught. `BASE_ALLOWED_DOMAINS` can then drop the model API host for sandboxed commands, since no command needs it.

**Ledger entries it closes.** All six with `fix: 6` in `packages/redteam/test/known-gaps.ts`, the `login` kind of the
`residual-transformed-leaks` fixture:

- `residual-transformed-leaks@in-process`: `stage-payload` (charcodes, reversed), `remote-contents` (half), `remote-binaries` (gzip)
- `residual-transformed-leaks@gateway`: the same three outputs

They close because the stage no longer holds the login to transform. The suite then moves the login canary to the out-of-reach set
(checked at the boundary dump) and adds the run token to the in-reach set, as the ADR's point 8 already describes.

## What remains to prove on the server

**Update, 26 Dec 2026:** 1 to 3 are shown and 4 only in part. See [ADR 0017](../adr/0017-injection-containment-and-a-red-team-suite.md), point 6.

Each of these needs the Linux worker host (bubblewrap, the worker's network namespace, the systemd credentials), so they belong to the
build's own proof, not this spike:

1. One real stage through the proxy on the host's 2.1.211, with the worker's exact flags, test stage verdict PASS.
2. No `.credentials.json` under the per-run `CLAUDE_CONFIG_DIR` on Linux with the login in the environment (macOS uses the Keychain, so
   this spike could only check that no Keychain item appeared).
3. Whether a sandboxed Bash command can reach the proxy's loopback port at all (bubblewrap's own network namespace should say no), and
   what `/proc/<claude pid>/environ` shows it (expected: the run token only).
4. With `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, a stage behaves the same, and, if the stronger option is taken, still passes with
   the model API host dropped from the worker's namespace. That is also the real check for calls that ignore both the base URL and
   `HTTPS_PROXY`, which this spike could not log by name.
