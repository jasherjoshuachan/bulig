# 0013. Fewer false warnings before the evidence gate enforces

Status: accepted, 18 Dec 2026 (Jasher). Follows ADR 0012.

## Context

ADR 0011 set the bar for turning the evidence gate from `warn` to `enforce`: 7 days and 10 real jobs with zero false warnings. The first
10 jobs on release 0cf0e04 (one proof job on 17 Dec, nine sandbox jobs on 18 Dec) gave 30 warnings. They were tuning runs, not
jobs for the bar: ADR 0011 counts only full runs on a real repository, after `bulig gates soak start`. Replayed one by one, they fall into
groups:

- **9 looked like the detector's mistakes.** 7 were sentences that are not claims: "none of which I created", "Verification: run `npm test` and
  confirm ...", a placeholder path `../src/x.js`, a quoted import in a plan. These are fixed as bugs, with a test per sentence. The other 2 turned out to be "`node_modules` (the only thing I created) has been
  removed", the same case as the group of 4 below.
- **10 named a file the stage had seen with `cat` or `git show <rev>:<path>`.** Under ADR 0012 a command that only prints or names a
  file never backs a claim about it (only a `git diff` or `git show` whose diff header matches a path in `changedPaths` does), so these
  warnings are correct. They are the largest group: under `enforce` nearly every job would stop.
- **6 said tests passed when the only test run had failed.** The sandbox repository imports `lodash`, nothing installs it before a
  stage, so every `npm test` fails until a stage runs `npm install` itself. The warnings are true; the failing environment is the problem.
- **4 more were "I removed `node_modules`"** (6 with the 2 above). True under the rule (no edit record), but the folder is ignored by git: nothing the job
  changed. The test prompt tells stages to delete what they created, so every test stage that installs packages says this.
- **1 was a `git diff <base> HEAD && git log ...`** that the diff route does not accept because of what follows it. Not decided here.

Two more things came out of the same jobs:

- **A piped test run counts as passing when it failed.** `npm test 2>&1 | tail -20` reports the exit status of `tail`, so the record
  says `ok` and backs "tests pass". This makes the gate too lenient, the opposite of the groups above.
- **Two jobs failed in the docs stage.** The docs prompt says "update the README" and also "touch no file outside the scope". When the
  plan's scope does not list the README, the stage edits it anyway and the commit step refuses the change twice.

## Decision

1. **Keep the rule; tell stages to read files with the Read tool.** ADR 0012 stands: `cat`, `git show <rev>:<path>` and any command that only prints or names a file never back a claim about it. The
   stage prompts say to open files with Read (and to look at changes with `git diff`, which the kernel can check), so the claims they
   make have a record behind them.
2. **The worker installs packages before a stage runs.** When the stage's folder has `package.json` and a lockfile and no
   `node_modules`, the worker installs from the lockfile first (`npm ci --ignore-scripts` for npm; the matching command for pnpm and
   yarn), with the run's own npm cache, inside the same network rules as the stage. Install scripts do not run. A failed install is
   logged and the stage runs anyway, as it would have before. The prompts say packages are installed and `node_modules` is to be left
   alone. (Built for npm only. Since 3 Jan 2027 the review installs a pnpm repository itself, inside its sandbox: ADR 0017, "What a
   read-only stage may run".)
3. **A change claim about ignored or untracked folders is not a change claim.** A sentence that says something was removed, created or
   cleaned up, and names only a path git ignores (such as `node_modules`), is not flagged. A change to a tracked file still needs an
   Edit record or the kernel's diff.
4. **A piped test run counts only if the pipe keeps its failure.** A test command followed by a plain `|` backs a pass claim only when
   the command also sets `pipefail`. `||`, `;` and `&&` are not pipes and keep their meaning.
   *Changed 26 Dec 2026 (Jasher):* a test, build or lint run backs a claim only on a line the gate can read whole: the command alone, or
   joined by `&&` to other runs and a short list of plain steps. A pipe, `;`, `||` or `set` anywhere on the line backs nothing, with
   `pipefail` or without. Four review rounds each found new ways for a line to exit 0 without running its tests, so the list of bad
   forms became a list of good ones (`plugins/gate-evidence/src/run-lines.ts`).
5. **The docs stage never edits outside the scope.** When the README or docs that should change are not in the approved scope, the
   docs stage says what should change and edits nothing. (No decision was needed: the prompt contradicted itself.)

## Jasher's words (18 Dec 2026)

> 1. A file someone read with cat (10 flags): Keep the rule; nudge stages to use Read
> 2. Tests failing for lack of packages (6 flags): Have Bulig install packages before the build
> 3. "I removed node_modules" (4 flags): Ignore claims about untracked or ignored folders
> 4. Piped test runs: A piped test run counts only if the pipe keeps its failure

## Consequences

- The gate stays in `warn`. The ADR 0011 bar is unchanged and has not started: 7 days and 10 real jobs (full runs on a real
  repository, not the sandbox) with zero false warnings, counted from `bulig gates soak start` after the release that ships these
  changes. A real repository has to be configured for jobs first; today only the sandbox is.
- Installing packages adds time to each stage of a JavaScript project that has none installed, and network traffic to the registry,
  which the worker already allows.
- A stage that pipes its tests into `tail`, with `pipefail` or without, now gets "the only test run this turn failed" or "no record of
  a test run". The prompts say to run checks without a pipe.
- *1 Jan 2027:* the review prompt never had that rule, so reviews kept piping `npm test` into `tail` and their "all tests pass" was
  rightly marked. It has the rule now.
- *1 Jan 2027:* "I deleted my log file" is still marked, and it is a false warning. Four versions of a rule for it were tried in PR #216
  and dropped: each let some sentence or command hide a real edit. In `warn` the false mark costs a line on a card.
- The joined `git diff` (1 warning) is left for a later decision.
