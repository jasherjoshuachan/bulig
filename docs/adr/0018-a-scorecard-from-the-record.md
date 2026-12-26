# 0018. A scorecard worked out from the record

Status: proposed, 26 Dec 2026. Roadmap v1.0 "Growth", first part. Build order step 9 in the target spec.

## Context

The target spec sets a bar that can be measured: every merged change passed review at the exact commit, no unbacked "done" claim, a
crashed stage picked up with no second pull request, cost and time per job visible every week. The numbers behind it are already kept:
each stage's times, cost, verdict and commit, and each gate's verdict as an event. Nothing adds them up, so "how is it doing" is
answered from memory.

The README listed `scorecard` as a plugin. A plugin sees only the events that arrive while it runs, and cannot read the log (ADR 0001).
It would start from zero on the day it was turned on, and miss whatever happened while `serve` was down.

## Decision

1. **A read-only command, not a plugin.** `bulig scorecard [--days n] [--md | --json]` opens the store as a reader, as `gates status`
   does, and works the whole card out from jobs, stages and events. It keeps nothing of its own, so there is no second record to drift.
   It covers every job already in the log, and it can run while `serve` does.
2. **Four rows have a bar, the rest inform.** Reviewed at the merged commit (all), gate checks that let an unbacked claim or promise through (0), jobs with more than
   one pull request for their change (0; a revert's is not counted), crashed stages picked up (all). A row with nothing to judge says "no data", never "met".
3. **A missing fact counts against us.** A merge whose review, verdict or commit is not on record is not a reviewed merge, and neither is one made on GitHub at a
   commit nobody approved. A stage cut off in a job that is still open counts as not picked up until a later try starts.
4. **Counts, times and costs only.** No title, repository, id or model text is in any form of the card. So `--md` can be published as it
   is. The command prints; it does not publish. Putting the page anywhere is a person's step.
5. **What the record cannot say is named on the card**: the restore drill and the attack suite are measured elsewhere.
6. **Test jobs are left out** (`[synthetic]`), as in the soak counter, and the card says how many.

## Consequences

- A claim a gate stopped has a row of its own with no bar: stopping it is the gate working.
- The unbacked-claims row counts the evidence and promise gates' warnings, wrong ones included, until a person marks them
  (`gates mark-false`). While those gates warn too often the row reads worse than the truth. That is the side to be wrong on.
- The command reads the whole log each time. That is fine at hundreds of jobs. If it gets slow, the fix is a store query, not a cache.
- "Picked up again" means a later try of the same stage started, not that the job then succeeded.
- A stage that failed often has no cost on record, so the cost rows are a floor, not the full bill.
- A planted-secret hit is counted once per door that stopped it, so one secret can count twice.

## Not chosen

- **A plugin that counts as events arrive.** See Context. It would also need its own answer for restarts and double delivery.
- **An HTML page.** Markdown renders where the repository lives. A designed page can be built on `--json` later.

## In my words (Jasher)

Draft for Jasher to rewrite.

I want to see how Bulig is doing without taking its word for it. The card counts what the record holds. If something isn't on record it
doesn't count as good, and there is nothing private on it, so I can show it to anyone.
