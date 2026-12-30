# 0025: Rare, harmless faults are listed, not fatal, after a rebuild

Status: accepted, off by default.

## Context

ADR 0024 made every shown break of the task fail the review, however rare. In a benchmark of 30 December 2026, that rule kept finished work back: a strict reviewer can nearly always find one more unusual input, so each rebuild fixed the last one and met a new one, and four builds ran out. Before ADR 0024 the opposite happened: a reviewer passed a change that still left part of a secret readable, and called it minor.

What was missing is harm. "Rare" alone must not excuse a fault, and "a fault" alone must not block a change for good.

## Decision

- `limitsFromBuild` (default 0, off) is a build number. From that build on, and only when an earlier review of the job has sent the work back, the review prompt adds one exception: a fault that is both rare and harmless does not fail the change.
- The prompt says what is never harmless: something secret left readable, data lost or changed, a safety check that lets through what it must stop, a crash or hang that takes other work down. When in doubt, it is a FAIL.
- The reviewer lists every such fault first in its reply, under `KNOWN LIMITS`. A person sees it on the merge card and in the PR.
- Whether the exception applied comes from the recorded stages and is stored with the review. Bulig says so itself, on the card (as a fact, outside the model's text) and in the PR.
- When a rebuild pushes to a PR that is already open, the github plugin replaces the PR's text with the new round's. Before, it kept the first round's review over newer code. An edit a person made to that text is lost.
- Nothing reads the list. It is not a new parsed field (ADR 0017 point 2): the verdict is still PASS or FAIL, and a person still approves the merge.

## Consequences

- The reviewer's judgement of "rare and harmless" can be wrong. The list and the person at the merge are what catch that.
- A job's first review is always strict, also after a build redone for failed tests, so ordinary misses are still sent back at least once.
- A long list can be cut on a chat card. The PR holds up to 12,000 characters of the review.
- Fewer jobs spend every build, so a hard job should cost less. That is an expectation, not yet measured.
- The plan prompt now asks for the existing tests whose expectations will change. One job in the same benchmark could not pass because the test file it had to update was not in the approved scope.
