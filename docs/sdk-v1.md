# Plugin SDK v1 (release candidate)

This is the contract between the kernel and a plugin. `@bulig/plugin-sdk` is version `1.0.0-rc.10`. A manifest that sets `"sdk": "1"` is promising to follow this page, and the kernel promises to keep honouring it.

The page is split by how much Bulig is willing to promise:

- **Stable**: frozen with v1. Changing it needs a new major.
- **Experimental**: works today, written down here, and allowed to change in any minor release. Do not build a plugin that cannot survive a change to these.
- **To remove**: exported today, wrong to keep. Gone or moved before 1.0.0 final.

Twelve plugins use this surface, but for most events there is one producer and one consumer, and only one plugin has been written outside this repo, by the same author. The roadmap's rule of three is not met for those, so a lot of the event traffic is marked experimental on purpose. Freezing something nobody has had to change yet is how you freeze a mistake.

## 1. Manifest

```ts
definePlugin({
  manifest: { name, version, sdk, description, provides?, subscribes?, emits?, needs? },
  register(ctx) { ... },
  stop?() { ... },
});
```

| Field | Type | Status | Notes |
|---|---|---|---|
| `name` | kebab-case string | stable | Unique per kernel. The key for `enabled`, `grants` and `pluginConfig`. |
| `version` | semver string | stable | The plugin's own version. The kernel does not read it. |
| `sdk` | major as a string, `"1"` | stable | See "Versioning". `"0"` still loads, with a warning. |
| `description` | non-empty string | stable | |
| `subscribes` | event types or patterns | stable | Exact (`stage.completed`), prefix wildcard (`stage.*`), or `*`. Default `[]`. |
| `emits` | exact event types | stable | No wildcards. May not contain `kernel.*`, `job.*` or `plugin.error`. Default `[]`. |
| `needs` | capability names | stable | `area.action` or `area.action:scope`. Default `[]`. |
| `provides.stages`, `provides.commands` | string lists | experimental | Documentation only. Nothing reads them or checks them. `provides.stages: ["*"]` is a convention, not a rule. |

Rules the kernel applies when it loads a manifest, and the conformance suite applies again:

1. The manifest passes `validateManifest()`.
2. `sdk` is a major the kernel supports.
3. `emits` holds no reserved event.
4. Two enabled plugins may not share a name.

`register()` is called once per plugin instance. `stop()` is called at shutdown, in reverse start order, and a plugin must tolerate a second call and a call before `register()`. A stopped instance is not registered again; a plugin may not support it.

## 2. What a plugin gets: `PluginContext`

| Member | Status | Contract |
|---|---|---|
| `on(pattern, handler)` | stable | Throws `UndeclaredSubscriptionError` unless `manifest.subscribes` covers `pattern`. Handlers may be async. A handler that throws becomes a `plugin.error` event. |
| `emit(type, payload?, jobId?)` | stable | Throws `UndeclaredEventError` unless `type` is in `manifest.emits`. Throws `CapabilityDeniedError` if the type is gated (section 5) and the plugin lacks the capability. The payload must be JSON. The event is stored first, then delivered. An event emitted while a handler is handling event E gets an id derived from E, the handler, the order of the emit within that run, and the type (ADR 0010, addendum of 18 Oct 2026), so a handler that runs twice for one E writes each event once. If the id is already in the log the write is skipped and nothing is delivered a second time. A plugin does not pick ids and nothing in its code changes; it should not rely on an id being random. If the store is away for a moment the write is tried again for two heartbeats of the lease and 5 seconds (25 seconds by default), and so is every `ctx.jobs` and `ctx.state` call (ADR 0027). |
| `emitCommitted(type, payload?, jobId?)` | experimental | Like `emit`, but returns a `Promise` that resolves once the event is committed to the log and handed to the subscribers (not once they have finished), and rejects if it was not written: `StoreTimeoutError`, `StoreBrokenError`, `StoreClosedError` (after the kernel stopped), or the store's own error, once the tries are over (ADR 0027). Same declaration and capability checks as `emit`, and they throw at once, not as a rejection. Use it where a lost event would leave work stuck, such as a state change followed by the event that asks someone to act on it, and `await` it. `emit` is unchanged: it returns `void` and a lost event is only logged. A write skipped because its derived id is already in the log resolves as a success: the event is there. Added in `1.0.0-rc.5` (ADR 0007). Experimental because only `pipeline-dev` uses it so far. |
| `require(cap)` | stable | Throws `CapabilityDeniedError` unless `cap` is in `needs` and granted in config. Call it in `register()` so a missing grant stops the start. |
| `generation` | experimental | A number: the executor-lease generation this kernel holds (ADR 0010). It goes up by one on every kernel start, so it is larger than the `claimGeneration` of every stage that an earlier kernel claimed. Read it to tell a stage of this kernel from one a dead kernel left; do not use the clock for that, because two machines' clocks can disagree. Read-only. Added in `1.0.0-rc.7`. |
| `can(cap)` | stable | `true` when the plugin holds `cap`. No plugin uses it yet. |
| `jobs.create/get/list` | stable | Read jobs, and create one. Creating one makes the kernel emit `job.created`. Async (`Promise`), because the record behind them can be a database server. Changed from sync during the release candidate (`1.0.0-rc.4`, ADR 0007), the same way `state` was. The kernel stores a job's `title` as one flattened line of at most 200 characters (control characters become spaces, line breaks and runs of spaces become one space; a longer title loses the word the cut lands in, whole, and a title with no space in its first 200 characters is stored as a fixed note), whichever plugin or channel made the job (ADR 0017 point 3). The body keeps its lines. |
| `jobs.setStatus` | stable | Ending a job (`done`, `failed`, `cancelled`) or moving it out of `awaiting_approval` needs `jobs.write`. A finished job is final. Async: a refused call rejects with `CapabilityDeniedError` and the same message it used to throw. Always `await` it. |
| `jobs.stages(jobId)` | stable | Every stage of a job, oldest first. Async. |
| `jobs.startStage/finishStage` | experimental | Open or close a stage. Stages whose name starts with `approve-` need `jobs.write`. That prefix is a string convention the permission check relies on. It should become a field. Async: a refused call rejects. Always `await` both, because a write resolves only when it is durable. From `1.0.0-rc.6` (ADR 0010) a stage is claimed while it runs. `startStage` rejects with an error named `StageClaimedError` when the same stage of the same job has a live claim of the same or a newer generation than the caller's; check `err.name`, and treat it as "somebody is already doing this", not as a failure of the job. A live claim of an older generation belongs to a kernel that lost its lease: it is taken over (its stage is closed as failed and interrupted) and the caller gets the next attempt. A stage that began before claims existed has no claim row, so a claim does not fence it: `startStage` opens the next attempt beside it, and `finishStage` closes it as it always did. `finishStage` releases the claim and rejects with `StageNotClaimedError` for an attempt whose claim is already released (it finished, or another kernel took it over), so a stage cannot be finished twice. Both are subclasses of `Error` that live in `@bulig/core`, not in this package. |
| `state.get/set` | stable | The plugin's own key-value store. Both calls are async (`Promise`), because the record behind them can be a database server. `set` resolves only when the value is durable, so a plugin that awaits it can save a position and then act. JSON values only: a value that is not JSON rejects. Survives a restart. Other plugins' keys are invisible. Always `await` `set`: a rejection nobody handles ends a Node 22 process, and the conformance suite cannot see a forgotten `await`. Made async before the freeze, while one plugin used it. |
| `state.list(prefix)` / `state.delete(key)` | experimental | `list` resolves to this plugin's own `{ key, value }` entries whose key starts with `prefix`, ordered by key in byte order of the UTF-8 text (the same on SQLite and Postgres, whatever the database locale). The prefix is literal: `%`, `_` and `\` are plain characters, and case is not folded. An empty prefix lists every key. There is no cap and no paging: state is meant to be small, so a plugin that keeps many keys lists with a narrow prefix. `delete` removes one key and resolves `true` if it was there, `false` if not; a missing key is not an error, and a delete never matches a pattern or a prefix. Like `get` and `set`, the kernel fills in the plugin name, so neither can reach another plugin's keys, and both go through the kernel's one store queue. Always `await` them. Added in `1.0.0-rc.9` (ADR 0016) for the memory plugin. `monitor` now uses both and `pipeline-dev` uses `delete`, so the second user is there; they stay experimental until the maintainer marks them stable. |
| `log.debug/info/warn/error` | stable | |
| `config` | experimental | The plugin's own object from `pluginConfig`, untyped. The manifest has no config schema yet, so every plugin validates its own config in `register()`. The conformance suite checks that an invalid config is refused clearly. A `configSchema` manifest field is the likely fix. |

Event delivery: events are written to the log in emit order and delivered to subscribers in subscription order. An event emitted inside a handler is queued and delivered after the current one, so dispatch order equals log order. This ordering is stable. Handlers run concurrently when they are async; do not depend on one finishing before the next starts.

## 3. Public exports of `@bulig/plugin-sdk`

| Export | Kind | Status | Why |
|---|---|---|---|
| `definePlugin`, `Plugin`, `PluginContext`, `EventHandler`, `Logger`, `StateApi`, `JobsApi` | API | stable | The plugin surface above. |
| `Manifest`, `ManifestInput` | types | stable | |
| `validateManifest`, `ManifestIssue`, `ManifestResult` | function, types | stable | Checks a manifest against the rules of this SDK and returns `{ ok: true, manifest }` or `{ ok: false, issues }`, with each issue's `path` and `message`. The schema library is not part of the exported API (the `Manifest` type is still worked out by it, so a major update of that library could change the type). It replaces the `ManifestSchema` export, which is no longer exported. |
| `SDK_VERSION` (`"1"`) | const | stable | What a new manifest sets `sdk` to. |
| `SUPPORTED_SDK_MAJORS`, `DEPRECATED_SDK_MAJORS` | consts | stable | |
| `SDK_RELEASE` | const | experimental | Moves with every release candidate. |
| `Job`, `Stage`, `JobStatus`, `StageStatus`, `JOB_STATUSES`, `STAGE_STATUSES` | data | stable | Status values are part of the contract. Adding one is a minor change. Removing or renaming one is a major change. |
| `Stage.claimGeneration` | field | experimental | `number`, optional. The lease generation under which the attempt's claim was taken. A running stage with a smaller number than `ctx.generation` belongs to a kernel that is gone or lost its lease. A finished stage keeps the number. Absent for a stage from before claims existed (`1.0.0-rc.6`), which no live kernel owns. Added in `1.0.0-rc.7` (ADR 0010, addendum of 18 Oct 2026). |
| `Stage.output` | field | experimental | `unknown`. Its shape belongs to whichever plugin wrote the stage (today `pipeline-dev`). Other plugins must not read it. |
| `BuligEvent` | type | stable | `{ id, seq?, type, jobId?, source, payload, at }`. |
| `matchesPattern`, `patternCovered` | functions | stable | The wildcard rules in section 1. |
| `BuligError` and its subclasses (`UndeclaredEventError`, `UndeclaredSubscriptionError`, `CapabilityDeniedError`, `ManifestError`, `SdkVersionMismatchError`, `DuplicatePluginError`) | classes | stable | Match on the class, not the message. The messages are not part of the contract. |
| `JOBS_WRITE`, `DEFAULT_EVENT_CAPABILITIES` | consts | stable | Names and the event-to-capability map (section 5). |
| `isReservedEvent` | function | stable | |
| `TERMINAL_STATUSES`, `isApprovalStage` | helpers | experimental | They encode the `approve-` prefix convention. |
| `@bulig/plugin-sdk/conformance` | subpath | experimental | New in this release. Stabilises when a third party has run it. |

The scope helpers (`parseScopeBlock`, `normalizeScopeEntry`, `matchesScope`, `matchesGlob`, `isRepoPath`, `isPlainRepoPath`, the `MAX_*` limits and the `Scope*` types) were exported from this package until `1.0.0-rc.2`. They now live in `@bulig/scope`, which `pipeline-dev` and `github` depend on. The scope guard (ADR 0005) is not part of the plugin contract.

`effectiveCapabilities` was exported until `1.0.0-rc.2`. It now lives in `@bulig/core`. It is kernel-internal (it intersects `needs` with `grants`) and no plugin called it. The conformance suite does not use it; it grants a plugin everything it declares.

## 4. How plugins reach the kernel today

There is no other route than the context. A plugin can still import Node APIs, because it shares the process (ADR 0003 says so). The table is every context path the twelve plugins in the repo use.

| Path | Used by | Status |
|---|---|---|
| `ctx.on` | all but self-diagnosis | stable |
| `ctx.emit` | all but pipeline-dev, which sends every event with `emitCommitted`, and self-diagnosis, which sends none | stable |
| `ctx.emitCommitted` | pipeline-dev, channel-telegram (a deny from the host), worker-gateway | experimental |
| `ctx.generation`, `Stage.claimGeneration` | pipeline-dev (resume), worker-gateway (fencing) | experimental |
| `ctx.require` | channel-cli, channel-telegram, github, live-check, monitor (only when a check is an HTTP check), pipeline-dev, worker-claude-code, worker-gateway | stable |
| `ctx.can` | channel-cli (`approval.grant`), memory (`memory.write`, `fs.export`), pipeline-dev (`memory.read`) | stable |
| `ctx.jobs.get/list/stages` | channel-telegram, github, gate-promise, live-check, memory, monitor, pipeline-dev, self-diagnosis (`list` and `stages`), worker-claude-code, worker-gateway | stable |
| `ctx.jobs.create` | channel-telegram, channel-cli (through its `submit()`), self-diagnosis | stable |
| `ctx.jobs.setStatus` | pipeline-dev | stable |
| `ctx.jobs.startStage/finishStage` | pipeline-dev, worker-gateway | experimental |
| `ctx.state.get/set` | channel-telegram (chat per job, poll offset, approval cards, progress messages, what memory asked), github (the git folder of each job's worktree), memory (records), monitor (check states, job last-seen times), pipeline-dev (the recall stored per job), self-diagnosis (when it last ran) | stable |
| `ctx.state.list/delete` | channel-telegram (`list` only), github (`delete` only), memory, monitor, pipeline-dev (`delete` only) | experimental |
| `ctx.log` | all but live-check | stable |
| `ctx.config` | all twelve | experimental |
| Direct `process.env` reads | channel-telegram, github and worker-gateway (a token, from a variable whose name comes from config), github, worker-claude-code and worker-gateway (the environment passed on to the processes they start; the workers pass only an allowlist), memory (`HOME`, to expand a leading `~` in `exportDir`) | not part of the SDK. Allowed, but a variable a plugin reads by name must get that name from config. Passing the environment on to a child process, and memory's `HOME`, are the exceptions in the repo today. |
| Direct `fetch`, `child_process`, `fs`, `http` | channel-telegram, live-check and monitor (fetch), github and worker-claude-code (processes, files; worker-claude-code also opens one HTTP listener on 127.0.0.1 per Claude run, its credential proxy, which makes HTTPS requests to the model API with the login it holds, ADR 0017 point 6), worker-gateway (an HTTP listener, files, git), memory (writes its export files) | not part of the SDK. Covered by capability names the kernel does not enforce. See section 5 and the conformance limits. |

## 5. Capabilities

A capability is a name. The plugin lists it in `needs`, the config lists it under `grants.<plugin>`, and the plugin holds it only when both agree. Declared but not granted means `require()` throws.

| Capability | Granted to (example config) | What holding it allows | Enforced by |
|---|---|---|---|
| `approval.grant` | channels | Emit `approval.granted`, `approval.denied`, `cancel.requested`. | The kernel: the bus refuses the emit. Stable. |
| `merge.request` | pipeline-dev | Emit `merge.requested`. | The kernel. Stable. |
| `revert.request` | pipeline-dev | Emit `revert.requested`. | The kernel. Experimental. Added in `1.0.0-rc.8` (ADR 0015). |
| `jobs.write` | pipeline-dev | End a job, move it out of `awaiting_approval`, open or close an `approve-*` stage. | The kernel: the wrapped job API refuses the call. Stable. |
| `claude.run` | worker-claude-code | Start Claude Code sessions. | Nothing. The plugin calls `require()` and then does the work. The OS-level fence is the Claude sandbox, not this name. Experimental. |
| `fs.worktree` | worker-claude-code | Write inside job worktrees. | Nothing. Experimental. |
| `git.push` | github | Push branches. | Nothing. Experimental. |
| `gh.pr` | github | Open and merge pull requests. | Nothing. Experimental. |
| `channel.send:<channel>` | channels (`terminal`, `telegram`) | Send messages to that channel. | Nothing. Experimental. A scope matches exactly: `channel.send:terminal` does not cover `channel.send:telegram`. |
| `net.http` | live-check, monitor | Make HTTP requests: live-check's deploy and live checks, monitor's HTTP checks. monitor requires it only when its config has an HTTP check. | Nothing. Experimental. |
| `net.listen` | worker-gateway | Listen for workers on other machines. | Nothing. Experimental. |
| `git.apply` | worker-gateway | Apply a remote worker's changes to the job worktree. | Nothing. Experimental. |
| `memory.write` | memory | Change memory records: write lessons, add and remove a person's notes, count a recall, drop faded records. Without it memory still answers recalls but changes nothing: each add, remove or lesson is refused with `not-granted`. | Nothing. The memory plugin checks it on itself with `can()`. Experimental. Added with ADR 0016. |
| `memory.read` | pipeline-dev | Ask memory for notes before the plan (`memory.recall.requested`). Without it pipeline-dev asks nothing and plans with no notes. | Nothing. pipeline-dev checks it on itself with `can()`. The emit is not gated, so any plugin that declares the event can ask. Experimental. Added with ADR 0016. |
| `fs.export` | memory | Write the readable Markdown files under `exportDir`. | Nothing. Experimental. Added with ADR 0016. |
| `channel.post` | no plugin here; packs (ADR 0021) | Emit `channel.post.requested`: put the plugin's own text in the chat that started a job. | The kernel. Experimental. Added in `1.0.0-rc.10` (ADR 0021). |

Three of the capabilities the kernel enforces are frozen: `approval.grant`, `merge.request` and `jobs.write`. The fourth, `revert.request` (added in `1.0.0-rc.8`), is enforced by the kernel from the day it ships but stays experimental until the 1.0.0 freeze: its name and the event it gates may still change. The same goes for the fifth, `channel.post` (added in `1.0.0-rc.10`). The other names are conventions with no teeth, so they are experimental: they may be renamed, merged or split once something enforces them. None of the names added with ADR 0016 (`memory.write`, `memory.read`, `fs.export`) is in `DEFAULT_EVENT_CAPABILITIES`. A new capability is a minor change. A plugin must not assume a capability it did not declare is absent from the name space.

`DEFAULT_EVENT_CAPABILITIES` lists the gated event types: `approval.granted` and `approval.denied` (`approval.grant`), `cancel.requested` (`approval.grant`), `merge.requested` (`merge.request`), `revert.requested` (`revert.request`, experimental, added in `1.0.0-rc.8`), `channel.post.requested` (`channel.post`, experimental, added in `1.0.0-rc.10`). The config key `eventCapabilities` adds or overrides entries. The map's default entries are stable, except `revert.requested` and `channel.post.requested`, which are experimental like their capabilities. Anyone may subscribe to a gated event.

### Untrusted text (ADR 0017)

Job titles and bodies, repo files, pages, notes, and every word or command a model writes are untrusted. The kernel cannot check how a plugin reads them, so these are rules for plugin authors ([ADR 0017](adr/0017-injection-containment-and-a-red-team-suite.md)):

- Untrusted text never grants, approves, merges or sends. A plugin that hands it to a model must not hold `approval.grant`, `merge.request`, `revert.request` or `jobs.write`, unless it reads that model's text only through the closed list below.
- Model text becomes a decision in three places only: the `SCOPE:` block, the `VERDICT:` line and the claims the two gates check (`PARSED_FIELDS` in `plugins/pipeline-dev/src/parsed-fields.ts`). Each ends at a person's card or a refusal. A fourth needs an ADR and a red-team fixture.
- In a prompt, put untrusted text in a data block with `fenceData(kind, text)` from `@bulig/text`. The Claude worker also turns every `@` in a `stage.requested` prompt into a full-width one (U+FF20), so an `@path` attaches no file.
- A new output (a channel, a door to another service) should screen with `@bulig/secret-scan`, and brings a red-team fixture and a control. `bulig` copies the configured `canaries` only to `channel-cli`, `channel-telegram` and `github`.

## 6. Events

`Status` applies to the fields listed. Fields not listed are not promised. Every payload is JSON. A consumer must ignore fields it does not know.

### Kernel events (only the kernel emits them)

| Event | Payload | Status |
|---|---|---|
| `kernel.started` | `{ plugins: string[] }` | stable |
| `job.created` | the `Job` | stable |
| `job.status` | `{ from?: JobStatus, to: JobStatus }` | stable |
| `plugin.error` | `{ plugin, eventId, eventType, message }` | stable |

### Stage events (worker, gates, pipeline)

| Event | Emitted by | Payload | Status |
|---|---|---|---|
| `stage.requested` | pipeline | `{ stage, prompt, model, mode: "readonly"\|"edit", cwd, stageId?, experiment?: { name, arm: "current"\|"new", hash } }` | stable (`stageId` and `experiment` are experimental). `experiment` marks a stage whose wording is being tried ([ADR 0020](adr/0020-prompt-experiments.md)); a worker does not read it |
| `stage.completed` | worker | `{ stage, ok: true, result: string, costUsd?, sessionId?, evidence?: EvidenceRecord[], repoFacts?: { dirs: string[], deps?: string[] }, changedPaths?: string[], changedPathsCut?: true }` | `stage`, `ok`, `result` stable. `costUsd`, `sessionId` experimental. `evidence` and `repoFacts` experimental: they are gate-evidence's input, built by worker-claude-code's code (in process, or in `bulig worker` and passed on by worker-gateway). `repoFacts` is the worktree's folder names and package.json dependencies, read from disk after the run. `changedPaths` and `changedPathsCut` experimental: the paths the job has changed since the commit its branch grew from (committed, edited and new files, both sides of a rename; an empty list means nothing yet), cut at 20,000 with `changedPathsCut: true`. They are written only by the kernel (the gateway or the in-process worker), never from a remote worker's output, and are left out when the kernel could not make the list. A `screen` note (below) is experimental. |
| `stage.checked` | gate-evidence | the `stage.completed` fields, plus `{ checked, mode?, evidenceSummary?, evidenceLines?, evidenceLog?, unverified? }`. `evidenceLines` is the short list for the card and the PR; `evidenceLog` is every record in order, uncut | name and the forwarded fields stable. The gate fields are experimental. |
| `stage.screened` | gate-promise | the `stage.checked` or `stage.completed` fields minus raw `evidence`, plus `{ promiseChecked, promiseMode?, promises? }` | name and forwarded fields stable. The gate fields are experimental. |
| `stage.failed` | worker, gates | `{ stage, error: string }`, and from a gate `{ blocked: true, unverified?, promises?, evidenceSummary?, evidenceLog? }` | `stage`, `error` stable. The rest, and a `screen` note (below), experimental. |

The gate chain is part of the contract: a gate reads one stage event, forwards everything it read, and emits the next event in the chain (`stage.completed` to `stage.checked` to `stage.screened`) or `stage.failed`. It never edits another plugin's fields and never calls the plugin after it. The consumer names the event it listens to in config (`stageResultEvent`). That chain order is stable; adding a gate is a minor change if it reuses an existing link or appends a new event name.

**The screen note** (experimental, ADR 0017 point 5) is `screen: { refused, kinds, fields, flagged?, unchecked?, by? }`, the type `ScreenNote` in `@bulig/secret-scan`. It names what a screen found and where, never the text. `refused: true` means a held value or a canary was found, or the screen could not look (`unchecked`): a worker then sends `stage.failed` with no result, evidence or patch, and `pipeline-dev` commits nothing and fails the job. `flagged: true` means credential-shaped text only: the work goes on and the next card shows it. A gate must pass `screen` on. `by: "gateway"` marks the gateway's own refusal. The `github` plugin puts the same note on `commit.done`, `commit.failed`, `pr.opened`, `pr.failed`, `revert.opened` and `revert.failed`.

### Approval and cancel events

| Event | Needs | Payload | Status |
|---|---|---|---|
| `approval.requested` | none | `{ jobId, kind: "plan"\|"merge"\|"revert", stageId?: string, summary: string, scope?: string[], facts?: string[], plain?: { from, text }[], safe?: { ok, text }[], url?, headSha? }` | stable. `stageId` is the id of the approval stage this question opened; `pipeline-dev` always sets it. `scope` is set for `plan`, `url` and `headSha` for `merge`. `summary` is text a model or a host wrote (the plan, the critique, the review, evidence lines): a channel must show it inside a visibly marked block, one line at a time, and never next to or above what Bulig vouches for. `facts` (added with ADR 0017) is Bulig's own lines, built from stored fields: the screen line, the checks line and, on a merge, warnings about files outside the approved scope. A channel shows `scope`, `facts`, `url` and `headSha` after the block of `summary`, and cuts only the block when the card is too long (ADR 0017 point 4). Kind `revert` (added in `1.0.0-rc.8`, ADR 0015) asks to open a revert PR after a failed live check or a deploy the host reported as failed; `url` is the merged PR and `headSha` the merge commit. `plain` and `safe` (experimental, [ADR 0029](adr/0029-a-card-a-person-can-read.md)) are for a short card: `plain` is one line of model text per stage and is shown like `summary`; `safe` is Bulig's own lines, `ok` only for what the record proves, and a channel that uses it shows every one. |
| `approval.granted` | `approval.grant` | `{ jobId, kind: "plan"\|"merge"\|"revert", stageId?: string }` | stable. `stageId` names the question being answered. |
| `approval.denied` | `approval.grant` | `{ jobId, kind?, stageId?: string }` | stable. `kind` is optional: the terminal channel denies without it. |
| `cancel.requested` | `approval.grant` | `{ jobId }` | stable |

`channel-telegram` and `channel-cli` also emit `output.screened { screen: { blanked: true, kinds, fields: [] } }` (experimental) when they blank a canary or the canary marker in a message or a line they send. A blanked held value that is neither is only logged. It needs no capability, and carries the job id when the text was about a job.

**A grant or deny answers one question.** `pipeline-dev` acts on `approval.granted` or `approval.denied` only when its `stageId` is the full id of the approval stage that is open now (for a grant, the open `approve-<kind>` stage). Anything else is ignored and logged: a grant for an earlier question of the same kind (a card left in a second chat after a merge was refused and asked again), and a grant or deny with no `stageId` at all, such as a Telegram card sent before this field existed. Those cards show as expired. The field is optional in the payload, so an event without it still validates, but it changes nothing. A channel answering a card takes `stageId` from the `approval.requested` that card showed. Where it cannot carry the whole id (Telegram button data is 64 bytes), the card carries a short reference, and the channel emits the open stage's id only after checking the reference matches that stage. It never emits the open stage's id without that check, or it would answer a question the person has not seen. (A plain "stop this job" command, such as Telegram's `/cancel`, may deny whatever stage is open: it answers no card.) See [ADR 0008](adr/0008-approval-names-its-stage.md). An approval stage may be closed on start and its question asked again under a new stage id, when the pipeline has no note that the first question went out ([ADR 0009](adr/0009-ask-a-lost-question-again.md)). A channel that answers by `stageId` needs nothing more.

### Pull request and merge events (pipeline and github)

| Event | Payload | Status |
|---|---|---|
| `pr.requested` | `{ cwd, branch, title, body, expectSha, draft?, scope?, scopeAllow?, allowBroadScope? }` | experimental |
| `pr.opened` | `{ url, number, headSha, draft?, scopeCheck?: { outside, outsideCount, allowed } }` | `url`, `number`, `headSha` stable (channels read them) |
| `pr.failed` | `{ error }` | `error` stable |
| `checks.requested` | `{ cwd, number, headSha }` | experimental |
| `checks.passed` | `{ count, skipped? }` | experimental |
| `checks.failed` | `{ kind: 'failing' \| 'pending' \| 'nochecks' \| 'error', reason, failing?: { name, link? }[] }` | experimental |
| `merge.requested` (needs `merge.request`) | `{ cwd, branch, number, headSha }` | experimental |
| `deploy.requested` | `{ source: "github", repoPath, sha, environment, deadline, pollMs }` or `{ source: "url", url, sha, deadline, pollMs }` | experimental (ADR 0015) |
| `deploy.done` | `{ sha, deployedSha, via: "exact"\|"later", environmentUrl? }` | experimental |
| `deploy.failed` | `{ kind: "failed"\|"timeout"\|"error", reason }` | experimental |
| `live.requested` | `{ sha, checks, settleMs, attempts, retryDelayMs }` | experimental |
| `live.passed` | `{ results }` | experimental |
| `live.failed` | `{ kind: "failing"\|"error", reason, results }` | experimental |
| `revert.requested` (needs `revert.request`) | `{ repoPath, number, mergeSha, base, branch, title, body }` | experimental |
| `revert.opened` | `{ url, number, headSha }` | experimental |
| `revert.failed` | `{ error, conflicts? }` | experimental |
| `merge.refused` | `{ reason }` | `reason` stable. Means "asking again may work". |
| `merge.failed` | `{ reason, checks?: { name, link? }[] }` | `reason` stable, `checks` experimental. Means "do not ask again". |
| `pr.merged` | `{ number, mergeSha?, base? }` | stable. `mergeSha` and `base` are optional, added in `1.0.0-rc.8` (ADR 0015). |

The names and the refused/failed meaning are stable because channels depend on them. The request payloads are experimental: one producer and one consumer, which is not enough to know the right shape.

### Memory and monitor events (ADR 0016)

All **experimental**: one producer and one or two consumers each. The memory plugin believes only the senders its config lists: `personSources` for add and remove (default `channel-telegram`, `channel-cli`), and `recallSources` for which recalls count as a use (default `pipeline-dev`). A consumer believes an answer only from the plugin named `memory` or `monitor`, as the kernel stamps `source`. No payload carries a refused note's text.

| Event | Emitted by | Payload |
|---|---|---|
| `memory.add.requested` | channel-telegram (`/remember`, a reply to "Why not?", a tap on Keep) | `{ text, repo?, type?, from?, ref? }`. `type` is one of `preference` (the default), `fact`, `decision`, `correction`. `from: "review"` marks the reviewer's words that a person kept, and no other value is taken. |
| `memory.remove.requested` | channel-telegram (`/forget`) | `{ id, ref? }` |
| `memory.added` | memory | `{ id, scope, type, source, ref? }` |
| `memory.removed` | memory | `{ id, removed: boolean, ref? }` |
| `memory.refused` | memory | `{ reason, kinds?, ref? }`. `reason` is `credential`, `not-a-channel`, `invalid`, `too-long`, `full` or `not-granted`. `kinds` names the credential kinds found. |
| `memory.reason.requested` | memory, after an `approval.denied` from one of `personSources` | `{ stageId }`. A channel that took the deny as a tap asks the person why. |
| `memory.keep.requested` | memory, at the end of a job whose review failed | `{ text }`: the reviewer's words as they would be kept, screened for credentials. A channel offers them; nothing is stored until it sends them back. |
| `memory.recall.requested` | pipeline-dev | `{ repo, task, limit, ref, shadow }`. `shadow: true` is answered the same and changes no counter. |
| `memory.recalled` | memory | `{ items, requestedBy, ref? }`. Each item is `{ id, type, scope, source, text, score, data? }`. `requestedBy` is the asking plugin. A recall that goes wrong answers with no items. |
| `memory.upkeep` | memory, once a day | `{ records, dropped, kept, person, unreadable, scopes }`, counts only |
| `monitor.changed` | monitor | `{ name, from, to, detail }`. States are `ok`, `alert` and `unknown`; `from` is `new` for a check's first state, which is sent only when it is not `ok`. |
| `monitor.stale` | monitor, once a day | `{ count, jobs, summary }`. Each job is `{ id, status, quietHours }`, at most 20. |
| `monitor.loop` | monitor, once a day | `{ repo, jobs, streak, summary }` |

channel-telegram posts `monitor.changed`, and the `summary` of `monitor.stale` and `monitor.loop`, to its allowed chats. Nothing posts `memory.upkeep` yet.

### Posts from a plugin (ADR 0021)

| Event | Payload | Status |
|---|---|---|
| `channel.post.requested` (needs `channel.post`) | `{ text }`, and the event must carry the job's id | experimental. Added in `1.0.0-rc.10`. |

The text is treated as model text, whoever wrote it. `channel-telegram` sends it only to the chat that started the job, and only while that chat is in `allowedChatIds`; `channel-cli` prints it for any job. Both name the sender as the kernel stamped it, put the text in the block marked as model text, blank what a card's screen blanks, and add a line when it holds something shaped like a credential. Telegram splits a long text into at most 3 messages, the terminal shows at most 60 lines, and both say when they cut it. A post with no job or no text, or in Telegram with no chat on record, is dropped with a warning that never quotes the text. Nothing answers the event, so a sender cannot tell whether it was shown. "No text" includes text of only spaces and invisible characters.

**A pack gets less than this page says.** The CLI wraps the context of a plugin it loads as a pack (ADR 0021, Decision 5). Its manifest may emit only `worktree.requested`, `worktree.cleanup.requested`, `stage.requested`, `channel.post.requested` and events under its own name. Those four, and `jobs.create`, `setStatus`, `startStage` and `finishStage`, work only on jobs whose repository is in `packRepos`; `repoPath` and `cwd` in the payload must be that repository or in it; `stage.requested` must have `mode: "readonly"`; and an `approve-*` stage is never the pack's to open or close, with `jobs.write` or without. A refused call throws or rejects with `CapabilityDeniedError`, except an `emit` on a job the pack has not seen yet: that one is dropped and logged. Reading is not limited. It is a guard against mistakes: a pack shares the process and could go around it. The conformance suite does not apply it.

### Internal protocol (not for third parties yet)

`worktree.requested`, `worktree.ready`, `worktree.failed`, `worktree.reset.requested`, `worktree.reset.done`, `worktree.reset.failed`, `worktree.cleanup.requested`, `worktree.cleaned`, `worktree.cleanup.failed`, `commit.requested`, `commit.done`, `commit.failed`, `sync.requested`, `sync.done`, `sync.failed`, `pipeline.failed`. All **experimental**. They are the private conversation between `pipeline-dev` and `github`. The payloads are in the plugins' tests; they are not frozen here. A second pipeline or a second git host would be the point to freeze them.

## 7. Versioning

`manifest.sdk` is the **major** version of this contract, as a string (`"1"`). It is not a semver range and not a minor.

- The kernel loads a plugin whose `sdk` is in `SUPPORTED_SDK_MAJORS` (today `0` and `1`) and refuses any other with `SdkVersionMismatchError`.
- A plugin written for major N keeps working on every release of major N, unchanged, without edits to its manifest.
- The package version of `@bulig/plugin-sdk` is full semver (`1.0.0-rc.10`). The minor and patch numbers are for humans and release notes; plugins never declare them.
- A plugin that needs something added in a later minor checks for it at runtime, or says so in its own docs. There is no `sdkMin` field. Add one only if that turns out to hurt.
- `1.0.0-rc.9` is a minor addition: `ctx.state.list` and `ctx.state.delete` (ADR 0016), both experimental. Adding a method breaks nobody, so no plugin changes. A plugin that must also run on an older kernel checks `typeof ctx.state.list === 'function'` first.
- `1.0.0-rc.10` is a minor addition: the event `channel.post.requested` and the capability `channel.post` that gates it (ADR 0021), both experimental. A plugin that emitted an event of that name before now needs the capability; none in this repository did.

A **breaking change** (needs major 2) is any of these, for something marked stable:

1. Removing or renaming a manifest field, an export, an event, a payload field, a capability, a status value or an error class.
2. Changing the type or the meaning of a payload field, or making an optional field required.
3. Making a manifest that validated before fail validation.
4. Changing which capability an event or a job call needs, in either direction. Needing less is also breaking: a plugin that relied on being fenced out would not be.
5. Changing the order events are delivered in, or when `register()` and `stop()` are called.

These are **not** breaking: adding a manifest field with a default, an event, an optional payload field, a capability, an export, a job status or a stage name; fixing a bug where the code did less than this page says; and anything marked experimental.

**While the SDK is a release candidate** (`1.0.0-rc.N`), the maintainer may still change items marked stable, including their types or their sync or async shape. Each such change is recorded in an ADR and in the pull request that makes it, and the freeze takes effect at `1.0.0` final. Once `1.0.0` is out, the rules above apply to everything marked stable.

## 8. Deprecation

These windows are confirmed (Jasher, 12 Oct 2026; [ADR 0006](adr/0006-sdk-v1.md)). They are the rule, not a proposal.

1. A stable thing is deprecated by saying so in this page and by a runtime warning where the kernel can give one (for example, loading a plugin with `sdk: "0"` logs one warning per plugin).
2. It keeps working for at least one more minor release and at least 30 days after the warning first ships.
3. It is removed only in the next major. Experimental things are exempt from steps 2 and 3, and are removed or changed with a note in the pull request that does it.
4. `sdk: "0"` is deprecated from `1.0.0-rc.1`. It stays loadable until `sdk: "2"` is released. To leave it, run the conformance suite and change `"0"` to `"1"`. For the seven plugins in the repo at the time, that was the only edit.

## 9. Conformance suite

`@bulig/plugin-sdk/conformance` runs a plugin in a fake kernel (no SQLite, no network, no processes) and reports what it did against what its manifest said.

```ts
// plugins/my-plugin/test/conformance.test.ts
import { describeConformance, fakeJobId } from '@bulig/plugin-sdk/conformance';
import { createMyPlugin } from '../src/index.ts';

describeConformance('my-plugin', {
  load: () => createMyPlugin(),                    // a fresh instance each call
  config: { token: 'test' },                       // a config the plugin accepts
  invalidConfigs: [{ config: {}, reason: 'token is missing' }],
  scenarios: [{ name: 'a stage finishes', events: [{ type: 'stage.completed', jobId: fakeJobId(1), payload: { stage: 'plan', result: 'x' } }] }],
  strictEmits: true,
});
```

| Rule | Fails when |
|---|---|
| `manifest` | the schema refuses it, `sdk` is not a supported major, or `emits` holds a kernel event |
| `subscribes` | `register()` subscribes to something undeclared, or a declared subscription is never made in any scenario's config |
| `emits` | the plugin emits an undeclared type, a payload that is not JSON, or (with `strictEmits`) a declared type is never emitted |
| `needs` | the plugin requires an undeclared capability, never uses a declared one, emits a gated event, ends a job or touches an approval stage without declaring the capability |
| `effects` | the plugin does network, process or file-write work and no declared capability covers it (`EFFECT_CAPABILITIES`) |
| `lifecycle` | `register()` throws on a valid config, `stop()` throws (before `register()`, or on a second call), or a timer, socket or child process is still open after `stop()` |
| `config` | an invalid config is accepted, or refused with an error that is not an `Error` or does not name the plugin |
| `state` | `ctx.state.set` is given something that is not JSON |

A plugin that acts on a timer or a poll emits after the events are delivered. Name those types in the scenario's `waitFor: ['my.event']`: the run goes on as soon as each was emitted, and waits at most `waitMs` (default 5000). `waitMs` alone is a fixed wait, and too short a one fails on a slow machine.

Every rule has a negative test in `packages/plugin-sdk/test/conformance.test.ts`: a deliberately bad plugin that must fail it.

The fake kernel's `ctx.state` lives in memory and has all four calls. `list` sorts in the same byte order as the real stores, so a plugin tested here sees the order it will get from the kernel.

What it cannot see, so do not read a pass as more than it is:

- **Only what the scenarios trigger.** A declared `emit` that no scenario reaches is listed as unexercised. It is not a pass. `strictEmits` turns it into a failure. Today `github` leaves seven emits unexercised and `worker-claude-code` leaves `stage.completed`, because reaching them needs a real repo or a real `claude`.
- **Effects are a tripwire.** While a plugin runs, the standard `fs` write functions, `child_process`, `net.Socket.connect` and the global `fetch` are replaced with recorders that refuse the call. A plugin that loaded a native addon, or kept a reference to one of those functions from before the run, is not seen. File reads are not watched. `allowEffects` lets a kind through when a code path needs it.
- **Timers are tracked through the global `setTimeout` and `setInterval`.** A plugin that imports them from `node:timers` is not seen. An `unref()`'d timer does not count as a leak.
- **The capability to effect map is a convention.** `EFFECT_CAPABILITIES` says network is covered by `net.*` or `channel.send:*`, processes by `claude.run`, `git.*`, `gh.*` or `proc.*`, and file writes by `fs.*`, `git.*` or `gh.*`. It checks that a plugin declared something sensible, not that the name means what it says. The kernel still does not enforce those names (section 5).
- **It is not a security boundary.** A plugin that wants to hide an effect can. The suite catches mistakes.

## 10. Results for the twelve plugins in the repo

All twelve pass every rule. Each has a `test/conformance.test.ts` that lists the scenarios it used, and the notes it prints say which declared emits no scenario reached. The only item the suite raised during the port was `gate-promise`, which declares `stage.completed` and `stage.checked` but subscribes to one of them depending on `input`. That is correct for a setting that picks one, so the rule was written against the union of subscriptions over the scenarios, and `gate-promise`'s tests cover both settings.

## 11. Not ready to freeze

Said plainly, so v1 is not read as more than it is:

- **Capability enforcement** beyond `approval.grant`, `merge.request`, `revert.request`, `channel.post` and `jobs.write`. Everything else is a name checked by the plugin on itself.
- **Plugin isolation.** Plugins share the process and the database file. The suite checks behaviour, it does not contain it.
- **Config.** No schema in the manifest. Validation is per plugin and untested by the kernel.
- **The pipeline and github conversation** (`worktree.*`, `commit.*`, `sync.*`, `pr.requested`, `checks.*`, `merge.requested`, `deploy.*`, `live.*`, `revert.*`). One producer, one consumer.
- **Stage names and `Stage.output`.** The `approve-` prefix carries a permission. That needs a real field.
- **The memory and monitor events** (`memory.*`, `monitor.*`). One producer each, and a payload shape nobody outside this repo has used.
- **`provides`.** Declared, never read.
- **Third-party use.** One plugin outside this repository is written against it: the first pack (ADR 0021), in a private repository of its own, and it passes the conformance suite. Its author is the SDK's own, and it has not run on a server yet, so it is weak evidence. A plugin by someone else will find things this page missed. Hence a release candidate, not a final.
