# 0027: Ride out a short store outage

Status: accepted.

## Context

When a store call fails, the pipeline fails the job with the reason (ADR 0007). Failing the job is itself two store writes: close the stage, then set the job to failed. Each was tried once. If the store was away for 0.2 seconds, the write that failed and the writes that should record the failure all fell in the same gap. The job and its stage then stayed `running`, with nothing left to move them until the next restart. Tests showed three more ways to the same end:

- A stage's answer (`stage.completed`, `worktree.ready`, `commit.done` and the like) is sent with `emit`, which does not tell the plugin that it was lost. Nobody sent it again, so the job waited for ever.
- The read that looks for the running stage failed as its answer came in. The job failed and the stage stayed open, so its worktree was never removed.
- One failed read on start failed the job being resumed, or stopped the whole resume, and left the old run's stages open.

## Decision

- Store calls that nothing else would make again are tried for about ten seconds: every read the pipeline makes, closing a stage as failed, failing the job and saying so, asking for the clean-up, and every plugin's `emit`.
- A call that failed or timed out was rolled back (ADR 0007), so making it again never does the work twice. An emit takes its place in the handler's run once, so every try asks for the same derived id (ADR 0010, addendum).
- Ten seconds is one heartbeat of the lease. A failed renewal is not retried (ADR 0010), so a store that is away for longer ends the kernel, and the next start picks up what is left.
- An error that cannot change is not tried again: the queue gave up on the store, the kernel stopped, a stage is not open any more, a capability is missing, or the value cannot be stored.
- The step that failed first still fails the job. Opening a stage, passing one, and the event that asks someone to act are not tried again: the job fails with the reason, and a person can retry it.

## Consequences

- An outage as a stage is asked for ends in a failed job with a reason, no open stage and one clean-up. An outage as an answer comes in costs a delay and no job.
- The pipeline handles one event at a time, so other jobs wait while a call is tried. They need the same store.
- An event written on a later try lands in the log behind events emitted after it. Delivery order is still log order.
- If the process dies after a job has failed and before its clean-up is noted, the worktree stays. That was so before.
- `plugins/pipeline-dev/test/store-outage.test.ts` covers each case.
