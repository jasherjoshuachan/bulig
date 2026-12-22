# monitor

Tells you when something changes: a site stops answering as expected, a running job goes quiet, or stages start failing. Once a day
it also lists jobs that have been stuck for a day and repos that keep failing the same task. It is steps 5 and 6 of
[ADR 0016](../../docs/adr/0016-memory-monitors-and-reflections.md) (points 7 and 8). It reports and never acts: no cancel, no
retry, no revert. `bulig serve` ships it off: add `monitor` to `enabled` and grant it `net.http` (see the root README,
[Monitors](../../README.md#monitors-opt-in-serve-only)). One-off commands (`run`, `approve`, `deny`, `resume`) never load it.
channel-telegram posts each `monitor.changed` to every allowed chat, in one line, and only when the event comes from this plugin.
No channel posts the daily `monitor.stale` and `monitor.loop` yet: today they reach only the event log.

## Checks

The config is a list of checks. Anything the plugin does not know (a top-level field, a field in a check, a type) refuses the start.

```json
{
  "checks": [
    { "name": "site", "url": "https://example.com/health", "expectStatus": 200, "expectText": "ok", "everyMin": 15, "timeoutMs": 10000 },
    { "type": "idle", "name": "quiet-jobs", "afterMin": 30, "everyMin": 1 },
    { "type": "error", "name": "failing-stages", "failures": 3, "windowMin": 60, "everyMin": 1 }
  ],
  "reflections": { "staleJobs": true, "failureLoops": true }
}
```

`reflections` is optional; both are on unless set to `false` (see Reflections below). `checks` must still list at least one check.

| Type | Fields (default) | `alert` when |
|---|---|---|
| `http` (the default `type`) | `url`, `expectStatus` (200), `expectText` (none), `everyMin` (15), `timeoutMs` (10000, at most 30000) | the answer has another status, or the expected text is not in the first 256 KB of the body |
| `idle` | `afterMin` (30), `everyMin` (1) | a job is `running` and no `job.status` or `stage.*` event for it has arrived for `afterMin` minutes |
| `error` | `failures` (3), `windowMin` (60), `everyMin` (1) | `failures` or more `stage.failed` events arrived in the last `windowMin` minutes |

- **Names** are 1 to 48 lower-case letters, digits, `-` or `_`, unique, and screened for credentials. At most 20 checks.
- **URLs** are `http` or `https`, at most 2,000 characters, with no user or password and nothing credential-shaped in them (a key
  in the query string is refused, because config can end up in a log). A refused URL is never repeated in the error. Private
  addresses are allowed: the config is the host's own, not text from a job.
- **HTTP requests** send no cookies, follow no redirects (a 301 is an answer, compared with `expectStatus`), skip caches, and read at
  most 256 KB of the body; the rest is never downloaded. The body is only searched for `expectText`. It is never stored, logged or
  put in an event. No model is used.

## States and events

Each check is `ok`, `alert` or `unknown`. The last state is kept in the plugin's own state (`check:<name>`), with a hash of what the
check judges, so a restart does not repeat a state already reported, and a check whose URL or limits changed starts fresh. A change
of `everyMin` alone keeps the state.

```
monitor.changed { name, from, to, detail }
```

is emitted only when the state changes. `from` is `new` for a check's first state, and a first state of `ok` is not emitted.
`detail` is a fixed sentence filled with numbers and names, such as `answered 503, expected 200`,
`2 running jobs quiet for 30 min or more: 1a2b3c4d, 5e6f7a8b` (first 8 characters of each job id, at most five named) or
`3 failed stages in the last 60 min (alert at 3)`. It never quotes a response, an error message or a stage's error. As a last guard
it is screened with `@bulig/secret-scan`; on a hit the detail becomes `detail withheld: it looked like a credential (<kinds>)`.

A change while a check stays in one state (a different job goes quiet, the count of failures goes up) is not a change of state, so
nothing is emitted.

## Fail open

A check that cannot run is `unknown`, never `alert`, and it is said once: nothing more is emitted while it stays unknown.

- An HTTP check with no answer at all (a timeout, a refused connection, a name that does not resolve) is `unknown`, with
  `no answer: timed out after 10 s` or `no answer (ECONNREFUSED)`. The monitor cannot tell a site that is down from its own network
  being down, so it claims neither. Any answer with the wrong status is `alert`.
- An idle check whose job list cannot be read is `unknown`.
- A state write that fails is logged. The copy in memory still holds, so the change is not said twice.

## Last-seen times

Plugins cannot read the event log, so the plugin keeps each job's last-seen time itself, from `job.status` and `stage.*` events,
under `seen:<jobId>`. A job that ends (`done`, `failed`, `cancelled`) is dropped at once; at each idle run any job that is no longer
`queued`, `running` or `awaiting_approval` is dropped too, for when its end event was missed. At most 1,000 jobs are kept; a new one
past that drops the one seen longest ago. A running job the plugin never saw an event for (it started first) is counted from when
the plugin first sees it. On a restart, every saved seen time is stamped with the restart time: events that arrived while the plugin
was down were missed, so an old time could call a busy job quiet. Each job gets a fresh grace period of `afterMin`, a job that stays
silent through it still alerts, and a job that ended meanwhile is dropped at the first idle run. So a restart never reports a job as
quiet on an old record. Seen times are kept only when an idle check or the stale-job sweep is
configured, and failure times (`fails`, at most 1,000, only within the longest window) only when an error check is.

Only `running` jobs can be idle. A job `awaiting_approval` waits for a person; the daily stale-job sweep reports those, from the
same seen times. A pipeline step that runs long without a stage event (the deploy wait after a merge can take up to 15 minutes by default) will
read as quiet if `afterMin` is shorter than that.

## Timers

Each check has one timer. All run once at start, then each is set again only after its run ends, so two runs of one check never
overlap; a request that hangs holds its own check and no other. `stop()` clears every timer (the daily one too) and aborts every
request in flight, and nothing is emitted after it. A second start without a stop in between clears the first start's timers.

## Reflections

Step 6 (ADR 0016, point 8). Once a day, on a timer of its own, the monitor runs two sweeps. Both list and never act: nothing is
cancelled, paused or retried. Each event is emitted only when there is something to report, so a clean day is silent. That differs
from the memory plugin's `memory.upkeep`, which reports every day on purpose, so a person can see upkeep ran; a channel can filter
it on `dropped > 0`.

### Stale jobs

Jobs `running` or `awaiting_approval` with no event for 24 hours or more (exactly 24 hours counts; `queued` jobs are not listed).
It uses the seen times above, with one difference: the idle check's time is stamped again at each restart (a grace period of minutes
for events missed while down), which would start a 24-hour count again at every restart. So each seen time also keeps `heard`, when
an event for the job last arrived, unchanged by a restart. A job is quiet since the later of `heard` and the job's own `updatedAt` in
the job store (which a missed status change still moved). A job the monitor never heard from is counted from its `updatedAt`, so a job
found waiting since yesterday is listed at the first run.

```
monitor.stale { count, jobs: [{ id, status, quietHours }], summary }
```

`count` is the number of stale jobs; `jobs` lists at most 20, quietest first, with whole hours since last heard. `summary` is a fixed
sentence such as `2 jobs with no event for 24 hours or more: 1a2b3c4d (running, 30 h), 5e6f7a8b (awaiting approval, 26 h). Listed
only: nothing was cancelled.` (first 8 characters of each id, at most five named), screened with `@bulig/secret-scan` like `detail`.

**Cancel as a tap is not offered yet.** ADR 0015's pattern is an approval stage that the pipeline opens on its own job, a card the
channel draws for that stage, and an act that only `pipeline-dev` may request after the tap. A plugin cannot open an approval on
another plugin's job today, and no channel draws a cancel card, so offering one needs pipeline and channel work outside this plugin.
Until then the report gives the ids, and a person can use the channel's `/cancel`.

### Failure loops

Three failed jobs in a row on one repo whose task titles share at least half their words. From `job.status` events the monitor
keeps, per repo, the ids of the last three jobs that ended `failed` in a row: a job that ends `done` resets the run, and a `cancelled`
job neither resets nor extends it (a person stopped it; it did not pass or fail). Once a day, a run of three is judged: the three
titles are read from the job store, lower-cased, split into words (runs of letters and digits, any script), and common English stop
words dropped. It is a loop when the words found in all three titles make up at least half the words of each (exactly half counts).
A title with no words left never matches, and a run with a job that is gone from the store is not judged.

```
monitor.loop { repo, jobs: [id, id, id], streak, summary }
```

`repo` is the repo's alias (the last part of its path, letters, digits, `.`, `_` and `-`, at most 64; `withheld` when the path or the
alias looks like a credential), `jobs` the three ids oldest first, `streak` the failed jobs in a row so far (it can be more than three).
`summary` is a fixed sentence with the alias, counts and the first 8 characters of each id, screened as above. A run is reported once;
a fourth similar failure moves it on and it is reported again.

**No title text leaves the plugin or is kept.** Titles are text a person or a model wrote. They are read only to judge, never put in a
report, a log line or state. State keeps, per repo, under `loop:<hash of the repo path>`: the alias, at most three job ids, the
streak, a time and the last reported id. At most 200 repos; a new one past that drops the one that failed longest ago. A title is read
to its first 1,000 characters and at most 200 words kept, so a 1 MB title costs no more than a short one (the timing test feeds it
1 MB titles of 16 shapes).

### Timer

The time of the last run is kept under `reflected`, saved before the run starts. The first look is a minute after start; after that
the timer looks at the wall clock at least once an hour (a timer's clock stops while a laptop sleeps) and runs when 24 hours have
passed since the last run. So a restart, or a crash during a run, does not run the day again. The next look is set only after a run
ends, so two runs never overlap. `stop()` clears it with the check timers. With both reflections off, no timer is set. The same timer
file is in the memory plugin (`src/daily.ts`, kept the same by a test).

## Capability

`net.http`, required at start when any HTTP check is configured (ADR 0016, point 10). It is a convention, not enforced by the kernel.
