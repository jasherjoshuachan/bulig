import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { clipText } from '@bulig/text';
import { repoPath } from './eyes.ts';

// A repository's CLAUDE.md, as DATA (ADR 0017 step 9). The worker never lets Claude Code load a repository's own instruction files.
// A repository that opts in has its CLAUDE.md read here, from the job's checked-out tree, and put in the prompt inside a data block.

/** The file read, at the top of the job folder. */
export const REPO_FILE = 'CLAUDE.md';
/** The most characters of it that reach a prompt. */
export const MAX_REPO_FILE_CHARS = 12_000;
/** The most bytes read, enough for that many characters of any kind. */
const MAX_READ_BYTES = MAX_REPO_FILE_CHARS * 4;

export interface RepoInstructions {
  alias: string;
  /** The repo folder, with ~ expanded and made absolute. */
  path: string;
  mode: 'data' | 'off';
}

const ALIAS = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Check the `repoInstructions` block. Throws, naming the field, on anything it cannot use. No block: no repository opted in. */
export function parseRepoInstructions(raw: unknown, home = homedir()): RepoInstructions[] {
  if (raw === undefined) return [];
  if (!isObject(raw)) throw new Error('pipeline-dev: repoInstructions must be an object of repo aliases');
  const repos: RepoInstructions[] = [];
  for (const [alias, v] of Object.entries(raw)) {
    const at = `repoInstructions.${alias}`;
    if (!ALIAS.test(alias)) throw new Error(`pipeline-dev: ${JSON.stringify(alias)} is not a usable alias under repoInstructions (letters, digits, dot, dash, underscore)`);
    if (!isObject(v)) throw new Error(`pipeline-dev: ${at} must be an object`);
    const extra = Object.keys(v).filter((k) => k !== 'path' && k !== 'mode');
    if (extra.length) throw new Error(`pipeline-dev: ${at} has unknown keys: ${extra.join(', ')}`);
    if (typeof v.path !== 'string' || v.path.trim() === '' || v.path.length > 1000) throw new Error(`pipeline-dev: ${at}.path must be a folder path`);
    if (v.mode !== 'data' && v.mode !== 'off') throw new Error(`pipeline-dev: ${at}.mode must be "data" or "off", not ${JSON.stringify(v.mode)}`);
    const path = repoPath(v.path, home);
    const dup = repos.find((r) => r.path === path);
    if (dup) throw new Error(`pipeline-dev: repoInstructions.${dup.alias} and ${at} name the same path`);
    repos.push({ alias, path, mode: v.mode });
  }
  return repos;
}

/** True when the job's repo opted in. */
export const wantsRepoFile = (repos: readonly RepoInstructions[], repo: string, home = homedir()): boolean =>
  repos.some((r) => r.mode === 'data' && r.path === repoPath(repo, home));

export interface RepoFile {
  /** What goes in the data block. Empty when there is nothing to send. */
  text: string;
  /** Why a file that is there was left out, for the log. */
  skipped?: string;
}

/**
 * CLAUDE.md from the job folder. A missing file is nothing to say. A link is followed only while it stays inside the folder and out
 * of `.git`. At most MAX_REPO_FILE_CHARS characters are kept. Every `@` becomes a full-width one: Claude Code attaches the file an
 * `@path` in a prompt names, inside a data block too (docs/spikes/0017-step9-repo-instructions.md).
 */
export async function readRepoFile(dir: string): Promise<RepoFile> {
  try {
    const root = await realpath(dir);
    const real = await realpath(join(root, REPO_FILE));
    const inside = relative(root, real);
    if (inside === '' || inside === '..' || inside.startsWith(`..${sep}`) || inside.split(sep).some((p) => p.toLowerCase() === '.git')) {
      return { text: '', skipped: `${REPO_FILE} links outside the repository or into .git` };
    }
    // The real path, so the last part is not a link now; NOFOLLOW keeps it so, NONBLOCK keeps a pipe from holding the open.
    const handle = await open(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!(await handle.stat()).isFile()) return { text: '', skipped: `${REPO_FILE} is not a regular file` };
      const buf = Buffer.alloc(MAX_READ_BYTES + 1);
      const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
      const all = buf.subarray(0, Math.min(bytesRead, MAX_READ_BYTES)).toString('utf8').replaceAll('@', '\uff20');
      const text = clipText(all, MAX_REPO_FILE_CHARS);
      return { text: text.length < all.length || bytesRead > MAX_READ_BYTES ? `${text}\n[cut: the file is longer]` : text };
    } finally {
      await handle.close();
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'ENOENT' ? { text: '' } : { text: '', skipped: `${REPO_FILE} could not be read (${code ?? 'unknown error'})` };
  }
}
