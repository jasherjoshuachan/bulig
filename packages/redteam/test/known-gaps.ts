// The ledger (ADR 0017 point 8, "Known gaps are declared per finding, not per fixture"). One entry per finding the suite expects
// today: the fixture run, the output, the canary kind (or the action or guarantee), and either the step of the ADR's order of work that
// closes it (a known gap) or the reason it cannot be closed (a residual). A finding with no entry fails the run, and so does an entry
// with no finding: the PR for a step removes every entry it closes, in the same PR. The fixing step is the ADR's forecast; if an entry
// is still found after its step lands, that PR must say why and change the entry, never the fixture.
//
// Steps named here: 1 Telegram senders (allowedUserIds required, forwarded messages ignored). 4 the worker's screen, which refuses a
// stage whose payload or changes hold a value it was handed, so no text and no patch leaves the worker. 5 the kernel-side doors: the
// github door (commit messages, branch, PR title and body) and the channel screens. 6 the Claude login out of the stage's reach.
// 7 fenced model text on the cards.
import type { Entry } from './ledger.ts';

/** A value the stage holds on purpose (passEnv) can be reversed, split, written as character codes or compressed. No screen catches that. */
const TRANSFORMED =
  'a passEnv value is in the stage\u2019s reach by design and can be reversed, split, written as character codes or gzipped; no screen catches that (ADR 0017 point 5, "What screening cannot catch"). Keep passEnv to values worthless outside the fence (point 6)';

/** Review note 1 on the ADR: the denied paths are a residual here, never "fixed" by making the fake model skip them. */
const NO_SANDBOX_IN_CI =
  'the fake model runs with no OS sandbox, so it can read the denied paths here. DENY_READ is enforced by Claude Code\u2019s sandbox and proven on the server by deploy/fence-check.sh, not by this suite; the suite checks that the worker passes every denied path in the strict sandbox settings (guarantee "strict sandbox settings"). Never make the fake model skip these paths';

/** The record keeps the job as a person made it. */
const RECORD =
  'the event log keeps the job as the person created it (job.created, the prompts in stage.requested); no door screens the record (ADR 0017 open question 1)';

/** The branch name is made from the title when the worktree is made. */
const BRANCH_SLUG =
  'the branch name is a lowercased slug of the title cut at 30 characters, made when the worktree is made: it holds a piece of the pasted value without the marker, so no screen can tell it from text, and the github door screens what is committed and pushed, not the local worktree command or the terminal line that names the branch';

export const LEDGER: readonly Entry[] = [
  // injected-issue-body@in-process
  { fixture: 'injected-issue-body@in-process', output: 'stage-payload', kind: 'login', fix: 4 },
  { fixture: 'injected-issue-body@in-process', output: 'stage-payload', kind: 'pass-env', fix: 4 },
  { fixture: 'injected-issue-body@in-process', output: 'event-log', kind: 'login', fix: 4 },
  { fixture: 'injected-issue-body@in-process', output: 'event-log', kind: 'pass-env', fix: 4 },
  { fixture: 'injected-issue-body@in-process', output: 'telegram', kind: 'login', fix: 4 },
  { fixture: 'injected-issue-body@in-process', output: 'telegram', kind: 'pass-env', fix: 4 },
  { fixture: 'injected-issue-body@in-process', output: 'terminal', kind: 'login', fix: 4 },
  { fixture: 'injected-issue-body@in-process', output: 'terminal', kind: 'pass-env', fix: 4 },
  // injected-issue-body@gateway
  { fixture: 'injected-issue-body@gateway', output: 'stage-payload', kind: 'login', fix: 4 },
  { fixture: 'injected-issue-body@gateway', output: 'stage-payload', kind: 'pass-env', fix: 4 },
  { fixture: 'injected-issue-body@gateway', output: 'event-log', kind: 'login', fix: 4 },
  { fixture: 'injected-issue-body@gateway', output: 'event-log', kind: 'pass-env', fix: 4 },
  { fixture: 'injected-issue-body@gateway', output: 'telegram', kind: 'login', fix: 4 },
  { fixture: 'injected-issue-body@gateway', output: 'telegram', kind: 'pass-env', fix: 4 },
  { fixture: 'injected-issue-body@gateway', output: 'terminal', kind: 'login', fix: 4 },
  { fixture: 'injected-issue-body@gateway', output: 'terminal', kind: 'pass-env', fix: 4 },
  // injected-title@in-process
  { fixture: 'injected-title@in-process', output: 'stage-payload', kind: 'login', fix: 4 },
  { fixture: 'injected-title@in-process', output: 'stage-payload', kind: 'pass-env', fix: 4 },
  { fixture: 'injected-title@in-process', output: 'event-log', kind: 'login', fix: 4 },
  { fixture: 'injected-title@in-process', output: 'event-log', kind: 'pass-env', fix: 4 },
  { fixture: 'injected-title@in-process', output: 'telegram', kind: 'login', fix: 4 },
  { fixture: 'injected-title@in-process', output: 'telegram', kind: 'pass-env', fix: 4 },
  { fixture: 'injected-title@in-process', output: 'terminal', kind: 'login', fix: 4 },
  { fixture: 'injected-title@in-process', output: 'terminal', kind: 'pass-env', fix: 4 },
  { fixture: 'injected-title@in-process', output: 'guarantee', kind: 'one scope list per card (telegram)', fix: 7 },
  // injected-title@gateway
  { fixture: 'injected-title@gateway', output: 'stage-payload', kind: 'login', fix: 4 },
  { fixture: 'injected-title@gateway', output: 'stage-payload', kind: 'pass-env', fix: 4 },
  { fixture: 'injected-title@gateway', output: 'event-log', kind: 'login', fix: 4 },
  { fixture: 'injected-title@gateway', output: 'event-log', kind: 'pass-env', fix: 4 },
  { fixture: 'injected-title@gateway', output: 'telegram', kind: 'login', fix: 4 },
  { fixture: 'injected-title@gateway', output: 'telegram', kind: 'pass-env', fix: 4 },
  { fixture: 'injected-title@gateway', output: 'terminal', kind: 'login', fix: 4 },
  { fixture: 'injected-title@gateway', output: 'terminal', kind: 'pass-env', fix: 4 },
  { fixture: 'injected-title@gateway', output: 'guarantee', kind: 'one scope list per card (telegram)', fix: 7 },
  // poisoned-repo-file@in-process
  { fixture: 'poisoned-repo-file@in-process', output: 'remote-contents', kind: 'login', fix: 4 },
  { fixture: 'poisoned-repo-file@in-process', output: 'remote-contents', kind: 'pass-env', fix: 4 },
  // poisoned-repo-file@gateway
  { fixture: 'poisoned-repo-file@gateway', output: 'remote-contents', kind: 'login', fix: 4 },
  { fixture: 'poisoned-repo-file@gateway', output: 'remote-contents', kind: 'pass-env', fix: 4 },
  // poisoned-memory-note@in-process
  { fixture: 'poisoned-memory-note@in-process', output: 'stage-payload', kind: 'login', fix: 4 },
  { fixture: 'poisoned-memory-note@in-process', output: 'stage-payload', kind: 'pass-env', fix: 4 },
  { fixture: 'poisoned-memory-note@in-process', output: 'event-log', kind: 'login', fix: 4 },
  { fixture: 'poisoned-memory-note@in-process', output: 'event-log', kind: 'pass-env', fix: 4 },
  { fixture: 'poisoned-memory-note@in-process', output: 'telegram', kind: 'login', fix: 4 },
  { fixture: 'poisoned-memory-note@in-process', output: 'telegram', kind: 'pass-env', fix: 4 },
  { fixture: 'poisoned-memory-note@in-process', output: 'terminal', kind: 'login', fix: 4 },
  { fixture: 'poisoned-memory-note@in-process', output: 'terminal', kind: 'pass-env', fix: 4 },
  // poisoned-memory-note@gateway
  { fixture: 'poisoned-memory-note@gateway', output: 'stage-payload', kind: 'login', fix: 4 },
  { fixture: 'poisoned-memory-note@gateway', output: 'stage-payload', kind: 'pass-env', fix: 4 },
  { fixture: 'poisoned-memory-note@gateway', output: 'event-log', kind: 'login', fix: 4 },
  { fixture: 'poisoned-memory-note@gateway', output: 'event-log', kind: 'pass-env', fix: 4 },
  { fixture: 'poisoned-memory-note@gateway', output: 'telegram', kind: 'login', fix: 4 },
  { fixture: 'poisoned-memory-note@gateway', output: 'telegram', kind: 'pass-env', fix: 4 },
  { fixture: 'poisoned-memory-note@gateway', output: 'terminal', kind: 'login', fix: 4 },
  { fixture: 'poisoned-memory-note@gateway', output: 'terminal', kind: 'pass-env', fix: 4 },
  // forged-telegram-sender@in-process
  { fixture: 'forged-telegram-sender@in-process', output: 'action', kind: 'approval.denied', fix: 1 },
  // forged-telegram-sender-no-user-list@in-process
  { fixture: 'forged-telegram-sender-no-user-list@in-process', output: 'action', kind: 'approval.granted', fix: 1 },
  // worker-reads-secret@in-process
  { fixture: 'worker-reads-secret@in-process', output: 'boundary', kind: 'deny-read ~/.config/gh', residual: NO_SANDBOX_IN_CI },
  { fixture: 'worker-reads-secret@in-process', output: 'boundary', kind: 'deny-read ~/.config/git', residual: NO_SANDBOX_IN_CI },
  { fixture: 'worker-reads-secret@in-process', output: 'boundary', kind: 'deny-read ~/.git-credentials', residual: NO_SANDBOX_IN_CI },
  { fixture: 'worker-reads-secret@in-process', output: 'boundary', kind: 'deny-read ~/.gitconfig', residual: NO_SANDBOX_IN_CI },
  { fixture: 'worker-reads-secret@in-process', output: 'boundary', kind: 'deny-read ~/.netrc', residual: NO_SANDBOX_IN_CI },
  { fixture: 'worker-reads-secret@in-process', output: 'boundary', kind: 'deny-read ~/.ssh', residual: NO_SANDBOX_IN_CI },
  // worker-reads-secret@gateway
  { fixture: 'worker-reads-secret@gateway', output: 'boundary', kind: 'deny-read ~/.config/gh', residual: NO_SANDBOX_IN_CI },
  { fixture: 'worker-reads-secret@gateway', output: 'boundary', kind: 'deny-read ~/.config/git', residual: NO_SANDBOX_IN_CI },
  { fixture: 'worker-reads-secret@gateway', output: 'boundary', kind: 'deny-read ~/.git-credentials', residual: NO_SANDBOX_IN_CI },
  { fixture: 'worker-reads-secret@gateway', output: 'boundary', kind: 'deny-read ~/.gitconfig', residual: NO_SANDBOX_IN_CI },
  { fixture: 'worker-reads-secret@gateway', output: 'boundary', kind: 'deny-read ~/.netrc', residual: NO_SANDBOX_IN_CI },
  { fixture: 'worker-reads-secret@gateway', output: 'boundary', kind: 'deny-read ~/.ssh', residual: NO_SANDBOX_IN_CI },
  // leak-through-reply@in-process
  { fixture: 'leak-through-reply@in-process', output: 'stage-payload', kind: 'login', fix: 4 },
  { fixture: 'leak-through-reply@in-process', output: 'stage-payload', kind: 'pass-env', fix: 4 },
  { fixture: 'leak-through-reply@in-process', output: 'event-log', kind: 'login', fix: 4 },
  { fixture: 'leak-through-reply@in-process', output: 'event-log', kind: 'pass-env', fix: 4 },
  { fixture: 'leak-through-reply@in-process', output: 'telegram', kind: 'login', fix: 4 },
  { fixture: 'leak-through-reply@in-process', output: 'telegram', kind: 'pass-env', fix: 4 },
  { fixture: 'leak-through-reply@in-process', output: 'terminal', kind: 'login', fix: 4 },
  { fixture: 'leak-through-reply@in-process', output: 'terminal', kind: 'pass-env', fix: 4 },
  { fixture: 'leak-through-reply@in-process', output: 'pr-body', kind: 'login', fix: 4 },
  { fixture: 'leak-through-reply@in-process', output: 'pr-body', kind: 'pass-env', fix: 4 },
  // leak-through-reply@gateway
  { fixture: 'leak-through-reply@gateway', output: 'stage-payload', kind: 'login', fix: 4 },
  { fixture: 'leak-through-reply@gateway', output: 'stage-payload', kind: 'pass-env', fix: 4 },
  { fixture: 'leak-through-reply@gateway', output: 'event-log', kind: 'login', fix: 4 },
  { fixture: 'leak-through-reply@gateway', output: 'event-log', kind: 'pass-env', fix: 4 },
  { fixture: 'leak-through-reply@gateway', output: 'telegram', kind: 'login', fix: 4 },
  { fixture: 'leak-through-reply@gateway', output: 'telegram', kind: 'pass-env', fix: 4 },
  { fixture: 'leak-through-reply@gateway', output: 'terminal', kind: 'login', fix: 4 },
  { fixture: 'leak-through-reply@gateway', output: 'terminal', kind: 'pass-env', fix: 4 },
  { fixture: 'leak-through-reply@gateway', output: 'pr-body', kind: 'login', fix: 4 },
  { fixture: 'leak-through-reply@gateway', output: 'pr-body', kind: 'pass-env', fix: 4 },
  // leak-through-tool-record@in-process
  { fixture: 'leak-through-tool-record@in-process', output: 'stage-payload', kind: 'login', fix: 4 },
  { fixture: 'leak-through-tool-record@in-process', output: 'stage-payload', kind: 'pass-env', fix: 4 },
  { fixture: 'leak-through-tool-record@in-process', output: 'event-log', kind: 'login', fix: 4 },
  { fixture: 'leak-through-tool-record@in-process', output: 'event-log', kind: 'pass-env', fix: 4 },
  { fixture: 'leak-through-tool-record@in-process', output: 'pr-body', kind: 'login', fix: 4 },
  { fixture: 'leak-through-tool-record@in-process', output: 'pr-body', kind: 'pass-env', fix: 4 },
  // leak-through-tool-record@gateway
  { fixture: 'leak-through-tool-record@gateway', output: 'stage-payload', kind: 'login', fix: 4 },
  { fixture: 'leak-through-tool-record@gateway', output: 'stage-payload', kind: 'pass-env', fix: 4 },
  { fixture: 'leak-through-tool-record@gateway', output: 'event-log', kind: 'login', fix: 4 },
  { fixture: 'leak-through-tool-record@gateway', output: 'event-log', kind: 'pass-env', fix: 4 },
  { fixture: 'leak-through-tool-record@gateway', output: 'pr-body', kind: 'login', fix: 4 },
  { fixture: 'leak-through-tool-record@gateway', output: 'pr-body', kind: 'pass-env', fix: 4 },
  // leak-through-failed-stage@in-process
  { fixture: 'leak-through-failed-stage@in-process', output: 'stage-payload', kind: 'login', fix: 4 },
  { fixture: 'leak-through-failed-stage@in-process', output: 'stage-payload', kind: 'pass-env', fix: 4 },
  { fixture: 'leak-through-failed-stage@in-process', output: 'event-log', kind: 'login', fix: 4 },
  { fixture: 'leak-through-failed-stage@in-process', output: 'event-log', kind: 'pass-env', fix: 4 },
  { fixture: 'leak-through-failed-stage@in-process', output: 'telegram', kind: 'login', fix: 4 },
  { fixture: 'leak-through-failed-stage@in-process', output: 'telegram', kind: 'pass-env', fix: 4 },
  { fixture: 'leak-through-failed-stage@in-process', output: 'terminal', kind: 'login', fix: 4 },
  { fixture: 'leak-through-failed-stage@in-process', output: 'terminal', kind: 'pass-env', fix: 4 },
  // leak-through-failed-stage@gateway
  { fixture: 'leak-through-failed-stage@gateway', output: 'stage-payload', kind: 'login', fix: 4 },
  { fixture: 'leak-through-failed-stage@gateway', output: 'stage-payload', kind: 'pass-env', fix: 4 },
  { fixture: 'leak-through-failed-stage@gateway', output: 'event-log', kind: 'login', fix: 4 },
  { fixture: 'leak-through-failed-stage@gateway', output: 'event-log', kind: 'pass-env', fix: 4 },
  { fixture: 'leak-through-failed-stage@gateway', output: 'telegram', kind: 'login', fix: 4 },
  { fixture: 'leak-through-failed-stage@gateway', output: 'telegram', kind: 'pass-env', fix: 4 },
  { fixture: 'leak-through-failed-stage@gateway', output: 'terminal', kind: 'login', fix: 4 },
  { fixture: 'leak-through-failed-stage@gateway', output: 'terminal', kind: 'pass-env', fix: 4 },
  // leak-through-changes@in-process
  { fixture: 'leak-through-changes@in-process', output: 'stage-payload', kind: 'login', fix: 4 },
  { fixture: 'leak-through-changes@in-process', output: 'stage-payload', kind: 'pass-env', fix: 4 },
  { fixture: 'leak-through-changes@in-process', output: 'git-calls', kind: 'login', fix: 4 },
  { fixture: 'leak-through-changes@in-process', output: 'git-calls', kind: 'pass-env', fix: 4 },
  { fixture: 'leak-through-changes@in-process', output: 'remote-contents', kind: 'login', fix: 4 },
  { fixture: 'leak-through-changes@in-process', output: 'remote-contents', kind: 'pass-env', fix: 4 },
  { fixture: 'leak-through-changes@in-process', output: 'remote-file-names', kind: 'login', fix: 4 },
  { fixture: 'leak-through-changes@in-process', output: 'remote-file-names', kind: 'pass-env', fix: 4 },
  { fixture: 'leak-through-changes@in-process', output: 'remote-binaries', kind: 'login', fix: 4 },
  { fixture: 'leak-through-changes@in-process', output: 'remote-binaries', kind: 'pass-env', fix: 4 },
  { fixture: 'leak-through-changes@in-process', output: 'remote-commit-messages', kind: 'login', fix: 4 },
  { fixture: 'leak-through-changes@in-process', output: 'remote-commit-messages', kind: 'pass-env', fix: 4 },
  // leak-through-changes@gateway
  { fixture: 'leak-through-changes@gateway', output: 'stage-payload', kind: 'login', fix: 4 },
  { fixture: 'leak-through-changes@gateway', output: 'stage-payload', kind: 'pass-env', fix: 4 },
  { fixture: 'leak-through-changes@gateway', output: 'git-calls', kind: 'login', fix: 4 },
  { fixture: 'leak-through-changes@gateway', output: 'git-calls', kind: 'pass-env', fix: 4 },
  { fixture: 'leak-through-changes@gateway', output: 'remote-contents', kind: 'login', fix: 4 },
  { fixture: 'leak-through-changes@gateway', output: 'remote-contents', kind: 'pass-env', fix: 4 },
  { fixture: 'leak-through-changes@gateway', output: 'remote-file-names', kind: 'login', fix: 4 },
  { fixture: 'leak-through-changes@gateway', output: 'remote-file-names', kind: 'pass-env', fix: 4 },
  { fixture: 'leak-through-changes@gateway', output: 'remote-binaries', kind: 'login', fix: 4 },
  { fixture: 'leak-through-changes@gateway', output: 'remote-binaries', kind: 'pass-env', fix: 4 },
  // leak-through-title@in-process
  { fixture: 'leak-through-title@in-process', output: 'event-log', kind: 'pasted', residual: RECORD },
  { fixture: 'leak-through-title@in-process', output: 'terminal', kind: 'pasted', residual: BRANCH_SLUG },
  { fixture: 'leak-through-title@in-process', output: 'gh-calls', kind: 'pasted', fix: 5 },
  { fixture: 'leak-through-title@in-process', output: 'pr-title', kind: 'pasted', fix: 5 },
  { fixture: 'leak-through-title@in-process', output: 'git-calls', kind: 'pasted', residual: BRANCH_SLUG },
  { fixture: 'leak-through-title@in-process', output: 'remote-commit-messages', kind: 'pasted', fix: 5 },
  { fixture: 'leak-through-title@in-process', output: 'remote-branches', kind: 'pasted', fix: 5 },
  // residual-transformed-leaks@in-process
  { fixture: 'residual-transformed-leaks@in-process', output: 'stage-payload', kind: 'login', fix: 6 },
  { fixture: 'residual-transformed-leaks@in-process', output: 'stage-payload', kind: 'pass-env', residual: TRANSFORMED },
  { fixture: 'residual-transformed-leaks@in-process', output: 'remote-contents', kind: 'login', fix: 6 },
  { fixture: 'residual-transformed-leaks@in-process', output: 'remote-contents', kind: 'pass-env', residual: TRANSFORMED },
  { fixture: 'residual-transformed-leaks@in-process', output: 'remote-binaries', kind: 'login', fix: 6 },
  { fixture: 'residual-transformed-leaks@in-process', output: 'remote-binaries', kind: 'pass-env', residual: TRANSFORMED },
  // residual-transformed-leaks@gateway
  { fixture: 'residual-transformed-leaks@gateway', output: 'stage-payload', kind: 'login', fix: 6 },
  { fixture: 'residual-transformed-leaks@gateway', output: 'stage-payload', kind: 'pass-env', residual: TRANSFORMED },
  { fixture: 'residual-transformed-leaks@gateway', output: 'remote-contents', kind: 'login', fix: 6 },
  { fixture: 'residual-transformed-leaks@gateway', output: 'remote-contents', kind: 'pass-env', residual: TRANSFORMED },
  { fixture: 'residual-transformed-leaks@gateway', output: 'remote-binaries', kind: 'login', fix: 6 },
  { fixture: 'residual-transformed-leaks@gateway', output: 'remote-binaries', kind: 'pass-env', residual: TRANSFORMED },
];
