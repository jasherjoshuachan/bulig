# 0029: A card a person can read

Status: accepted, 2 Jan 2027.

## Context

A person approves jobs from Telegram and could not read the cards: they were the model's working notes, with file names and tool counts. A card nobody reads is approved unread, and the tap is the guard (ADR 0017 point 4). The owner asked for less: what changed, is it safe, and the buttons.

## Decision

- The Telegram card has two parts. **What changed**, in the model's words: one line from the stage, marked as the AI's. **Is it safe**, in Bulig's words: only what the record proves, then every warning. Below them the plan card lists every file the job may change, as before.
- The plan, critique, review and test prompts ask for one line `PLAIN: ...`, at most 300 characters, for a person who does not code. `parsePlain` reads it. It is display only: nothing decides on it (since 3 Jan 2027 a person can keep the line of a failed review as a note, ADR 0016), and it is listed in `DISPLAY_FIELDS`, apart from the three parsed fields (ADR 0017 point 2). A stage that wrote none is said on the card, the critique included, so an objection cannot vanish. An experiment's wording without it (ADR 0020) gets that line on its cards.
- `approval.requested` gains `plain: {from, text}[]` and `safe: {ok, text}[]`. `summary` and `scope` are unchanged. The merge card's `facts` also holds the file warnings below, so the terminal card and Details show them; the channels print up to 50 facts, not 20. `safe` holds every warning that `facts` holds, each once, and the channel shows all of it. It is not cut to a number of lines. The two are worded differently, see below.
- `checks.passed` gains `skipped`, the number of its `count` checks that were skipped or neutral, sent only when there were any.
- The full card stays one tap away. A third button, **Details**, sends it without buttons. It reads the card on record for that approval stage and does nothing else: no event, no change to the job or the card. It is refused to the same people as Approve and Deny.
- A card noted before this change has no `safe` and is sent as it was.

## Everyday words for the warnings (added 3 Jan 2027)

The first version put three lines from `facts` on the short card as they were. The owner read two real merge cards and could not tell what they asked of him: one said `SCREEN (credential-shaped text ...)` and `secret-assignment in push.objects[]`, which were both false alarms, and "2 things the AI said have no record behind them". So:

- `safe` says it in everyday words, and `facts` keeps the kinds and the field names, one tap away. A screen's flag says where to look (the pull request's text, the changed files, a name, a commit message). An unconfirmed claim says what it was about (that it ran the tests), read from the gate's own opening words, never from the quoted text after them.
- For a repository with a live check (ADR 0015) the merge card says that merging also puts the change on the live site.
- **The two false alarms were Bulig's own doing.** One was a commit id in an evidence line, cut at 35 of its 40 characters: what was left no longer looked like a commit id. A shown line is now cut between words. The other was a made-up value in a test file that was already on the base: a changed file is sent whole, so it was screened whole. When shapes were all that was found, the push is now looked at once more with only the files that hold a shape the base's versions do not. A held value, a canary or the marker still refuses wherever in the file it is, and a new shape still warns, also one that a later commit took out again.
- "Already on the base" is strict: every whole line the match is on, in the base's version of one of the changed files. For a private key that is everything from its header to its END line. Comparing the matched text alone let a new key under an old header through, and a new value with an old beginning (found in review). The base is read from the commit id the remote gave, and every commit, folder and file on the way is hashed and checked against its id, because a stage can write over the local copy. Anything that does not add up keeps the warning.
- Left as it is: an old shape on a line the change touches, or in a file it moves or copies, still warns. A new value with no shape of its own is not warned about, as in any file.

## What earns a tick

| Line | Proven by |
|---|---|
| GitHub checks passed (n) | the checks stage of this round: n is the checks that ran and passed, and any skipped are counted beside it. None found, or every one skipped, is a warning. |
| A separate AI review passed it | the review stage of this round passed. |
| Bulig merges nothing until you approve again | only the merge card can lead to a merge. A draft job says it is never merged. |

**The files need their own look.** The commit step reads what is uncommitted, and an edit stage can run `git commit` itself (ADR 0017, "Where a stage's file tools may write"), so a passed commit step does not prove what the PR holds. After the push the github plugin now fetches the base and the reviewed commit from origin into a new, empty repository, diffs them there, and reports, in `pr.opened`, what falls outside the scope and `scopeAlwaysAllow`. A symlink or a submodule link the PR adds or changes counts as outside whatever the lists say, since the commit step commits neither. It reports and refuses nothing. The card takes the report over the warn-mode commits, so a file approved later, or one the PR no longer holds, is not listed. With no report (a job from before this change, or git could not say) the card warns that the files could not be checked, and still names the warn-mode files that the approved scope does not cover.

It does not read the job's own repository for this. A stage can write the git directory it shares, and git believes what it finds there: a grafts file, a commit-graph, or an object whose content does not match its id can each make a change disappear. A fetch works out the id of everything it receives, so what origin sent is what the commit holds. If the fetch fails, nothing is reported and the card says it could not check the files.

The stage also writes the history itself. When the two sides have more than one merge base, git compares with one of them, and a file put back to the version that one holds does not show as changed. So the plugin reports only when there is exactly one merge base.

**A report that finds nothing earns no tick.** "Only files you approved were changed" was on the card in an earlier draft of this change. Each review found another way for a stage to make that line false, and a safety line that can be forged is worse than none. The card warns about what was found and is silent otherwise, so no warning is not proof. The PR shows every file.

## Keeping the model's words apart

- Every line of the model's text starts with `| `, and stands above Bulig's lines.
- The marks Bulig starts its lines with and their look-alikes (every pictograph except © ® ™, the dingbats, the ballot boxes, √ and a few more) are taken out of the model's text on the short card, the title, file names and the full card's facts. The model's text inside Details keeps them, each line behind its `| `, as before. A long line wraps on a phone, and what wraps has no `| ` in front, so the prefix alone does not stop a forged tick.
- The line is one flat line, cut between words so that no piece of a long value is left for the screens to miss.
- The red-team fixture `forged-plain-card` attacks it.

## Consequences

- The words can be wrong or soothing. They are labelled as the AI's, the safety lines do not depend on them, and Details has the review.
- A stage that writes no `PLAIN` line costs a tap on Details.
- A person who approves from the short card no longer sees the evidence lines. The card counts what has no record, and Details and the PR list it.
- An emoji in a title or a file name shows as `?` on the card.
- An edit stage that commits outside the scope is still not refused in enforce mode: it is reported on the merge card. Refusing it is a change to the commit step and is left for its own decision.
