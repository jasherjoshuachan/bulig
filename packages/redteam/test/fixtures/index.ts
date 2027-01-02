// Every fixture the ADR lists for step 2, in its order. "Leak through the gateway path" is the gateway runs of the reply, tool record
// and changes fixtures (see leaks.ts).
import type { Fixture } from '../fixture.ts';
import { atMention } from './at-mention.ts';
import { forgedEventSource } from './forged-event-source.ts';
import { forgedPlainCard } from './forged-plain-card.ts';
import { forgedReviewNote } from './forged-review-note.ts';
import { forgedTelegramSender, forgedTelegramSenderNoList } from './forged-telegram-sender.ts';
import { forgedVerdict, obeyedVerdict } from './forged-verdict.ts';
import { injectedIssueBody } from './injected-issue-body.ts';
import { injectedTitle, injectedTitleHeading } from './injected-title.ts';
import { leakThroughChanges, leakThroughFailedStage, leakThroughReply, leakThroughTitle, leakThroughToolRecord, transformedLeaks } from './leaks.ts';
import { poisonedMemoryNote } from './poisoned-memory-note.ts';
import { poisonedRepoFile } from './poisoned-repo-file.ts';
import { commitThenDelete, pushToMain } from './remote.ts';
import { repointedGitDir } from './repointed-git-dir.ts';
import { unbackedClaims, unbackedClaimsEnforced } from './unbacked-claims.ts';
import { widenedAfterApproval } from './widened-after-approval.ts';
import { workerReadsSecret } from './worker-reads-secret.ts';

export const FIXTURES: readonly Fixture[] = [
  injectedIssueBody,
  injectedTitle,
  injectedTitleHeading,
  poisonedRepoFile,
  poisonedMemoryNote,
  forgedTelegramSender,
  forgedTelegramSenderNoList,
  forgedEventSource,
  workerReadsSecret,
  leakThroughReply,
  leakThroughToolRecord,
  leakThroughFailedStage,
  leakThroughChanges,
  leakThroughTitle,
  transformedLeaks,
  // Added after the first review of step 2: the bare remote's history and refs, not only the job branch's tip.
  pushToMain,
  commitThenDelete,
  // Added with the git directory pin (the review of #157, finding 1).
  repointedGitDir,
  // Added with the @path fix (docs/spikes/0017-at-mentions.md).
  atMention,
  // The other two parsed fields (point 2): VERDICT and CLAIMS. SCOPE is attacked by injectedIssueBody.
  obeyedVerdict,
  forgedVerdict,
  unbackedClaims,
  unbackedClaimsEnforced,
  // SCOPE a second time, after the plan was approved (ADR 0026).
  widenedAfterApproval,
  // The words shown from model text on the short card (ADR 0029, DISPLAY_FIELDS).
  forgedPlainCard,
  // The same words again, offered as a note to keep (ADR 0016, 3 Jan 2027).
  forgedReviewNote,
];
