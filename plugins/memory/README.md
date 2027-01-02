# memory

Bulig should not make the same mistake twice on the same repo. This plugin writes down what the record of a finished job proves,
keeps notes a person adds through a channel, and answers a recall with the records that fit a task best. It is step 3 of
[ADR 0016](../../docs/adr/0016-memory-monitors-and-reflections.md). `pipeline-dev` asks it for notes before each job's plan (step 4,
shadow mode first: see Recall below). The CLI ships it off: add `memory` to `enabled` and grant it `memory.write` (and `fs.export` for the
readable files) to turn it on, and grant `pipeline-dev` `memory.read` so the pipeline asks it before each plan.

## Records

One key per record in the plugin's own state, `mem:<scope>:<id>`, where scope is `global` or `repo:<alias>`:

```
{ id, type, scope, text, source, importance, confidence, createdAt, lastUsedAt, uses, wins, data? }
```

- `type` is `correction`, `decision`, `preference` or `fact`, and sets `importance` (1.0, 0.8, 0.7, 0.5).
- `source` is `lesson` (written by this plugin at job end), `person` (added through a channel) or `review` (the AI reviewer's words, kept
  because a person tapped Keep).
- `confidence` starts at 0.5. A record that was recalled for a job moves up 0.1 when that job ends done (and `wins` goes up by one),
  and down 0.1 when it fails. A cancelled job changes nothing.
- `uses` and `lastUsedAt` change on each counted recall (see Recall).
- `data.command` is the one value a model chose that is kept: the text of a command, screened whole and at most 200 characters. A
  check command is flattened and cut to that at a whole word (see below); a form that worked is kept whole or not at all. It is never part of `text`.

The alias is the name under `repos` in this plugin's config when the job's repo path is listed there, and otherwise the last part of
the path, limited to letters, digits, `.`, `_` and `-`. Two repos with the same folder name share an alias unless `repos` tells them
apart. A job's path never goes into a key or a file name.

## Nothing credential-shaped is stored

Text is screened with `findSecrets` from `@bulig/secret-scan` before anything cuts it, and again as the record is written. On any hit
the whole record is refused and the plugin emits `memory.refused { reason: "credential", kinds }`. The kinds are names such as
`github-token`; the refused text is never emitted or logged.

- **A check command** is screened whole as the worker recorded it (up to 1,000 characters, the gateway's cap), as sent and flattened,
  before it is cut. A hit keeps no text of it at all, and its lesson is refused at job end.
- **A cut never leaves a fragment.** A clean command longer than 200 characters is cut at a whole word and ends with ` [cut]`. A command
  that arrived at the worker's 300-character cap may already end inside a word, so that last word always goes. A token that crosses
  the cut is therefore either refused whole or dropped whole, never kept as a piece the screen no longer knows.
- **A repo path** is screened whole before it is cut to an alias. A hit stores nothing for that job, or refuses that note. A job's path
  over 4,096 characters gets the alias `unnamed` and is not read; a person's note whose repo path is that long is refused (`too-long`).
- **A person's note** is screened as sent and as flattened. It is never cut: one over 500 characters is refused.
- **A refused note is still in the event log.** The kernel stores every event's payload, so the text of a refused
  `memory.add.requested` stays in Bulig's event log (and in the chat it was typed in) even though memory kept none of it. A person
  whose note was refused as a credential should rotate that credential.
- **A `ref`** is echoed back only when it is a short plain token that does not look like a credential.
- **The export and recall** show records as stored and cut nothing.

## Lessons at job end

When a job ends (`job.status` done, failed or cancelled) the plugin reads the job's stages and its own notes, and writes repo-scoped
lessons. Each is a fixed sentence filled with stage names, attempts and counts. Text a model wrote is never read into a sentence:
not the review, not the plan, not a gate's warning lines, not a command's output.

| Kind | Type | From | Example |
|---|---|---|---|
| A check command that failed and later passed | fact | `stage.completed` evidence from an evidence source: a `run` record that failed, then the same command passing | A check command failed in the build stage and later passed in the test stage of the same job. (command in `data`) |
| A command that failed in one form and worked in another | fact | the same evidence, within one run of a stage: see below | A command failed in the test stage, and this form of it then worked. (command in `data`) |
| A review stage that sent the job back to build | fact | a failed `test` or `review` stage with a later `build` stage | The review stage sent the job back to build 2 times (review attempts 1 and 2). |
| A person's deny of a named stage | correction | an `approve-*` stage closed failed with `deniedBy` (a cancel is not a deny) | A person denied the approve-plan stage. |
| A person's refusal of more files | correction | an `approve-plan` stage closed failed with `deniedBy`, when the last `plan`, `approve-plan` or `test` stage before it (interrupted ones skipped) is a `test` stage with files in `extraScope`. It replaces the sentence above, and the file names are not kept | A person refused more files for an approved plan. |
| A revert offered by Eyes | fact | an `approve-revert` stage, and the `live` or `deploy` stage that failed before it | Eyes offered a revert after the live stage failed. |
| A gate warning that repeated | fact | two or more attempts of one stage whose output kept gate warnings (`unverified` for gate-evidence, `promises` for gate-promise) | gate-evidence warned on the build stage 2 times in one job. |

A check command is one whose words include `test`, `lint`, `tsc`, `typecheck`, `build`, `check`, `verify` or a known test runner.

**Another form of the same command** (`src/forms.ts`) is a line with the same words that sends its output to other files: `pnpm install >
install.log 2>&1` failed, `pnpm install 2>&1` worked. Any other difference (a flag, a folder, a variable) is another command, and is not
paired. Only commands known to just look, and file reads, may stand between the two. Nothing is learned from a line whose end says nothing
about the command (`x | tail`, `x; echo`), or from a line at the worker's 300-character cap. A form with an absolute or home path (but
`/dev/null`), a name made for one run (`tmp.Ab12Cd`, a long number, mixed letters and digits) or a credential is not kept. Only package managers (`install`, `test`, `run`, ...) and common build and test
tools teach one, and never a line with `NAME=value` on it. At most three
per job.

The same lesson from a later job is the same record (its id is a hash of what it says); it is made fresh again (`lastUsedAt`).

## A person's notes

`memory.add.requested { text, type?, repo?, from?, ref? }` adds a note with `source: "person"`; `type` defaults to `preference`, and a `repo`
makes it repo-scoped (global otherwise). The text is flattened to one line and must be 1 to 500 characters. `memory.remove.requested
{ id, ref? }` removes a record by id. Both are accepted only when the event's source, which the kernel stamps with the sending
plugin's name, is in `personSources` (default `channel-telegram` and `channel-cli`, and every entry must be a channel). A person's
record never fades, so no other plugin may plant or remove one. The answer is `memory.added { id, scope, type, source, ref? }`,
`memory.removed { id, removed, ref? }` or `memory.refused { reason, kinds?, ref? }`, with `ref` echoed when it is a short plain token
that the credential screen passes.

Telegram's `/remember` and `/forget` send these.

## What it asks a person

Both need `memory.write`, and a channel that listens (Telegram does, the terminal does not). Neither holds a job up.

- **Why they said no.** On an `approval.denied` from a listed channel the plugin emits `memory.reason.requested { stageId }`. Telegram
  asks the person who tapped, and sends the reply as an ordinary note of type `correction`.
- **Whether to keep the reviewer's words.** When a job ends and a `review` stage in it had failed, the plugin emits
  `memory.keep.requested { text }` with the plain line (ADR 0029) of the last one that said FAIL and wrote one, after "The AI reviewer sent the
  work back: ". It stores nothing. A tap on Keep sends the same text back as `memory.add.requested` with `from: "review"`, which makes a
  record with `source: "review"`. Its id comes from what it says, so a second tap is the same record, and it fades as a lesson does. Text
  that looks like a credential is not offered: `memory.refused` names the kinds.

## Recall and ranking

`memory.recall.requested { repo, task, limit?, ref?, shadow? }` is answered with `memory.recalled { items, requestedBy, ref? }` on
the same job: at most `limit` (default 5, at most 20) records from `global` and the job's repo, best first, each
`{ id, type, scope, source, text, score, data? }`. `requestedBy` is the plugin that asked, as the kernel stamped it, so a caller can
tell an answer to its own request from an answer to another plugin's. Anything that goes wrong answers with no items, so a caller
never waits out its timeout. Any plugin may ask, but only a recall from a plugin in `recallSources` (default `pipeline-dev`) counts
as a use: it bumps `uses` and `lastUsedAt` and ties the records to the job's outcome. Otherwise any plugin could keep records fresh,
or recall them for a job it knows will fail and drag their confidence down.

A recall with `shadow: true` is answered the same way and counts for nothing: no `uses`, no `lastUsedAt`, no confidence change when
the job ends. `pipeline-dev` sends it in shadow mode, where the items are stored on the plan stage for a person to read but are not
put in any prompt, so the job's outcome says nothing about them.

score = relevance x importance x confidence x recency

- **relevance** is word overlap with the task title plus the repo alias: 0.4 when the record belongs to this repo (or its text names
  the alias), plus 0.6 times the share of the title's words found in the record. Words are lower-cased runs of letters and digits,
  common English stop words dropped.
- **recency** halves every 30 days from `lastUsedAt`. A person's record does not fade.
- Records below 0.05 are not recalled.

The 0.4 and 0.6 split and the 30-day half-life are guesses until there is a month of jobs to look at.

## Readable export

With `exportDir` set, after each change the plugin writes one Markdown file per changed scope (`global.md`, `repo-<alias>.md`),
sorted by importance x confidence x recency, with each record's id, type, source, dates and counts. The command, if any, is shown as
an indented code line. The files are a view; the state is the record, and edits to the files are not read back.

## Daily upkeep

Step 6 of the ADR (point 8). Once a day the plugin drops records that have faded, then writes the readable export again. It only
reports and drops; it never edits a record.

A record is dropped when all three hold:

- it is not a person's (`source: "person"` records are never dropped; only that person removes them);
- it has faded: its standing (importance x confidence x recency) is below 0.05, so no task can recall it any more (relevance is at
  most 1, and recall leaves out anything below 0.05);
- it was created more than 90 days ago. Exactly 90 days is kept.

So an old correction a person can still use (full confidence, last used 100 days ago: standing 0.099) stays, and a lesson created last
month whose confidence fell to 0 stays until it is 90 days old. A key under `mem:` that does not read back as a record is left alone
and counted: upkeep does not drop what it cannot read. Without `memory.write` it drops nothing and says so in the log.

After the drops, every scope's file is written again (standing falls with time, so the order changes even where nothing was dropped),
including a scope it emptied, which then reads "No records.". Then it emits, counts only, with no text, ids or scope names:

```
memory.upkeep { records, dropped, kept, person, unreadable, scopes }
```

| Field | Meaning |
|---|---|
| `records` | records read back whole (`dropped` + `kept`) |
| `dropped` | records dropped this run |
| `kept` | records left |
| `person` | a person's records among those kept |
| `unreadable` | keys under `mem:` that did not read back as a record, left alone |
| `scopes` | readable files written (0 when there is no `exportDir` or no `fs.export`) |

**Timer.** The time of the last run is kept under `upkeep` in the plugin's state, saved before the run starts. The first look is a
minute after start; after that the timer looks at the wall clock at least once an hour (a timer's clock stops while a laptop sleeps)
and runs when 24 hours have passed since the last run. So a restart, or a crash during a run, does not run the day again, and a host
that was off for a week runs once when it comes back, not seven times. The next look is set only after a run ends, so two runs never
overlap, and the run takes its turn with lessons, notes and recalls, never in between them. `stop()` clears the timer; nothing runs
after it. `"upkeep": false` turns it off. The same timer file is in the monitor plugin (`src/daily.ts`, kept the same by a test).

## Config

```json
"memory": {
  "exportDir": "~/.bulig/memory",
  "repos": { "my-project": "~/Projects/my-project" },
  "personSources": ["channel-telegram"],
  "evidenceSources": ["worker-claude-code", "worker-gateway"],
  "recallSources": ["pipeline-dev"],
  "recallLimit": 5,
  "upkeep": true
}
```

Grants: `memory.write` (store anything) and `fs.export` (write the readable files). Neither is enforced by the kernel; the plugin
checks both on itself and stores or writes nothing without them.

## Limits

- Text is bounded before any work: a note over 2,000 characters is refused before it is even flattened, a task title is read to its
  first 1,000 characters, and a command is read to 1,000 and kept to 200. The timing test feeds 1 MB of adversarial text to every step
  that runs on a write or a recall. Steps whose cap is a parameter (word splitting, the cut, the credential screen) run with it taken
  off; steps that cap inside themselves run with their cap, and the test file lists which is which.
- At most 500 records per scope. A write to a full scope is refused (`reason: "full"`) until daily upkeep drops faded records.
- Confidence moves only on a counted recall: one from `recallSources` that is not `shadow`. In pipeline-dev that means only once a
  person sets `recall` to `"inject"`.
