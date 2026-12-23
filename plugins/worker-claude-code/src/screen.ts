/**
 * THE WORKER'S SCREEN (ADR 0017 point 5, order of work step 4). Whoever holds a secret checks its own output for it. The worker holds
 * the run's Claude login, its passEnv values and any token of its own, so before it sends a stage's result it screens every string of
 * that result and everything the stage changed, with `screen()` from @bulig/secret-scan:
 *  - an exact held value, a canary, or the canary marker: the stage fails closed and sends only a refusal note (kinds and places);
 *  - only a shape rule: the result goes as it is, with a flag the next card shows;
 *  - a screen that throws, or changes that cannot be read: a refusal, since nothing can then say the output is clean.
 * The in-process worker and the remote client (`bulig worker`, before POST /result) both run this, on the same parts.
 *
 * What a stage changed, for the screen: every file name, the added lines of each text change, the new bytes of each binary file, and
 * the whole text of each commit the stage made (message and author), each commit's own changes included. Read by git from the folder,
 * never from the model's text. A commit is screened by itself, not only the net change, because the commits travel with the branch:
 * a line added in one commit and taken out in the next is still pushed. The reading itself lives in @bulig/git (`stageChanges`), since the
 * github plugin's door reads the same way.
 */
import { readCredential } from '@bulig/credentials';
import { ChangesError, MAX_CHANGE_BYTES, MAX_STAGE_COMMITS, addedLines, git, stageChanges, type GitPin, type StageChanges } from '@bulig/git';
// A function only, called after load: index.ts re-exports this file, so a value read from it at load time would not be set yet.
import { secretValuesOf } from './index.ts';
import { STAGE_RESULT_FIELDS, UNCHECKED_NOTE, noteOf, screen as defaultScreen, type ScreenNote, type ScreenOptions, type ScreenResult } from '@bulig/secret-scan';

// The reading of a stage's changes moved to @bulig/git (the github plugin's door reads the same way); these stay exported from here.
export { ChangesError, MAX_CHANGE_BYTES, MAX_STAGE_COMMITS, addedLines, stageChanges, type StageChanges };

const SHA = /^[0-9a-f]{40,64}$/;

/** Where a stage starts: the commit its folder's HEAD is at, or that the folder is no git work tree (nothing there is ever committed). */
export type StageStart = { git: false } | { git: true; head: string | undefined };

/**
 * Read before the stage runs, so nothing the stage does can move it. Never throws. `pin` is the folder's GitPin, made before the stage;
 * a folder with none (not a git work folder) is `{ git: false }`.
 */
export async function stageStart(dir: GitPin | undefined): Promise<StageStart> {
  if (!dir) return { git: false };
  try {
    const inside = await git(dir, ['rev-parse', '--is-inside-work-tree']);
    if (inside.code !== 0 || inside.stdout.toString('utf8').trim() !== 'true') return { git: false };
    const head = await git(dir, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
    const sha = head.stdout.toString('utf8').trim();
    return { git: true, head: head.code === 0 && SHA.test(sha) ? sha : undefined };
  } catch {
    return { git: false };
  }
}

// ----- what the worker holds -----

/** Variables of the process the worker runs in that hold a secret the stage never gets (NEVER_PASS names that look like one). */
const HELD_NAME = /^(?:GH_TOKEN|GITHUB_TOKEN|GH_ENTERPRISE_TOKEN|GITHUB_ENTERPRISE_TOKEN|BULIG_\w*(?:TOKEN|SECRET|PASSWORD|KEY|_URL)\w*)$/;
/**
 * Every value the worker screens for: what the stage's environment carries as a secret (its Claude login and every passEnv value, as
 * `secretValuesOf` reads them), the tokens of the process the worker runs in (GH_TOKEN and BULIG_ tokens and URLs, which never reach the
 * stage), the kernel's credential files where this process can read them (see `credentialSecrets`), and `extra` (the remote client's
 * gateway token and its login from a file). Empty and missing values are left out.
 */
export function heldSecrets(childEnv: NodeJS.ProcessEnv, source: NodeJS.ProcessEnv = process.env, extra: readonly (string | undefined)[] = []): string[] {
  const out = new Set<string>(secretValuesOf(childEnv));
  for (const [name, value] of Object.entries(source)) if (value && HELD_NAME.test(name)) out.add(value);
  for (const v of credentialSecrets(source)) out.add(v);
  for (const v of extra) if (v) out.add(v);
  return [...out];
}

/** The kernel's credential files that hold one secret each (systemd LoadCredential=, @bulig/credentials). `config` is not one. */
const SECRET_CREDENTIALS = ['claude-token', 'gh-token', 'telegram-token', 'pg-url'] as const;

/**
 * The secrets in `$CREDENTIALS_DIRECTORY` of the process the worker runs in: the Claude login, the GitHub token, the Telegram bot token,
 * the database URL, and each token of `worker-tokens` (one `id=token` line per worker). The in-process worker runs inside the kernel,
 * so on a server it can read all of them; a remote client usually has none, and then this is empty. Only the default file names are
 * read: a kernel that names its files differently in its config still has those values screened when they are also set as BULIG_
 * variables, but not from the files.
 */
export function credentialSecrets(source: NodeJS.ProcessEnv = process.env): string[] {
  const out: string[] = [];
  for (const name of SECRET_CREDENTIALS) {
    const v = readCredential(name, source);
    if (v) out.push(v.trim());
  }
  const tokens = readCredential('worker-tokens', source);
  for (const line of tokens?.split(/\r?\n/) ?? []) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    const token = eq < 0 ? t : t.slice(eq + 1).trim();
    if (token) out.push(token);
  }
  return out.filter((v) => v !== '' && v !== 'none');
}

// ----- the judgment -----

export type ScreenFn = (value: unknown, opts?: ScreenOptions) => ScreenResult;

/** What to do with a stage's result: send it, send it with a flag, or send only the refusal note. */
export type ScreenVerdict = { action: 'send' } | { action: 'flag'; note: ScreenNote } | { action: 'refuse'; note: ScreenNote };

/** The refusal for output nothing could check: the shared UNCHECKED_NOTE, as a copy the caller may hold on to. */
export function uncheckedRefusal(): ScreenVerdict {
  return { action: 'refuse', note: { ...UNCHECKED_NOTE, kinds: [], fields: [] } };
}

/**
 * Screen a stage's result (`payload`, the stage.completed or stage.failed fields the worker is about to send) and its changes in one
 * `screen()` call, with the worker door's field allowlist so every hit is named by its place. A screen that throws, or answers
 * something that is not a screen result, is a refusal (UNCHECKED_NOTE).
 */
export function screenStage(payload: Record<string, unknown>, changes: StageChanges | undefined, held: { known: readonly string[]; canaries: readonly string[] }, fn: ScreenFn = defaultScreen): ScreenVerdict {
  let r: ScreenResult;
  try {
    r = fn(changes ? { ...payload, changes } : payload, { known: [...held.known], canaries: [...held.canaries], fields: [...STAGE_RESULT_FIELDS] });
  } catch {
    return uncheckedRefusal();
  }
  const note = noteOf(r);
  if (!note) return { action: 'send' };
  return note.refused ? { action: 'refuse', note } : { action: 'flag', note };
}
