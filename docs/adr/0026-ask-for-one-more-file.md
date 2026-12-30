# 0026: Ask for one more file

Status: accepted.

## Context

The commit step refuses any file the approved scope does not list (ADR 0005). When a plan misses a file, the job cannot recover. In benchmark runs of 30 December 2026, two jobs had a correct change and one old test that expected the old behaviour. The test file was not in the scope. Every stage said so, and the job spent its remaining builds changing nothing. Telling the plan stage to look for such tests did not prevent it.

## Decision

- A test stage that fails only because a file outside the scope must change may end with a `SCOPE:` block naming those files. It is the same block, read by the same parser, as in a plan, so it is not a new parsed field (ADR 0017 point 2).
- Only exact paths count, at most five, and only ones the scope does not cover. A glob, a folder or a longer list is no request, and the stage is a plain fail.
- The files go to the person on the plan card, with the full new list. Bulig's own lines on the card name each new file on a line of its own and say that the plan was approved before.
- They join the scope only when the approval that directly follows that test stage is granted. This is worked out from the recorded stages, so a restart gives the same answer, and the commit step stays as strict as it was.
- One extra question per job. After that, or when no build is left, the job goes on as before.
- A denial ends the job, like a denied plan.

## Consequences

- A job can now stop for a person in the middle of its work.
- Text injected into a task could make the test stage ask for a file it should not have. It then ends at a card that names the file, and nothing is built until a person answers (red-team fixture `widened-after-approval`).
- The review stage cannot ask. If only the review finds that a file is missing, the job still runs out of builds.
