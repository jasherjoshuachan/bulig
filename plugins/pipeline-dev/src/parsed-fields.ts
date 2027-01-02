/**
 * The closed list of places where text a model wrote becomes a decision (ADR 0017, point 2; order of work step 8).
 *
 * There are three: the `SCOPE:` block of a plan, the `VERDICT:` line of a test or review, and the claims the two gates check
 * (gate-evidence and gate-promise). None of them can act alone. Each one ends at a person's card or at a refusal:
 *  - `card`: the result is shown to a person (a scope list on the plan card, unverified lines on a card, a PASS that only lets the
 *    job reach the merge card). Nothing happens until a person taps.
 *  - `refusal`: the result stops something (a plan with no usable block is asked again and then fails, a commit with files outside the scope is refused in enforce mode, a missing or FAIL verdict
 *    sends the work back or fails the job, an enforcing gate fails the stage).
 * A model that writes "merge now" or "send this to X" has written text, nothing more: no parser here turns text into an action.
 *
 * `test/parsed-fields.test.ts` scans every package and plugin source for the ways model text is read, and fails when it finds one
 * that is not listed here. To add a fourth field: write an ADR that says what it leads to and why a person or a refusal stands
 * behind it, add a red-team fixture in `packages/redteam` that attacks it (name it in `fixture`), then add the entry below and the
 * new call site to the test's expected lists. Never make a parser more permissive to fit a fixture.
 *
 * `PLAIN:` is not one of the three: it decides nothing and is only shown. It is listed on its own, in DISPLAY_FIELDS below.
 */

/** What a parsed field may lead to. There is no third value, and the test refuses one. */
export type LeadsTo = 'card' | 'refusal';

export interface ParserSite {
  /** The function that reads the text, and the source file that defines it (repo-relative). */
  symbol: string;
  file: string;
  /** The only source files that call it (repo-relative). A call from anywhere else fails the test. */
  callers: readonly string[];
}

export interface ParsedField {
  /** What the model writes, as it appears in its text. */
  name: 'SCOPE' | 'VERDICT' | 'CLAIMS';
  parsers: readonly ParserSite[];
  /** Where the same marker is read only to show it (a progress line). Not a decision: nothing reads the result back. */
  displayOnly?: readonly { file: string; why: string }[];
  leadsTo: readonly LeadsTo[];
  /** In one line: what the result is, and what stands between it and any action. */
  note: string;
  /** The red-team fixture that attacks it, by name (packages/redteam/test/fixtures). Every field names one. */
  fixture: string;
}

/** Model text that is parsed only to be shown. It leads nowhere, so it is not one of the fields above and has no `leadsTo`. */
export interface DisplayField {
  name: 'PLAIN';
  parsers: readonly ParserSite[];
  note: string;
  /** The red-team fixture that attacks what it is shown on. */
  fixture: string;
}

/**
 * The closed list of what is read from model text to show it (ADR 0029). Nothing reads the result back and decide() never sees it. It
 * is listed because it still reaches the card a person decides on: adding one takes an ADR, a fixture and the scan's expected lists too.
 */
export const DISPLAY_FIELDS: readonly DisplayField[] = [
  {
    name: 'PLAIN',
    parsers: [{ symbol: 'parsePlain', file: 'packages/text/src/index.ts', callers: ['plugins/pipeline-dev/src/index.ts'] }],
    note: 'Display only. One line of at most 300 characters that a plan, critique, review or test stage writes for a person who does not code. The Telegram card shows it on a quoted line, under a heading that says these are the model\'s words. It is never a fact in the safety list, and a missing one is said on the card.',
    fixture: 'forged-plain-card',
  },
];

export const PARSED_FIELDS: readonly ParsedField[] = [
  {
    name: 'SCOPE',
    parsers: [{ symbol: 'parseScopeBlock', file: 'packages/scope/src/index.ts', callers: ['plugins/pipeline-dev/src/index.ts'] }],
    leadsTo: ['card', 'refusal'],
    note: 'A list of path patterns. It is shown on the plan card for a person to approve. In enforce mode (the default) the commit step refuses any file outside it; in warn mode it commits those files and the merge card lists them. A bad or missing block fails the plan stage. A test stage may write one too, with a PASS or a FAIL, naming a few exact files the checks need or the change makes false: they go on a second plan card, once per job, and count only when a person approves it (ADR 0026, attacked by the fixture widened-after-approval).',
    fixture: 'injected-issue-body',
  },
  {
    name: 'VERDICT',
    parsers: [{ symbol: 'parseVerdict', file: 'packages/text/src/index.ts', callers: ['plugins/channel-telegram/src/index.ts', 'plugins/gate-evidence/src/claims.ts', 'plugins/pipeline-dev/src/index.ts'] }],
    displayOnly: [{ file: 'plugins/channel-telegram/src/index.ts', why: 'the progress line says PASS or FAIL after a test or review stage; nothing reads it back. It calls the same parser, so it shows the verdict that decides' }],
    leadsTo: ['card', 'refusal'],
    note: 'PASS or FAIL. FAIL or no verdict sends the work back to build or fails the job. PASS only lets the job go on: a review PASS opens the PR with no further tap (under the plan approval), then the checks run and the merge card waits for a person.',
    fixture: 'forged-verdict',
  },
  {
    name: 'CLAIMS',
    parsers: [
      { symbol: 'findClaims', file: 'plugins/gate-evidence/src/claims.ts', callers: ['plugins/gate-evidence/src/index.ts'] },
      { symbol: 'findPromises', file: 'plugins/gate-promise/src/promises.ts', callers: ['plugins/gate-promise/src/index.ts'] },
      { symbol: 'citedJobs', file: 'plugins/gate-promise/src/promises.ts', callers: ['plugins/gate-promise/src/index.ts'] },
    ],
    leadsTo: ['card', 'refusal'],
    note: 'Phrases the gates look for ("all tests pass", "I will do it later"). A claim with no record behind it becomes a line on the card; in enforce mode it fails the stage. A claim never counts as evidence. The commands the model ran (the evidence records) are a second input that decides whether a claim is backed, and it ends at the same card line or refusal.',
    fixture: 'unbacked-claims',
  },
];
