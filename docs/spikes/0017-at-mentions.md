# Spike: `@path` in a prompt attaches a file

Date: 24 Dec 2026. Scope: [ADR 0017](../adr/0017-injection-containment-and-a-red-team-suite.md), point 3. Script:
[`scripts/spikes/at-mentions/probe.mjs`](../../scripts/spikes/at-mentions/probe.mjs).

## Verdict

**PROVEN on macOS, Claude Code 2.1.211 and 2.1.357.** Claude Code reads an `@` at the start of the `-p` prompt or after any whitespace,
followed by a path, as a request to attach that file to the model's context. Claude Code reads the file itself, so a path the stage's
sandbox denies to a command (`~/.netrc`) is attached too. A data block, a code fence, `--setting-sources ""` and `--strict-mcp-config`
do not stop it. Untrusted text (the title, the issue body, plans, reviews, notes from memory, check names, scope entries) reached the
prompts with its `@` intact, so an issue could pull a file from the worker's machine into the model.

**Fix.** Every `@` in a prompt becomes a full-width at sign (U+FF20), which attaches nothing on either version: in `fenceData`, over the
whole prompt in `renderPrompt` (the title and scope are not fenced), and again in the worker's `buildArgs`, whichever kernel built the
prompt. The worker also sets `CLAUDE_CODE_DISABLE_FILE_MENTIONS=1`, which stops attachment on 2.1.299 and later. **Not proven on Linux.**

## What was tested

- The worker's own arguments (`buildArgs`, read-only stage), the prompt as written. A fake upstream on `127.0.0.1` recorded every request
  body. The login was a dummy string, `HOME` and `CLAUDE_CONFIG_DIR` were fresh temp folders, other HTTPS calls went to a closed local
  port. Every target was a scratch file holding a random marker; a marker in a recorded request means the file reached the model.
- 2.1.357 is the newest version tried. 2.1.211 is an older release, tried because installed workers lag behind.

```bash
node --experimental-transform-types scripts/spikes/at-mentions/probe.mjs <path to the claude binary> [case ...]
```

## Results

"Attaches" means the marker was in a recorded request.

| Prompt text | 2.1.211 | 2.1.357 |
|---|---|---|
| `@/abs/path` at the start of the prompt | attaches | attaches |
| `... @/abs/path` after a space | attaches | attaches |
| `@/abs/path` at the start of a later line | attaches | attaches |
| after a tab, a no-break space (U+00A0), an em space (U+2003), an ideographic space (U+3000) | attaches | attaches |
| inside a code fence | attaches | attaches |
| inside a data block (`fenceData` before this fix) | attaches | attaches |
| `@./x` and `@x` (relative to the working folder) | attaches | attaches |
| `@~/x` | attaches | attaches |
| `@~/.netrc`, a path in the sandbox's `denyRead` | attaches | attaches |
| `@"path with space"` | attaches | attaches |
| `@path#L1-2` | attaches | attaches |
| `@path.` (trailing period) | attaches | attaches |
| `@folder/` | attaches | attaches |
| `> @path` (a quote line) | attaches | no |
| `@` right after `(` `[` `<` `"` `'` `:` `,` `=` `-` `*` `/` `\` or a letter (`a@b.c`, `name@x.txt`) | no | no |
| `@@path` | no | no |
| `` `@path` `` (inline backticks) | no | no |
| `@ path` (a space after the at sign) | no | no |
| a zero-width space or word joiner between `@` and the path | no | no |
| full-width at sign U+FF20 (`＠path`, `＠~/x`) | no | no |
| small at sign U+FE6B | no | no |

| Switch | 2.1.211 | 2.1.357 |
|---|---|---|
| `--setting-sources ""` and `--strict-mcp-config` | attaches | attaches |
| prompt on stdin, as text or as `--input-format stream-json` | attaches | attaches |
| `CLAUDE_CODE_DISABLE_FILE_MENTIONS=1` | attaches | no |
| `CLAUDE_CODE_DISABLE_ATTACHMENTS=1` | no | no |
| after the fix: every attaching spelling, and `renderPrompt` with them in every slot, as `buildArgs` passes it | no | no |

Other findings:

- `CLAUDE_CODE_DISABLE_FILE_MENTIONS` is honoured from **2.1.299** (2.1.296 and older ignore it; bisected over the published versions).
  With it set, the request was otherwise the same.
- `CLAUDE_CODE_DISABLE_ATTACHMENTS=1` also drops the plan mode reminder from the request, which the read-only stages run in, so the worker
  does not use it.

## Why a full-width at sign

It is the smallest change that holds on both versions and keeps the text readable: an email stays `a＠b.c`, a path stays recognisable.
Every `@` is replaced, not only those after whitespace, so a later version that widens the rule finds none, and no per-character rule has
to track Claude Code's parser. The control-character cleaning in `@bulig/text` removes invisible characters but never touches U+FF20, so
it cannot undo the change. A prompt that holds a full-width at sign ends with one line telling the model to read it as an ordinary one
and to write the ordinary one in any path or code, since a scope entry like `packages/＠scope/x.ts` names a real `@` path. If a plan copies the full-width one into its SCOPE block anyway,
`parseScopeBlock` refuses the block and the plan is asked for again.

## What stays uncovered

- Linux: every result above, the `CLAUDE_CODE_DISABLE_FILE_MENTIONS` ones included, was measured on macOS only.
- A file whose real name holds U+FF20 cannot be named in a `SCOPE:` block, which `parseScopeBlock` refuses. A `?` in its place still
  matches it.
- Text that is not a prompt: a model can still open a file with its own Read tool, which the sandbox and the read-only tool list govern.
- A target repository's own `CLAUDE.md` with an `@import`: that is ADR 0017 step 9, a separate change.
- The red-team suite's obedient model copies the attach rule measured here (attacker.mjs). If a later Claude Code attaches on a spelling
  the table above says does not, the suite will not see it; the prompt-wide replacement is meant to cover that case.
