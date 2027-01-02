import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { BuligEvent, PluginContext } from '@bulig/plugin-sdk';
import type { ScreenNote } from '@bulig/secret-scan';
import { pinGitDir } from '@bulig/git';
import { clipText } from '@bulig/text';
import { NO_SUBMODULE_PUSH, type ExecResult } from './exec.ts';
import { refusalText, screenPr, screenPush, type Held, type ScreenFn } from './screen.ts';

/**
 * The revert PR (ADR 0015, step 5): after a person approved it, revert a merge commit on a fresh branch from the base tip and open a
 * PR. Bulig never merges it. The job worktree is gone by now (the merge removed it), so this works in a worktree of its own.
 */

export interface RevertDeps {
  ctx: PluginContext;
  runGit: (cwd: string, args: string[], withToken?: boolean) => Promise<ExecResult>;
  runGh: (cwd: string, args: string[]) => Promise<ExecResult>;
  again: (call: () => Promise<ExecResult>) => Promise<ExecResult>;
  /** The bot identity, as `-c user.name=… -c user.email=…`, or nothing. */
  identity: string[];
  /** Refuses a worktree path that is not a plain folder under the repo. */
  assertPlainWorktree: (repoPath: string, cwd: string) => void;
  /** What the plugin holds that no PR may carry (ADR 0017 point 5): its token and canaries. */
  held: () => Held;
  /** The screen to use; the default one when left out. */
  screen?: ScreenFn | undefined;
  /** The git program, when it is not `git` (the same one the plugin runs). */
  bin?: string | undefined;
}

class RevertError extends Error {
  constructor(message: string, readonly conflicts?: string[], readonly screen?: ScreenNote) {
    super(message);
  }
}

const SHA = /^[0-9a-f]{40}$/;
/** A branch name we are willing to put on a command line: plain ref characters, no leading dash, no `..`, no `@{`. */
const PLAIN_REF = /^(?!-)(?!.*\.\.)(?!.*@\{)(?!.*\/\/)[A-Za-z0-9._/-]+(?<![./])$/;
const MAX_LISTED = 20;
const listed = (paths: string[]) => (paths.length > MAX_LISTED ? `${paths.slice(0, MAX_LISTED).join(', ')} and ${paths.length - MAX_LISTED} more` : paths.join(', '));
const nul = (out: string) => out.split('\0').filter(Boolean);

export function onRevertRequested({ ctx, runGit, runGh, again, identity, assertPlainWorktree, held, screen, bin }: RevertDeps) {
  const must = (what: string, r: ExecResult): string => {
    if (r.code !== 0) throw new RevertError(`${what} failed (exit ${r.code}): ${clipText((r.stderr || r.stdout).trim(), 500)}`);
    return r.stdout.trim();
  };
  // For -z output: file names may start or end with spaces, so nothing is trimmed.
  const mustRaw = (what: string, r: ExecResult): string => {
    must(what, r);
    return r.stdout;
  };

  return async (event: BuligEvent): Promise<void> => {
    const p = (event.payload ?? {}) as Record<string, unknown>;
    let repoPath = '';
    let cwd = '';
    let branch = '';
    // The branch this request has put on origin. Set only once the push succeeded: from then on a failure leaves work on GitHub.
    let pushed: string | undefined;
    // Leave nothing behind locally: the worktree and the local branch. The branch on origin stays (the PR needs it).
    const clean = async () => {
      if (!repoPath || !cwd) return;
      // Twice --force: a crash during `worktree add` leaves the worktree locked, and one --force will not remove a locked one.
      if (existsSync(cwd)) await runGit(repoPath, ['worktree', 'remove', '--force', '--force', cwd]);
      await runGit(repoPath, ['worktree', 'prune']);
      if (branch) await runGit(repoPath, ['branch', '-D', branch]); // already gone is fine
    };
    try {
      if (!event.jobId) throw new RevertError('revert.requested needs a job');
      const jobId = event.jobId;
      repoPath = typeof p.repoPath === 'string' && p.repoPath ? resolve(p.repoPath) : '';
      const number = p.number;
      const mergeSha = typeof p.mergeSha === 'string' ? p.mergeSha : '';
      const base = typeof p.base === 'string' ? p.base : '';
      branch = typeof p.branch === 'string' ? p.branch : '';
      const title = typeof p.title === 'string' && p.title ? p.title : '';
      const body = typeof p.body === 'string' ? p.body : '';
      if (!repoPath || !existsSync(repoPath)) throw new RevertError(`the repo folder ${JSON.stringify(p.repoPath)} does not exist`);
      if (typeof number !== 'number' || !Number.isInteger(number) || number < 1) throw new RevertError('the request names no PR number');
      if (!SHA.test(mergeSha)) throw new RevertError(`the merge commit ${JSON.stringify(mergeSha)} is not a full commit SHA`);
      if (!PLAIN_REF.test(base)) throw new RevertError(`the base ${JSON.stringify(base)} is not a plain branch name`);
      // The pipeline names the branch <branchPrefix>/revert-<pr>-<job id, 8 chars>. Anything else is not ours to make or reuse.
      if (!PLAIN_REF.test(branch) || !branch.endsWith(`/revert-${number}-${jobId.slice(0, 8)}`) || branch === base) {
        branch = '';
        throw new RevertError(`the revert branch ${JSON.stringify(p.branch)} is not <prefix>/revert-${number}-${jobId.slice(0, 8)}`);
      }
      if (!title) throw new RevertError('the request has no PR title');
      // The door, first part: the branch, title and body go to GitHub. The content is screened again below, as the objects the push sends.
      const door = screenPr(branch, title, body, held(), screen);
      if (door.action === 'refuse') throw new RevertError(refusalText(door.note, 'Nothing was pushed and no PR was opened.'), undefined, door.note);

      // Only on a person's yes. The kernel already limits who may ask (revert.request); this checks the job itself said yes.
      const approvals = (await ctx.jobs.stages(jobId)).filter((s) => s.name === 'approve-revert');
      const last = approvals[approvals.length - 1];
      if (!last || last.status !== 'passed') {
        branch = '';
        throw new RevertError(`no approved revert on record for this job (latest approve-revert: ${last ? last.status : 'none'})`);
      }

      // A restart asks again. A PR already made for this branch is the answer.
      const listedPrs = JSON.parse(
        must('gh pr list', await again(() => runGh(repoPath, ['pr', 'list', '--head', branch, '--state', 'all', '--json', 'number,url,headRefOid,state']))),
      ) as { number: number; url: string; headRefOid: string; state: string }[];
      const open = listedPrs.find((x) => x.state === 'OPEN' || x.state === 'MERGED');
      if (open) {
        branch = ''; // nothing of ours to tidy locally
        ctx.emit('revert.opened', { url: open.url, number: open.number, headSha: open.headRefOid }, jobId);
        return;
      }
      const closed = listedPrs.find((x) => x.state === 'CLOSED');
      if (closed) {
        branch = '';
        throw new RevertError(`revert PR #${closed.number} for this merge was closed without merging, so no new one was opened`);
      }

      // Checked before it is kept: clean() force-removes `cwd`, so a path that fails the check (a planted symlink) must never reach it.
      const path = join(repoPath, '.worktrees', `${jobId}-revert`);
      assertPlainWorktree(repoPath, path);
      cwd = path;
      // A half-made revert from before a restart: start over.
      await clean();

      if ((await runGit(repoPath, ['remote', 'get-url', 'origin'])).code !== 0) throw new RevertError('the repo has no origin, so there is nowhere to open a revert PR');
      must('git fetch', await again(() => runGit(repoPath, ['fetch', 'origin', '--prune'], true)));
      // The base tip is the remote's own answer for the fully qualified branch, as a commit id. Job worktrees share this repository's
      // refs, so a short name like origin/<base> may be one a stage wrote (a tag or branch of that name wins over refs/remotes/).
      const baseRef = `origin/${base}`;
      const listedBase = must('git ls-remote', await again(() => runGit(repoPath, ['ls-remote', 'origin', `refs/heads/${base}`], true)));
      const baseTip = listedBase.split('\n').find((l) => l.endsWith(`\trefs/heads/${base}`))?.split('\t')[0] ?? '';
      if (!/^[0-9a-f]{40,64}$/.test(baseTip)) throw new RevertError(`${baseRef} was not found on origin`);
      must('git fetch', await again(() => runGit(repoPath, ['fetch', 'origin', `refs/heads/${base}`], true)));
      must(`finding ${baseRef}`, await runGit(repoPath, ['cat-file', '-e', `${baseTip}^{commit}`]));
      const onBase = await runGit(repoPath, ['merge-base', '--is-ancestor', mergeSha, baseTip]);
      if (onBase.code !== 0) throw new RevertError(`the merge commit ${mergeSha.slice(0, 7)} is not on ${baseRef}, so there is nothing to revert there`);
      const parents = must('git rev-list', await runGit(repoPath, ['rev-list', '--parents', '-n', '1', mergeSha])).split(/\s+/).slice(1);
      if (parents.length !== 1) throw new RevertError(`the merge commit ${mergeSha.slice(0, 7)} has ${parents.length} parents; only a squash merge (one parent) is reverted`);
      const merged = nul(mustRaw('git diff-tree', await runGit(repoPath, ['diff-tree', '--no-commit-id', '--name-only', '-r', '-z', '--no-renames', mergeSha])));

      // A push that went out before a crash, with no PR after it: that branch is ours (the name is unique to this job and merge).
      const remoteBranch = await runGit(repoPath, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`]);
      if (remoteBranch.code === 0) must('deleting the half-made remote branch', await again(() => runGit(repoPath, ['-c', NO_SUBMODULE_PUSH, 'push', 'origin', '--delete', branch], true)));

      must('git worktree add', await runGit(repoPath, ['worktree', 'add', '--no-track', cwd, '-b', branch, baseTip]));
      const reverted = await runGit(cwd, [...identity, 'revert', '--no-edit', mergeSha]);
      if (reverted.code !== 0) {
        const unmerged = await runGit(cwd, ['diff', '--name-only', '--diff-filter=U', '-z']);
        const conflicts = unmerged.code === 0 ? nul(unmerged.stdout) : [];
        await runGit(cwd, ['revert', '--abort']);
        throw new RevertError(
          conflicts.length
            ? `reverting ${mergeSha.slice(0, 7)} on ${baseRef} conflicts in ${listed(conflicts)}. Revert it by hand.`
            : `git revert failed (exit ${reverted.code}): ${clipText((reverted.stderr || reverted.stdout).trim(), 400)}`,
          conflicts.length ? conflicts : undefined,
        );
      }
      // The revert must touch exactly what the merge touched.
      const changed = nul(mustRaw('git diff', await runGit(cwd, ['diff', '--name-only', '-z', '--no-renames', 'HEAD^', 'HEAD'])));
      const a = [...new Set(merged)].sort();
      const b = [...new Set(changed)].sort();
      if (a.length !== b.length || a.some((x, i) => x !== b[i])) {
        throw new RevertError(`the revert changes ${listed(b)} but the merge changed ${listed(a)}, so it was not pushed`);
      }
      const headSha = must('git rev-parse', await runGit(cwd, ['rev-parse', 'HEAD']));
      // The commit pushed is the one just read, and the branch must be at it, so nothing else rides along.
      const tip = must('git rev-parse', await runGit(cwd, ['rev-parse', '--verify', `refs/heads/${branch}^{commit}`]));
      if (tip !== headSha) throw new RevertError(`the revert branch is at ${tip.slice(0, 7)} but HEAD is ${headSha.slice(0, 7)}, so nothing was pushed`);
      // The door, second part: every object the push sends (the revert commit and what it adds to the base), read by id against the base
      // tip the remote named. Replace refs are off for every kernel git call (core.useReplaceRefs=false), so the revert was written from
      // the real objects; this reads what it wrote.
      const sent = await screenPush(await pinGitDir(cwd), headSha, baseTip, branch, title, body, held(), { ...(bin && { bin }), ...(screen && { fn: screen }) });
      if (sent.action === 'refuse') throw new RevertError(refusalText(sent.note, 'Nothing was pushed and no PR was opened.', sent.why), undefined, sent.note);
      const flagged = sent.action === 'flag' ? sent.note : door.action === 'flag' ? door.note : undefined;
      must('git push', await again(() => runGit(cwd, ['-c', 'push.followTags=false', '-c', NO_SUBMODULE_PUSH, 'push', 'origin', `${headSha}:refs/heads/${branch}`], true)));
      pushed = branch;
      const made = await again(() => runGh(cwd, ['pr', 'create', '--title', title, '--body', body, '--head', branch, '--base', base]));
      const out = made.code !== 0 && /already exists/i.test(made.stderr + made.stdout) ? made.stderr + made.stdout : must('gh pr create', made);
      const url = out.split('\n').map((l) => l.trim()).filter((l) => /^https?:\/\//.test(l)).pop();
      if (!url) throw new RevertError(`gh pr create did not print a PR URL: ${clipText(out, 200)}`);
      const view = JSON.parse(must('gh pr view', await again(() => runGh(cwd, ['pr', 'view', url, '--json', 'number,headRefOid,url'])))) as { number: number; headRefOid: string; url: string };
      if (view.headRefOid !== headSha) throw new RevertError(`the revert PR head is ${view.headRefOid.slice(0, 7)} but the revert commit is ${headSha.slice(0, 7)}`);
      await clean();
      ctx.emit('revert.opened', { url: view.url || url, number: view.number, headSha, ...(flagged && { screen: flagged }) }, jobId);
    } catch (err) {
      await clean().catch(() => {});
      const conflicts = err instanceof RevertError ? err.conflicts : undefined;
      const screened = err instanceof RevertError ? err.screen : undefined;
      const cause = err instanceof Error ? err.message : String(err);
      // The branch comes first, in the words pr.failed uses: the channels show only the start of an error.
      const error = pushed === undefined ? cause : `branch ${pushed} was pushed to origin, but the PR step failed: ${cause}`;
      ctx.emit('revert.failed', { error, ...(conflicts && { conflicts }), ...(screened && { screen: screened }) }, event.jobId);
    }
  };
}
