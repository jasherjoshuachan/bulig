# 0019. Self-diagnosis, and jobs that stop at the pull request

Status: proposed, 26 Dec 2026. Roadmap v1.0 "Growth", second part. Build order step 9 in the target spec.

## Context

The target spec asks for self-diagnosis that "proposes one draft fix at a time, never merges". The record already says why each job
failed. On the live server five jobs in two days ended with the test stage saying FAIL after its last allowed build. Nobody added that up until
someone read the jobs one by one. The monitor's failure-loop report (ADR 0016) looks at three failures in a row on one repository with
similar titles, which is a question about a task. This is the question about Bulig: does the same step keep failing whatever the task?

"Never merges" needs something the pipeline does not have. Every job that gets through its checks asks for the merge.

## Decision

1. **A plugin that reads the record once a day, with no model.** It takes the failed jobs of the last 14 days through `ctx.jobs` and reduces
   each to one signature, `<stage>:<kind>`, from a closed list of kinds. It keeps no counts of its own.
2. **Three jobs with one signature make one job** on Bulig's own source, the single repository in its config. A person's no, a usage
   limit and a screen's refusal are not faults and have no signature.
3. **The plan card is the proposal.** The job is an ordinary one, so its first question is the plan approval. No new button, command or event.
   A no costs one plan and one critique, and that signature is left alone for 30 days.
4. **One at a time.** While a job of its own is open it makes none. Both rules are read from the job list (the signature is in the title), so
   a restart or a lost write cannot make a second one.
5. **`[draft]` jobs stop at the pull request.** `decide()` ends a job whose title starts with `[draft]` once its checks pass, and never opens
   the merge approval. Anyone may write such a title: the mark only takes power away. `merge.request` stays out of reach because
   the stage that needs it is never opened.
6. **No text from a failed job goes into the new one.** The body holds the signature, two counts and short job ids. Errors can name private
   repositories, and the job's text is copied into a pull request on a repository that may be public.
7. **No capability.** The plugin declares none. Making a job is open to every plugin today, and an approval still stands before any edit.

## Consequences

- The planning model gets the kind of failure, not the error. Some plans will be guesses. The task tells it to say so rather than invent a
  cause, and a person reads the plan first. If most plans are refused, the fix is a private way to hand over the errors, not a looser rule 6.
- The same signature can have several causes, so a merged fix may not end it. It comes back after `quietDays`.
- A failing target repository can produce a signature that is not Bulig's fault. The count of repositories is in the task for that reason.
- A draft ends `done` although nothing was merged. The scorecard's merged rows look at the merge stage, so drafts do not count there.
- A merge is what removes a job's worktree, so a finished draft is cleaned up the way a cancelled job is. The branch on origin stays: the open pull
  request needs it.
- `daily.ts` now has a third copy. A fourth should move it to a package.

## Not chosen

- **A flag on the job instead of a title mark.** It means a column in both stores and a change to the job API for one yes-or-no. The
  `[synthetic]` mark already works this way.
- **Leaving the merge card and trusting the person to say no.** The spec says never, and a rule that depends on a tap is not never.
- **A model that reads the failed jobs.** It costs money every day, and it would read text those jobs' models wrote.

## In my words (Jasher)

Draft for Jasher to rewrite.

If the same step keeps failing, Bulig should notice before I do and bring me one idea for a fix. I say yes to the plan first. It opens the
pull request and stops there. Merging a change to Bulig itself is always mine.
