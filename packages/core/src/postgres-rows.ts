// Row shapes the Postgres driver hands back, how each becomes a port type, and the column lists the queries share. Used by postgres-store.ts.
import type { BuligEvent, Job, JobStatus, Stage, StageStatus } from '@bulig/plugin-sdk';

export interface ClaimRow { job_id: string; stage: string; generation: number; attempt: number; claimed_at: Date; released_at: Date | null; release_reason: string | null }
export interface JobRow { id: string; repo: string; title: string; body: string; status: JobStatus; created_at: Date; updated_at: Date }
export interface StageRow {
  id: string; job_id: string; name: string; status: StageStatus; attempt: number;
  started_at: Date; ended_at: Date | null; output: unknown;
  /** From the stage's claim; null (or absent, on a row that came from a write) for a stage that began before claims existed. */
  claim_generation?: number | null;
}
export interface EventRow { seq: string; id: string; type: string; job_id: string | null; source: string; payload: unknown; at: Date }

// The driver parses JSONB for us, and gives an SQL NULL and a JSON null alike as null.
export const toJob = (r: JobRow): Job => ({
  id: r.id, repo: r.repo, title: r.title, body: r.body, status: r.status,
  createdAt: r.created_at.toISOString(), updatedAt: r.updated_at.toISOString(),
});
export const toStage = (r: StageRow): Stage => ({
  id: r.id, jobId: r.job_id, name: r.name, status: r.status, attempt: r.attempt,
  startedAt: r.started_at.toISOString(), endedAt: r.ended_at === null ? null : r.ended_at.toISOString(), output: r.output ?? null,
  ...(r.claim_generation != null && { claimGeneration: r.claim_generation }),
});
export const toEvent = (r: EventRow): BuligEvent => ({
  id: r.id, seq: Number(r.seq), type: r.type, ...(r.job_id !== null && { jobId: r.job_id }),
  source: r.source, payload: r.payload ?? null, at: r.at.toISOString(),
});

export const JOB_COLS = 'id, repo, title, body, status, created_at, updated_at';
export const STAGE_COLS = 'id, job_id, name, status, attempt, started_at, ended_at, output';
/** A stage with the generation its claim was taken under (ADR 0010). */
export const STAGE_SELECT = `SELECT s.id, s.job_id, s.name, s.status, s.attempt, s.started_at, s.ended_at, s.output, c.generation AS claim_generation
  FROM stages s LEFT JOIN claims c ON c.job_id = s.job_id AND c.stage = s.name AND c.attempt = s.attempt`;
export const EVENT_COLS = 'seq, id, type, job_id, source, payload, at';
