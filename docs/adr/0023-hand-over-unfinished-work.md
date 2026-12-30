# 0023: Hand over unfinished work, marked not ready

Status: accepted, off by default, on in the example configs.

## Context

A job that spent its build attempts with the tests or the review still failing ended with nothing: the worktree and the branch were removed and only the reason was kept. In the benchmark of 30 December 2026 that happened three times out of eighteen, all on one bug. Two of the three refused versions passed every hidden check. The refusals were fair, since each still had a real fault, but the person was left with less than the job had made.

## Decision

- With `handOverUnfinished`, the pipeline opens one more stage, `handover`, before it fails the job. It sends the same `pr.requested` the PR stage sends, with `draft: true`, a title that starts `[not ready]`, and a body that starts with why the job stopped and what the failing stage said.
- The job ends `failed`, for the reason it had. A hand-over is not a success, and no count, scorecard or message says it is.
- Nothing can merge it from here. A failed job asks for no approval and no merge, so the only way in is a person on GitHub.
- It goes through the github plugin's one door: the exact commit that was judged, a clean worktree, and the secret screen over the branch name, title, body and every commit. A refusal there means nothing is pushed.
- Work refused for files outside the scope is not handed over. The person approved a list, and that work broke it. With `scopeMode: "warn"` those files were committed, not refused, so they do go out, listed in the PR body and in the failure message as a normal PR and its card list them.
- No card follows a hand-over, so the failure message carries what the merge card would have: the kinds and places of any credential-shaped text the screens flagged. A held value or a canary still stops the push.
- If an earlier round already opened a PR (its checks failed), that PR is what there is to look at, and no second one opens.
- A hand-over that fails is noted on its stage and changes nothing else.

## Consequences

- Failed jobs leave a branch and a PR on GitHub that a person has to finish or close.
- The body quotes the failing stage, which is model text, as the PR body already did for the review.
