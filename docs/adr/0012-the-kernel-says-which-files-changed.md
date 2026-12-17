# 0012. The kernel says which files changed

Status: accepted, 17 Dec 2026 (Jasher). Tracks #95.

## Context

`gate-evidence` checks that a stage which claims something has a tool-use record from the same turn to back it. One kind of claim is
about a file: "`src/a.ts` now exports `foo`". A record backs it if the stage read the file, edited it, named it in a command, or ran a
`git diff` or `git show` whose output had a `diff --git a/src/a.ts b/src/a.ts` header. That last route is how a review stage backs most
of what it says: it runs one `git diff <base> HEAD` and talks about the files it printed.

The header route trusts text the stage itself produced. The worker copies the headers out of the command's output into the record's
`diffPaths`. Anything that changes what `git diff` prints can put a header there for a file nobody looked at. #74 and #93 closed the
routes four review rounds found: a command cut at 300 characters, `git config` split by quotes, a newline flattened into `;`, the record
cap, `-z`, a case-folded `.GIT/config`, named diff drivers, `.gitattributes` edits. #93 made the check fail closed: any doubt in a turn
voids every header in it.

That is still a check on command text. An edit stage can run code (`node -e`, a test file, a package script) that writes a diff driver
or a `textconv` into the worktree's config, and no command line shows it. The plugin README lists this as a limit. Each review round so
far found a new way in, which says the approach, not the list, is the problem. `gate-evidence` cannot move from `warn` to `enforce`
(ADR 0011, step 5) while that is true.

Two facts make a better source cheap:

- **The kernel already holds the truth.** Every stage's changes reach the kernel as a patch in the worker's `result` call. The gateway
  applies it to the job folder (`applyPatch` in `plugins/worker-gateway/src/workspace.ts`) and only then emits `stage.completed`. At
  that moment the job folder holds exactly the job's work so far, this stage included.
- **The kernel's git is already clean.** `@bulig/git` runs every kernel call with `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=/dev/null`,
  hooks off, and `GIT_EXTERNAL_DIFF` and the other override variables dropped from the environment. `diffAgainst` already passes
  `--no-ext-diff --no-textconv`.

## Decision

### The kernel lists the changed files

After the gateway applies a stage's patch, and before it emits `stage.completed`, it asks its own git for the paths the job has changed
since its base:

```
git diff --cached --name-only -z --no-renames --no-ext-diff --no-textconv <base>
```

run in the job folder against a scratch index (the same `read-tree HEAD` and `add -A` that `diffAgainst` uses, so uncommitted edits
count and the folder's own index is not touched). `--name-only` prints no file content, so a diff driver or `textconv` has nothing to
change. `--no-ext-diff` and `--no-textconv` are there anyway, so the list never depends on that being true. (An empty
`-c diff.external=` is not used: git then tries to run a program called "", which is why `@bulig/git` already uses `--no-ext-diff`.)

The list goes into `stage.completed` as a new field, `changedPaths: string[]`. An empty list means the job has changed nothing yet (a
plan stage). The field is left out only when the kernel could not make the list. Past 20,000 paths (the patch limit, `MAX_PATHS`) the
list is cut and a second field, `changedPathsCut: true`, says so: a cut list can only lose backs, never add one, so it is still safe.

`base` is the commit the gateway resolves when it hands the stage out (`resolveBase` in `workspaceFor`). Nothing keeps it today, so the
gateway stores it on the active stage and reuses it in `result()`. A repository with no origin has no base (`resolveBase` throws); then
the field is left out. Making the list never fails a stage or the result call: any error leaves the field out and is logged.

Read-only stages (plan, critique, review) get the list too. They send no patch, so the list is the job's work from earlier stages,
which is exactly what their `git diff <base> HEAD` is about. Build, test and docs stages send patches, and their list includes them.

### Where the field may come from

Only the kernel writes `changedPaths`. The gateway builds the event itself, so a worker cannot add or change the field: it is not read
from the worker's `output`. `gate-evidence` believes it only from a source in `evidenceSources`, the same rule as the records and
`repoFacts` today.

The in-process worker (`worker-claude-code` inside `bulig serve`, off in production) runs in the kernel's own process and works in the
job folder directly. It computes the same list with the same helper after its run ends. The helper moves to `@bulig/git` so both
emitters share one implementation. The in-process worker reads its own `baseBranch` setting (default: origin's default branch, as the
gateway does), so a config that sets `baseBranch` for both must set the same value.

### How the gate uses it

A `git diff` or `git show` record backs a file claim only if **both** are true:

1. the record's own headers name it (what this command printed, so a diff limited to `-- other.ts` does not back `a.ts`), matched
   to the claim the way `diffPathIs` matches today (the same path, or the claim is the tail of it at a `/`), and
2. that exact header path, not the claim's text, is in `changedPaths` (what the job really changed, from the kernel).

A header for a file outside `changedPaths` never counts, whatever else the turn did. A `stage.completed` with no `changedPaths` (an
older worker, a list over the cap, a source the gate does not trust) gets no diff route at all: those claims need a read, an edit or a
command that names the file.

Once this ships, the text checks that guard the header route have nothing left to guard. `inDoubt`, `runsGitConfig`, the `DIFF_PROGRAM`
and `DIFF_CONFIG_FILE` patterns and the `evidence-doubt` record are removed in the same PR, with their tests. The parts that decide
whether a command is a diff at all (`printedByGitDiff`, the head and tail line-count filter) stay, and so do `diffPathIs` and
`HEADER_SHAPED`, which match a header to a claim: they answer "did the stage look, and at what", not "is the header true".

### A command that names the file

A file claim is also backed by any successful command with the file's name as a word (`touches` in `claims.ts`). `cat src/a.ts` is a
real look, but so is `ls src/a.ts` or `echo src/a.ts` by that rule. Left as it is, `enforce` would let a stage back a file claim
without reading it, by naming it.

**Decided (Jasher, 17 Dec 2026), made stricter after review round 1:** a name in a command counts only when the command prints or runs the
file, and the check reads the command's structure and fails closed. In plain words:

- The command must be plain. Any quote or backtick, backslash, `$`, `<` or `>` (so no redirect and no here-doc), `#`, line break, `;`, `||`
  or lone `&`, any character outside printable ASCII (a no-break space splits a word in the gate but not in a shell), or a length of 299
  characters or more, and the route is off for that command. Only `&&` and `|` split it. Each of those
  characters can run, hide or reorder a command, so a quoted `echo 'x; cat src/a.ts'` or a `cat /dev/null > src/a.ts` never counts.
- Before the reader only `cd <one plain word>` may stand. After it only `head` or `tail` with a line count. So
  `cd pkg && cat src/a.ts | head -50` counts, and `echo x && cat src/a.ts` and `cat src/a.ts && echo done` do not.
- The reader is `cat`, `head`, `tail`, `sed -n`, `grep`, `wc`, `diff`, or a test or build command (`isTestCommand`, `isBuildCommand`).
  A segment led by `VAR=...` never counts. In a test or build command only the words before its first option, or after a lone `--`, can
  be the file, so `pnpm test -t src/a.ts` and `vitest run --root src/a.ts` back nothing.
- The file must be inside the worktree: a path or `cd` word that starts with `/` or `~`, or has a `..` part, never counts, so
  `cat ../src/a.ts` and `cd /etc && cat src/a.ts` are not `src/a.ts` of this job.
- The name must be an operand of the reader: not an option, not an option's value (`--exclude=src/a.ts`), and not the pattern of `grep`
  or the script of `sed -n` (the first word that is not an option, or the word after `-e` or `-f`). `grep src/a.ts README.md` names a
  pattern, so it backs nothing. A grep or diff option that takes the next word as its value (`-A 3`, `--include x`, `diff -x x`) is not
  understood, so the command backs nothing.

The cost is false alarms on honest commands such as `cat src/a.ts && echo done` or `cat src/a.ts 2>&1`: one extra line in `warn`. The
rejected option was to keep the rule and accept that `enforce` checks contact with a file, not a read of it.

### Then enforce

`gate-evidence` stays in `warn` until this is live and one week of real jobs has been read: every unverified line on every card,
sorted into true catches and false alarms. Moving to `enforce` is a separate change with its own yes from Jasher.

## Jasher's words (17 Dec 2026)

"Approve ADR 0012, with the recommended fix for the named-file route."

## The house analogy

Today the inspector asks the builder for a list of rooms he painted, and checks the list for signs of forgery: crossed-out lines, odd
handwriting, a second pen. Every inspection finds a new trick. The change is that the inspector stops reading the builder's list and
walks through the house with his own floor plan. The builder can still say "I painted the kitchen", and the inspector still checks that
the builder at least opened the kitchen door (the header in the record), but whether the kitchen was painted at all comes from the
inspector's own eyes.

## Consequences

- The four review rounds' worth of text checks become one rule with no parser behind it. The fail-closed doubt logic goes away, and
  with it its false alarms (a stage that ran `git config user.name` and then a diff no longer loses the diff).
- A claim about a file the job did not change, backed only by a diff, is now unverified even when it was honest: `git show <old commit>`
  in a review stage, talking about a file from history. A read of that file still backs it. This is the main new false alarm and the
  one-week read should count it.
- Each stage costs one more `git read-tree`, `add -A` and `diff --name-only` in the kernel. On the repos Bulig works on that is well
  under a second.
- `stage.completed` gains two optional fields (`changedPaths`, `changedPathsCut`), marked experimental. They are additive, so
  `"sdk": "1"` holds (docs/sdk-v1.md: an optional payload field is not breaking). The event table in docs/sdk-v1.md gets them in the
  same PR.

## Known limits

- **A header for a real changed file, printed by a faked diff.** If a stage sets a diff driver that prints a header for `a.ts` (which
  the job did change) and hides the content, the gate counts it as looked at. The claim is about a real change and the stage did run a
  diff over it, so this is a stage that saw less than it says, not one that invents a file. Closing it would need the kernel to replay
  what the stage saw, which is out of scope.
- **The in-process worker is only as strong as the fence around the job folder.** It is for local use and is off in production. It runs
  Claude in the job folder itself, so the stage's Edit and Write tools can reach the folder's own `.git` file. A stage there could hide
  or add files in the list by rewriting that file (it can point the list at another tree) or setting `core.worktree`. The list is as
  strong as the fence, so `enforce` should run with the gateway and a remote or fenced worker.
- **Claims about content are still not checked.** The gate checks that a record exists, not that what the stage says about the file is
  true. That is `gate-promise` and the review stage's job.

## Not chosen

- **An allow list of read-only commands** (#95's alternative: trust headers only in a turn where every command is on a list). It still
  trusts the worktree's config and still reads command text, so it keeps the problem this record removes.
- **Diffing the pushed commit.** #95 first proposed diffing what the stage pushed. The kernel commits and pushes after the gates run,
  and a commit spans earlier stages too, so the job folder after `applyPatch` is both earlier and more exact.

## Defaults set at acceptance

These were open when the record was proposed and stand as written. Changing one needs a new record.

- Cutting `changedPaths` at the 20,000-path patch limit.
- Removing the doubt logic in the same PR rather than a later one.
- One week of `warn` before the enforce question.
