import { matchesPattern } from './index.ts';

/**
 * Events that only a plugin holding a capability may emit. Declaring the event in `emits` is not enough:
 * the plugin must also declare the capability in `needs` and be granted it in the config. Anyone can
 * listen to these events, but only the right plugins can say them.
 */
export const DEFAULT_EVENT_CAPABILITIES: Readonly<Record<string, string>> = {
  'approval.granted': 'approval.grant',
  'approval.denied': 'approval.grant',
  'merge.requested': 'merge.request',
  // Opening a revert PR after a failed live check (ADR 0015). Only the pipeline holds it, and only after a person's tap.
  'revert.requested': 'revert.request',
  // Ending a job on a person's say-so. Without this, any plugin could cancel a job and skip jobs.write.
  'cancel.requested': 'approval.grant',
  // Putting a plugin's own text in the chat (ADR 0021). Only a pack uses it so far; the channels show the text as model text.
  'channel.post.requested': 'channel.post',
};

/** Capability that lets a plugin close an approval stage or end a job. Only the pipeline holds it by default. */
export const JOBS_WRITE = 'jobs.write';

/** Statuses that end a job. Setting one of these ends the work, so it needs jobs.write. */
export const TERMINAL_STATUSES: readonly string[] = ['done', 'failed', 'cancelled'];

/** Stages that stand for a person's yes: approve-plan and approve-merge. Opening or closing one needs jobs.write. */
export const isApprovalStage = (name: string | undefined): boolean => name !== undefined && name.startsWith('approve-');

/** Event types only the kernel may emit: kernel.*, job.* and plugin.error. A manifest that lists one in `emits` is invalid. */
export const isReservedEvent = (type: string): boolean =>
  matchesPattern('kernel.*', type) || matchesPattern('job.*', type) || type === 'plugin.error';
