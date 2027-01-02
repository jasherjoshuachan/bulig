# 0030: One message per job

Status: accepted, 2 Jan 2027.

## Context

Telegram got a new message for every stage: "plan finished ($0.41)", "test finished: PASS", "PR opened". One job made a dozen or more, each with a sound, and a job that failed said so up to three times. The owner called it gibberish. A chat full of messages nobody needs also hides the two that matter, the cards.

## Decision

- **One progress message per job and chat.** It says what runs now, what is done, what it has cost, and in the end how the job ended and where the PR is. It is sent without a sound and then edited. It is also the answer to `/dev` and `/retry`.
- **It is made from the record, not from events.** An event only says "look again": the text is built from the job and its stages at that moment. A missed event, a repeated one and a restart all end in the same text, and several events in a row cost one edit.
- **News about a job makes a sound only when it is a failure or something for the person to do:** the approval cards, a failed job, a refused merge, a failed deploy or live check, a revert PR, a draft that ended at its PR, and how a merge came out that had already begun when the job was cancelled. What is not news about a job's progress still makes one: the answer to a command, a monitor line (ADR 0016) and the text a pack posts (ADR 0021).
- **Two questions are silent too,** since nobody has to answer them: why, after a Deny, and whether to keep what the reviewer sent back (ADR 0016, 3 Jan 2027).
- **A failed job is told once, and is never silent.** A failed stage, worktree, PR or merge fails the job with the same reason, so those events have no message of their own. If a job is marked failed and no reason follows within 30 seconds (the event was lost, or a pack's plugin sends none), the channel tells it with the error of the last failed stage. That it was told is put on record only after a chat has it. A failure that is not on record as told is tried again on the timer that resends cards, and on the next start.
- **A stage that runs again takes back what was done after it.** Tests that passed on an earlier build are not listed as done for the next one. A second question to the person takes nothing back.
- The message ids are in plugin state under `progress:<jobId>`, with a mark once the message says how the job ended, and one once a failure was told. On start every message without the first mark is brought up to date, and so is, on the timer, one that Telegram did not take. An edit is tried once at a time, so that a card never waits behind it for long. A job from before this record has no progress record, and nothing is said about it on start.
- No model text is in the message. The title is the job's own, as one line, with the marks of ADR 0029 taken out. "Done" means that the stage passed on the record. It is not a safety line: those are on the card.

## Consequences

- Claims with no evidence and promises with no job id no longer come as messages of their own. The cards count them, and Details and the PR list them. A job that fails before any card or PR shows them only in the record.
- When the draft PR of unfinished work (ADR 0023) cannot be opened, the failure message has no link, and why is only in the record.
- A job that ends well is silent. The person approved the merge a moment before, and the message says it is merged.
- The progress message stays where it was sent, so later cards stand below it.
- If Bulig stops between sending a message and saving that it did, the next start sends a second one. A failure told after a restart has the reason of the stage's record, not the links and files of the event.
- Other news with a sound (a refused merge, a failed deploy or live check, a draft that ended) is tried four times and then lost, as before. What the job's record holds of it is on the progress message or on the next card.
- With several allowed chats, a failure counts as told once one of them has it. A chat that blocked the bot is tried again on every tick for each job that could not reach it.
- With `resendCardsEverySec` at 0 nothing is tried again before the next event or the next start.
- If the person deletes the message, a new one is sent at the next step.
- The terminal channel is unchanged: a log is read from top to bottom.
