# 0028: A stronger build stage

Status: accepted. The model is a setting; the prompts and the earlier reviews apply to every job.

## Context

In a benchmark of 31 December 2026, Bulig handed over 4 of 10 changes as not ready after four builds each. The reviewer was right every time: tests written afterwards showed real gaps. Claude Code alone, on a stronger model than Bulig's build stage used, had few of those gaps in the same two bugs. So the weak step was the build, not the review.

The runs also showed how the builds were lost. A build fixed the example the reviewer gave and left others of the same kind. A rebuild starts a new session and saw only the newest rejection, so it could bring back a fault an earlier round had named.

## Decision

- `models.build` on `pipeline-dev` sets the model of the build stage alone. Left out, it is `models.standard`, as before. The example configs set it to `opus`. Tests and docs stay on the cheaper model.
- The plan lists the cases that decide whether the change is right: other paths that do the same thing, a failure at each step, a restart, two things at once. The builder tests that list, and the reviewer sees it as part of the plan. It does not count towards the plan's length, so it comes last.
- The build prompt asks for the cause and not the reported case, for an attempt to break the change before the stage ends, and for a fix of the kind of fault when a review names an example.
- The plan card shows the critique before the plan. Plans are longer now, a card is cut at its end, and an objection must not be the part a person does not see.
- A build sent back by failed tests or by the review is given up to three earlier rejections besides the newest one, newest first, each cut at 4,000 characters. They are read from the recorded stages, so a restart gives the same prompt.

## Consequences

- In ten practice runs on five of the benchmark's bugs, 9 ended done and 1 not ready. On the two bugs that had failed four times out of four, 3 of 4 ended done. These bugs were known when the prompts were written, so this shows that the change helps there and is not a score.
- It costs more: $9.12 a job in those runs, against $5.96 for Bulig in the benchmark, which had one more bug in its mix. Every first pass costs more, on the stronger model and with a longer plan. Leave `models.build` out to keep the old model.
- The three parts were tried together. How much each one helps has not been measured.
- The end of a long plan, which is the list of cases, can be missing from the plan card. The card says how much was cut.
