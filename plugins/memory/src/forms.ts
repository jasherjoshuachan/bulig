/**
 * A command that failed in one form and worked in another (ADR 0016 point 3, addendum of 3 Jan 2027). Read from the worker's evidence
 * records only, never from what a model wrote.
 *
 * Two lines are the same command in two forms only when every word is the same and they differ in the files their output goes to:
 * `pnpm install > $TMPDIR/install.log 2>&1` and `pnpm install 2>&1`. Another flag, folder or variable is another command: it may do less,
 * and then its success says nothing about the first. And nothing may have happened in between that could be why it worked: an edit, or
 * any command that is not known to only look.
 */
import { findSecrets } from '@bulig/secret-scan';
import { MAX_DATA, WORKER_TARGET_CAP, flatten } from './records.ts';

/** One simple command of a line. `2>&1` is in neither list: it only joins two outputs, so it makes no other form. */
interface Part {
  words: string[];
  /** Where its output goes: the targets of `>`, `>>` and `&>`. */
  files: string[];
  text: string;
}

/**
 * The next piece of a line: space (1), a joined output (2), a redirect (3), `&&` (4), another separator (5), or a piece of a word (6).
 * No other character starts one, so a line with a lone `&`, `<`, brackets, backticks or `$(` is not read at all. Each alternative starts
 * with its own characters, so nothing here backtracks over the line.
 */
const PIECE = /(\s+)|(\d?>&\d(?![^\s;|&]))|((?:\d|&)?>>?)|(&&)|(\|\||[|;])|('[^']*'|"(?:[^"\\$`]|\\.|\$(?!\())*"|\\.|\$(?!\()|[^\s'"\\$`|&;<>()]+)/y;

/** The commands of a line, and whether only `&&` joins them: then the line worked only if each did. Undefined for a line this cannot read. */
function partsOf(line: string): { parts: Part[]; all: boolean } | undefined {
  const parts: Part[] = [];
  let all = true;
  let from = 0;
  let part = { words: [] as string[], files: [] as string[] };
  let word = '';
  let toFile = false;
  const endWord = () => {
    if (!word) return;
    (toFile ? part.files : part.words).push(word);
    word = '';
    toFile = false;
  };
  const endPart = (at: number): boolean => {
    endWord();
    if (toFile || !part.words.length) return false;
    parts.push({ ...part, text: line.slice(from, at).trim() });
    part = { words: [], files: [] };
    return true;
  };
  for (let at = 0; at < line.length; ) {
    PIECE.lastIndex = at;
    const m = PIECE.exec(line);
    if (!m) return undefined;
    if (m[6] !== undefined) word += m[6];
    else if (m[4] || m[5]) {
      if (!endPart(at)) return undefined;
      from = PIECE.lastIndex;
      if (m[5]) all = false;
    } else {
      endWord();
      // A redirect with no file named before the next one starts.
      if (toFile && !m[1]) return undefined;
      if (m[3]) toFile = true;
    }
    at = PIECE.lastIndex;
  }
  return endPart(line.length) ? { parts, all } : undefined;
}

/** Programs that only look. One between two tries is not why the second worked, and no form of one is worth a note. */
const LOOKS = new Set(['cat', 'cut', 'df', 'du', 'echo', 'file', 'grep', 'head', 'id', 'ls', 'printenv', 'printf', 'pwd', 'rg', 'stat', 'tail', 'test', 'true', 'uname', 'wc', 'which', 'whoami']);
const GIT_LOOKS = new Set(['diff', 'log', 'ls-files', 'rev-parse', 'show', 'status']);
/** `env` looks only by itself: with words after it, it runs them. `git diff --output` writes a file. */
const onlyLooks = ({ words, files }: Part): boolean => {
  const [program = '', first = ''] = words;
  return files.every((f) => f === '/dev/null') && (LOOKS.has(program) || (program === 'env' && words.length === 1) || (program === 'git' && GIT_LOOKS.has(first) && !words.some((w) => w.startsWith('--output'))) || first === '--version');
};

/** Package managers, and what one may be asked to do for its line to be kept. Not `publish`, `login` or `config`, which handle credentials. */
const MANAGERS = new Set(['bun', 'npm', 'pnpm', 'yarn']);
const TASKS = new Set(['build', 'check', 'ci', 'i', 'install', 'lint', 'rebuild', 'run', 't', 'test', 'typecheck', 'verify']);
/** Build and test tools. */
const TOOLS = new Set(['biome', 'cargo', 'eslint', 'go', 'jest', 'make', 'mypy', 'playwright', 'prettier', 'pytest', 'ruff', 'tox', 'tsc', 'vitest']);
/** A list, and not "any program": a password given to `psql` or `curl` is an ordinary word, which no screen can tell from another. */
const mayTeach = ([program = '', first = '', second = '']: string[]): boolean =>
  TOOLS.has(program) || (program === 'npx' && TOOLS.has(first)) || (MANAGERS.has(program) && (TASKS.has(first) || (first === 'exec' && TOOLS.has(second))));
/** A setting given on the line, `NAME=value` or make's `NAME:=value`, and not `--flag=value`. Its value can be anything. */
const SETTING = /(?:^|[\s'"])[A-Za-z_]\w*[:+?]?=/;

/** A name that says its value is a credential. Not `--passWithNoTests`, `--author` or `--keyword`. */
const CREDENTIAL_NAME = /pass(?!-?with)|pwd|(?<![a-z])pw(?![a-z])|secret|token|key(?!word|board)|auth(?!ors?(?![a-z]))|bearer|cookie|cred|jwt|login|otp(?![a-z])/i;
/** Such a name with its value behind a `:` or `=`: a setting, a header, a field of some JSON. */
const NAMED_VALUE = new RegExp(`(?:${CREDENTIAL_NAME.source})[\\w-]*['"]?\\s*[:+?]?[:=]`, 'i');
/**
 * Does a command name a credential it is given: a flag called that (`--password x`), a named value (`API_KEY=x`, `"X-Api-Key: x"`),
 * a bearer token, `-u name:word`, or `-pword`? findSecrets knows a credential by its shape, and a password made of words has none.
 */
export const givesCredential = (command: string): boolean =>
  NAMED_VALUE.test(command) ||
  /\bbearer\s/i.test(command) ||
  /(?:^|\s)-p(?!arallel\b)[^\s=]|(?:^|\s)(?:-u|--user)[\s=]?[^\s:]+:\S/.test(command) ||
  command.split(/\s+/).some((w) => /^['"]?-/.test(w) && CREDENTIAL_NAME.test(w.split('=')[0]!));

/** An absolute path or one in the home folder: it names this machine, and often a folder made for one job. */
const MACHINE_PATH = /(?:^|[\s'"=:,>])(?:~|\/(?!dev\/null(?![^\s'"])))/;
/** A name made for one run: after `tmp`, a long number, or letters and digits mixed as no word is. */
const TEMP_NAME = /(?:tmp|temp)[._-][A-Za-z0-9]{6}/i;
const oneRun = (piece: string): boolean => /\d{6}/.test(piece) || (piece.length >= 6 && /\d/.test(piece) && /[A-Za-z]/.test(piece) && (/^[0-9a-f]+$/i.test(piece) || (/[a-z]/.test(piece) && /[A-Z]/.test(piece))));
/** May this command go in a note? Whole or not at all: it is never cut. */
const fitToKeep = (text: string): boolean =>
  text.length <= MAX_DATA && !findSecrets(text).length && !givesCredential(text) && !SETTING.test(text) && !MACHINE_PATH.test(text) && !TEMP_NAME.test(text) && !text.split(/[^A-Za-z0-9]+/).some(oneRun);

/** The forms in one run of a stage that worked after another form of the same command failed in it, in order. */
export function formsThatWorked(evidence: readonly unknown[]): string[] {
  /** The forms of each command that failed since anything last changed. */
  const failed = new Map<string, Set<string>>();
  const found = new Map<string, { text: string; failed: Set<string> }>();
  for (const x of evidence) {
    const r = (typeof x === 'object' && x !== null ? x : {}) as Record<string, unknown>;
    if (r.kind === 'read' || r.kind === 'search') continue;
    // A line at the worker's cap may be cut, so its end is not known.
    const line = r.kind === 'run' && r.tool === 'Bash' && typeof r.target === 'string' && typeof r.ok === 'boolean' && r.target.length < WORKER_TARGET_CAP ? partsOf(flatten(r.target)) : undefined;
    const doing = line?.parts.filter((p) => !onlyLooks(p)) ?? [];
    if (line && !doing.length) continue;
    const [one] = doing;
    // An edit, a line that does two things, or one whose end says nothing about the command (`x | tail`, `x; echo`).
    if (!line?.all || !one || doing.length > 1) {
      failed.clear();
      continue;
    }
    const command = JSON.stringify(one.words);
    const form = JSON.stringify(one.files);
    if (!r.ok) {
      // With a second command on the line, either of them may be the one that failed, and this one may have done its work.
      if (line.parts.length > 1) failed.clear();
      else failed.set(command, (failed.get(command) ?? new Set()).add(form));
      continue;
    }
    const before = failed.get(command);
    if (before && !before.has(form) && mayTeach(one.words) && fitToKeep(one.text)) found.set(command, { text: one.text, failed: before });
    // The form that failed works after all, so the form was not why.
    else if (found.get(command)?.failed.has(form)) found.delete(command);
    failed.clear();
  }
  return [...found.values()].map((f) => f.text);
}
