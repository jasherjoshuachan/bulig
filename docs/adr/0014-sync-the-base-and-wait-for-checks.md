# 0014. Test on the latest base, and wait for the PR's checks before the merge card

Status: accepted, 21 Dec 2026 (Jasher). Tracks #123.

## Context

Job d6167796 on jasher-portfolio (18 to 20 Dec 2026) showed two gaps in one run:

- **The merge card went out before CI ran.** The worktree was made from a fresh origin/main at 17:15Z. The PR opened and the merge card
  went out at 17:49Z. The PR's CI finished, failing, at 17:50Z. Two days later the tap reached the merge step, which read the checks,
  refused with `merge.failed: checks failing`, and failed the job. The refusal was right; the tap was wasted.
- **The test stage never saw what CI saw.** CI runs on the PR merged with its base. Main gained a conflicting change at 17:45Z, after the
  test stage started at 17:43Z. A new component on main also set `aria-current`, so the job's new test found two matches on the merge
  ref and one on the branch. The test stage passed; CI failed.

The worktree step already fetches before it starts, so a stale start was not the problem. Main moving during the job was, and so was
asking for the merge before the checks had run. The only fix on the day was a new PR, because pushing to the job's branch moves the
reviewed head.

## Decision

Two new steps, both run by the github plugin without Claude, both recorded as stages so `decide()` stays a pure function of the record.

1. **sync, before every test stage.** After a build passes, and before the test stage of that round, `pipeline-dev` emits
   `sync.requested { cwd }`. The github plugin fetches origin (with the token, retried like the worktree fetch), finds the base exactly
   as the worktree step does, and:
   - if the base commit is already in the branch, answers `sync.done { merged: false, base }`;
   - otherwise, with a clean worktree, runs `git merge --no-ff` of that commit, signed with the plugin's commit identity, and answers
     `sync.done { merged: true, sha, base }`;
   - on a conflict, lists the conflicted paths, runs `git merge --abort`, and answers `sync.failed { error, conflicts }`. The job fails
     with the files named. A conflict is not sent back to the build stage: resolving someone else's change is a person's call.
   - in a repo with no origin, answers `sync.done { merged: false }`. There is nothing to catch up with and no PR.

   Each rebuild round syncs again. `sync` is an editing stage: a restart that finds it running resets the worktree (`git reset --hard`
   clears a half-done merge) and runs it again.

2. **checks, after the PR and before the merge card.** After the PR step, `pipeline-dev` emits `checks.requested { cwd, number, headSha }`.
   The github plugin waits for that head's checks with the loop the merge step uses (one shared function), with the same cancellation,
   retries, incomplete-read rule and `allowNoChecks`. It answers `checks.passed { count }` or
   `checks.failed { kind, reason, failing? }`, where `kind` is `failing`, `pending`, `nochecks` or `error`.
   - `failing` goes back to the build stage, while `maxBuildAttempts` lasts, with the failing checks and their links and a note that CI
     runs on the PR merged with the latest base. The next round syncs, tests, reviews, and pushes its commits to the same PR (a plain
     push; the branch only ever moves forward), then waits for the checks of the new head. Once the budget is spent the job fails with
     the reason, and Telegram shows the links.
   - Any other kind fails the job with the reason, as the merge step does today.
   - The merge card is asked for only after the checks pass, and says how many passed.
   - The merge step keeps its own read of the checks as a second line of defence: a check can be re-run and fail between the card and
     the tap.

   Everything after a build (sync, test, docs, review, pr, checks, approve-merge, merge) is looked up within the latest build round, so
   a PR or checks result from an earlier round never counts.

## Choices made on the way

- **A short grace for checks to appear.** Right after a push, GitHub has not yet registered the workflow's runs, so a head with no checks
  is not yet a head with none. The checks step waits up to `checksGraceMs` (default 60000) for the first check before it applies
  `allowNoChecks`. The merge step does not: by the time a person taps, the checks are long there.
- **An incomplete read is read again in the checks step.** The merge step refuses at once on an incomplete read (asking again may read
  every page). The checks step has no person to ask, so it reads again on the next poll, never judges an incomplete read, and fails with
  `error` if the wait runs out first.
- **So is a read that fails in a way that looks temporary.** A network drop can outlast the tries of one read (a few seconds), and the
  checks step has up to `checksWaitMs`. It reads again on the next poll and fails with `error` once the wait runs out. An error that will
  not pass, such as bad credentials, still fails the job at once. The merge step keeps its own rules: a PR
  it cannot read is a refusal, and is asked again; checks it cannot read after the tries fail the job.
- **A cancelled job does not wait for its checks stage.** Nothing in that stage writes into the worktree, so, like an approval stage,
  it does not hold up the cleanup of a job that ended. The github plugin says nothing when the job ended or the plugin stopped; a stop
  leaves the stage running, so a restart waits again.
- **No new capability.** Fetching and merging use `git.push`, reading checks uses `gh.pr`, which the plugin already holds.

## Consequences

- The job's test stage runs on the branch merged with the latest base, so a moved base shows up as a failing test before any card.
- A merge card is never sent for a PR whose checks failed or had not finished.
- A job takes a little longer before the merge card: one fetch per round, and the CI run itself.
- The branch history has a merge commit per round in which the base moved. The PR is squash-merged, so main does not see them.
- The merge commit adds no file of the job's own. The scope guard reads only what is uncommitted. The reviewer's diff (`commit.done`'s
  `base`) and a remote worker's patch start from `merge-base(HEAD, base)`, which after the merge is the base tip, so both still hold
  only the job's files. `plugins/github/test/github.test.ts` and `plugins/pipeline-dev/test/scope-e2e.test.ts` check this.
  (2 Jan 2027: for `commit.done` the base branch's tip is now read from the remote at each commit. A commit
  therefore needs the remote: it keeps trying for at least two minutes by default, and then the job fails like any other. A branch with more than one
  merge base is refused, because one diff could leave a change out.)
- `git merge` runs through `@bulig/git` like every other kernel git call: hooks off, the repository's config trusted no further than the
  hardening list. A merge driver needs a config entry, which a stage cannot write; `.gitattributes` alone cannot name a program.

## Not chosen

- **Rebasing instead of merging.** A rebase rewrites the branch, so pushing to an open PR would need a force push, and the commits each
  stage made (the ones a restart resets to, and the reviewed one) would change ids.
- **Putting the check state on the card and refusing the tap while it fails.** The person would still be asked about a PR that cannot
  merge. Waiting first means the card is only sent when a yes can work.
- **Sending a sync conflict back to the build stage.** The build stage would be resolving a change it never saw, under a scope that may
  not list the conflicting files.
