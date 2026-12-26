import type { BuligEvent, Job, Plugin, PluginContext } from '@bulig/plugin-sdk';

// The smallest useful pack (ADR 0021): a job opens a worktree, one read-only stage writes a draft, and the draft is posted.
// packs.test.ts runs this file, so what is here works. Config: { repo } is a folder in pipeline-dev's packRepos.
// Grants: channel.post, jobs.write.

const plugin: Plugin = {
  manifest: {
    name: 'example-pack',
    version: '0.1.0',
    sdk: '1',
    description: 'Drafts a text and posts it.',
    subscribes: ['kernel.started', 'job.created', 'worktree.ready', 'worktree.failed', 'stage.completed', 'stage.failed', 'cancel.requested'],
    emits: ['worktree.requested', 'worktree.cleanup.requested', 'stage.requested', 'channel.post.requested'],
    needs: ['channel.post', 'jobs.write'],
  },
  register(ctx: PluginContext) {
    ctx.require('channel.post');
    ctx.require('jobs.write');
    const repo = String(ctx.config.repo);
    const branch = (id: string) => `example/${id.slice(0, 8)}`;
    const open = (job: Job) => job.repo === repo && ['queued', 'running'].includes(job.status);
    /** The jobs that began in this run. */
    const begun = new Set<string>();

    /** Events reach every plugin, so each handler first asks: is this an open job of mine? */
    const onMine = (type: string, work: (job: Job, payload: Record<string, unknown>) => Promise<void>) =>
      ctx.on(type, async (e: BuligEvent) => {
        const job = e.jobId ? await ctx.jobs.get(e.jobId) : undefined;
        if (job && open(job)) await work(job, (e.payload ?? {}) as Record<string, unknown>);
      });
    const end = async (job: Job, status: 'done' | 'failed' | 'cancelled', text?: string) => {
      const stage = (await ctx.jobs.stages(job.id)).find((s) => s.status === 'running');
      if (stage) await ctx.jobs.finishStage(stage.id, status === 'done' ? 'passed' : 'failed');
      if (text) ctx.emit('channel.post.requested', { text }, job.id);
      ctx.emit('worktree.cleanup.requested', { repoPath: job.repo, branch: branch(job.id) }, job.id);
      await ctx.jobs.setStatus(job.id, status);
    };

    onMine('job.created', async (job) => {
      begun.add(job.id);
      await ctx.jobs.setStatus(job.id, 'running');
      ctx.emit('worktree.requested', { repoPath: job.repo, branch: branch(job.id) }, job.id);
    });
    onMine('worktree.ready', async (job, p) => {
      const stage = await ctx.jobs.startStage(job.id, 'draft');
      const prompt = `Read README.md in this folder. Then write the message this asks for, and nothing else:\n\n${job.title}\n${job.body}`;
      ctx.emit('stage.requested', { stage: 'draft', stageId: stage.id, prompt, model: 'sonnet', mode: 'readonly', cwd: p.cwd }, job.id);
    });
    onMine('stage.completed', async (job, p) => end(job, 'done', String(p.result)));
    onMine('stage.failed', async (job, p) => end(job, 'failed', `No draft: ${String(p.error)}`));
    onMine('worktree.failed', async (job, p) => end(job, 'failed', `No draft: ${String(p.error)}`));
    onMine('cancel.requested', async (job) => end(job, 'cancelled'));
    // Nobody else resumes a pack's job. This one just ends what an earlier run left open.
    ctx.on('kernel.started', async () => {
      for (const job of await ctx.jobs.list()) if (open(job) && !begun.has(job.id)) await end(job, 'failed', 'Bulig restarted before the draft was ready. Send it again.');
    });
  },
};
export default plugin;
