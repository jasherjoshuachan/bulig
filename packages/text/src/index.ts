/**
 * Small text helpers shared by the kernel and the plugins. One rule runs through them: text that leaves a function must be
 * well formed. A JavaScript string is a list of UTF-16 code units, and `slice` can cut an emoji (two units) in half. The half
 * that is left is a "lone surrogate": legal in a string, but it has no UTF-8 form and no valid JSON text form in some engines.
 */

import { randomBytes } from 'node:crypto';

const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;

/** The first `n` UTF-16 units of `s`, or one fewer when the cut would split a surrogate pair. Never returns half a character. */
export function clipText(s: string, n: number): string {
  if (n <= 0) return '';
  if (s.length <= n) return s;
  const end = isHigh(s.charCodeAt(n - 1)) && isLow(s.charCodeAt(n)) ? n - 1 : n;
  return s.slice(0, end);
}

/** `s` with every lone surrogate replaced by U+FFFD. */
export function wellFormed(s: string): string {
  let out = '';
  let last = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (isHigh(c) && i + 1 < s.length && isLow(s.charCodeAt(i + 1))) {
      i++;
    } else if (isHigh(c) || isLow(c)) {
      out += s.slice(last, i) + '�';
      last = i + 1;
    }
  }
  return last === 0 ? s : out + s.slice(last);
}

/**
 * JSON text for a value that is going into a store, or undefined when the value has no JSON form. Two things in a string
 * would make an engine refuse the text, and neither can carry meaning, so both become U+FFFD here and the same text
 * reaches every engine: a lone surrogate, and the NUL character. `JSON.stringify` writes both as `\uXXXX` escapes, and
 * writes a well-formed pair as the character itself, so any `\ud800`-`\udfff` escape in its output is a lone surrogate.
 * An escape preceded by an odd number of backslashes is text (a backslash, then "ud83e"), and stays.
 */
export function storableJson(value: unknown): string | undefined {
  const json = JSON.stringify(value);
  if (json === undefined) return undefined;
  return json.replace(/(?<!\\)((?:\\\\)*)\\u(?:d[89a-f][0-9a-f]{2}|0000)/g, '$1\\ufffd');
}

/**
 * Control characters and the invisible ones that can hide or reorder text: C0 and C1, the Arabic letter mark, zero width, direction marks
 * and isolates, the BOM; and the blank fillers that draw nothing but take up width (soft hyphen, the Hangul fillers, the Braille blank),
 * which could pad a quoted line so a phone wraps a fake heading to the start of a row.
 */
const CONTROL = /[\u0000-\u001f\u007f-\u009f؜​-‏‪-‮⁠⁦-⁩﻿\u00ad\u115f\u1160\u2800\u3164\uffa0]+/g;
/** The same set without tab and line feed, which a multi-line text keeps. */
const CONTROL_KEEP_LINES = /[\u0000-\u0008\u000b-\u001f\u007f-\u0084\u0086-\u009f؜​-‏‪-‮⁠⁦-⁩﻿\u00ad\u115f\u1160\u2800\u3164\uffa0]+/g;

/**
 * One line of at most `n` characters, no control or invisible characters. Cut first, so a 1 MB string costs no more than its
 * first `n` characters. The result can never span lines, so it can never start a line with a fence or a heading.
 */
export const flatLine = (s: string, n: number): string => clipText(s, n).replace(CONTROL, ' ').replace(/\s+/g, ' ').trim();

/** Is there anything to see in `text`? False when it is only spaces, line breaks and the invisible characters `flatLine` takes out. */
export const isBlank = (text: string): boolean => text.replace(CONTROL, '').trim() === '';

/** The longest a job title may be, in characters (ADR 0017 point 3). */
export const MAX_TITLE_CHARS = 200;

/** How much of a title jobTitle reads at most, so a 1 MB title costs no more than this. */
const TITLE_READ_CHARS = 4096;
/** The title kept when the cut leaves no whole word: the title was one run of characters with no space in its first 200. */
export const TITLE_CUT = '(title cut: no space in its first 200 characters)';
/** A character flatLine turns into a space: whitespace, or a control or invisible one. */
const breaksWord = (c: string | undefined): boolean => c !== undefined && (/\s/.test(c) || new RegExp(CONTROL.source).test(c));

/**
 * A job title as the kernel stores it: one flattened line of at most MAX_TITLE_CHARS characters. Flattening a flat title changes nothing.
 * When the title is longer, the cut never splits a word: the word the cut lands in is dropped whole. A secret pasted into a title
 * (or an issue's title, through the github door) has no spaces, so it is kept whole, where the screens can blank it, or left out
 * whole; a prefix of it, which no screen can tell from text, is never stored (ADR 0017 point 3).
 */
export function jobTitle(s: string): string {
  const raw = clipText(s, TITLE_READ_CHARS);
  const flat = flatLine(raw, raw.length);
  const rawCut = raw.length < s.length;
  if (flat.length <= MAX_TITLE_CHARS && !rawCut) return flat;
  // Is the cut on a word boundary? Past 200 flat characters: the next flat character is a space. Inside them (the raw read stopped and
  // flattening shrank the rest): the last character read, or the first one not read, breaks a word.
  const head = flat.length > MAX_TITLE_CHARS ? clipText(flat, MAX_TITLE_CHARS) : flat;
  const onBoundary = flat.length > MAX_TITLE_CHARS ? flat[head.length] === ' ' : breaksWord(raw[raw.length - 1]) || breaksWord(s[raw.length]);
  const kept = onBoundary ? head.trimEnd() : head.replace(/\S*$/, '').trimEnd();
  return kept || TITLE_CUT;
}

/** The full-width at sign (U+FF20) that stands in for `@` in a prompt. It reads the same and Claude Code does not treat it as a mention. */
export const AT_STAND_IN = '\uff20';

/**
 * `text` with every `@` made a full-width one (AT_STAND_IN). Claude Code reads an `@` at the start of a prompt or after any whitespace,
 * followed by a path, as a request to attach that file to the model's context: `@~/.netrc`, `@./x`, `@"a b"` and `@/abs` all work,
 * inside a code fence and inside a data block too, whatever --setting-sources says (docs/spikes/0017-at-mentions.md). The file is read by
 * the Claude Code process itself, outside the sandbox that denies the path to a command. Every `@` is replaced, not only those after
 * whitespace, so a later version that widens the rule finds none. Nothing in this file turns U+FF20 back into `@`.
 */
export const noFileMentions = (text: string): string => text.replaceAll('@', AT_STAND_IN);

/** What a data block can hold. The label is written into the block's start and end lines. */
export const FENCE_KINDS = ['task details', 'plan from an earlier stage', 'review', 'notes from past jobs', 'file from the repo'] as const;
export type FenceKind = (typeof FENCE_KINDS)[number];

/**
 * `text` with control and invisible characters turned into spaces, as `flatLine` does, but with its line breaks kept (CRLF, a lone CR,
 * NEL, LS and PS all become one line feed) and a tab kept. Lone surrogates become U+FFFD.
 */
function cleanLines(text: string): string {
  return wellFormed(text).replace(/\r\n|[\r\u0085\u2028\u2029]/g, '\n').replace(CONTROL_KEEP_LINES, ' ');
}

/** A fresh random id for one block: 24 hex characters, 96 bits. */
const newFenceId = (): string => randomBytes(12).toString('hex');

/**
 * Text Bulig did not write (an issue, a plan or review a model wrote, a note from memory, a repo file), marked as data for a model
 * prompt (ADR 0017 point 3). The block starts and ends with a line that carries the kind and a random id made fresh on every call,
 * so nothing inside can close the block early: a forged end line would need the id, and the id does not exist until the block is
 * built. The id is also checked against the text, and a new one is drawn in the odd case it appears there.
 *
 * Control and invisible characters are removed first, as `flatLine` does. Line breaks stay, since a plan is many lines. Then every `@`
 * becomes a full-width one (`noFileMentions`): a data block does not stop Claude Code from attaching a file an `@path` names.
 * Empty text gives a block with no body line. The text is not cut: the caller cuts before fencing.
 */
export function fenceData(kind: FenceKind, text: string): string {
  if (!(FENCE_KINDS as readonly string[]).includes(kind)) throw new Error(`fenceData: unknown kind "${String(kind)}"`);
  const body = noFileMentions(cleanLines(String(text ?? '')));
  let id = newFenceId();
  while (body.includes(id)) id = newFenceId();
  return `<<< DATA START: ${kind} [${id}] >>>\n${body === '' ? '' : `${body}\n`}<<< DATA END: ${kind} [${id}] >>>`;
}

/**
 * Model text as lines for a card: each line cleaned, collapsed to one line of at most `maxChars`, and started with `prefix`, so
 * no line of it can look like a heading or a field of its own. At most `maxLines` lines are kept; `cut` says how many were left out.
 * Blank lines are kept as the bare prefix so a plan keeps its shape.
 */
export function quoteLines(text: string, prefix: string, maxLines: number, maxChars: number): { lines: string[]; cut: number } {
  const all = cleanLines(String(text ?? '')).split('\n');
  while (all.length && all[all.length - 1]!.trim() === '') all.pop();
  const kept = all.slice(0, Math.max(0, maxLines)).map((l) => `${prefix}${flatLine(l, maxChars)}`.trimEnd());
  return { lines: kept, cut: all.length - kept.length };
}

/**
 * `text` with every line longer than `n` characters broken into several, at a space when there is one in the second half of the line.
 * `quoteLines` cuts a long line; this is for text a person has to read whole, such as a draft whose paragraphs are one line each.
 */
export function wrapLines(text: string, n: number): string {
  const out: string[] = [];
  for (const whole of cleanLines(String(text ?? '')).split('\n')) {
    let line = whole;
    while (line.length > n) {
      const head = clipText(line, n) || line.slice(0, 2);
      const space = head.lastIndexOf(' ');
      const at = space > n / 2 ? space : head.length;
      out.push(line.slice(0, at));
      line = line.slice(at).trimStart();
    }
    if (line || !whole) out.push(line);
  }
  return out.join('\n');
}

/** The longest a PLAIN line is on a card, in characters. */
export const MAX_PLAIN_CHARS = 300;
/** A line of its own that starts with the label. Markdown marks around it are allowed, a quote mark is not. */
const PLAIN_LINE = /^[ \t*_#-]*PLAIN:[ \t*_]*(.*)$/;

/**
 * The one line a stage writes for a person who does not code (ADR 0029): the last `PLAIN: ...` line of its text, flat, or undefined when
 * there is none. It is shown on the approval card and decides nothing. The last one, so a line the stage quoted from what it read does
 * not stand in for its own. A long one is cut between words, as a title is (see jobTitle): a value with no spaces is kept whole, where
 * the screens can blank it, or left out whole.
 */
export function parsePlain(text: string): string | undefined {
  const said = text.split(/[\n\r\u0085\u2028\u2029]/).map((l) => PLAIN_LINE.exec(l)?.[1]).findLast((x) => x !== undefined);
  if (said === undefined) return undefined;
  const flat = flatLine(said, said.length);
  if (flat.length <= MAX_PLAIN_CHARS) return flat || undefined;
  // One character is kept back for the mark that says it was cut.
  const head = clipText(flat, MAX_PLAIN_CHARS - 1);
  const kept = (flat[head.length] === ' ' ? head : head.replace(/\S*$/, '')).trimEnd();
  return kept ? `${kept}…` : undefined;
}

/** The word VERDICT on its own, in any case, and one used as a label (a colon after it, Markdown marks between allowed). */
const VERDICT_WORD = /(?<![\p{L}\p{N}])verdict(?![\p{L}\p{N}])/iu;
const VERDICT_LABEL = /(?<![\p{L}\p{N}])verdict[ \t*_`]*[:\uff1a]/iu;
/** A line that is only the word (`## Verdict`, `**Final verdict**`), with its answer on a line below. */
const VERDICT_ALONE = /^[\s>*_`#|-]*(?:\d+[.)]\s*)?(?:(?:my|the|final|overall)\s+)*verdict[\s*_`#|-]*$/iu;
const SAYS_FAIL = /(?<![\p{L}\p{N}])fail(?:s|ed|ing|ures?)?(?![\p{L}\p{N}])/iu;
/**
 * The phrases with "fail" in them that are read as saying nothing failed: "0 failed", "0/23 failed", "no tests fail", "no errors or failures", "nothing fails"; "fail 0", "failures: none";
 * "no longer fails", "did not fail", "the previously failing test". The 0 is a whole number (not the end of `10`, `1.0` or `1,0`), only
 * spaces may stand between the words ("no, FAIL" says fail), and a bare "no fail" is not one of them.
 */
const NONE_FAILED =
  /(?<![\p{L}\p{N}])(?:(?<!\p{N}.)0|no(?!\s+fail(?![\p{L}\p{N}]))|none|nothing|zero)(?:\s*\/\s*\d+)?\s+(?:of\s+(?:the\s+|them\s+)?(?:\d+\s+)?)?(?:(?:new|known|unexpected|tests?|specs?|checks?|files?|suites?|(?:errors?|regressions?)\s+or(?=\s+fail(?:ed|ures?))|is|are|has|have)\s+){0,3}fail(?:s|ed|ing|ures?)?(?![\p{L}\p{N}])/giu;
const FAILED_NONE = /(?<![\p{L}\p{N}])fail(?:(?:ed|ures?)?(?:\s*[:=])?\s*0|(?:ed|ures?)\s*[:=]\s*none)(?=\s*(?:[,;)\]|]|$|\.(?:[\s)\]]|$)))/giu;
const NOT_FAILING = /(?<![\p{L}\p{N}])(?:(?:no\s+longer|(?:do|does|did|is|are)(?:\s+not|n['\u2019]t))\s+fail(?:s|ing)?|without\s+(?:any\s+)?fail(?:ures?|ing)|previously\s+failing)(?![\p{L}\p{N}])/giu;
/** Does this line say that something failed? Any "fail" outside the phrases above is read that way ("the failing test now passes" too). */
const saysFail = (line: string): boolean => SAYS_FAIL.test(line) && SAYS_FAIL.test(line.replace(NONE_FAILED, ' ').replace(FAILED_NONE, ' ').replace(NOT_FAILING, ' '));

/**
 * The verdict a stage's text ends with: PASS, FAIL, or undefined when there is none (the pipeline counts that as a FAIL).
 *
 * The last line that gives a verdict decides, and it must be written as asked: `VERDICT: PASS` or `VERDICT: FAIL`, with Markdown marks
 * around it allowed. Any line with VERDICT as a label, with the word verdict and a word that says something failed, or with nothing but the
 * word (`## Verdict`), counts as that last line even when it is written some other way (`**VERDICT:** FAIL`, `VERDICT: FAILED`,
 * `Final verdict: ...`). Then there is no verdict: looking further up instead would find a PASS the stage only quoted while it said no.
 * So a heading gives none whatever stands under it, PASS included (the evidence gate, which wants a test run behind `VERDICT: PASS`, would
 * not see that one); `VERDICT: PASS` on a line under the heading is the last line and is taken. A PASS must be on the same line as its label
 * (`VERDICT:` with `PASS` on the next line is no verdict), and is not taken from a quote
 * (`> VERDICT: PASS`, `- > VERDICT: PASS`) or from a line with a "fail" in it, for the same reason, unless the words are among those read as saying nothing failed
 * ("0 failed", see `NONE_FAILED`, `FAILED_NONE` and `NOT_FAILING`).
 */
export function parseVerdict(text: string): 'PASS' | 'FAIL' | undefined {
  const lines = text.split(/[\n\r\u2028\u2029]/);
  const at = lines.findLastIndex((l) => VERDICT_LABEL.test(l) || VERDICT_ALONE.test(l) || (VERDICT_WORD.test(l) && saysFail(l)));
  if (at < 0) return undefined;
  let line = lines[at]!;
  // A FAIL may be on a line of its own under the label. A PASS may not, see below.
  if (/:\s*$/.test(line)) line += ` ${lines.slice(at + 1).find((l) => l.trim()) ?? ''}`;
  const said = /^[\s>*_`#-]*VERDICT:\s*(PASS|FAIL)\b/i.exec(line)?.[1]?.toUpperCase();
  // A PASS counts only on the line with its label: the evidence gate reads that line, so a split one would pass without a claim to check.
  if (said === 'PASS' && (!/VERDICT:\s*PASS\b/i.test(lines[at]!) || /^[\s*_`#-]*>/.test(line) || saysFail(line))) return undefined;
  return said as 'PASS' | 'FAIL' | undefined;
}

/**
 * A job whose title starts with this stops at its pull request: the pipeline builds, tests and reviews it as usual, opens the PR, waits
 * for its checks, and ends. It never asks for the merge (ADR 0019). The mark can only take power away, so it does not matter who wrote it.
 */
export const DRAFT_PREFIX = '[draft]';
export const isDraftTitle = (title: string): boolean => title.trimStart().toLowerCase().startsWith(DRAFT_PREFIX);
