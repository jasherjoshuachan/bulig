# 0024: A shown break of the task fails the review

Status: accepted.

## Context

The review prompt said what to look for but not what must fail a change. In three tuning runs of 30 December 2026, on one bug, two reviewers proved that the change still broke the task's own words, called it "not blocking" because the input was unusual, and passed it. A third had been failed twice for the same kind of fault and came back better each time. With two builds, a job had room for one such correction.

## Decision

- The review prompt gives the rule: a break of what the task asks for, shown by a run or from the code, is a FAIL. The plan cannot lower what the task asks.
- What the reviewer already looked for still fails a change: leftovers, a weakened test, and behaviour nobody asked for. Only wording, layout and suggestions are minor.
- When two things the task asks for cannot both be met on the same input, that alone is not a FAIL. Without this, such a job could never pass.
- A failing review lists every fault it found, with the smallest input for each, so one build can fix them together.
- The example configs allow four builds. The default in the code stays two, so an existing config changes nothing until its owner edits it.
- The build, review and test prompts say to describe a secret-shaped input and never quote it. In the first runs with this rule, on a bug in Bulig's own screen, reviewers quoted the test marker, the worker's screen refused the reply, and the job ended with its work and its findings lost. The screen stays as strict as it was.
- There is no early stop when a reviewer repeats itself. Only the reviewer's words could say so, and that would be a fourth field read from model text (ADR 0017 point 2). The build limit already bounds the cost.

## Consequences

- More jobs go back to the build stage, so a hard job costs more and takes longer.
- A job whose task cannot be met spends all its builds before it fails.
