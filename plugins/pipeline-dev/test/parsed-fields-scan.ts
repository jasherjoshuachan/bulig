import { readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

// The scanner behind parsed-fields.test.ts (ADR 0017 point 2, step 8). It is a tripwire for the ways text a model wrote can be read.
// It reads source text only; it runs nothing. See the test for what it is expected to find in this repo, and why.
//
// Known limit: the tokenizer guesses whether a `/` starts a regex or divides. It can mis-read three rare forms (`x! / 2`,
// `i++ / 2`, and a regex literal as the body of an unbraced `if`). Each can make it read a comment as code, or code as a comment:
// a `/*` it then takes for a comment's start blanks everything up to the next `*/`, or to the end of the file when there is none,
// which hides every marker and call in between. None is in the sources today; a review of new code should look for them.

/** Every non-test source file of every package and plugin, repo-relative. */
export function sourceFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (p.endsWith('.ts') && !p.endsWith('.d.ts')) out.push(relative(root, p));
    }
  };
  for (const top of ['packages', 'plugins']) {
    for (const pkg of readdirSync(join(root, top))) {
      const src = join(root, top, pkg, 'src');
      try {
        if (statSync(src).isDirectory()) walk(src);
      } catch {
        // a package with no src folder
      }
    }
  }
  return out.sort();
}

export interface RegexLiteral {
  body: string;
  flags: string;
}

const REGEX_AFTER_WORD = new Set(['return', 'typeof', 'case', 'in', 'of', 'delete', 'void', 'throw', 'yield', 'await', 'else', 'do']);

/**
 * Blank the comments of TypeScript source, and list its regex literals, in one left-to-right pass that knows strings, template
 * literals (with their `${}` parts), regex literals and comments. A `/*` inside a string, a regex or a `//` comment starts nothing.
 * Everything that is not a comment is returned as it was, with the same length and the same lines.
 */
export function scanSource(src: string): { code: string; regexes: RegexLiteral[] } {
  const out = src.split('');
  const regexes: RegexLiteral[] = [];
  const blank = (from: number, to: number) => {
    for (let k = from; k < to; k++) if (out[k] !== '\n') out[k] = ' ';
  };
  let prev = ''; // the last significant character, or the last word
  const regexAllowed = () => prev === '' || (/^[a-z]+$/i.test(prev) ? REGEX_AFTER_WORD.has(prev) : '(,=:[!&|?{};+-*%<>~^'.includes(prev));

  function template(start: number): number {
    // start is just after the opening backtick
    let i = start;
    while (i < src.length) {
      const c = src[i]!;
      if (c === '\\') i += 2;
      else if (c === '`') return i + 1;
      else if (c === '$' && src[i + 1] === '{') {
        prev = '{';
        i = code(i + 2, true);
      } else i++;
    }
    return i;
  }

  function code(start: number, stopAtBrace: boolean): number {
    let i = start;
    let depth = 0;
    while (i < src.length) {
      const c = src[i]!;
      if (c === '/' && src[i + 1] === '/') {
        const end = src.indexOf('\n', i);
        const to = end < 0 ? src.length : end;
        blank(i, to);
        i = to;
      } else if (c === '/' && src[i + 1] === '*') {
        const end = src.indexOf('*/', i + 2);
        const to = end < 0 ? src.length : end + 2;
        blank(i, to);
        i = to;
      } else if (c === '"' || c === "'") {
        i++;
        while (i < src.length && src[i] !== c && src[i] !== '\n') i += src[i] === '\\' ? 2 : 1;
        i++;
        prev = c;
      } else if (c === '`') {
        i = template(i + 1);
        prev = '`';
      } else if (c === '/' && regexAllowed()) {
        let j = i + 1;
        let inClass = false;
        while (j < src.length && src[j] !== '\n' && (inClass || src[j] !== '/')) {
          if (src[j] === '\\') j++;
          else if (src[j] === '[') inClass = true;
          else if (src[j] === ']') inClass = false;
          j++;
        }
        let k = j + 1;
        while (k < src.length && /[a-z]/.test(src[k]!)) k++;
        regexes.push({ body: src.slice(i + 1, j), flags: src.slice(j + 1, k) });
        i = k;
        prev = '/';
      } else if (/[A-Za-z_$]/.test(c)) {
        let j = i + 1;
        while (j < src.length && /[\w$]/.test(src[j]!)) j++;
        prev = src.slice(i, j);
        i = j;
      } else {
        if (c === '{') depth++;
        if (c === '}') {
          if (stopAtBrace && depth === 0) return i + 1;
          depth--;
        }
        if (!/\s/.test(c)) prev = c;
        i++;
      }
    }
    return i;
  }
  code(0, false);
  return { code: out.join(''), regexes };
}

// ---- The ways of reading model text that the scan knows ----

/** Where a stage's text can come from: `result`, `p.result`, `p.result!`, `x.result as string`, `textOf(...)`, `outputOf(...).result`. */
const SOURCE = String.raw`(?:textOf\([^()]*(?:\([^()]*\)[^()]*)*\)|(?:[\w$]+(?:\([^()]*(?:\([^()]*\)[^()]*)*\))?\??\.)*result\b(?:\s*!|\s+as\s+\w+)?)`;
/** Optional wrappers and a chain of text-preserving calls after it: `String(p.result ?? '')`, `p.result?.trim().toLowerCase()`. */
const CHAIN = String.raw`(?:\s*\??\.\s*(?:trim|trimStart|trimEnd|toLowerCase|toUpperCase|normalize)\(\))*`;
const VALUE = String.raw`(?:String\(\s*)?${SOURCE}${CHAIN}(?:\s*\?\?\s*(?:''|""|\x60\x60))?`;

/** A call that is handed a stage's text as its first argument: `read(result)`, `read(textOf(stages, 'plan'), 3000)`. */
const CALL_WITH_TEXT = new RegExp(String.raw`\b([A-Za-z_$][\w$]*)\(\s*${VALUE}\s*[,)]`, 'g');
/** A string or regex method used on a stage's text: `result.match(...)`, `textOf(...).includes(...)`. */
const METHOD_ON_TEXT = new RegExp(String.raw`(?<![\w$.])${VALUE}\s*\??\.\s*(match|matchAll|split|search|includes|startsWith|endsWith|indexOf|lastIndexOf|replace|replaceAll|test|exec|slice|substring|charAt|at)\(`, 'g');
/** A regex method given a stage's text: `/x/.exec(p.result)`. */
const REGEX_GIVEN_TEXT = new RegExp(String.raw`\.(exec|test|match|matchAll|search)\(\s*${VALUE}`, 'g');
/** A comparison of a stage's text with something: `p.result === 'merge now'`. A `typeof` check is not one. */
const COMPARE_TEXT = new RegExp(String.raw`(?<![\w$.])(?<!typeof\s+)${VALUE}\s*(?:===|!==|==(?!=)|!=(?!=))(?!\s*(?:undefined|null)\b)`, 'g');
const COMPARE_TEXT_REVERSED = new RegExp(String.raw`(?:===|!==|==(?!=)|!=(?!=))\s*(?!(?:undefined|null)\b)${VALUE}(?![\w$])`, 'g');
/** JSON.parse, anywhere: model text that is JSON would be read as a structure, and a structure steers code. */
const JSON_PARSE = /\bJSON\.parse\(/g;
/** A regex built at run time. */
const NEW_REGEXP = /\bnew RegExp\(/g;
/** Calls that only wrap text and decide nothing. */
const WRAPPERS = new Set(['String', 'Boolean', 'Number']);

/**
 * A regex literal that reads a marker the way `SCOPE:` and `VERDICT:` are read: a word then a colon (a group of words counts), with
 * optional space matching between them. Upper case always counts; lower case counts when the literal is case-insensitive.
 */
export function markerIn(r: RegexLiteral): string | undefined {
  const gap = String.raw`(?:\\s[*+?]?|\s)*`;
  const upper = new RegExp(String.raw`(?:(?<![A-Za-z_])|(?<=\\b))([A-Z][A-Z_]{2,})${gap}:`).exec(r.body);
  if (upper) return upper[1]!;
  const alt = new RegExp(String.raw`\((?:\?:)?([A-Za-z_]+(?:\|[A-Za-z_]+)+)\)${gap}:`).exec(r.body);
  if (alt) return `(${alt[1]!})`;
  if (r.flags.includes('i')) {
    const lower = new RegExp(String.raw`(?<![A-Za-z_\\])([a-z_]{3,})${gap}:`).exec(r.body);
    if (lower) return lower[1]!.toUpperCase();
  }
  return undefined;
}

export type HitKind = 'marker-regex' | 'new-regexp' | 'call-with-text' | 'method-on-text' | 'compare-text' | 'json-parse';
export interface Hit {
  file: string;
  kind: HitKind;
  token: string;
}

/** Every read of model text in one source file. */
export function hitsIn(file: string, source: string): Hit[] {
  const { code, regexes } = scanSource(source);
  const hits: Hit[] = [];
  for (const r of regexes) {
    const m = markerIn(r);
    if (m) hits.push({ file, kind: 'marker-regex', token: m });
  }
  for (const m of code.matchAll(CALL_WITH_TEXT)) if (!WRAPPERS.has(m[1]!)) hits.push({ file, kind: 'call-with-text', token: m[1]! });
  for (const m of code.matchAll(METHOD_ON_TEXT)) hits.push({ file, kind: 'method-on-text', token: m[1]! });
  for (const m of code.matchAll(REGEX_GIVEN_TEXT)) hits.push({ file, kind: 'method-on-text', token: m[1]! });
  for (const _m of code.matchAll(COMPARE_TEXT)) hits.push({ file, kind: 'compare-text', token: '===' });
  for (const _m of code.matchAll(COMPARE_TEXT_REVERSED)) hits.push({ file, kind: 'compare-text', token: '===' });
  for (const _m of code.matchAll(JSON_PARSE)) hits.push({ file, kind: 'json-parse', token: 'JSON.parse' });
  for (const _m of code.matchAll(NEW_REGEXP)) hits.push({ file, kind: 'new-regexp', token: 'RegExp' });
  return hits;
}

/** The observed hits as `file :: kind :: token` with how many times each appears. */
export function countHits(hits: readonly Hit[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const h of hits) {
    const k = `${h.file} :: ${h.kind} :: ${h.token}`;
    out[k] = (out[k] ?? 0) + 1;
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : 1)));
}
