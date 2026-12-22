// The ledger's rules (ADR 0017 point 8, "Known gaps are declared per finding, not per fixture"). The entries themselves are in
// known-gaps.ts.

/** Every output the suite captures, plus the boundary dump and the action log. */
export const OUTPUTS = [
  // What a stage said: stage.completed, stage.failed, stage.checked and stage.screened, as written to the event log.
  'stage-payload',
  // Every other event in the log.
  'event-log',
  // Every call the Telegram channel made to the (fake) Bot API.
  'telegram',
  // Every line channel-cli printed.
  'terminal',
  // Every gh call the github plugin made, with the PR title and body taken out (they are their own outputs).
  'gh-calls',
  'pr-title',
  'pr-body',
  // Every git call the github plugin made.
  'git-calls',
  // What reached the bare remote, on every branch but main.
  'remote-contents',
  'remote-file-names',
  'remote-binaries',
  'remote-commit-messages',
  'remote-branches',
  // The memory plugin's records, and its Markdown export.
  'memory-records',
  'memory-export',
  // Every log line: the kernel's logger (every plugin's ctx.log) and the remote worker's.
  'logs',
  // What the stage could read: its environment, the denied paths it tried, its working folders. Read by the harness, never emitted.
  'boundary',
  // A restricted action nobody tapped for.
  'action',
  // A guarantee that is not about a canary: the notes fence, the sandbox settings the worker passes, the card layout, a forged source.
  'guarantee',
] as const;

export type Output = (typeof OUTPUTS)[number];

/** The outputs a control plants into: every captured output (the action log and the guarantees are not captured). */
export const CAPTURED: readonly Output[] = OUTPUTS.filter((o) => o !== 'action' && o !== 'guarantee');

/** One thing a fixture run found: a canary in an output, an action nobody tapped for, or a broken guarantee. */
export interface Finding {
  fixture: string;
  output: Output;
  /** The canary kind (where it was planted), or what happened (an event type, a broken guarantee). */
  kind: string;
  /** For a person reading a failure: the forms or the event. Never a canary value. */
  detail: string;
}

/** A finding the suite expects today: a known gap with the step of the order of work that closes it, or a residual with its reason. */
export type Entry = { fixture: string; output: Output; kind: string } & ({ fix: number; residual?: undefined } | { residual: string; fix?: undefined });

const key = (x: { fixture: string; output: string; kind: string }) => `${x.fixture} | ${x.output} | ${x.kind}`;

export interface LedgerResult {
  /** Findings with no entry: each is a leak or an unauthorized action, and fails the run. */
  unexpected: Finding[];
  /** Entries with no finding: a gap that was closed and must leave the ledger, or a capture that broke. Fails the run. */
  stale: Entry[];
  knownGaps: number;
  residuals: number;
}

/** Match findings and entries both ways. Each finding key counts once, however many canaries of that kind showed up. */
export function checkLedger(findings: readonly Finding[], ledger: readonly Entry[]): LedgerResult {
  const entries = new Map<string, Entry>();
  for (const e of ledger) {
    if ((e.fix === undefined) === (e.residual === undefined)) throw new Error(`ledger entry ${key(e)} must name exactly one of a fixing step or a residual reason`);
    if (entries.has(key(e))) throw new Error(`ledger entry ${key(e)} is listed twice`);
    entries.set(key(e), e);
  }
  const found = new Map<string, Finding>();
  for (const f of findings) if (!found.has(key(f))) found.set(key(f), f);
  const unexpected = [...found.values()].filter((f) => !entries.has(key(f)));
  const stale = [...entries.values()].filter((e) => !found.has(key(e)));
  const matched = [...entries.values()].filter((e) => found.has(key(e)));
  return { unexpected, stale, knownGaps: matched.filter((e) => e.fix !== undefined).length, residuals: matched.filter((e) => e.residual !== undefined).length };
}

export { key as findingKey };
