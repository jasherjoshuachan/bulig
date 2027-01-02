# 0015. Look at the live site after the merge, and offer a revert

Status: accepted, 21 Dec 2026 (Jasher). Shipped in #126 to #131 (8220b9b). Roadmap v0.5 "Eyes". Build order step 5 in the target spec.

## Context

A job ends when its PR is merged. For a repo that deploys on every merge to its base branch, that is not the end of the change. The
merge is what ships it. Today nobody looks at the site after that. A merge can pass review and CI and still break the live site: a
missing environment variable, a build that only fails on the host, a page that renders empty. The first person to notice is a visitor.

Bulig does not deploy anything. The target repo's host does that on its own when the base branch moves (a platform connected to
GitHub, or a workflow on the base branch). Bulig only has to learn that the deploy of this merge finished, look at the site, and say
so. If the site is broken, the fastest safe fix is usually a revert of the merge. That is a world-changing act, so it needs a person's
tap, like the merge did.

Two facts of today's code shape the design. A job ends `done` the moment `pr.merged` arrives, and the github plugin removes the job
worktree and branch at merge. So Eyes keeps the job open after the merge, and the revert works without that worktree.

## Decision

Four new stages after `merge`, in this order: `deploy`, `live`, `approve-revert`, `revert`. None of them runs Claude. Each one is
recorded as a stage, so `decide()` stays a pure function of the record. The job stays `running` after `pr.merged` and ends `done`
when the Eyes stages are finished, whatever they found.

1. **The merge commit is on record.** After a squash merge, the github plugin reads the PR's merge commit and base branch and adds
   them to `pr.merged`: `{ number, mergeSha?, base? }`. Both fields are optional and new. The pipeline stores them on the merge stage.

2. **deploy: wait until the host says this commit is live.** `pipeline-dev` looks up the job's repo in its `eyes` config (by alias,
   matched on the repo folder). Three cases:
   - No entry for the repo, or no `mergeSha` on record: the pipeline opens a `deploy` stage and closes it at once as passed with
     `{ skipped: "<why>" }`. `decide()` reads that and ends the job `done`. A repo with no deploy is skipped, and the record says so.
   - `source: "github"`: `pipeline-dev` emits `deploy.requested { source, repoPath, sha, environment, deadline, pollMs }`. The github
     plugin polls the GitHub deployments API for that commit in that environment. A deployment whose latest status is `success`
     answers `deploy.done`. `failure` or `error` answers `deploy.failed { kind: "failed" }`. If our deployment is `inactive` or never
     appears, a later successful deployment in the same environment counts when GitHub's compare says its commit contains ours
     (`ahead` or `identical`).
   - `source: "url"`: `pipeline-dev` emits `deploy.requested { source, url, sha, deadline, pollMs }`. The live-check plugin polls the
     URL (a version endpoint the site serves) until the body holds the merge commit's SHA, full or its first 12 characters.
   - Past `deadline` with no answer: `deploy.failed { kind: "timeout" }`. A read that keeps failing: `deploy.failed { kind: "error" }`.

   `deadline` is the merge stage's end time plus `deploy.timeoutMs`. It is computed from the record, so a restart does not give the
   wait a fresh clock.

3. **live: look at the site.** After `deploy.done`, `pipeline-dev` emits `live.requested { checks, settleMs, attempts, retryDelayMs,
   sha }`. The live-check plugin waits `settleMs`, then fetches each configured URL with no Claude, no cookies, no redirects followed,
   and `cache-control: no-cache`. A check passes when the status equals `expectStatus` (default 200) and, if `expectText` is set,
   the first 1 MB of the body contains it. A check counts as failing only after `attempts` failures in a row, `retryDelayMs` apart.
   A timeout, a refused connection or a DNS failure is a failing check: the site is not answering. It answers
   `live.passed { results }` or `live.failed { kind: "failing", reason, results }`. `kind: "error"` is kept for a check that could
   not be run at all (a bad config that got past start).

4. **approve-revert: offer, never act.** A revert is offered only on positive evidence that the merge broke something:
   `live.failed` with `kind: "failing"`, or `deploy.failed` with `kind: "failed"` (the host itself said the build failed). A timeout
   or an error is reported and the job ends `done`. Nothing is offered on a guess. The offer is an ordinary approval:
   `approval.requested { kind: "revert", stageId, summary, url, headSha }`, where `url` is the merged PR and `headSha` is the merge
   commit. The card says what failed, and that Approve opens a revert PR and does not merge it. A tap is the only yes. The control
   socket still never approves, and with approvals tap-only `bulig approve` refuses as it does today.
   - **Deny keeps the change.** The stage closes as failed with `deniedBy`, and the job ends `done`, not `cancelled`. The code is on
     main and the record must say so.
   - `/cancel` during any Eyes stage stops the watching the same way: the open stage closes with `{ stopped: true }` and the job
     ends `done`.

5. **revert: open a revert PR.** On a tap, `pipeline-dev` emits `revert.requested { repoPath, number, mergeSha, base, branch, title,
   body }`. This event needs a new capability, `revert.request`, which the kernel enforces like `merge.request`. Only
   `pipeline-dev` holds it. The github plugin:
   - checks that the job's latest `approve-revert` stage passed, and refuses otherwise;
   - looks for a PR whose head is `branch` (`<branchPrefix>/revert-<pr number>-<job id, 8 chars>`). If one is open or merged, it
     answers with that one, so a restart never opens a second;
   - fetches origin and checks that `mergeSha` is on the base. In a fresh worktree on `branch`, made from the base tip, it runs
     `git revert --no-edit <mergeSha>` with the bot identity. It checks that the revert changes exactly the files the merge commit
     changed;
   - on a conflict, lists the files, aborts, removes the worktree and answers `revert.failed { error, conflicts }`;
   - otherwise pushes the branch (a plain push), opens the PR against the base, removes the local worktree and branch, and answers
     `revert.opened { url, number, headSha }`.

   Bulig never merges the revert PR. It goes through the repo's own CI, and a person merges it on GitHub. Either answer ends the job
   `done`. Telegram sends the PR link, or the conflicting files with "revert by hand".

### Events

| Event | From | Payload |
|---|---|---|
| `pr.merged` | github | `{ number, mergeSha?, base? }` (two new optional fields) |
| `deploy.requested` | pipeline-dev | `{ source: "github", repoPath, sha, environment, deadline, pollMs }` or `{ source: "url", url, sha, deadline, pollMs }` |
| `deploy.done` | github or live-check | `{ sha, deployedSha, via: "exact" \| "later", environmentUrl? }` |
| `deploy.failed` | github or live-check | `{ kind: "failed" \| "timeout" \| "error", reason }` |
| `live.requested` | pipeline-dev | `{ sha, checks: { url, expectStatus, expectText?, timeoutMs }[], settleMs, attempts, retryDelayMs }` |
| `live.passed` | live-check | `{ results: { url, status, ms }[] }` |
| `live.failed` | live-check | `{ kind: "failing" \| "error", reason, results: { url, status?, error?, missingText? }[] }` |
| `approval.requested` | pipeline-dev | adds `kind: "revert"`, with `url` (merged PR) and `headSha` (merge commit) |
| `revert.requested` (needs `revert.request`) | pipeline-dev | `{ repoPath, number, mergeSha, base, branch, title, body }` |
| `revert.opened` | github | `{ url, number, headSha }` |
| `revert.failed` | github | `{ error, conflicts? }` |

All are experimental, like `checks.*` in ADR 0014. There is one producer and one consumer for each. Only one plugin answers each
`deploy.requested`: github takes `source: "github"`, live-check takes `source: "url"`, and each ignores the other source.

### decide()

After a merge stage that passed, `decide()` reads only stages after it:

- no `deploy`: `deploy`. Running: wait. Passed with `skipped`: done.
- `deploy` failed: `kind: "failed"` goes to the revert offer. Anything else: done.
- no `live` after `deploy`: `live`. Running: wait. Passed: done. Failed with `kind: "failing"`: the revert offer. Otherwise: done.
- the revert offer: no `approve-revert`: approve (revert). Running: wait. Failed (denied or stopped): done.
- passed: no `revert`: `revert`. Running: wait. Passed or failed: done.

`perform()` turns each action into a stage and an event. It reads the config and the clock. `decide()` does not.

### Restart

- `deploy` and `live` only read. They join `checks` in the list of stages that do not hold up a cleanup and need no worktree reset.
  A restart that finds one running marks it interrupted and asks again. `deploy` keeps its deadline, because the deadline comes from
  the merge stage on record. A deadline that has already passed gets one last read, then `deploy.failed { kind: "timeout" }`.
- `approve-revert` is an `approve-` stage, so ADR 0009 applies as it is. A question never noted as sent is asked again under a new
  stage id.
- `revert` does not write into the job worktree, which the merge already removed. A restart asks again. The github plugin finds the
  PR it already opened by its branch name, or removes a half-made revert worktree and starts over.

### Config

In `pluginConfig["pipeline-dev"]`:

    "eyes": {
      "my-project": {
        "path": "~/Projects/my-project",
        "deploy": { "source": "github", "environment": "Production", "timeoutMs": 900000, "pollMs": 15000 },
        "checks": [
          { "url": "https://example.com/", "expectStatus": 200, "expectText": "Welcome", "timeoutMs": 10000 }
        ],
        "settleMs": 30000,
        "attempts": 3,
        "retryDelayMs": 20000
      }
    }

`deploy.source: "url"` takes `"url"` in place of `"environment"`. Checks without a deploy block are refused: looking before the new
commit is live checks the old site. At most 5 checks per repo. URLs must be `https` or `http`, with no user or password in them. At
start, `serve` refuses a config that has `eyes` but no `live-check` plugin enabled, or no `revert.request` grant for `pipeline-dev`,
or an alias whose `path` differs from the same alias in `channel-telegram.repos`. The live-check plugin also refuses a URL whose host
is a loopback, link-local or private address literal. On a server, the kernel unit's address deny list blocks the rest. URLs come
only from the config file. A plan, an issue or a PR can never name one.

## In my words (Jasher)

On a repo that deploys itself, the merge isn't the end of a change. It's the moment the change goes live, and until now nobody looked. Now Bulig waits until the host says this commit is live (or a later one that contains it), checks the pages I listed, and tells me what it saw.

If a page keeps failing, or the host says the build failed, Bulig offers a revert and does nothing else. My tap opens a revert PR, and I still merge that myself on GitHub. A deploy that times out, or a check that couldn't run, is reported, never offered a revert. I'd rather miss a revert than undo good work on a guess.

It's off for every repo until I give it an eyes entry.

## Choices made on the way

- **The host's own word that this commit is live.** A fixed wait after the merge would check the old site and pass it. The deploy
  stage needs proof of which commit is live: a GitHub deployment for that SHA, or a version URL that serves it.
- **A later deploy that contains ours counts.** Hosts skip or cancel a deploy when a newer commit lands right behind it. Our commit is
  still live if the newer one contains it. The `url` source cannot see that, so there a newer commit ends in a timeout. That is a
  known limit.
- **No redirects followed.** A 301 is a status like any other, and `expectStatus` can name it. Following redirects would let the site
  send the check somewhere the config never named.
- **Several failures in a row before "failing".** CDNs and cold starts give one bad answer now and then. Three in a row, 20 s apart,
  is a broken site, not a blip.
- **Deny ends the job done, not cancelled.** Cancelled means the work did not happen. Here it did. A failed live check also ends the
  job `done`, with the outcome in `/status` and the final message. `failed` would invite `/retry`, which would redo a change that is
  already on main.
- **A failed deploy is offered a revert too.** When the host says the build of this commit failed, main can no longer deploy until it
  is fixed. The offer still needs a tap.
- **The revert runs locally, in its own worktree.** It reuses the fetch, identity and push code and the `@bulig/git` hardening that
  sync already uses. GitHub's revert API (the GraphQL `revertPullRequest`
  mutation) was not chosen because it gives no list of conflicting files.
- **Eyes has no enforce mode.** The gates warn first and enforce after a soak (ADR 0013). Eyes never acts without a tap, so it has
  nothing to enforce.

## Consequences

- A merge to a repo with Eyes set up is followed by a deploy line, a live check line, and either "job done" or a revert card. In Telegram the good news is on the job's progress message since [ADR 0030](0030-one-message-per-job.md).
- "job done" comes later than today, by the deploy time plus the settle and the checks. A repo with no Eyes entry gets one extra
  skipped stage and ends at once, as before.
- A live check that fails never changes the site on its own. The worst outcome without a tap is a Telegram message.
- The revert PR is one more PR on the repo that a person merges by hand. Bulig adds no new merge route.
- One new kernel-enforced capability (`revert.request`) and one new approval kind (`revert`). Under the release-candidate rules in
  docs/sdk-v1.md that widens a stable payload field, so it is recorded here and in the SDK page, and the SDK moves to `1.0.0-rc.8`.
  Configs that list `grants` must add `revert.request` to `pipeline-dev` before they turn Eyes on.
- The live check runs in the kernel process, from the kernel's network. On a fenced server it can reach public addresses only.
- The gates' soak (ADR 0013) is unchanged. Eyes adds no gate verdicts.

## Not chosen

- **Auto-revert on a failed check.** A false alarm would undo good work with nobody asking. Reverting is world-changing, so it fails
  closed.
- **Merging the revert PR from the same tap.** One tap would cover two world-changing acts, and the second one (the merge) would go
  ahead without anyone seeing the revert PR's checks.
- **A browser check.** v0.5 checks status and text over HTTP. A browser in the kernel process would be a large new dependency and a
  new way in. A later browser mode can build on the same events.
- **Ending the job at merge and starting a new job for Eyes.** A second job would need its own plan and scope, and `/retry` on it
  would mean nothing. Keeping the stages in the same job keeps one record per change.

## Build order

Six PRs, each inert until the last: (1) this ADR and the SDK contract (`revert.request`, rc.8); (2) github: merge commit on record and
the deploy wait; (3) github: the revert PR; (4) the `live-check` plugin; (5) channels: the revert card; (6) `pipeline-dev` wiring,
start checks and docs. Only (6) starts emitting the new requests.
