# 0022: A short route for small plans

Status: accepted, off by default.

## Context

Every job runs a second strong-model session over the plan (the critique) before a person sees it. In the benchmark of 30 December 2026 it cost $0.96 of an average $4.09 a job, for six real bugs of which most named five files or fewer. A person reads and approves the plan either way, and a separate session reviews the finished change.

## Decision

- `skipCritiqueUpTo` (default 0, off) is a number of files. A plan whose `SCOPE:` block names at most that many files, each one exactly, goes to the person without the critique. A glob or a folder is never small, since it can cover any number of files.
- The size comes from the scope list the person approves and the commit step enforces, not from anything the model says about how hard the job is. A model cannot argue its way onto the short route: to get there it must accept a smaller set of files.
- The card says the plan was not checked by a second session. It is Bulig's own line, outside the block of model text.
- The build prompt says there are no notes, so an empty block is not read as "no problems found".
- The test stage, the independent review, the scope guard and both approvals are untouched.

## Consequences

- A small plan with a wrong idea is now caught by the person, the tests or the review, not before the build. That can cost a build round.
- The skip is worked out from the recorded stages, so a restart lands on the same answer. A critique that already ran still counts if the setting changes in between. One that was running when Bulig restarted is dropped, and the new setting decides whether it runs again.
