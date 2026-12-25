import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';

// A TARGET REPOSITORY'S OWN CLAUDE CODE FILES (ADR 0017 step 9, docs/spikes/0017-step9-repo-instructions.md).
//
// Every run passes `--setting-sources ""` (no user, project or local settings, CLAUDE.md, rules, skills, commands or agents) and
// `--strict-mcp-config` (no `.mcp.json` and no user-scope MCP server). The one thing those do not stop, on Claude Code before
// 2.1.246, is a repository settings file widening where a command may write: its `sandbox` block is still applied, and an
// `Edit(<path>)` allow rule can widen where a command may write. So a stage does not start in a folder whose settings have a
// `sandbox` block or an Edit or Write allow rule that is not plainly inside the repository, whatever the version. A rule that names no
// path is one of those: it allows the tool on every path, which the worker's own rules never do. Nor in one where `.claude` or a
// settings file is a link.

/** The setting sources an operator may still ask for in extraArgs: their own user settings, never anything from the repository. */
const OPERATOR_SOURCES = new Set(['user']);

/**
 * `extra` without any `--setting-sources`, the value the worker passes in its place, and what was left out. Only `user` survives,
 * so extraArgs cannot turn a repository's settings or instruction files back on.
 */
export function splitSettingSources(extra: readonly string[]): { rest: string[]; sources: string; dropped: string[] } {
  const rest: string[] = [];
  let asked = '';
  for (let i = 0; i < extra.length; i++) {
    const arg = extra[i]!;
    if (arg === '--setting-sources') asked = extra[i + 1]?.startsWith('-') ? '' : (extra[++i] ?? '');
    else if (arg.startsWith('--setting-sources=')) asked = arg.slice('--setting-sources='.length);
    else rest.push(arg);
  }
  const names = asked.split(',').map((s) => s.trim()).filter(Boolean);
  return { rest, sources: names.filter((n) => OPERATOR_SOURCES.has(n)).join(','), dropped: names.filter((n) => !OPERATOR_SOURCES.has(n)) };
}

/** The line that says which extraArgs sources were left out, or undefined when none were. */
export function droppedSourcesWarning(extra: readonly string[] = []): string | undefined {
  const { dropped } = splitSettingSources(extra);
  return dropped.length
    ? `extraArgs asks for --setting-sources ${dropped.join(',')}, which is ignored: a repository's own Claude Code files are never loaded (ADR 0017 step 9). To give a repository's CLAUDE.md to the model as data, use pipeline-dev's repoInstructions.`
    : undefined;
}

const SETTINGS_FILES = ['.claude/settings.json', '.claude/settings.local.json'];
const MAX_SETTINGS_BYTES = 256 * 1024;
const WRITE_RULE = /^\s*(Edit|Write|MultiEdit|NotebookEdit)\b/i;
/**
 * The write rules that pass: `Edit` or `Write` with a path of plain names and `*`, relative, with no `..`. The tool name is matched
 * whatever its case. Every other write rule is refused, a bare `Edit` or `Write` too, and `(*)`, which Claude Code 2.1.211 reads as bare.
 */
const INSIDE_RULE = /^(Edit|Write)\((?!\*\)|.*\.\.)[\w.*-]+(\/[\w.*-]+)*\)$/i;
const reachesOut = (rule: unknown): boolean => typeof rule === 'string' && WRITE_RULE.test(rule) && !INSIDE_RULE.test(rule);

/** The file's text, undefined when there is none. Throws for anything that is not a small regular file (a pipe never blocks here). */
function readSmall(path: string): string | undefined {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw err;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > MAX_SETTINGS_BYTES) throw new Error('not a small regular file');
    const buf = Buffer.alloc(st.size);
    return buf.subarray(0, readSync(fd, buf, 0, st.size, 0)).toString('utf8');
  } finally {
    closeSync(fd);
  }
}

const isLink = (path: string): boolean => {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
};

/** Why a stage may not start in `cwd`, or undefined. A settings file that cannot be read or parsed is a reason too. */
export function repoSettingsRefusal(cwd: string): string | undefined {
  for (const name of ['.claude', ...SETTINGS_FILES]) {
    // A path that cannot be looked at is left to the read below, which refuses it.
    if (isLink(join(cwd, name))) return `the stage did not start: the repository's ${name} is a link, which this check does not accept (ADR 0017 step 9). Make it a plain file or folder.`;
  }
  for (const name of SETTINGS_FILES) {
    let parsed: unknown;
    try {
      const text = readSmall(join(cwd, name));
      if (text === undefined) continue;
      parsed = JSON.parse(text);
    } catch {
      return `the stage did not start: the repository's ${name} could not be read as JSON, so it cannot be checked (ADR 0017 step 9)`;
    }
    const s = (parsed ?? {}) as { sandbox?: unknown; permissions?: { allow?: unknown } };
    const allow = s.permissions?.allow ?? [];
    const what =
      s.sandbox !== undefined ? 'a "sandbox" block'
      : !Array.isArray(allow) ? 'a "permissions.allow" that is not a list'
      : allow.some(reachesOut) ? 'an Edit or Write allow rule that is not plainly inside the repository'
      : undefined;
    if (what) return `the stage did not start: the repository's ${name} has ${what}. Claude Code before 2.1.246 applies a sandbox block and an Edit(<path>) allow rule even with repository settings off, widening where a command may write (ADR 0017 step 9). Take it out of the repository, or give the rule a path inside it, like Edit(src/**): a rule with no path means every path.`;
  }
  return undefined;
}
