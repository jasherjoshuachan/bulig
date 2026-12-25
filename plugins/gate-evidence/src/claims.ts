/**
 * Claim detection and matching. Everything here is a short, explicit list so a person can read it in one sitting.
 * It finds sentences that assert a result and asks whether the tool-use records of the same turn back them up.
 * It does not understand language: see the README for what it cannot catch.
 */
import { clipText } from '@bulig/text';

/** One thing Claude did in a turn. Built by the worker from the tool-use stream, never from the model's text. */
export interface EvidenceRecord {
  tool: string;
  kind: 'read' | 'search' | 'edit' | 'run' | 'other';
  target: string;
  ok: boolean;
  /** For a Bash run: the files its output showed in full, from the `diff --git a/<path> b/<path>` headers. Counted only for a git diff or show, and only for a file in the kernel's changedPaths (see touches). */
  diffPaths?: string[];
  /** For a failed Bash run: what it printed, shortened by the worker. Shown in the stored log only; never evidence of anything. */
  out?: string;
}

export type ClaimKind = 'test' | 'build' | 'file' | 'changed' | 'looked';

export interface Claim {
  kind: ClaimKind;
  /** The sentence, flattened and clipped. */
  text: string;
  /** For a file claim: the paths the sentence names. */
  paths: string[];
  /**
   * For a file claim: the paths written bare every time (no `./`, `../` or `/` in front), so they could be a package import
   * specifier rather than a file. Always empty when the sentence says it read, opened or checked a file.
   */
  bare?: string[];
  /** For a file claim: the bare paths that sit, quoted, in an `import ... from`, `export ... from`, `import(...)` or `require(...)` in the sentence. */
  imported?: string[];
  /**
   * For a file claim: the paths the sentence says are not there, every time it names them ("there is no `robots.txt`",
   * "`a.ts` does not exist"). A read cannot show that a file is missing (the read fails), so a search, or any read of that path, backs it.
   */
  absent?: string[];
}

/**
 * What the worktree looked like when the run ended. Built by the worker from the disk, never from the model's text, and
 * used only from a trusted evidence source. See RepoFacts in worker-claude-code.
 */
export interface RepoFacts {
  /** Every folder and symlink name in the worktree (outside node_modules and .git), lowercased. */
  dirs: readonly string[];
  /** The worktree package.json's dependency and devDependency names. Missing when they could not be read. */
  deps?: readonly string[];
}

export interface Finding {
  claim: Claim;
  /** Why nothing backs it, in words for the person reading the card. */
  reason: string;
}

// ---------- text for people ----------

/** Control characters, zero-width characters and the bidi marks that can make text read as something else. */
const INVISIBLE = /[\u0000-\u001f\u007f-\u009f؜​-‏‪-‮⁠⁦-⁩﻿]+/g;

/** One line, no hidden characters, cut at `n` characters. Everything shown to a person goes through this. */
export const clean = (s: unknown, n = 160): string => {
  const t = String(s ?? '').replace(INVISIBLE, ' ').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${clipText(t, n - 1)}…` : t;
};

// ---------- the claim patterns (the documented list) ----------

/** A sentence with one of these is a plan, a condition or a wish, not a report. It is skipped. */
export const SKIP_WORDS =
  /\b(should|must|shall|will|would|could|might|may|can|cannot|needs?(?:ed)? to|has to|have to|to make|make sure|ensure|verify|check that|until|unless|if|whether|once|so that|expect(?:s|ed)?|wants?)\b/i;
/**
 * A plan or critique line that opens with an instruction ("Verification: run `npm test` and confirm ...", "Mirror `test/a.test.js`:
 * `import ...`") tells someone what to do and reports nothing. The default is that anything more on the line is a report
 * (Jasher, 18 Dec 2026). The line is skipped only when
 * - after the thing it asks to confirm or check, nothing follows but the end of the line, or what follows is clearly another step
 *   (an instruction verb, alone or after "then", "next", "and"): "Run `npm test`, then confirm all tests pass.";
 * - and, with what it asks to confirm blanked, no pass, build, change or file claim is left (so "Run the migration and
 *   src/db/schema.sql has been updated." is read);
 * - and it has no first person, no completion mark (a tick, "[x]", "done", "passed", a count of tests), and no sentence after it
 *   on the same line that is not another step or a plan sentence ("Optionally ...", a modal).
 * Anything else after a clause break (`: ; , — – - → -> (`, or "and" or "so" with a new subject) is a report, whatever the words
 * are: "... and confirm all tests pass: it does." The line is then read like any other text, and the thing it asked to confirm
 * counts as a claim. Quoted `import` lines are examples and say nothing about the file.
 * Only these verbs, and only when an object that is a command, a quote or a "the" follows, so "Run results: 42 tests passed" is
 * read as it is. A label ("Verification:") and a list marker may come first.
 */
const IMPERATIVE_LINE =
  /^(?:(?:[-*•>]|\d{1,3}[.)])\s+)*(?:\[[ xX]\]\s+)?(?:\**[A-Za-z][A-Za-z -]{0,30}:\**\s+)?(?:mirror|run|re-?run|confirm|check)(?=\s+(?:`|the\s|all\s|each\s|every\s|that\s|it\s|there\s|(?:npm|pnpm|yarn|npx|bash|sh)\b))/i;
/** A line that says it is done: a tick, "[x]", "done", "passed", or a count of tests. */
const COMPLETION_MARK = /[✅✓✔☑]|\[[xX]\]|\b(?:done|completed?|passed)\b|\b\d+\s+(?:tests?|specs?)\b|\b\d+\s*\/\s*\d+\b/i;
/** Quoted code that is only an example in a plan: `import x from './a.js'`. It makes no statement about the file. */
const QUOTED_CODE = /`[^`\n]{0,300}\b(?:import|export|require)\b[^`\n]{0,300}`/g;
/** The verbs whose object a plan line asks to have confirmed. */
const CONFIRM_VERB = /\b(?:confirm|check|make\s+sure)(?:\s+that)?\b/gi;
/**
 * A clause break: a colon, semicolon, comma, bracket, arrow or dash, "and" or "then" with a new subject after it ("... and the build
 * is clean"; "tests and lint pass" is one object), or "so".
 */
const CONFIRM_BREAK = /[;,:()[\]→—–]|->|=>|\s-\s|\b(?:and|then)\s+(?=(?:the|all|a|an|it|they|this|these|those|no|every|each)\b|`)|\bso\b/gi;
/** What ends the thing a line asks to confirm: a clause break, or a subordinate clause that may say something of its own ("... now that `src/parse.ts` has been fixed"). */
const CONFIRM_END = new RegExp(`${CONFIRM_BREAK.source}|\\b(?:now\\s+that|because|since|after|when|while|although|though|which|given)\\b`, 'i');
/** Another step in a plan: an instruction verb, alone or after "then", "next", "and", "so". */
const STEP = /^(?:(?:and\s+)?(?:then|next|finally|lastly|optionally|also|afterwards?),?\s+|and\s+|so\s+)?(?:run|re-?run|confirm|check|make\s+sure|mirror|report|see|read|open|review|eyeball|inspect|skim|update|add|fix|commit|push|compare)\b/i;
/** Nothing left of a segment but the end of the sentence. */
const NOTHING_MORE = /^[\s.!?)\]]*$/;
/** A bare list number that the sentence splitter cuts off: "2." */
const LIST_NUMBER = /^\d{1,3}[.)]$/;
/** After every clause break, does the text hold only the end of the line or another step? */
function breaksLeadToSteps(text: string): boolean {
  const breaks = [...text.matchAll(CONFIRM_BREAK)];
  for (const [i, m] of breaks.entries()) {
    const seg = text.slice(m.index + m[0].length, breaks[i + 1]?.index ?? text.length).trim();
    if (!NOTHING_MORE.test(seg) && !STEP.test(seg)) return false;
  }
  return true;
}
/** Blank what each "confirm" or "check" asks to be confirmed: from the verb to the first clause break. What follows is kept. */
function withoutConfirmed(rest: string): string {
  let out = '';
  let last = 0;
  for (const m of rest.matchAll(CONFIRM_VERB)) {
    if (m.index < last) continue;
    const from = m.index + m[0].length;
    const tail = rest.slice(from);
    const br = tail.search(CONFIRM_END);
    const object = br < 0 ? tail : tail.slice(0, br);
    if (!/\w/.test(object)) continue;
    out += `${rest.slice(last, m.index)} `;
    last = from + object.length;
  }
  return out + rest.slice(last);
}
/** Does the text hold a pass, build, change or file claim? */
function holdsClaim(t: string): boolean {
  if (CLAIM_PATTERNS.some((p) => (p.kind === 'test' || p.kind === 'build') && p.re.test(t))) return true;
  return claimsChange(t, CHANGE_PATTERNS) || (FILE_VERB.test(t) && t.search(PATH) >= 0);
}
/**
 * The stages whose text is a plan or a critique of one. Only there is an instruction line ("Run `npm test` and confirm ...") a
 * plan step and not a report: a build, test, review or docs stage echoes its checklist with results, so every line of it is read as
 * normal text. (In the 69 real results of the first ten jobs every instruction-looking sentence, 8 of 8, came from a plan stage.)
 */
const INSTRUCTION_STAGES: ReadonlySet<string> = new Set(['plan', 'critique']);
/** `more`: the line goes on after this sentence with something that is not another step. */
function isInstruction(s: string, more: boolean): boolean {
  const lead = IMPERATIVE_LINE.exec(s);
  if (!lead || more || FIRST_PERSON.test(s) || COUNTED_PASS.test(s) || COMPLETION_MARK.test(s)) return false;
  // A line that opens with "Confirm" or "Check" asks for what follows it too, so the verb stays in front of the rest.
  const verb = /(confirm|check)$/i.exec(lead[0]);
  const rest = (verb ? verb[1] : '') + s.slice(lead[0].length).replace(QUOTED_CODE, ' ');
  return breaksLeadToSteps(rest) && !holdsClaim(withoutConfirmed(rest));
}
const COUNTED_PASS = /\b\d+\s+(?:tests?\s+|specs?\s+)?passed\b/i;
/**
 * A check named in double quotes and then called a check ("The "npm test still passes" checks are low-value"): the quote is the
 * name of a plan item, not a result. At most four names in a row, so a run of quotes cannot make the scan grow faster than the text.
 */
const QUOTED_CHECK_NAMES = /(?:["\u201c][^"\u201c\u201d\n]{1,120}["\u201d]\s{0,3}(?:,\s{0,3}|(?:and|or)\s+)?){1,4}(?=(?:checks?|steps?|items?|criteria)\b)/gi;
/** A pass claim in a sentence like this is a report of failure. */
const NEGATION = /\b(not|never|fail(?:s|ed|ing|ure)?|broken|without|no longer)\b|n't/i;

/**
 * Phrases where a failure word says the opposite: "0 failed", "none failed", "not a single test failed", "without
 * warnings". They are blanked before NEGATION is tested, so a clean report is not read as a failure report. A phrase
 * that is not on this list ("3 failed", "without running the migration") still skips the sentence.
 */
const NO_FAILURE: readonly RegExp[] = [
  /\b(?:0|zero|no|none)\s+(?:(?:tests?|specs?|checks?)\s+)?fail(?:s|ed|ing|ures?)?\b/gi,
  /\bnot\s+(?:a\s+single|one|any)\s+(?:(?:tests?|specs?|checks?)\s+)?fail(?:s|ed|ing|ures?)?\b/gi,
  /\bwithout\s+(?:any\s+|a\s+single\s+)?(?:new\s+)?(?:(?:type|lint)\s+)?(?:errors?|fail(?:s|ing|ures?)|warnings?|issues?|problems?)\b/gi,
];
/**
 * Words from SKIP_WORDS in a sense that is not a plan: "I can confirm" reports, and "once I fixed it" is a past
 * event (a condition would say "once I fix it"). The word is blanked before SKIP_WORDS is tested.
 */
const NOT_A_PLAN: readonly RegExp[] = [
  /\b(I|we)\s+can(?=\s+(?:confirm|see|say|report|tell)\b)/gi,
  /\bonce(?=\s+(?:I|we)\s+(?:fixed|implemented|added|updated|removed|deleted|refactored|renamed|created|wrote|changed|edited|modified|rewrote|replaced|patched|resolved)\b)/gi,
];
/** Replace each match with a space, keeping the first capture group when there is one ("I can" -> "I "). */
const blank = (s: string, res: readonly RegExp[]) => res.reduce((t, re) => t.replace(re, (_m, g1: unknown) => (typeof g1 === 'string' ? `${g1} ` : ' ')), s);

interface Pattern {
  kind: ClaimKind;
  re: RegExp;
  /** Skip the sentence when it is negated ("tests do not pass"). */
  negatable?: boolean;
}

/** Test, build and change claims. File claims are handled separately because they need a path. */
export const CLAIM_PATTERNS: readonly Pattern[] = [
  {
    kind: 'test',
    negatable: true,
    re: /\b(?:tests?|specs?|test suite|suite)\s+(?:(?:are|were|is|now|all|still|also)\s+)*(?:pass(?:ed|es|ing)?|green|succe(?:ed|eded|eds|ssful)|ok)\b/i,
  },
  { kind: 'test', negatable: true, re: /\b\d+\s+(?:tests?\s+|specs?\s+)?passed\b/i },
  { kind: 'test', re: /\b(?:tests?|suite)\s+(?:run|ran)\s+(?:clean|green|successfully)\b/i },
  { kind: 'test', negatable: true, re: /\bverify\.sh\b[^.]{0,30}\b(?:pass(?:ed|es)?|ok|succe\w+)\b/i },
  {
    kind: 'build',
    negatable: true,
    re: /\b(?:build|typecheck|type-check|type check|lint(?:ing)?|compil(?:e|es|ed|ation)|tsc)\s+(?:(?:is|are|was|were|now|still|also)\s+)*(?:pass(?:ed|es|ing)?|clean|green|succe(?:ed|eded|eds|ssful(?:ly)?)|ok)\b/i,
  },
  { kind: 'build', re: /\bno\s+(?:type|lint|compile|compilation|typescript|build)\s+errors?\b/i },
  { kind: 'build', re: /\b(?:builds?|compiles?|typechecks?|type-checks?)\s+(?:cleanly|successfully|without errors)\b/i },
  {
    kind: 'changed',
    re: /\b(?:I|we)(?:'ve| have)?\s+(?:just\s+|now\s+|also\s+)?(?:fixed|implemented|added|updated|removed|deleted|refactored|renamed|created|wrote|written|changed|edited|modified|rewrote|replaced|patched|resolved)\b/i,
  },
  {
    kind: 'changed',
    re: /\b(?:has|have)\s+(?:now\s+)?been\s+(?:fixed|implemented|added|updated|removed|deleted|refactored|renamed|created|changed|edited|modified|patched|resolved)\b|\b(?:is|are)\s+now\s+(?:fixed|implemented|added|updated|removed|deleted|refactored|renamed|created|changed|edited|modified|patched|resolved)\b/i,
  },
];

/** A clause that starts with the verb, with the "I" left out: "I added no tests but edited README.md". */
const BARE_CHANGE =
  /^(?:(?:just|now|also|then)\s+)*(?:fixed|implemented|added|updated|removed|deleted|refactored|renamed|created|wrote|written|changed|edited|modified|rewrote|replaced|patched|resolved)\b/i;
const FIRST_PERSON = /\b(?:I|we)\b|\b(?:I|we)['\u2019](?:ve|d)\b/i;
/** Where a sentence splits into parts that can each say something different. */
const CLAUSE_BREAK = /[,;:]|\b(?:but|and|so|then|although|though|while|however|yet|after|since|because|when|before|once|until|unless|if)\b/i;
/** A word before the verb that turns the clause into "none of this happened". */
const NEGATOR_BEFORE = /\b(?:no|not|never|none|nothing|nobody|without|zero|hardly|barely)\b|n['’]t/i;
/** How many words before "has been changed" can hold the "nothing" it is about: the nearest four ("No one noticed it has been updated." reads clean, a fifth word back does not). */
const NEGATOR_REACH = 4;
/**
 * "aren't something I created", "none of which I created": a negator, then a relative word, then the verb. The sentence says the
 * author did not do it. The negator sits next to the relative word, with at most "of" or "one" between ("none of which",
 * "not one which", "aren't something"); a verb between ("doesn't break anything I fixed") is a claim, so "no failures in the parser which I rewrote" and "none of them matter, which I fixed"
 * (a comma between) are still read as claims.
 */
const NEGATED_RELATIVE =
  /(?:\b(?:not|never|none|nothing|no|neither)\b|n['\u2019]t)\s+(?:of\s+|(?:one|single|any)\s+)?(?:something|anything|which|whom)\s*$|\b(?:none|neither)\s+of\s+[\w\s'-]{1,40}?\s+(?:is|are|was|were)\s+(?:something|anything)\s*$/i;
/** "I added no tests", "I changed nothing": the verb is followed straight away by a word that says there was none. */
const NEGATOR_AFTER = /^\s+(?:no|nothing|none|zero|nobody|neither)\b/i;

/**
 * Does the sentence say something was changed? "I added no tests" and "nothing has been changed" say the opposite
 * and are not a claim. The sentence is cut into clauses first, so a negation in one ("I added no tests") does not
 * hide an affirmative claim in another ("but edited README.md"). Every step is a pass over the text with no
 * nested repeats, so the time grows with the length of the sentence and no more.
 */
export function claimsChange(sentence: string, res: readonly RegExp[]): boolean {
  const globals = res.map((re) => new RegExp(re.source, 'gi'));
  // A clause with no subject only counts when an earlier clause of the sentence is the author's own ("I added no tests but edited ...").
  let firstPerson = false;
  // A change to an ignored folder is no claim, unless the sentence lists it with something that may be tracked.
  const ignoring = sentence.includes('node_modules') && !ignoredInAList(sentence);
  for (const raw of sentence.split(CLAUSE_BREAK)) {
    const clause = raw.trim();
    if (!clause) continue;
    const bare = firstPerson && BARE_CHANGE.exec(clause);
    if (bare && !NEGATOR_AFTER.test(clause.slice(bare[0].length)) && !(ignoring && aboutIgnoredOnly('', clause.slice(bare[0].length)))) return true;
    for (const re of globals) {
      for (const m of clause.matchAll(re)) {
        const at = m.index ?? 0;
        if (NEGATOR_AFTER.test(clause.slice(at + m[0].length))) continue;
        // "I added ..." names its own subject, so a "no" before it is about something else ("no failures after I fixed it").
        // "has been changed" takes its subject from the words just before it ("nothing has been changed"), so look at the last few only.
        if (/^(?:I|we)\b/i.test(m[0]) && NEGATED_RELATIVE.test(clause.slice(Math.max(0, at - 60), at))) continue;
        if (!/^(?:I|we)\b/i.test(m[0]) && NEGATOR_BEFORE.test(clause.slice(Math.max(0, at - 60), at).split(/\s+/).filter(Boolean).slice(-NEGATOR_REACH).join(' '))) continue;
        if (ignoring && aboutIgnoredOnly(clause.slice(0, at), clause.slice(at + m[0].length))) continue;
        return true;
      }
    }
    if (!firstPerson) firstPerson = FIRST_PERSON.test(clause);
  }
  return false;
}

/**
 * Folders git ignores, by name. The worker does not send the repo's ignore rules (RepoFacts has none), so this is a short list
 * written out: `node_modules` and anything under it. "I removed `node_modules`" changes nothing the job owns, so it is not a claim
 * of a change. A tracked file named beside it still is.
 */
const IGNORED = String.raw`(?:[\w@.-]+/)*node_modules(?![\w@-])(?:/[\w@./-]*)?`;
/**
 * The verb is followed by an ignored name and nothing more but a folder word, an adverb or punctuation: "I removed `node_modules`",
 * "deleted the ./node_modules again". "I rewrote node_modules lookup in src/a.ts" has more to say, so it is a claim.
 */
const IGNORED_OBJECT = new RegExp(
  String.raw`^\s+(?:up\s+)?(?:(?:the|all|my|any|our)\s+)?[\`'"(]?(?:\.{0,2}/)?${IGNORED}[\`'")]?(?:\s+(?:director(?:y|ies)|folders?|dirs?))?(?:\s+(?:that\s+)?(?:I|we)(?:'ve|\s+have)?\s+(?:created|installed|made|generated|added))?(?:\s+(?:again|afterwards?|too|now|first|completely|entirely|as\s+well|once\s+more))?[\s.,!?)]*$`,
  'i',
);
/**
 * An ignored name is the whole subject of the words before the verb: "`node_modules` (made by me) has been removed", "the
 * `node_modules` directory I created". Not the end of a longer subject ("the resolution of node_modules", "lookup under
 * node_modules"). One of a few verbs for the folder may come first ("Cleaned up the `node_modules` directory I created").
 */
const IGNORED_SUBJECT = new RegExp(
  String.raw`^\s*(?:[-*•>]\s+)?(?:(?:I|we)\s+)?(?:(?:cleaned\s+up|cleaned|removed|deleted|cleared|wiped|dropped|installed|reinstalled)\s+)?(?:(?:the|my|our|all|any)\s+)?[\`'"(]?(?:\.{0,2}/)?${IGNORED}[\`'")]?(?:\s+(?:director(?:y|ies)|folders?|dirs?))?\s*$`,
  'i',
);
/** An ignored name followed by "and", a comma or "or" and then another path or quoted name: the list may hold a tracked file. */
const LIST_TAIL = /^[`'"]?\s*(?:,|\band\b|&|\bor\b|\bplus\b)\s+(?:(?:the|a|an|all|any|my|our|its|some|that|this|those|these|other|another)\s+|[`"']|\.{0,2}\/|[\w@.-]+\/|[\w@-][\w@.-]*\.(?:tsx?|jsx?|mjs|cjs|json|md|ya?ml|toml|sh|py|css|html|sql|txt|lock|env)\b)/i;

/** Does the sentence name an ignored folder as the first of a list ("`node_modules`, `dist`", "node_modules and src/a.ts")? Then the rule does not apply to it. */
function ignoredInAList(sentence: string): boolean {
  for (let i = sentence.indexOf('node_modules'); i >= 0; i = sentence.indexOf('node_modules', i + 12)) {
    const after = sentence.slice(i + 12, i + 12 + 200).replace(/^\/[\w@./-]*/, '');
    if (LIST_TAIL.test(after)) return true;
  }
  return false;
}

/** Is this match a change to an ignored folder only? `before` and `after` are the clause text either side of the match. */
function aboutIgnoredOnly(before: string, after: string): boolean {
  if (IGNORED_OBJECT.test(after.slice(0, 160))) return true;
  if (before.length > 240) return false; // a subject that is only the folder is short
  // A match inside a parenthesis ("(the only thing I created)") speaks for the words in front of the parenthesis.
  const open = before.lastIndexOf('(');
  const subject = (open > before.lastIndexOf(')') ? before.slice(0, open) : before).replace(/\s*\([^()]*\)\s*$/, '');
  return IGNORED_SUBJECT.test(subject);
}

const CHANGE_PATTERNS = CLAIM_PATTERNS.filter((p) => p.kind === 'changed').map((p) => p.re);

/** A path in a sentence: a name with one of these extensions, with or without folders. */
const PATH = /(?<![\w@./-])(?:\.{0,2}\/)?(?:[\w@.-]+\/)*[\w@-][\w@.-]*\.(?:tsx?|jsx?|mjs|cjs|json|md|ya?ml|toml|sh|py|css|html|sql|txt|lock|env)(?![\w/-])/gi;
/** A path whose file name is one of x, y or z stands for any file ("each has a `../src/x.js` import"). Not a file, unless the sentence says it read it. */
const PLACEHOLDER_PATH = /(?:^|\/)[xyz]\.\w+$/i;
/** What a sentence says about a file that a read would show. */
const FILE_VERB =
  /\b(?:contains?|defines?|exports?|imports?|declares?|implements?|already\s+(?:has|uses|contains)|currently\s+(?:has|uses|contains|exports|defines)|is\s+(?:present|missing|empty)|exists?|does(?:n't| not)\s+(?:contain|have|exist))\b/i;
/** "I read src/a.ts". */
const READ_SAID = /\b(?:I|we)(?:'ve| have)?\s+(?:just\s+)?(?:read|opened|checked|inspected|reviewed|looked at|examined|verified)\b/i;
/** Product names that end like a file: "a Next.js 16 app", "Node.js 22". Written out, and matched case for case, so `next.js` the file still counts. */
const PRODUCT_NAMES = new Set([
  'Next.js', 'Node.js', 'Nuxt.js', 'Vue.js', 'React.js', 'Express.js', 'Nest.js', 'Three.js', 'D3.js', 'Ember.js', 'Backbone.js',
  'Alpine.js', 'Solid.js', 'Gatsby.js', 'Meteor.js', 'Angular.js', 'Pixi.js', 'p5.js', 'Babylon.js',
]);
/**
 * One name after a single slash, `/404.html` or `/robots.txt`: a page of the site, not a file on disk. Only when the slash starts the
 * word: the path regex starts over after `]`, `)` or `$`, so in `app/[slug]/page.tsx` it sees `/page.tsx`, and that is a file.
 */
const ROUTE = /^\/[^/]+$/;
const ROUTE_START = /(?:^|[\s`'"(])$/;
/**
 * The words in front of a path that make it something a step will make, not a file there now: "this emits `out/robots.txt`",
 * "will create `src/a.ts`", "renders a root `not-found.tsx` into `out/404.html`". Present tense and future only: "the generated
 * `types.ts` exports Foo" talks about a file that is there.
 */
const MADE_BEFORE =
  /(?:\b(?:emits?|generates?|produces?|outputs|(?:will|would)\s+(?:create|emit|generate|produce|write|output))\s+(?:(?:a|an|the|its|their)\s+)?|\b(?:renders?|compiles?|bundles?|emits?|generates?)\s+(?:(?:a|an|the|its|their|each|every)\s+)?(?:[\w-]+\s+)?[`'"]?[\w@./-]+[`'"]?\s+into\s+)[`'"]?$/i;
/** "a root `not-found.tsx`", "an `index.ts`": a kind of file, not one file. Read so only on a plan or critique, which talk about what will be. */
const GENERIC_BEFORE = /\b(?:a|an|any|each|every)\s+(?:[\w-]+\s+)?[`'"]?$/i;
const PLANNING_STAGES = new Set(['plan', 'critique']);
/**
 * A plan or critique saying a file is not there yet, in one whole shape, and nothing else. Every other word near the path makes it a
 * sentence about the file, read like any other ("No `a.ts` changes are needed", "without touching `a.ts`", "`a.ts` is missing",
 * "`a.ts` does not exist yet"): "there is no `robots.txt`", "there are still no root `robots.txt` files": "there is / are / was / were
 * no", at most two words from a short list that describes a file, the path, then the end of the clause or one of a few words (file, yet,
 * in, for, generated ...).
 */
const THERE_IS_NO = /\bthere\s+(?:is|are|was|were)\s+(?:still\s+)?no\s+((?:[\w-]+\s+){0,2})[`'"]?$/i;
const ABSENT_WORD = /^(?:the|a|an|any|such|root|custom|existing|separate|dedicated|local|top-level|static|generated)$/i;
const THERE_IS_NO_AFTER = /^[`'"]?(?=\s*(?:$|[.,;:!?)]|(?:file|files|yet|in|for|generated|here|anywhere|at|under|today)\b))/i;

/** The text of the clause in front of `at`: back to the last comma, semicolon or colon, at most 120 characters. */
const clauseBefore = (s: string, at: number): string => {
  const before = s.slice(Math.max(0, at - 120), at);
  return before.slice(before.search(/[^,;:]*$/));
};

/**
 * Is this mention of a path not a claim about a file there now? A product name, a site route, something a step will make, or a kind of
 * file in a plan. The last two never apply when the sentence says it read, opened or checked a file.
 */
function notAFile(s: string, m: RegExpMatchArray, stage: string, saysRead: boolean): boolean {
  const p = m[0];
  const at = m.index ?? 0;
  if (PRODUCT_NAMES.has(p) || (ROUTE.test(p) && ROUTE_START.test(s.slice(0, at)))) return true;
  if (saysRead) return false;
  const before = clauseBefore(s, at);
  if (MADE_BEFORE.test(before)) return true;
  return PLANNING_STAGES.has(stage) && !p.includes('/') && GENERIC_BEFORE.test(before);
}

/** Does this plan or critique sentence say this mention of a path is not there yet? See THERE_IS_NO. */
function saysAbsent(s: string, m: RegExpMatchArray, stage: string): boolean {
  if (!PLANNING_STAGES.has(stage)) return false;
  const at = m.index ?? 0;
  const after = s.slice(at + m[0].length, at + m[0].length + 80);
  const before = THERE_IS_NO.exec(clauseBefore(s, at));
  return !!before && before[1]!.split(/\s+/).filter(Boolean).every((w) => ABSENT_WORD.test(w)) && THERE_IS_NO_AFTER.test(after);
}

/** A sentence about a file that does not exist yet is a plan. */
const NEW_FILE = /\b(?:new|create[sd]?|creating|add(?:s|ed|ing)?|introduc\w+|from scratch|write|writing)\b/i;

/**
 * Is this sentence another step, not a result? It opens with an instruction verb (alone or after "then", "next", "optionally",
 * "also"), and nothing after a clause break inside it is anything but the end or another step ("Then report: they do." is a
 * report). A modal is no excuse: "All 12 pass, so we can ship." is a result.
 */
const isStepSentence = (x: string): boolean => {
  const m = STEP.exec(x);
  if (!m || !breaksLeadToSteps(x) || COMPLETION_MARK.test(x) || COUNTED_PASS.test(x)) return false;
  // An imperative has an object or a further phrase: "Check the logs." is a step, "Check passed." and "Review complete." are results.
  const after = x.slice(m[0].length).trim();
  if (BARE_RESULT.test(after)) return false;
  return /\w/.test(after) || PLAN_OPENER.test(x); // "Then commit." is an order; a bare "Check." is not
};
/** "Then", "Next", "Finally" ... in front of the verb: it is an order, so it needs no object. */
const PLAN_OPENER = /^(?:and\s+)?(?:then|next|finally|lastly|optionally|afterwards?),?\s+\S/i;
/** What follows a step verb used as a noun: "Check passed.", "Review OK.", "Check failed." */
const BARE_RESULT = /^(?:passed|passes|pass|complete|completed|ok|okay|fine|clean|green|good|failed|fails|fail|succeeded|success|successful)\b/i;
/** A line, split into sentences with a list number cut off ("2.") left out. */
const lineSentences = (line: string): string[] => line.split(/(?<=[.!?])\s+/).map((x) => x.trim()).filter(Boolean);
const indentOf = (line: string): number => /^[ \t]*/.exec(line)![0].length;
/** The text of a list item with its marker, number and checkbox cut off. */
const withoutMarker = (line: string): string => line.trim().replace(/^(?:(?:[-*•>]|\d{1,3}[.)])\s+)*(?:\[[ xX]\]\s+)?/, '');
/** A line that is only another step: every sentence of it is a step or a list number. */
const isStepLine = (line: string): boolean => lineSentences(withoutMarker(line)).every((x) => LIST_NUMBER.test(x) || isStepSentence(x));
/** A line that gives a result: a result label, or a count, a tick or a pass word. */
const RESULT_LINE = /^\**\s*(?:results?|status|outcome|output)\b|\bpass(?:es|ed|ing)?\b|\bgreen\b|\ball\s+good\b/i;
/** A line that starts with an arrow continues the item above it. */
const ARROW_START = /^(?:→|->|=>)/;

/**
 * Text outside code fences, split into sentences, each with whether its item goes on after it with something that is not another
 * step: another sentence on the same line, or an indented line (or one that starts with an arrow) under it that is not itself a
 * step. A blank line ends the item.
 */
function sentenceRecords(text: string): { s: string; more: boolean }[] {
  const noCode = text.replace(/```[\s\S]*?(?:```|$)/g, '\n');
  const lines = noCode.split('\n');
  const out: { s: string; more: boolean }[] = [];
  for (const [i, line] of lines.entries()) {
    const parts = lineSentences(line);
    if (!parts.length) continue;
    // Lines under this one that belong to it.
    let below = false;
    let j = i + 1;
    for (; j < lines.length && lines[j]!.trim() !== '' && (indentOf(lines[j]!) > indentOf(line) || ARROW_START.test(lines[j]!.trim())); j++) {
      if (!isStepLine(lines[j]!)) {
        below = true;
        break;
      }
    }
    // The next line at the same level that gives a result ("Result: all green, 23/23.", "- Status: green", "All 23 pass.") is part of the item too.
    if (!below && j < lines.length && lines[j]!.trim() !== '' && !isStepLine(lines[j]!) && (RESULT_LINE.test(withoutMarker(lines[j]!)) || COMPLETION_MARK.test(lines[j]!))) below = true;
    let more = below;
    const rec: { s: string; more: boolean }[] = [];
    for (let k = parts.length - 1; k >= 0; k--) {
      rec.push({ s: parts[k]!, more });
      if (!LIST_NUMBER.test(parts[k]!) && !isStepSentence(parts[k]!)) more = true;
    }
    out.push(...rec.reverse());
  }
  return out;
}

/** Text outside code fences, split into sentences. Fenced code is quoted material, not a statement. */
export function sentences(text: string): string[] {
  return sentenceRecords(text).map((r) => r.s);
}

const stripPath = (p: string) => p.replace(/^(?:\.\/)+/, '').replace(/[.,;:)]+$/, '');

/**
 * A quoted module specifier in code the sentence quotes: `import chunk from 'lodash/chunk.js'`, `import 'x'`,
 * `export { a } from 'x'`, `import('x')`, `require('x')`. The second, fourth or sixth group is the specifier. Every repeat has a
 * small fixed bound, so a run of a million spaces after `import` costs a few hundred steps, not a scan per space.
 */
const SPECIFIER =
  /\b(?:import|export)\s(?:[\w$*{},\s]{0,200}?\s)?from\s{0,10}(['"])([^'"\s]{1,300})\1|\bimport\s{0,10}(['"])([^'"\s]{1,300})\3|\b(?:require|import)\s{0,10}\(\s{0,10}(['"])([^'"\s]{1,300})\5\s{0,10}\)/g;

/** Every claim in a piece of stage text. `stage` matters only for the VERDICT line, which means different things in test and review. */
export function findClaims(text: string, stage: string): Claim[] {
  const found: Claim[] = [];
  for (const { s, more } of sentenceRecords(text)) {
    const show = clean(s, 120);
    const isVerdict = /\bVERDICT:\s*PASS\b/i.test(s);
    if (isVerdict) {
      // The pipeline's own pass line. On a test stage it says "tests pass", on a review stage "I looked at the change".
      if (stage === 'test') found.push({ kind: 'test', text: show, paths: [] });
      else if (stage === 'review') found.push({ kind: 'looked', text: show, paths: [] });
      continue;
    }
    if (INSTRUCTION_STAGES.has(stage) && isInstruction(s, more)) continue;
    if (SKIP_WORDS.test(blank(s, NOT_A_PLAN))) continue;
    const failureText = blank(s, NO_FAILURE);
    const resultText = blank(s, [QUOTED_CHECK_NAMES]);
    const seen = new Set<ClaimKind>();
    for (const p of CLAIM_PATTERNS) {
      if (p.kind === 'changed' || seen.has(p.kind) || !p.re.test(resultText)) continue;
      if (p.negatable && NEGATION.test(failureText)) continue;
      seen.add(p.kind);
      found.push({ kind: p.kind, text: show, paths: [] });
    }
    if (claimsChange(s, CHANGE_PATTERNS)) found.push({ kind: 'changed', text: show, paths: [] });
    const saysRead = READ_SAID.test(s);
    if (!NEW_FILE.test(s) && (FILE_VERB.test(s) || saysRead)) {
      const mentions = [...s.matchAll(PATH)].filter((m) => !/^https?:/i.test(m[0]) && (saysRead || !PLACEHOLDER_PATH.test(m[0])) && !notAFile(s, m, stage, saysRead));
      const raw = mentions.map((m) => m[0]);
      const paths = [...new Set(raw.map(stripPath))].slice(0, 5);
      if (paths.length) {
        // A path counts as bare only if no mention of it had a ./ in front (stripPath drops that, so look at the raw text).
        const bare = saysRead ? [] : paths.filter((p) => raw.every((r) => stripPath(r) !== p || !/^[./]/.test(r)));
        const quoted = new Set([...s.matchAll(SPECIFIER)].map((m) => m[2] ?? m[4] ?? m[6] ?? ''));
        // Absent only if every mention says so: "a.ts does not exist, so I read a.ts" is still a read claim.
        const absent = paths.filter((p) => mentions.every((m) => stripPath(m[0]) !== p || saysAbsent(s, m, stage)));
        found.push({ kind: 'file', text: show, paths, bare, imported: bare.filter((p) => quoted.has(p)), ...(absent.length ? { absent } : {}) });
      }
    }
  }
  return found;
}

// ---------- matching claims to records ----------

/** The first word of each shell segment, after `cd`, env assignments and `time`. `echo pnpm test` is not a test run. */
function segments(command: string): string[] {
  return command
    .split(/&&|\|\||;|\||\n/)
    .map((seg) => seg.trim().replace(/^(?:\w+=\S*\s+)+/, '').replace(/^(?:time|sudo)\s+/, ''))
    .filter((seg) => seg && !/^cd\s/.test(seg));
}

const PACKAGE_RUNNER = /^(?:pnpm|npm|yarn|bun)\s+(.*)$/;
const words = (s: string) => s.split(/\s+/);

/** `test`, or a package script named `test:<name>` (`npm run test:a11y`). Not `test-utils` or `testing`. */
const TEST_SCRIPT = /^test(?::[\w.:-]+)?$/;
const BUILD_SCRIPT = /^(?:build|typecheck|type-check|lint|check|tsc)$/;

/** The words of one shell segment as the program gets them: quotes and backslashes taken off, with no redirect (`--version>/dev/null`) and no comment. */
const shellWords = (seg: string): string[] => {
  const raw = (seg.match(/(?:(?<!\S)\d+|&)?[<>]+[&|]?\s*(?:\\[\s\S]|"(?:\\[\s\S]|[^"\\])*"|'[^']*'|[^\s"'\\<>&])*|(?:\\[\s\S]|"(?:\\[\s\S]|[^"\\])*"|'[^']*'|[^\s"'\\<>&])+/g) ?? []).filter((w) => !/^(?:\d+|&)?[<>]/.test(w));
  const comment = raw.findIndex((w) => w.startsWith('#'));
  return (comment < 0 ? raw : raw.slice(0, comment)).map((w) =>
    w.replace(/\\([\s\S])|\$?"((?:\\[\s\S]|[^"\\])*)"|\$?'([^']*)'/g, (_, escaped?: string, double?: string, single?: string) => escaped ?? double ?? single ?? ''));
};

/** What makes npm, pnpm, yarn or bun itself print its version or help. npm also takes one dash, a shortened name, and short flags run together. */
const MANAGER_PRINTS = /^(?:--?(?:versions?|h(?:elp?)?|usa(?:ge?)?)(?:=(?!false$).*)?|-[adfglnpqsy]*[vhH?][adfglnpqsyvhH?]*)$/;
/** Flags that make a test or build tool print something and exit 0 without a run, whichever tool it is. */
const TOOL_PRINTS = /^(?:--(?:version|help|list|list-?[tT]ests|collect-?only|co|dry(?:-?[rR]un)?|no-run|show-?[cC]onfig|print-config|init|listFilesOnly|clear-?[cC]ache)|-list|-[vqsx]*[hV?][vqsx]*)(?:=|$)/;
/** The same, for flags that mean something else to another tool. */
const PRINTS_FOR: Record<string, RegExp> = {
  jest: /^-v$/,
  eslint: /^(?:-v|--env-info)$/,
  node: /^(?:-v|--v8-options|--completion-bash)$/,
  pytest: /^--(?:fixtures(?:-per-test)?|markers|setup-(?:plan|only)|cache-show)(?:=|$)/,
  go: /^--?(?:n|c|help)$/, // -n prints the commands, -c compiles the tests and stops
};
const TOOL = /^(?:vitest|jest|mocha|eslint|tsc|pytest|playwright|node|go|cargo)$/;

/** `vitest list` and `vitest init`: the first word after vitest that is not a flag or a flag's value. `run list` and `-t list` run. */
function vitestPrints(args: string[]): boolean {
  if (args.includes('-v') && !args.some((a) => /^(?:run|watch|dev|related|bench)$/.test(a))) return true;
  for (const [i, a] of args.entries()) {
    const before = args[i - 1] ?? '';
    if (a.startsWith('-') || /^(?:-t|--testNamePattern|-r|--root|--dir|--project)$/.test(before)) continue;
    if (a === 'list' || a === 'init') return true;
    if (!before.startsWith('-') || before === '--run') return false;
  }
  return false;
}
/** tsc takes one dash or two and any case. Under `-b`, `-v` is verbose and `-d` is a dry run. */
function tscPrints(args: string[]): boolean {
  const flags = args.filter((a) => a.startsWith('-')).map((a) => a.replace(/^--?/, '').toLowerCase());
  const prints = flags.includes('b') || flags.includes('build') ? /^(?:d|dry|clean|h|help|\?)$/ : /^(?:v|version|h|help|\?|all|init|showconfig|listfilesonly)$/;
  return flags.some((f) => prints.test(f));
}

/**
 * Is this runner told to print something and exit 0 without running a test or a check: its version, its help, a list of the tests, a dry run?
 * npm takes flags for itself up to a bare `--`, and runs the script when it does not know one (`npm test --dry-run` is a real run); what
 * comes after goes to the script. pnpm, yarn and bun pass on what follows the script's name. What a script does with a flag is not known here, so
 * `-v` counts as a run, and so does `-h` with a value (`-h localhost`).
 * A real run that carries one of these flags as a value is missed too: that costs a warning, and in enforce mode a failed stage.
 *
 * A command handed to a shell (`pnpm exec sh -c "..."`, `npm exec -c "..."`) is read as one of its own: nothing ran when a part of it only
 * prints and no part is a run by `isRunner`. Each level is shorter than the one around it, so this ends.
 */
function runsNothing(seg: string, isRunner: (seg: string) => boolean): boolean {
  const args = shellWords(seg);
  for (const [i, a] of args.entries()) {
    const inner = /^(?:-c|--call)=/.test(a) ? a.slice(a.indexOf('=') + 1) : /^(?:-[a-z]*c|--call|exec)$/.test(args[i - 1] ?? '') ? a : '';
    if (!/\s/.test(inner)) continue;
    const parts = segments(inner);
    if (parts.some((p) => runsNothing(p, isRunner)) && !parts.some(isRunner)) return true;
  }
  const manager = /^(?:pnpm|npm|yarn|bun)$/.test(args[0] ?? '');
  const at = args.findIndex((a) => TOOL.test(a) || (manager && (TEST_SCRIPT.test(a) || BUILD_SCRIPT.test(a))));
  let own = manager ? args.slice(1, Math.max(at, 1)) : [];
  let rest = args.slice(at + 1);
  const command = args.slice(1).find((a) => !a.startsWith('-'));
  const npmScript = args[0] === 'npm' && !args.slice(1, Math.max(at, 1)).some((a) => a === 'exec' || a === 'x');
  if (args[0] === 'npm') {
    const end = args.indexOf('--');
    own = args.slice(1, end < 0 ? args.length : end);
    if (npmScript) rest = end < 0 ? [] : args.slice(end + 1);
  }
  if (own.some((a) => MANAGER_PRINTS.test(a)) || (manager && command === 'help')) return true;
  const tool = !npmScript && TOOL.test(args[at] ?? '') ? args[at]! : '';
  if (tool === 'vitest' && vitestPrints(rest)) return true;
  if (tool === 'tsc' && tscPrints(rest)) return true;
  if (tool === 'node') {
    // What follows the first file is the file's own. A word after a flag may be that flag's value, so it is not taken for a file.
    const file = rest.findIndex((a, i) => !a.startsWith('-') && (i === 0 || rest[i - 1] === '--test' || !rest[i - 1]!.startsWith('-')));
    if (file >= 0) rest = rest.slice(0, file);
  }
  const script = manager && !tool;
  return rest.some((a, i) => (TOOL_PRINTS.test(a) && !(script && a === '-h' && /^[^-]/.test(rest[i + 1] ?? ''))) || PRINTS_FOR[tool]?.test(a));
}

const isTestSegment = (seg: string): boolean => {
  if (runsNothing(seg, isTestSegment)) return false;
  const pkg = PACKAGE_RUNNER.exec(seg);
  if (pkg) {
    const w = words(pkg[1]!);
    if (w.some((x, i) => x === 'playwright' && w[i + 1] === 'test')) {
      // With playwright only inside a quoted string (`sh -ce "..."`, `echo "..."`) it is not known what runs, so any of these flags refuses it.
      return shellWords(seg).includes('playwright') || !/\s(?:--list|--help|-h)(?=\s|=|$)/.test(seg);
    }
    return w.some((x) => TEST_SCRIPT.test(x) || /^(?:vitest|jest)$/.test(x));
  }
  if (/^(?:npx\s+|pnpm\s+exec\s+|yarn\s+)?playwright\s+test(?=\s|$)/.test(seg)) return true;
  return (
    /^(?:npx\s+|pnpm\s+exec\s+|yarn\s+)?(?:vitest|jest|mocha|pytest)\b/.test(seg) ||
    /^(?:python3?\s+-m\s+(?:pytest|unittest)|go\s+test|cargo\s+test|node\s+--test)\b/.test(seg) ||
    isVerify(seg)
  );
};

/** Does this shell command run the project's tests? */
export function isTestCommand(command: string): boolean {
  return segments(command).some(isTestSegment);
}

/**
 * Shell segments in order, each with what follows it: `|`, `||`, `&&`, `;` (a newline is one), `&` (a background run), or '' at
 * the end. A separator inside quotes, or after a backslash, is text. A backslash and a newline are one line continued, not two
 * commands. `2>&1`, `&>` and `>&` are redirects. `|&` is a pipe. A `#` that begins a word starts a comment that runs to the end
 * of the line, and its quotes do not count. A heredoc body (`<<EOF`, `<<'EOF'`, `<<-EOF`, `<<"EOF"`) is skipped to its
 * terminator line. `readable` is false when a quote is still open at the end: the gate cannot tell what that command did.
 */
function pieces(command: string): { parts: { seg: string; after: string }[]; readable: boolean } {
  const out: { seg: string; after: string }[] = [];
  let cur = '';
  let quote = '';
  const heredocs: { word: string; dash: boolean }[] = [];
  const push = (after: string) => {
    const seg = cur.trim().replace(/^(?:\w+=\S*\s+)+/, '').replace(/^(?:time|sudo)\s+/, '');
    if (seg) out.push({ seg, after });
    cur = '';
  };
  /** Skip the bodies of the heredocs started on the line that just ended; `i` is the index of that newline. */
  const skipBodies = (from: number): number => {
    let at = from;
    for (const { word, dash } of heredocs.splice(0)) {
      for (;;) {
        const end = command.indexOf('\n', at + 1);
        const line = command.slice(at + 1, end < 0 ? command.length : end);
        at = end < 0 ? command.length : end;
        if ((dash ? line.replace(/^\t+/, '') : line) === word || end < 0) break;
      }
    }
    return at;
  };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    const two = command.slice(i, i + 2);
    if (quote) {
      if (ch === '\\' && quote === '"') cur += ch + (command[++i] ?? '');
      else {
        if (ch === quote) quote = '';
        cur += ch;
      }
    } else if (ch === '\\') {
      if (two === '\\\n') i++;
      else if (command.slice(i, i + 3) === '\\\r\n') i += 2;
      else cur += ch + (command[++i] ?? '');
      if (command[i] === '\n' || command[i] === '\r') cur += ' ';
    } else if (ch === '#' && (cur === '' || /\s$/.test(cur))) {
      const end = command.indexOf('\n', i);
      i = end < 0 ? command.length : end - 1; // the newline itself is read as a separator
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (two === '<<' && command[i + 2] !== '<') {
      const m = /^<<(-?)\s*(?:'([^'\n]*)'|"([^"\n]*)"|\\?([\w.-]+))/.exec(command.slice(i, i + 200));
      if (m) {
        heredocs.push({ word: m[2] ?? m[3] ?? m[4] ?? '', dash: m[1] === '-' });
        cur += m[0];
        i += m[0].length - 1;
      } else {
        cur += two;
        i++;
      }
    } else if (two === '||' || two === '&&') {
      push(two);
      i++;
    } else if (two === '|&') {
      push('|');
      i++;
    } else if (ch === '|') push('|');
    else if (ch === ';') push(';');
    else if (ch === '\n') {
      push(';');
      if (heredocs.length) i = skipBodies(i);
    } else if (ch === '&') {
      if (command[i + 1] === '>' || command[i - 1] === '>') cur += ch;
      else push('&');
    } else cur += ch;
  }
  push('');
  return { parts: out, readable: !quote };
}

/** `set -o pipefail`, `set -euo pipefail`, `set -e -o pipefail`. `set +o pipefail` turns it off again. */
const SET_PIPEFAIL = /^set\s+(?:[-+]\S*\s+)*-[a-zA-Z]*o\s+pipefail\b/;
const UNSET_PIPEFAIL = /^set\s+(?:[-+]\S*\s+)*\+[a-zA-Z]*o\s+pipefail\b/;
/** `set -e`, `set -euo pipefail`, `set -o errexit`: the shell stops at the first failing command. */
const SET_ERREXIT = /^set\s+(?:[-+]\S*\s+)*(?:-[a-zA-Z]*e[a-zA-Z]*|-o\s+errexit)\b/;
const UNSET_ERREXIT = /^set\s+(?:[-+]\S*\s+)*(?:\+[a-zA-Z]*e[a-zA-Z]*|\+o\s+errexit)\b/;
/** What after `||` keeps a failure: `false`, or `exit` with no code or one that is not 0 mod 256 (`exit 256` is 0). `true`, `:`, `echo ...` turn it into success. */
function failsOnFallback(seg: string): boolean {
  const m = /^(?:exit(?:\s+(\d{1,15}))?|(false))\s*$/.exec(seg);
  return !!m && (!!m[2] || m[1] === undefined || Number(m[1]) % 256 !== 0);
}

/**
 * Does the exit status of this command still say whether the runner passed? Read from the runner to the end of the command:
 * - the runner's pipeline: `npm test 2>&1 | tail -20` exits with the status of `tail`, so a pipe after the runner needs `set -o pipefail` earlier;
 * - then each operator after it, with the runner failing: `&&` skips the next command and keeps the failure, `||` replaces it with
 *   the next command's status (so it must itself fail: `exit`, `false`), and `;` or a newline replaces it with the next command's
 *   status unless nothing follows or `set -e` came earlier (and `set +e` has not turned it off, and no `&&` or `||` came between: bash ignores errexit for a command that is not the last of such a list);
 * - `&` runs the runner in the background, so the status is not its.
 * The test passes the same way: ADR 0013, 4, and the review of #105 (a run whose failure is hidden backs nothing).
 */
function statusOf(command: string, isRunner: (seg: string) => boolean): 'kept' | 'hidden' | 'unreadable' {
  const { parts, readable } = pieces(command);
  if (!readable) return 'unreadable';
  let pipefail = false;
  let errexit = false;
  for (const [i, { seg }] of parts.entries()) {
    if (SET_PIPEFAIL.test(seg)) pipefail = true;
    else if (UNSET_PIPEFAIL.test(seg)) pipefail = false;
    if (SET_ERREXIT.test(seg)) errexit = true;
    else if (UNSET_ERREXIT.test(seg)) errexit = false;
    if (!isRunner(seg)) continue;
    // The end of the runner's pipeline.
    let k = i;
    while (parts[k]!.after === '|' && k + 1 < parts.length) k++;
    if (parts[k]!.after === '|') continue; // a pipe into nothing
    if (k > i && !pipefail) continue;
    // From there, the runner is failing. Does that reach the exit status?
    let inList = false; // bash ignores errexit for a command that is not the last of an && or || list
    for (;;) {
      const op = parts[k]!.after;
      if (op === '') return 'kept';
      if (op === '&') break;
      if (k + 1 >= parts.length) return 'kept'; // `npm test;`
      let end = k + 1;
      while (parts[end]!.after === '|' && end + 1 < parts.length) end++;
      if (op === ';') {
        if (errexit && !inList) return 'kept';
        break;
      }
      if (op === '||' && (end > k + 1 || !failsOnFallback(parts[k + 1]!.seg))) break;
      inList = true;
      k = end; // `&&`: the next command is skipped, the failure stays. `||` with a failing fallback: it is the failure now.
    }
  }
  return 'hidden';
}

/** A successful run of the tests whose exit status is the tests'. */
export const testRunBacks = (command: string): boolean => statusOf(command, isTestSegment) === 'kept';
const testRunUnreadable = (command: string): boolean => statusOf(command, isTestSegment) === 'unreadable';

const isVerify = (seg: string) => /^(?:bash\s+|sh\s+)?(?:\.\/)?scripts\/verify\.sh\b/.test(seg);

const isBuildSegment = (seg: string): boolean => {
  if (runsNothing(seg, isBuildSegment)) return false;
  const pkg = PACKAGE_RUNNER.exec(seg);
  if (pkg) return words(pkg[1]!).some((w) => BUILD_SCRIPT.test(w));
  return /^(?:npx\s+|pnpm\s+exec\s+)?(?:tsc|eslint|biome)\b/.test(seg) || /^(?:cargo\s+(?:build|check)|go\s+build)\b/.test(seg) || isVerify(seg);
};

/** Does this shell command build, typecheck or lint? */
export function isBuildCommand(command: string): boolean {
  return segments(command).some(isBuildSegment);
}

/** A successful build, typecheck or lint whose exit status is the tool's. */
export const buildRunBacks = (command: string): boolean => statusOf(command, isBuildSegment) === 'kept';
const buildRunUnreadable = (command: string): boolean => statusOf(command, isBuildSegment) === 'unreadable';

/** Does this command show the person a diff or a commit? Counts as looking at the change. */
const isDiffCommand = (command: string) => segments(command).some((seg) => /^git\s+(?:diff|show|log)\b/.test(seg));

const normal = (p: string) => p.replace(/^(?:\.\/)+/, '').replace(/\\/g, '/');

/** `git diff` or `git show`, after git's own options. `-c` is left out: it can set an alias or an external diff program. */
const GIT_DIFF = /^git(?:\s+(?:-C\s+\S+|--no-pager|--git-dir=\S+|--work-tree=\S+))*\s+(?:diff|show)\b/;
/**
 * A pager-like filter that is given only a count: `head -200`, `head -n 200`, `head -n200`,
 * or nothing at all. It can cut git's output by lines, not add to it. A byte count (`-c`) can end a line early, so the rest
 * starts a line of its own. Any other option or operand is a file name (`head 200` reads a file
 * called 200, which can hold a planted header line), so a command with one is not a diff printed by git.
 */
const FILTER = /^(?:head|tail)(?:\s+(?:-\d+|-n\s*\d+))?$/;
/**
 * Options that print lines without the diff's own prefix, so file or message text can start a line with `diff --git`:
 * word diffs, changed indicators or prefixes, an output file, an external diff or textconv, a commit format (`%B`), and
 * `--name-only`, which prints a changed path on a line of its own, and `-z` (alone or in a cluster like `-pz`), which stops git
 * quoting a path, so a committed path with a newline in it can make a header line. A short option with a `z` in it is refused
 * too (`-Sz`): a missed diff only costs a warning.
 */
const UNPREFIXED = /^(?:-[A-Za-z]*z|--no-index|--name-only|--word-diff|--color-words|--output|--line-prefix|--src-prefix|--dst-prefix|--ext-diff|--textconv|--format|--pretty)/;
/** The worker cuts a command at 300 characters (one less before an emoji), so a target this long may have lost its end. */
const CUT_AT = 299;

/** Is this shell text one that segments() reads as written? A lone `&`, `$(..)`, backticks or `<(..)` hide a second command. */
const plainShell = (command: string) => {
  const rest = command.replace(/\d*>&\d+|&>/g, ' ').replace(/&&/g, ' ');
  return !/[&`]|\$\(|[<>]\(/.test(rest);
};

/**
 * Was all the output of this command a diff printed by git? Only then are its diff headers taken as files the person
 * saw. Every segment must be `git diff` or `git show` (or a head/tail filter), with no option that prints lines
 * without a prefix and no `<rev>:<path>` (which prints the file itself). `cat notes.md`, `echo ...; git diff --stat`,
 * `git show HEAD:notes.md`, `git log --format=%B` and `git -c alias.x='!cat f' x` all count for nothing.
 */
const printedByGitDiff = (command: string) => {
  if (command.length >= CUT_AT || !plainShell(command)) return false;
  // segments() drops `VAR=...` in front of a command, and GIT_EXTERNAL_DIFF=cat would print the file as is.
  if (command.split(/&&|\|\||;|\||\n/).some((seg) => /^\s*\w+=/.test(seg))) return false;
  const segs = segments(command);
  const gitDiff = (seg: string) =>
    GIT_DIFF.test(seg) && words(seg).every((w) => {
      const word = w.replace(/^["']+|["']+$/g, '');
      return !UNPREFIXED.test(word) && (word.startsWith('-') || !word.includes(':'));
    });
  return segs.some(gitDiff) && segs.every((seg) => gitDiff(seg) || FILTER.test(seg));
};

const samePath = (have: string, want: string) => have === want || have.endsWith(`/${want}`) || elidedMatch(have, want);
/** A path with a `/.../` in the middle, as a stage writes a long path: the folders before it, any folders, then the rest. One gap only. */
const ELIDED = /\/\.\.\.\//;
function elidedMatch(have: string, want: string): boolean {
  const gap = ELIDED.exec(want);
  if (!gap || ELIDED.test(want.slice(gap.index + gap[0].length))) return false;
  const head = want.slice(0, gap.index);
  const tail = want.slice(gap.index + gap[0].length);
  if (!head || !tail) return false;
  const inner = have.indexOf(`/${head}/`);
  const at = have.startsWith(`${head}/`) ? 0 : inner < 0 ? -1 : inner + 1;
  // The gap may hold no folders, but head and tail may not overlap: `a/b/.../b/c.md` does not match `a/b/c.md`.
  return at >= 0 && have.endsWith(`/${tail}`) && at + head.length <= have.length - tail.length - 1;
}

/**
 * A path that has a header line inside it: `diff --git ` or ` b/` (the split between the two halves of a header). A repo
 * file can be called that (`diff --git a/src/a.ts b/src/a.ts` is a valid nested path), and then `git show` prints a
 * header whose path is the whole name. Such a path is never taken for the file its end spells.
 */
const HEADER_SHAPED = /(?:^|\s)diff --git |\sb\//;

/**
 * Is the path of a `diff --git` header the file that was claimed? The same path, or the claim is the tail of it at a `/`
 * ("`chunk.js`" for `src/chunk.js`, as a sentence is free to write it). A header path with a header line inside it is
 * equal to the claim or nothing: matching it on its end would let a committed file called
 * `diff --git a/src/a.ts b/src/a.ts` stand in for `src/a.ts`.
 */
const diffPathIs = (have: string, want: string) => have === want || (have.endsWith(`/${want}`) && !HEADER_SHAPED.test(have));

/** `lodash` from `lodash/chunk.js`, `@scope/pkg` from `@scope/pkg/file.js`, by npm's rules for names. A path with no file after the package name gives nothing. */
export function packageOf(path: string): string | undefined {
  const m = /^((?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*)\/(.+)$/.exec(path);
  if (!m || m[1]!.length > 214) return undefined;
  // `lodash/../src/a.js` and `x/node_modules/y.js` are paths into the tree, not a specifier.
  if (path.split('/').some((seg) => seg === '.' || seg === '..' || seg === '' || seg === 'node_modules')) return undefined;
  return m[1];
}

/**
 * Is this path of a file claim a package import specifier, not a file? Only when all of these hold:
 * - it was written bare in the sentence, and the sentence does not say it read or opened a file (Claim.bare);
 * - its first part is a package name (`lodash`, `@scope/pkg`) followed by a file;
 * - no folder or symlink with that first name exists anywhere in the worktree, so the path cannot be a repo file;
 * - and either the sentence quotes it in an import, export-from or require, or the package is in the worktree's package.json.
 * With no facts from the worker, nothing is a specifier and every path needs a record, as before.
 */
export function isModuleRef(path: string, claim: Claim, repo: RepoFacts | undefined): boolean {
  if (!repo || !claim.bare?.includes(path)) return false;
  const pkg = packageOf(path);
  if (!pkg) return false;
  const first = pkg.split('/')[0]!;
  if (repo.dirs.some((d) => d.toLowerCase() === first)) return false;
  return !!claim.imported?.includes(path) || !!repo.deps?.includes(pkg);
}

/**
 * Is `path` the file of a successful read or edit record, or printed by a successful git diff of a file the kernel lists as changed?
 * A shell command that merely names the file backs nothing: `cat src/a.ts` and `ls src/a.ts` look the same to a gate that reads text.
 */
function touches(rec: EvidenceRecord, path: string, changed: ReadonlySet<string> | undefined): boolean {
  if (!rec.ok) return false;
  const want = normal(path);
  const have = normal(rec.target);
  if (rec.kind === 'read' || rec.kind === 'edit') return samePath(have, want);
  if (rec.kind !== 'run') return false;
  // A successful `git diff <base> HEAD` showed every file it printed a header for. A `--stat` prints no headers, so it shows none.
  // The header must also be a file the kernel says the job changed: what the command printed is the stage's own text, the list is not.
  return !!changed && !!rec.diffPaths?.length && printedByGitDiff(rec.target) && rec.diffPaths.some((p) => changed.has(p) && diffPathIs(normal(p), want));
}

const HIDDEN_TEST = 'the only test run this turn ended in a pipe, a fallback or a later command that hides its failure';
const HIDDEN_BUILD = 'the only build or check run this turn ended in a pipe, a fallback or a later command that hides its failure';
const UNREADABLE_TEST = 'the only test run this turn used a command the gate could not read (an unclosed quote), so its exit status is not known';
const UNREADABLE_BUILD = 'the only build or check run this turn used a command the gate could not read (an unclosed quote), so its exit status is not known';

/**
 * Which claims have no record behind them. A claim with a record is not listed. `repo` is what the worker read from the worktree, if anything.
 * `changedPaths` is the kernel's list of files the job has changed. Without it no `git diff` header backs a file.
 */
export function checkClaims(claims: readonly Claim[], records: readonly EvidenceRecord[], repo?: RepoFacts, changedPaths?: readonly string[]): Finding[] {
  const runs = records.filter((r) => r.kind === 'run');
  const changed = changedPaths && new Set(changedPaths);
  const all: Finding[] = [];
  const out = { push: (f: Finding) => void (all.some((x) => x.reason === f.reason) || all.push(f)) };
  for (const claim of claims) {
    switch (claim.kind) {
      case 'test': {
        const tests = runs.filter((r) => isTestCommand(r.target));
        if (tests.some((r) => r.ok && testRunBacks(r.target))) break;
        out.push({ claim, reason: tests.some((r) => !r.ok && testRunBacks(r.target)) || !tests.some((r) => r.ok) ? (tests.length ? 'the only test run this turn failed' : 'no record of a test run this turn') : tests.some((r) => r.ok && !testRunUnreadable(r.target)) ? HIDDEN_TEST : UNREADABLE_TEST });
        break;
      }
      case 'build': {
        const builds = runs.filter((r) => isBuildCommand(r.target));
        if (builds.some((r) => r.ok && buildRunBacks(r.target))) break;
        out.push({ claim, reason: builds.some((r) => !r.ok && buildRunBacks(r.target)) || !builds.some((r) => r.ok) ? (builds.length ? 'the only build or check run this turn failed' : 'no record of a build, typecheck or lint run this turn') : builds.some((r) => r.ok && !buildRunUnreadable(r.target)) ? HIDDEN_BUILD : UNREADABLE_BUILD });
        break;
      }
      case 'changed':
        if (!records.some((r) => r.kind === 'edit' && r.ok)) out.push({ claim, reason: 'no record of a file edit this turn' });
        break;
      case 'looked':
        if (!records.some((r) => (r.kind === 'read' && r.ok) || (r.kind === 'run' && r.ok && isDiffCommand(r.target)))) {
          out.push({ claim, reason: 'no record of reading a file or a diff this turn' });
        }
        break;
      case 'file':
        for (const path of claim.paths) {
          if (isModuleRef(path, claim, repo)) continue;
          if (claim.absent?.includes(path)) {
            const want = normal(path);
            if (!records.some((r) => (r.kind === 'search' && r.ok) || (r.kind === 'read' && samePath(normal(r.target), want)))) {
              out.push({ claim: { ...claim, paths: [path] }, reason: `no record of a search or read that could show ${clean(path, 80)} is missing` });
            }
            continue;
          }
          if (!records.some((r) => touches(r, path, changed))) out.push({ claim: { ...claim, paths: [path] }, reason: `no record of reading ${clean(path, 80)} this turn` });
        }
        break;
    }
  }
  // "All tests pass" and "VERDICT: PASS" with no test run are one problem, so they are one line.
  return all;
}

// ---------- what the person sees ----------

/** Most diff paths kept from one record. The worker keeps the same number. */
const MAX_DIFF_PATHS = 200;

/** Check the shape of what arrived as records. Anything that is not exactly a record is dropped. */
export function parseRecords(raw: unknown): EvidenceRecord[] {
  if (!Array.isArray(raw)) return [];
  const kinds = new Set(['read', 'search', 'edit', 'run', 'other']);
  const out: EvidenceRecord[] = [];
  for (const r of raw.slice(0, 300) as Record<string, unknown>[]) {
    if (typeof r !== 'object' || r === null) continue;
    if (typeof r.tool !== 'string' || typeof r.kind !== 'string' || !kinds.has(r.kind) || typeof r.target !== 'string' || typeof r.ok !== 'boolean') continue;
    const rec: EvidenceRecord = { tool: r.tool, kind: r.kind as EvidenceRecord['kind'], target: r.target, ok: r.ok };
    // A list that is not all strings is dropped, not the record: the record still counts for what it is, and the list for nothing.
    if (Array.isArray(r.diffPaths) && r.diffPaths.length && r.diffPaths.every((p) => typeof p === 'string')) rec.diffPaths = (r.diffPaths as string[]).slice(0, MAX_DIFF_PATHS);
    // Only a failed run has an output worth keeping; anything else carrying one keeps the record and drops the text.
    if (typeof r.out === 'string' && r.out && rec.kind === 'run' && !rec.ok) rec.out = clean(r.out, LOG_TARGET);
    out.push(rec);
  }
  return out;
}

/** Most names believed from one fact list, and the longest name: the worker's REPO_FACT_LIMITS, which the gateway's schema also enforces. */
const MAX_FACT_NAMES = 2000;
const MAX_FACT_NAME_LENGTH = 214;

/** Check the shape of the kernel's list of changed paths. Anything that is not an array of strings gives undefined, and no diff header then backs a file. */
export function parseChangedPaths(raw: unknown): string[] | undefined {
  return Array.isArray(raw) && raw.every((p) => typeof p === 'string') ? (raw as string[]) : undefined;
}

/** Check the shape of the worker's worktree facts. Anything that is not exactly that shape gives undefined, and the gate then works without them. */
export function parseRepoFacts(raw: unknown): RepoFacts | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const names = (v: unknown) =>
    Array.isArray(v) && v.length <= MAX_FACT_NAMES && v.every((x) => typeof x === 'string' && x.length > 0 && x.length <= MAX_FACT_NAME_LENGTH) ? (v as string[]) : undefined;
  const dirs = names(r.dirs);
  if (!dirs) return undefined;
  if (r.deps === undefined) return { dirs };
  const deps = names(r.deps);
  return deps ? { dirs, deps } : undefined;
}

const VERB: Record<EvidenceRecord['kind'], string> = { read: 'read', search: 'searched', edit: 'edited', run: 'ran', other: 'used' };

/**
 * One record as a line: the verb, what it was about (the tool's name for `other`, else the target cut at `targetMax`) and how it went.
 * The one format evidenceLines and evidenceLog share, so the card, the PR and the stored log can't drift apart.
 */
export function recordLine(r: EvidenceRecord, targetMax: number): string {
  const what = r.kind === 'other' ? clean(r.tool, 40) : clean(r.target, targetMax);
  return `${VERB[r.kind]} ${what}${r.kind === 'run' ? (r.ok ? ' (ok)' : ' (failed)') : r.ok ? '' : ' (no result)'}`;
}

/** Longest target on a line of the short list for the card and the PR. */
const LINE_TARGET = 140;

/** One line per distinct record, for the PR and the card. */
export function evidenceLines(records: readonly EvidenceRecord[], max = 12): string[] {
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const r of records) {
    const line = recordLine(r, LINE_TARGET);
    if (seen.has(line)) continue;
    seen.add(line);
    lines.push(line);
  }
  return lines.length > max ? [...lines.slice(0, max), `... and ${lines.length - max} more`] : lines;
}

/** Longest target kept in the full log: the worker's own MAX_TARGET. Only the ` &` after a background command that long is lost here; the gate reads the record, not this log. */
const LOG_TARGET = 300;

/**
 * Every record, in the order it happened, repeats kept: the stored record a person reads to judge a warning true or false.
 * evidenceLines is the short list for the card and the PR; this one is never cut, beyond the worker's own 300 records.
 */
export function evidenceLog(records: readonly EvidenceRecord[]): string[] {
  return records.map((r) => {
    const line = recordLine(r, LOG_TARGET);
    return r.out ? `${line} → ${r.out}` : line;
  });
}

/** One line of counts. "nothing" is a real answer and the person should see it. */
export function evidenceSummary(records: readonly EvidenceRecord[]): string {
  if (records.length === 0) return 'Evidence this turn: no tool calls recorded';
  const n = (k: EvidenceRecord['kind']) => records.filter((r) => r.kind === k).length;
  const failed = records.filter((r) => !r.ok).length;
  const parts = [`${n('read')} read`, `${n('search')} searched`, `${n('edit')} edited`, `${n('run')} commands run`, `${n('other')} other`].filter((x) => !x.startsWith('0 '));
  return `Evidence this turn: ${parts.join(', ')}${failed ? ` (${failed} failed or without a result)` : ''}`;
}
