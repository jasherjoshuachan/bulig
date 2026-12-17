# gate-evidence

A stage that says "tests pass" or "`src/a.ts` exports multiply" must have a record from the same Claude run that backs it. This plugin checks that and marks what it cannot back.

## What it checks

The worker (`worker-claude-code`) runs Claude with `--output-format stream-json` and builds a list of tool-use records from the stream: each `Read`, `Glob`, `Grep`, `Edit`, `Write` and `Bash` call, its file or command, and whether the tool reported success. That list travels on `stage.completed` as `evidence`. The model's own text is never used to build it. Of a tool's output only two things are kept: whether it was an error, and for a successful `Bash` call the paths in its `diff --git` header lines (`diffPaths`). The gate counts those paths only when every shell segment of the command is `git diff` or `git show` (with `head` or `tail` allowed as a filter, given only a line count: `-N`, `-n N`, `-nN` or nothing; `head 200` reads a file called 200, and `-c` cuts bytes, which can end a line early so that what follows starts a line of its own, so any other option or operand refuses the command). It refuses the forms that can print file or commit-message text at the start of a line: `--word-diff`, `--color-words`, `--output*` (including `--output-indicator-*`), `--line-prefix`, `--src-prefix`, `--dst-prefix`, `--ext-diff`, `--textconv`, `--format`, `--pretty`, `--no-index` (it can diff files outside the repo), `--name-only` (it prints a path on a line of its own), `-z` alone or in a cluster such as `-pz` (it stops git quoting a path, so a committed path with a newline in it can make a header line; any short option with a `z` in it is refused), a `<rev>:<path>` argument, git's `-c`, any other git command (`git log`, `git cat-file`), a `VAR=` in front of a command, and shell text it does not split (a lone `&`, `$(..)`, backticks, `<(..)`). A command the worker had to cut at 300 characters counts for nothing either. A header path matches the claim when it is equal, or the claim is the tail of it at a `/` (`chunk.js` for `src/chunk.js`); a path with a header line inside it (a committed file named `diff --git a/src/a.ts b/src/a.ts`, which `git show` prints as a header whose path is that whole name) matches only when equal.

**The kernel's list decides.** A header is text the stage's own command produced, so it is not enough on its own. `stage.completed` also carries `changedPaths`, the files the job has changed since its base, listed by the kernel's own git after the stage's patch is applied: committed work, uncommitted edits and new files (ignored files stay out), both sides of a rename, asked for as names only (`--name-only --no-ext-diff --no-textconv`), so no diff driver of the job folder has anything to change. `worker-gateway` adds it to the `stage.completed` it emits, and the in-process `worker-claude-code` adds it after its run. A `git diff` or `git show` record backs a file claim only when both hold:

1. one of the record's own header paths matches the claim (equal, or the claim is the tail of it at a `/`), so a diff limited to `-- other.ts` does not back `a.ts`; and
2. that exact header path is in `changedPaths`, not the claim's text.

A header for a file outside the list never counts, whatever else the turn did. A `stage.completed` with no `changedPaths` (an older kernel, a list the kernel could not make, a source that is not an evidence source, or a value that is not an array of strings) gets no diff route at all: those claims need a `Read` or `Edit` record. The gate does not read `changedPathsCut`: a list the kernel cut at its path limit can only lose backs, never add one, so it needs no special case. The list is believed only from an evidence source, the same rule as the records and `repoFacts`; it is never read from the stage's text. The cost is a new false alarm: a review that runs `git show <old commit>` and talks about a file the job did not change is unverified unless it also read the file.

Because the kernel's list is what is trusted, the gate no longer reads commands for signs of a planted diff program (`git config`, `diff.external`, `.gitattributes`, a command cut at 300 characters, and the `evidence-doubt` record, which the worker no longer emits). A stage that runs `git config user.name` and then a diff keeps the diff. The checks that remain only decide whether a command is a diff at all, which is the question of what the stage looked at. See ADR 0012.

This plugin reads the stage text, finds claims, and looks for a record of that run behind each one:

| Claim in the text | Backed only by |
|---|---|
| tests pass: "all tests pass", "the suite is green", "12 passed", `verify.sh` passes, or `VERDICT: PASS` on the test stage | a successful `Bash` run that starts with a test runner (`pnpm test`, `npm run test`, `vitest`, `jest`, `pytest`, `go test`, `cargo test`, `node --test`, `scripts/verify.sh`) |
| build is clean: "the typecheck passes", "lint is clean", "compiles without errors", "no type errors" | a successful run of `build`, `typecheck`, `lint`, `check`, `tsc`, `eslint`, `cargo build`, `go build` or `scripts/verify.sh` |
| a file says something: "`src/a.ts` exports X", "`b.json` contains Y", "I read `c.md`" | a successful `Read` or `Edit` of that file in this run, or a successful `git diff` or `git show` whose output printed a `diff --git a/<path> b/<path>` header for it, when that path is also in the kernel's `changedPaths` (`git diff --stat` prints none, so it does not count) |
| a change was made: "I fixed", "I added", "I edited README.md", "has been implemented" | a successful `Edit` or `Write` in this run |
| `VERDICT: PASS` on the review stage | a successful `Read`, or a successful `git diff`, `git show` or `git log` |

A package import specifier is not a file claim. "`src/chunk.js` re-exports `lodash/chunk.js`" names `src/chunk.js`, a repo file that needs a record, and `lodash/chunk.js`, which an import resolves into `node_modules` and which nobody claimed to have read. The gate cannot see the repo itself, so the worker sends what it read from the worktree's disk after the run, as `repoFacts` on `stage.completed`: the name of every folder and symlink at any depth (outside `node_modules` and `.git`, lowercased) and the `dependencies` and `devDependencies` names of the worktree's own `package.json`. A path in a file claim is skipped as a specifier only when all of these hold:

- it is written bare every time it appears (`lodash/chunk.js`, `@scope/pkg/file.js`); a path with `./`, `../` or `/` in front, or with a `.`, `..` or `node_modules` part, is a path;
- the sentence does not say it read, opened, checked, inspected, reviewed, examined or verified a file ("I read `lodash/chunk.js`" still needs that read);
- its first part is a package name by npm's rules (lowercase, or `@scope/name`) with a file after it (a bare `chart.js` is never skipped: the gate cannot tell it from a repo file);
- no folder or symlink with that first name (`lodash`, or `@scope`) exists anywhere in the worktree, so the path cannot be a repo file (`src/chunk.js` always needs its record, whatever `package.json` says);
- and either the same sentence quotes it in code as `import ... from '<path>'`, `export ... from '<path>'`, `import('<path>')` or `require('<path>')`, or the package is a dependency or devDependency in `package.json`.

A remote worker (`bulig worker`) reads the same facts from its own stage folder with the same code and sends them in its result as `output.repoFacts`. `worker-gateway` accepts them only as exactly `{ dirs, deps? }` of non-empty strings, at most 2,000 per list and 214 characters each, and puts them on the `stage.completed` it emits. A result with facts in any other shape is refused with a 400.

The facts count only from a trusted evidence source, the same rule as the records: the in-process worker, or `worker-gateway`, which the CLI adds to `evidenceSources` when the gateway is on and which emits a remote worker's result only after its token and the stage's lease check out. From anyone else they are ignored. A stage with no facts (a worker from before this, a worktree with more than 50,000 entries or 2,000 folder names, a folder it cannot read) is checked as before: every path needs a record. A `package.json` that is not a regular file of at most 1 MiB (a FIFO, a folder, a symlink to anything, a bigger file) is never read past its first check, and drops only the dependency signal: the facts keep the folder list. The worker opens it with `O_NOFOLLOW` and `O_NONBLOCK` and checks the open descriptor, so a FIFO cannot block it and a symlink to `/dev/zero` is not followed.

Versions: an older remote worker with a newer kernel sends no facts, so its stages are checked as before. A newer remote worker with an older kernel has its result refused with a 400 (the old schema is strict), and then sends it once more without the facts, which the old kernel takes.

No shell command backs a file claim (Jasher, 17 Dec 2026, after three review rounds found bypasses in the narrowed rule). `cat src/a.ts`, `grep -n x src/a.ts`, `pnpm test src/a.ts` and `ls src/a.ts` all count for nothing, and so does a failed record. A file claim is backed only by a successful `Read` of the file, a successful `Edit` of it, or a successful `git diff` or `git show` whose header path matches the claim and is in `changedPaths` (see above). Test and build commands still back test and build claims. The narrowed rule (a name counts inside a reader in a plain command) was dropped because each round found a new bypass and it refused the common quoted forms anyway. The cost is a false alarm for a stage that read a file with `cat` instead of the Read tool. See ADR 0012.

A command counts only when the runner is the first word of a shell segment (after `cd`, `VAR=1` and `time`). `echo pnpm test`, `cat test.md` and `grep vitest .` are not test runs. A failed run does not back a "pass" claim. Neither does a run whose exit status is not the runner's (ADR 0013, 4, and the review of #105). The command is read from the runner to its end:
- a plain `|` after the runner (`npm test 2>&1 | tail -20` exits with the status of `tail`) counts only when the command sets `pipefail` earlier (`set -o pipefail`, `set -euo pipefail`; `set +o pipefail` turns it off again);
- then each operator after the runner's pipeline is followed with the runner failing. `&&` skips the next command and keeps the failure. `||` replaces it with the next command's status, so it counts only when the fallback is `false` or `exit` with no code or a code that is not 0 mod 256 (`exit 256` exits 0), and the chain does not go on to something that succeeds (`npm test || false || true`, `npm test && echo ok || echo failed` back nothing). `;` or a newline replaces it with the next command's status (`npm test; echo done`, `npm test 2>&1; echo "EXIT=$?"`), so it counts only when nothing follows or `set -e` (`-o errexit`) came earlier, `set +e` has not turned it off, and no `&&` or `||` came between (bash ignores errexit for a command that is not the last of such a list: `set -e; npm test && echo ok; echo done` exits 0 when the tests fail);
- `&` runs it in the background (`npm test &`, `npm test & wait`), so it backs nothing;
- a backslash and a newline are one line continued; a separator inside quotes or after a backslash is text; `2>&1`, `&>` and `>&` are redirects and `|&` is a pipe.
The same applies to build, typecheck and lint runs. The line on the card says the run "ended in a pipe, a fallback or a later command that hides its failure"; when a run that would have counted failed, the line says it failed. Not read: subshells, `$(...)` and `bash -c "..."`, which are not taken for test runs at all and so are flagged.

Sentences with a modal, a condition or a purpose (`should`, `will`, `must`, `if`, `make sure`, `ensure`, `to make`, `once`, ...) are skipped, as are sentences that talk about creating a new file, sentences that say something does not pass, and anything inside a code fence. A plan that says "the tests should pass" makes no claim.

A sentence that says nothing was changed makes no change claim: "so I added no tests", "I changed nothing", "nothing has been updated", "I did not edit any file". The sentence is cut into clauses at commas, semicolons and words like `but`, `and`, `so`, `then`, `after`, `since`, `because`, `when` and `before`. "I added ..." is a negation only when `no`, `nothing` or `none` follows the verb. "has been changed" is a negation when one of those words, or `not`, `never` or `without`, sits in the four words just before it. So "there were no failures after I fixed it" is still a claim, and so is a negator five words back; the cost is that "No one noticed it has been updated." reads as no claim. A negation in one clause does not hide a claim in another: "I added no tests but edited README.md" still needs a record of an edit.

Five more things are not the claim they look like (from 30 flags in ten real sandbox jobs, 18 Dec 2026). A line that opens with an instruction ("Verification: run `npm test` and confirm ...", "Mirror `test/a.test.js`: `import ...`") is skipped when nothing after its verb is a claim (see below). A check named in double quotes and then called a check ("The "npm test still passes" checks are low-value") is a name, not a result. A path whose file name is `x`, `y` or `z` (`../src/x.js`) is a placeholder, unless the sentence says it read it. "aren't something I created" and "none of which I created" say the author did not do it: a negator, then `of` or `one` at most, then `something`, `anything`, `which` or `whom`, then the verb, in one clause. "None of those files are something I created" is a negation too. "nothing I fixed" is not: "Nothing I changed affects the public API." takes for granted that the author changed something, so it needs an edit. A verb between the negator and the relative word ("doesn't break anything I fixed") or "Some of those files are something I created" is a claim. And "has already been added" describes what was there before, so only "has been added" and "has now been added" are change claims.

A change to an ignored folder is not a change claim (ADR 0013, 3). The worker sends no ignore rules (`RepoFacts` has `dirs` and `deps` only), so the gate knows one by name: `node_modules` and any path under it. "I removed `node_modules` afterward", "then deleted `node_modules` again", "the `node_modules` directory I created", "I deleted the node_modules folder I created" and "`node_modules` (created by my `npm install`) has been removed" make no claim. As a subject the folder must be the whole subject ("The resolution of node_modules has been fixed" and "lookup under node_modules is now fixed" are claims). It applies per clause, and only when the verb's object (or, for "has been removed" and "I created", the thing the words in front are about) is the ignored folder and nothing more but a folder word (`folder`, `directory`, `dir`), an adverb (`again`, `afterward`, `too`, `as well`) or punctuation follows: "I rewrote node_modules lookup in src/a.ts" is a claim. "I removed node_modules and fixed src/a.ts" still needs an edit for `src/a.ts`, and so does any sentence that lists `node_modules` with another path or a quoted name ("`node_modules` and `src/a.ts`", "`node_modules`, `dist`"). Other ignored or untracked folders (`dist`, `.idea`) are not on the list.

An instruction line ("Run `npm test` and confirm ...", "Verification: run ...", "Confirm all tests pass.", "Mirror `test/a.test.js`: `import ...`") is skipped only when it ends after the thing it asks to confirm or check, or goes on to another step (Jasher, 18 Dec 2026: anything more on the line is a report). After a clause break (a colon, semicolon, comma, bracket, arrow or dash, "and" or "then" with a new subject, or "so"), only the end of the sentence or another step may follow: an instruction verb (run, re-run, confirm, check, make sure, mirror, report, see, read, open, review, update, add, fix, commit, push, compare), alone or after "then", "next", "and". Everything else is a report, whatever the words are ("... and confirm all tests pass: it does.", "→ all good", "(exit 0)", "12 of 12", ": none."), and so is another sentence on the same line unless it is a step, a plan sentence ("Optionally ...", "Then ...", a modal) or a list number. A report is read like any other text, and what the line asked to confirm counts as the claim. Not claims: what the line asks to confirm when nothing report-like follows ("Run `npm test`, then confirm all tests pass.", "2. Confirm all tests pass.", "... and confirm tests and lint pass."), and quoted `import` lines. A line in the first person, with a count of passed tests, or with a completion mark (a tick, `[x]`, "done", "passed", a count of tests) is a report, so "- Confirm all tests pass ✅" and "Run `npm test` and all 165 tests pass" flag.

A few of those words are read in their other sense. A clean report is still a claim: "12 passed, 0 failed", "none failed", "not a single test failed", "passes without warnings" (not "3 failed", not "without running the migration"). "I can confirm all tests pass" is a report, and "once I fixed it" (past tense, after a change verb) is a past event, not a condition ("once I fix it" still skips).

Evidence is judged per turn. Each `stage.completed` is a fresh Claude session, so a test run in `test` never backs a sentence in `review`.

## What happens to a claim with no record

`mode` decides:

- `warn` (default): the result goes on, and the stage output carries the unverified lines. The plan card and the merge card start with an `EVIDENCE` block that shows the count of tool calls per stage and lines such as `Unverified: no record of a test run this turn ("All tests pass.")`. The PR body gets an `## Evidence` section with every distinct record and the unverified lines. Telegram and the terminal print the lines when the stage ends. The model's `VERDICT` still counts: the gate marks, it does not judge.
- `enforce`: the stage fails (`stage.failed` with `blocked: true`), and the pipeline fails the job with the reason, for example `test failed: evidence gate: Unverified: no record of a test run this turn ("All tests pass.")`. No PR is opened.

Every line a person sees is flattened to one line, stripped of control and bidi characters, and clipped (160 characters for a record, 100 for a quoted sentence).

## Config

```
"gate-evidence": {
  "mode": "warn",
  "enabled": true,
  "evidenceSources": ["worker-claude-code"]
}
```

| Setting | Default | |
|---|---|---|
| `mode` | `warn` | `warn` marks, `enforce` fails the stage. Anything else stops the start. |
| `enabled` | `true` | `false` turns the gate off. With no `enabled` list in the main config it then leaves the default set. If it is listed in `enabled`, it stays in the chain and passes every result through unchecked, so the pipeline keeps working. To remove it, take it out of `enabled`. |
| `evidenceSources` | `["worker-claude-code"]` | Plugins whose `evidence` counts. A `stage.completed` from any other source is checked as if it had no records, and a warning is logged. |

It needs no capability.

## Wiring

Plugins never call each other, so the gate sits in the event path:

```
worker-claude-code  --stage.completed {result, evidence}-->  gate-evidence  --stage.checked-->  pipeline-dev
                                                                  \--stage.failed (enforce)-->
```

`pipeline-dev` listens to `stage.checked` instead of `stage.completed` when its config says `"stageResultEvent": "stage.checked"`. The CLI sets that for you when `gate-evidence` is in `enabled`. If you build a kernel yourself, set it, or the gate has no effect (the pipeline logs one warning when it sees a `stage.checked` it is not listening for). `gate-evidence` is on by default, in `warn` mode: it is in the default `enabled` list, which applies when the main config has no `enabled` of its own. A config that lists `enabled` is used as written.

## What it cannot catch

- **Meaning.** It matches phrases. "Everything checks out" or "the suite looks healthy" is a claim it does not see. A claim in other words, or in another language, passes as no claim.
- **A real record with the wrong content.** It checks that a test command ran and succeeded, not that it ran the right tests or that the output says what the model says. A passing `pnpm test` backs "the new feature works" only because nothing checks that claim at all.
- **A diff too large to read.** A tool result line over 1 MiB is skimmed, not parsed, so a huge `git diff` keeps its ok value but no `diffPaths`, and a claim about a file only that diff showed is still flagged. Headers that git quotes (paths with odd characters) or prints without the `a/` and `b/` prefixes are skipped the same way.
- **A real changed file, printed by a faked diff.** If a stage sets a diff driver that prints a header for a file the job did change and hides the content, the gate counts the file as looked at. The claim is about a real change and the stage did run a diff over it, so this is a stage that saw less than it says, not one that invents a file.
- **A diff of another repo.** `git -C <dir>`, `--git-dir=` and `--work-tree=` can point at a repo that is not the worktree, and the diff it prints counts as read when its header path is also a changed path of the job (a claim names a path, not a repo). `--no-index` is refused. Matching a claim to a header is by the end of the path, so `lib/src/chunk.js` backs a claim about `src/chunk.js` when `lib/src/chunk.js` is in the list.
- **A git object that is not a commit.** `git show <blob id>` prints the file as it is, and `git show <tag>` prints an annotated tag's message without indenting it. Neither can be told from a commit by the command alone, so a header-shaped line in that text would count. The model would have to write that line into the file or tag itself.
- **A specifier that is also a file somewhere else.** A path skipped as a specifier is one whose first folder exists nowhere in the worktree, so it cannot name a repo file. It could still name a file outside the worktree, or a package file the stage never opened: "`lodash/chunk.js` exports chunk" passes when lodash is a dependency, read or not. The same holds for a package the stage added to `package.json` itself.
- **What a file contains.** A file claim is backed by a read of that file, not by what the read returned. "`a.ts` exports foo" passes if `a.ts` was read, even when it does not export foo.
- **Other claims.** Anything not on the list above: "no other callers", "the PR is open", "the API returns 200", claims about git history, numbers, who wrote what.
- **A command that hides the real work.** `node -e "..."` or `pnpm exec x` wrapping a script that fakes success is not a test run, but `pnpm test` that runs a script that exits 0 is. The gate trusts the exit status the tool reported.
- **Sentences it skips on purpose.** A claim in a sentence that also contains `will`, `if`, `should` and so on is skipped, as is a "pass" sentence that also says `not`, `fail` or `without` (outside the clean-report phrases above). "The tests pass, and I will add more" slips through, and so does "The tests pass, and you can run them again".
- **False alarms.** "The bug has been fixed in v2" (a history note) or "`a.ts` exports foo" about a file the plan means to create are flagged. In `warn` mode that is one extra line; in `enforce` mode it fails a stage.
- **The model imitating the card.** The model can write a line that looks like `EVIDENCE` or `Unverified` in its own text. That text does not change any verdict, and the real block is placed above the model's text on the cards, but a reader skimming a PR body can be fooled by a line they did not notice came from the model.
- **Another plugin lying.** Plugins share one process. A plugin that is listed in `evidenceSources` can emit any records it likes. Only the worker builds records from a real stream.
- **Records from runs that do not stream.** If `claude` prints the older single-object output, there are no records, and every claim is flagged.
- **Events before the gate is on.** Old jobs have no evidence in their stage output, and show no block.

## Tests

`pnpm vitest run plugins/gate-evidence` (claim patterns, matching, the gate in both modes, forged text, and a full job through the real pipeline with a stand-in worker). The worker's stream parsing is tested in `plugins/worker-claude-code/test/worker.test.ts`.
