# 0027: Ride out a short store outage

Status: accepted.

## Context

When a store call fails, the pipeline fails the job with the reason (ADR 0007). Failing the job is itself two store writes: close the stage, then set the job to failed. Each was tried once. If the store was away for 0.2 seconds, the write that failed and the writes that should record the failure all fell in the same gap. The job and its stage then stayed `running`, with nothing left to move them until the next restart.

The pipeline is not the only plugin on that path. A worker's answer passes the evidence and promise gates before it reaches the pipeline. A gate that lost one read, or whose `emit` was lost, ended the job the same way, and `emit` does not tell the plugin that its event was lost.

## Decision

- The kernel makes a plugin's store call again when it fails, for two heartbeats of the lease and 5 seconds after the first failure: 25 seconds, unless `lease.heartbeatMs` is set. This holds for every plugin and every call: `emit`, `emitCommitted`, `ctx.jobs` and `ctx.state`. A plugin does nothing for it. `storeRetryMs` in the kernel options changes the time, and 0 turns it off.
- A call that failed or timed out was rolled back (ADR 0007), so making it again never does the work twice. An emit takes its place in the handler's run once, so every try asks for the same derived id (ADR 0010, addendum). A stage opened on a later try takes the same place too.
- The time follows the heartbeat because the two have to overlap. A failed renewal is not tried again (ADR 0010), so a store that is away for long enough ends the kernel, and the next start picks up what is left. That takes up to two heartbeats: one until a renewal starts inside the outage, and one until a renewal that never answers counts as failed. A fixed time would leave a gap on a server with a slower heartbeat, which the runbook advises for a host that freezes.
- An error that another try cannot change is not tried again: the queue gave up on the store, the kernel stopped, the lease is lost, a stage is already claimed or closed, a capability is missing, there is no such job or stage, the value is not JSON, a name holds a NUL character, or the database refused the value itself. An error that is not known to be one of these is tried again.
- A write is not made again once the same plugin has asked for a newer write to the same state key, job status or stage. It would land on top of the newer one. The caller of the older write hears its error, as before.
- When the tries are over, the caller hears the error and does what it did before: the pipeline fails the job with the reason.

## Consequences

- A short outage costs a delay and no job, whichever step it falls on.
- The pipeline handles one event at a time, so other jobs wait while a call is tried. They need the same store.
- An event written on a later try lands in the log behind events emitted after it. Delivery order is still log order.
- Calls the kernel makes for itself, and calls from outside a plugin (the CLI making a job), are made once. Their caller hears the error and can act on it.
- The Postgres store keeps the lease on a connection of its own, so its main connection can be lost alone while the kernel lives on. The next try then opens a new one, with the writer lock taken again and the lease checked in every task as before (31 Dec 2026). What was running when the connection dropped failed and was not kept, so the next try does it once.
- One case is not tried again: the connection drops after a `COMMIT` was sent and before its answer came. The write may have been kept, and the store cannot tell. It says so with `StoreFatalError`, the kernel stops writing, and a restart is needed.
- When the lease connection is lost, the next renewal fails and ends the kernel (ADR 0010). A restart of the Postgres server does that too.
- If the process dies after a job has failed and before its clean-up is noted, the worktree stays. That was so before.
- `packages/core/test/store-retry.test.ts` covers the rules, and `plugins/pipeline-dev/test/store-outage.test.ts` covers whole jobs. `packages/core/test/postgres-reconnect.test.ts` covers a lost main connection.
