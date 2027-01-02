/**
 * The approval card as text (ADR 0017 point 4). The card is an attack surface, because the tap is the guard: a plan that could print its
 * own "Files this job may change" list above the real one would be approved on the strength of a list nobody checked.
 *
 * So the card has two kinds of text, kept apart:
 *  - the model's text (the plan, the critique, the review, the evidence lines), inside one marked block. Every line of it starts with
 *    "| " after it is cleaned, so none can start a line of its own, draw a heading, or forge the end of the block (the end line is the one
 *    line that does not start with "| ", and no line of the model's text can lack the prefix);
 *  - the parts Bulig vouches for (the PR, the scope list, the screen line, the checks line), built from the payload's structured fields
 *    and placed after the block, where no model text can come after them or push them out: the block is cut to fit, they are not.
 */
import { findSecrets } from '@bulig/secret-scan';
import { clipText, flatLine, quoteLines, wrapLines } from '@bulig/text';

export const MODEL_OPEN = 'Text written by the model. Bulig has not checked it. Every line of it starts with "| ":';
export const MODEL_CLOSE = 'End of the model text.';
export const VOUCHED_HEAD = "Bulig's own facts for this approval, built from the job record (they are not part of the text above):";

/** Split text into pieces of at most `max` characters, breaking between lines (and inside a line only if one line is longer than `max`). */
export const chunkLines = (lines: string[], max: number): string[] => {
  const out: string[] = [];
  let cur = '';
  for (const raw of lines) {
    let rest = raw;
    do {
      // Cut with clipText so a piece never ends in half an emoji. If the limit is smaller than one emoji, take the emoji whole.
      const line = clipText(rest, max) || rest.slice(0, 2);
      rest = rest.slice(line.length);
      if (cur && cur.length + 1 + line.length > max) {
        out.push(cur);
        cur = '';
      }
      cur = cur ? `${cur}\n${line}` : line;
    } while (rest);
  }
  if (cur) out.push(cur);
  return out;
};

export interface CardInput {
  /** The job id, first 8 characters. */
  jobShort: string;
  kind: string;
  /** The model's text. Untrusted. */
  summary: unknown;
  /** The approved-scope list of a plan card: Bulig's field, shown in full. */
  scope?: unknown;
  /** Bulig's own lines (the screen line, the checks line). Each is cleaned to one line. */
  facts?: unknown;
  url?: unknown;
  headSha?: unknown;
}

const MAX_FACTS = 50;
/** The most model lines read for one card. The text is cut to the room it has anyway. */
const MAX_MODEL_CHARS = 40_000;

/** The lines Bulig vouches for, in order: what the card is about, the scope list, then Bulig's own findings. Empty when there are none. */
export function vouchedLines(c: CardInput): string[] {
  const out: string[] = [];
  const url = typeof c.url === 'string' ? flatLine(c.url, 200) : '';
  const sha = typeof c.headSha === 'string' && c.headSha ? flatLine(c.headSha, 40).slice(0, 7) : '';
  if (c.kind === 'merge' && url) out.push(`PR ${url}`);
  if (c.kind === 'revert') {
    if (url) out.push(`Merged PR ${url}${sha ? ` (merge commit ${sha})` : ''}`);
    out.push(REVERT_NOTE);
  }
  // The approver sees every entry of the scope, in full, before the buttons.
  const scope = c.kind === 'plan' && Array.isArray(c.scope) ? c.scope.filter((x): x is string => typeof x === 'string' && x !== '').map((x) => `- ${flatLine(x, 2000)}`) : [];
  if (scope.length) out.push('Files this job may change:', ...scope);
  if (Array.isArray(c.facts)) for (const f of c.facts.slice(0, MAX_FACTS)) if (plainLine(f, 300)) out.push(plainLine(f, 300));
  return out;
}

/** The marked block of model text, cut to fit `budget` characters. The cut says how many lines it left out. */
export function modelBlock(summary: unknown, budget: number): string {
  const q = quoteLines(clipText(typeof summary === 'string' ? summary : '', MAX_MODEL_CHARS), '| ', Number.MAX_SAFE_INTEGER, 1000);
  const lines = q.lines.length ? q.lines : ['| (no text)'];
  const out: string[] = [MODEL_OPEN];
  let used = MODEL_OPEN.length + MODEL_CLOSE.length + 2;
  let i = 0;
  for (; i < lines.length; i++) {
    // 40 characters kept back for the "cut" line.
    if (used + lines[i]!.length + 1 > budget - 40) break;
    out.push(lines[i]!);
    used += lines[i]!.length + 1;
  }
  if (i < lines.length) out.push(`| [cut: ${lines.length - i} more lines]`);
  out.push(MODEL_CLOSE);
  return out.join('\n');
}

/** The most messages one post is split into. A longer text is cut, and the last message says so. */
export const MAX_POST_MESSAGES = 3;
/** Characters of a post's message kept for the lines around the block: the header, the block's own two lines, and Bulig's two notes. */
const POST_FRAME = 700;

/**
 * A plugin's own text (`channel.post.requested`, ADR 0021) as one to MAX_POST_MESSAGES messages. All of it is model text, so each message
 * has a marked block of its own, made as the card's is. A long line is broken and not cut, since a person copies a draft from here. What
 * Bulig says itself (that the text was cut, that it holds something shaped like a credential) comes after the last block. On a card the
 * credential line comes from the worker's screen, through the pipeline; no pipeline stands behind a post, so the look is made here.
 */
export function buildPost(p: { jobShort: string; source: string; text: string }, maxText: number): string[] {
  const read = clipText(p.text, MAX_MODEL_CHARS);
  const lines = quoteLines(wrapLines(read, 1000), '| ', Number.MAX_SAFE_INTEGER, 1000).lines;
  const all = chunkLines(lines, maxText - SLACK - POST_FRAME);
  const blocks = all.slice(0, MAX_POST_MESSAGES);
  const kinds = findSecrets(read);
  const notes = [
    ...(all.length > blocks.length || read.length < p.text.length ? [`Bulig cut the text here: the rest did not fit in ${MAX_POST_MESSAGES} messages.`] : []),
    ...(kinds.length ? [`SCREEN: the text holds something shaped like a credential (${flatLine(kinds.join(', '), 300)}). Look before you use it.`] : []),
  ];
  return blocks.map((block, i) => {
    const last = i === blocks.length - 1;
    const part = blocks.length > 1 ? ` (${i + 1}/${blocks.length})` : '';
    return [`[${p.jobShort}] message from ${flatLine(p.source, 64)}${part}`, '', MODEL_OPEN, block, MODEL_CLOSE, ...(last && notes.length ? ['', ...notes] : [])].join('\n');
  });
}

/** What the card says in place of a stage's plain words when it wrote none. */
export const MISSING_PLAIN = '(no plain summary: tap Details before you decide)';
/** The line on a revert card that says what Approve does. The full card and the short one say the same. */
const REVERT_NOTE = 'Approve opens a revert PR. It does not merge it: you merge it on GitHub once its checks pass. Deny keeps the change.';

/** What the short card is built from (ADR 0029). `plain` and `safe` are the payload's fields, read without trusting their shape. */
export interface ShortCardInput {
  /** The job id, first 8 characters. */
  jobShort: string;
  kind: string;
  /** The repo's short name, and the job's title: a person's or a drafted job's text. Empty when the job could not be read. */
  alias: string;
  title: string;
  /** The model's words, one entry per stage that should have written some. Untrusted. */
  plain?: unknown;
  /** Bulig's own lines: what the record proves, and every warning. */
  safe: unknown;
  scope?: unknown;
  url?: unknown;
  headSha?: unknown;
}

/** The marks Bulig puts at the start of its lines, and their look-alikes. Text that is not Bulig's does not get to show one. */
const MARKS = /(?![©®™])[\p{Extended_Pictographic}\u2700-\u27bf\u2610-\u2612\u221a\u237b\uaa9c\u{1f5f4}-\u{1f5f9}\u{1fbb1}][\ufe0f\u{1f3fb}-\u{1f3ff}]*/gu;
/** Text Bulig did not write, as one line with no mark of Bulig's in it. */
export const plainLine = (s: unknown, n: number): string => (typeof s === 'string' ? flatLine(s.replace(MARKS, '?'), n) : '');
const record = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});

/** The model's section: a heading, then one quoted line for the stage and one for the second check, if there was one. */
function wordsOf(c: ShortCardInput): string[] {
  if (c.kind === 'revert') return [];
  const entries = (Array.isArray(c.plain) ? c.plain : []).map(record);
  const own = entries.find((e) => e.from !== 'critique');
  const second = entries.find((e) => e.from === 'critique');
  const words = (e: Record<string, unknown> | undefined) => plainLine(e?.text, 300) || MISSING_PLAIN;
  const heading = c.kind === 'merge' ? 'WHAT CHANGED' : own?.from === 'test' ? 'WHY IT NEEDS MORE FILES' : 'WHAT IT WILL DO';
  return ['', `${heading} (the AI's words)`, `| ${words(own)}`, ...(second ? [`| Second check: ${words(second)}`] : [])];
}

/** Every line of the short card, in order: what is asked, the model's words, then what Bulig vouches for. */
function shortLines(c: ShortCardInput): string[] {
  const more = Array.isArray(c.plain) && c.plain.some((e) => record(e).from === 'test');
  const asked = c.kind === 'merge' ? 'OK to merge?' : c.kind === 'revert' ? 'OK to undo the change?' : more ? 'OK to change more files?' : 'OK to start?';
  const alias = plainLine(c.alias, 64);
  const title = plainLine(c.title, 200);
  const safe = (Array.isArray(c.safe) ? c.safe : []).map(record).flatMap((s) => {
    // Nothing but a plain `true` earns the tick. No limit on how many: a warning is never left out.
    const text = plainLine(s.text, 300);
    return text ? [`${s.ok === true ? '✅' : '⚠️'} ${text}`] : [];
  });
  const url = typeof c.url === 'string' ? flatLine(c.url, 200) : '';
  const sha = typeof c.headSha === 'string' ? flatLine(c.headSha, 40).slice(0, 7) : '';
  const scope = c.kind === 'plan' && Array.isArray(c.scope) ? c.scope.filter((x): x is string => typeof x === 'string' && x !== '').map((x) => `- ${plainLine(x, 2000)}`) : [];
  return [
    alias ? `${asked} ${alias}` : asked,
    ...(title ? [`"${title}"`] : []),
    ...wordsOf(c),
    '',
    c.kind === 'revert' ? "WHAT HAPPENED (from Bulig's record)" : 'IS IT SAFE? (checked by Bulig)',
    ...safe,
    ...(c.kind === 'revert' ? [REVERT_NOTE] : []),
    ...(scope.length ? ['', 'Files this job may change:', ...scope, ''] : []),
    ...(c.kind === 'merge' && url ? [`PR ${url}`] : []),
    ...(c.kind === 'revert' && url ? [`Merged PR ${url}${sha ? ` (merge commit ${sha})` : ''}`] : []),
    `Job ${c.jobShort}`,
  ];
}

/**
 * The short card as one or more messages. The buttons belong under the last one, as for the full card (see buildCard). Lines are only
 * split between messages: each is far shorter than a message, so a quoted line keeps its "| ".
 */
export function buildShortCard(c: ShortCardInput, maxText: number): string[] {
  return chunkLines(shortLines(c), maxText - SLACK);
}

/** Characters kept back from a message for what the last screen can add (a blanked value is marked, not removed). */
const SLACK = 200;

/**
 * The card as one or more messages. One when the vouched parts leave room for the model text; otherwise the model block goes first,
 * alone, and the vouched parts follow in as many messages as they need. The buttons belong under the LAST message, so a person
 * can never tap on a card whose vouched parts were not sent: the caller withholds them if any earlier piece fails.
 */
export function buildCard(c: CardInput, maxText: number): string[] {
  const header = `[${c.jobShort}] approval needed: ${c.kind}`;
  const vouched = vouchedLines(c);
  const tailLines = vouched.length ? [VOUCHED_HEAD, ...vouched] : [];
  const tail = tailLines.join('\n');
  const room = maxText - SLACK - header.length - tail.length - 4;
  if (room >= 500) return [`${header}\n\n${modelBlock(c.summary, room)}${tail ? `\n\n${tail}` : ''}`];
  const first = `${header}\n\n${modelBlock(c.summary, maxText - SLACK - header.length - 2)}`;
  return [first, ...chunkLines(tailLines, maxText - SLACK)];
}
