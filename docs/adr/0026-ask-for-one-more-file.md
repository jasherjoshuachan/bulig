# 0026: Ask for one more file

Status: accepted.

## Context

The commit step refuses any file the approved scope does not list (ADR 0005). When a plan misses a file, the job cannot recover. In benchmark runs of 30 December 2026, two jobs had a correct change and one old test that expected the old behaviour. The test file was not in the scope. Every stage said so, and the job spent its remaining builds changing nothing. Telling the plan stage to look for such tests did not prevent it.

## Decision

- A test stage may end with a `SCOPE:` block naming files outside the scope: ones the checks cannot pass without (with a FAIL), and documents the change makes false (with a FAIL or a PASS). It is the same block, read by the same parser, as in a plan, so it is not a new parsed field (ADR 0017 point 2).
- Only exact paths count, at most five, and only ones the scope does not cover. A glob, a folder or a longer list is no request, and the stage is a plain pass or fail.
- The files go to the person on the plan card, with the full new list. Bulig's own lines on the card name each new file on a line of its own and say that the plan was approved before.
- They join the scope only when the approval that directly follows that test stage is granted. This is worked out from the recorded stages, so a restart gives the same answer, and the commit step stays as strict as it was.
- One extra question per job. After that, or when the stage failed and no build is left, the job goes on as before. So the stage is told to name every such file at once.
- After a yes to a FAIL the next build may change the files. After a yes to a PASS the docs stage may, and nothing is built again.
- A denial ends the job, like a denied plan.

## Consequences

- A job can now stop for a person in the middle of its work.
- Text injected into a task could make the test stage ask for a file it should not have. It then ends at a card that names the file, and nothing is built until a person answers (red-team fixture `widened-after-approval`).
- The review stage cannot ask. If only the review finds that a code or test file is missing, the job still runs out of builds. A document outside the scope with a line the change made false does not fail the review, unless the task asks for that document: no rebuild could fix it. The reviewer lists it first, and a person reads it on the merge card and in the PR.
- A job whose checks pass can now stop for a person over a document, and a denial ends that job too.

## Changed on 1 January 2027

At first only a failed test stage could ask, and it was told not to ask for a file the change could do without. In job e97a11eb the stage saw that an old test and two lines of `README.md` had to change, and asked for the test only. The one question was spent, the review failed twice over the README, and two rebuilds changed nothing: about $0.96 of a $2.02 job. Letting the review ask as well was considered. It asks last, after everything else was paid for, and its yes would cost one more build and every stage after it.
