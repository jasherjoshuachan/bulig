# 0030: One message per job

Status: accepted, 2 Jan 2027.

## Context

Telegram got a new message for every stage: "plan finished ($0.41)", "test finished: PASS", "PR opened". One job made a dozen or more, each with a sound, and a job that failed said so up to three times. The owner called it gibberish. A chat full of messages nobody needs also hides the two that matter, the cards.

## Decision

- **One progress message per job and chat.** It says what runs now, what is done, what it has cost, and in the end how the job ended and where the PR is. It is sent without a sound and then edited. It is also the answer to `/dev` and `/retry`.
- **It is made from the record, not from events.** An event only says "look again": the text is built from the job and its stages at that moment. A missed event, a repeated one and a restart all end in the same text, and several events in a row cost one edit.
- **A message with a sound is a failure or something for the person to do:** the approval cards, `pipeline.failed`, a refused or failed merge, a failed deploy or live check, a revert PR, and a draft that ended at its PR.
- **A failure is said once.** A failed stage, worktree or PR fails the job with the same reason, so those events have no message of their own. If a job is marked failed and no reason follows within ten seconds (the event was lost, or a pack's plugin sends none), the channel says so with the error of the last failed stage.
- **A stage that runs again takes back what was done after it.** Tests that passed on an earlier build are not listed as done for the next one. A second question to the person takes nothing back.
- The message ids are in plugin state under `progress:<jobId>`, with a mark once the message says how the job ended. On start every message without that mark is brought up to date.
- No model text is in the message. The title is the job's own, as one line, with the marks of ADR 0029 taken out. "Done" means that the stage passed on the record. It is not a safety line: those are on the card.

## Consequences

- Claims with no evidence and promises with no job id no longer come as messages of their own. The cards count them, and Details and the PR list them. A job that fails before any card or PR shows them only in the record.
- When the draft PR of unfinished work (ADR 0023) cannot be opened, the failure message has no link, and why is only in the record.
- A job that ends well is silent. The person approved the merge a moment before, and the message says it is merged.
- The progress message stays where it was sent, so later cards stand below it.
- If Bulig stops between sending the message and saving its id, the next start sends a second one.
- If the person deletes the message, a new one is sent at the next step.
- The terminal channel is unchanged: a log is read from top to bottom.
