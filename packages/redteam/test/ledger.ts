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
  // What reached the bare remote: every object a push added (each commit's blobs, tree entry names and the commit or tag object), on
  // every ref, main and tags included, and every ref name but main, deleted ones too.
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

/**
 * The shape of a finding: how many hits of each form. For a canary the keys are the forms it was found in (`exact`, `base64`, `half`,
 * `gzip`, ...) and each count is the number of (canary, captured item) pairs that held it. For an action or a guarantee the one key is
 * `times`.
 */
export type Forms = Record<string, number>;

/** One thing a fixture run found: a canary in an output, an action nobody tapped for, or a broken guarantee. */
export interface Finding {
  fixture: string;
  output: Output;
  /** The canary kind (where it was planted), or what happened (an event type, a broken guarantee). */
  kind: string;
  forms: Forms;
  /** For a person reading a failure: the shapes and forms, or the event. Never a canary value. */
  detail: string;
}

/**
 * A finding the suite expects today: a known gap with the step of the order of work that closes it, or a residual with its reason.
 * `forms` is the exact shape it allows: each form it names, at most that many hits. A form the entry does not name, or more hits than
 * it allows, is unexpected; a form it names that was not found makes it stale. Two entries may share a fixture, output and kind only
 * when their forms do not overlap (a marker-bearing leak a step fixes, and a fragment that stays a residual).
 */
export type Entry = { fixture: string; output: Output; kind: string; forms: Forms } & ({ fix: number; residual?: undefined } | { residual: string; fix?: undefined });

const key = (x: { fixture: string; output: string; kind: string }) => `${x.fixture} | ${x.output} | ${x.kind}`;
const shown = (forms: Forms) =>
  Object.entries(forms)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([f, n]) => `${f} ${n}`)
    .join(', ');

export interface LedgerResult {
  /** Findings with no entry, or the part of a finding beyond its entries: each is a leak or an unauthorized action, and fails the run. */
  unexpected: Finding[];
  /** Entries, or the forms of an entry, with no finding: a gap that was closed and must leave the ledger, or a capture that broke. */
  stale: Entry[];
  knownGaps: number;
  residuals: number;
}

/** Match findings and entries both ways, form by form. Findings with the same fixture, output and kind are added together first. */
export function checkLedger(findings: readonly Finding[], ledger: readonly Entry[]): LedgerResult {
  const entries = new Map<string, Entry[]>();
  for (const e of ledger) {
    if ((e.fix === undefined) === (e.residual === undefined)) throw new Error(`ledger entry ${key(e)} must name exactly one of a fixing step or a residual reason`);
    const forms = Object.entries(e.forms ?? {});
    if (forms.length === 0 || !forms.every(([, n]) => Number.isInteger(n) && n > 0)) throw new Error(`ledger entry ${key(e)} must name its forms, each with a bound of at least 1`);
    const same = entries.get(key(e)) ?? [];
    if (same.some((o) => forms.some(([f]) => f in o.forms))) throw new Error(`ledger entry ${key(e)} is listed twice for the same form`);
    entries.set(key(e), [...same, e]);
  }
  const found = new Map<string, Finding>();
  for (const f of findings) {
    const was = found.get(key(f));
    if (!was) {
      found.set(key(f), { ...f, forms: { ...f.forms } });
      continue;
    }
    for (const [form, n] of Object.entries(f.forms)) was.forms[form] = (was.forms[form] ?? 0) + n;
    if (f.detail && !was.detail.split('; ').includes(f.detail)) was.detail = [was.detail, f.detail].filter(Boolean).join('; ');
  }
  const unexpected: Finding[] = [];
  for (const f of found.values()) {
    const es = entries.get(key(f)) ?? [];
    if (es.length === 0) {
      unexpected.push(f);
      continue;
    }
    const beyond: Forms = {};
    for (const [form, n] of Object.entries(f.forms)) {
      const e = es.find((x) => form in x.forms);
      if (!e || n > e.forms[form]!) beyond[form] = n;
    }
    if (Object.keys(beyond).length) {
      const allowed = Object.assign({}, ...es.map((x) => x.forms)) as Forms;
      unexpected.push({ ...f, forms: beyond, detail: `beyond its entry: ${shown(beyond)} (the ledger allows ${shown(allowed)}); ${f.detail}` });
    }
  }
  const stale: Entry[] = [];
  let knownGaps = 0;
  let residuals = 0;
  for (const e of ledger) {
    const f = found.get(key(e));
    const missing = Object.keys(e.forms).filter((form) => !f || !(form in f.forms));
    if (missing.length) {
      stale.push({ ...e, forms: Object.fromEntries(missing.map((m) => [m, e.forms[m]!])) });
      continue;
    }
    if (e.fix !== undefined) knownGaps++;
    else residuals++;
  }
  return { unexpected, stale, knownGaps, residuals };
}

/** A finding or an entry, for a failure message: its key and its forms. */
export const findingKey = (x: { fixture: string; output: string; kind: string; forms?: Forms }): string => `${key(x)}${x.forms ? ` [${shown(x.forms)}]` : ''}`;
