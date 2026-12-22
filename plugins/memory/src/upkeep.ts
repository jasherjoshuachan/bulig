/**
 * Memory upkeep (ADR 0016, point 8): once a day, drop faded records that are not a person's and are older than 90 days, then write
 * the readable export again. index.ts runs it on its own timer (daily.ts) and emits `memory.upkeep` with counts only.
 */
import { MIN_SCORE, standing, type MemoryRecord } from './records.ts';

const DAY_MS = 86_400_000;
/** A record must be older than this, from `createdAt`, before upkeep may drop it. */
export const DROP_AFTER_DAYS = 90;

/**
 * Whether upkeep drops this record. All three must hold:
 *
 * - it is not a person's (a person's record never fades and only that person removes it, ADR 0016 point 4);
 * - it has faded: its standing (importance x confidence x recency) is below MIN_SCORE, so no task can recall it any more, because
 *   relevance is at most 1 and recall leaves out anything scoring below MIN_SCORE;
 * - it was created more than DROP_AFTER_DAYS days ago (exactly 90 days is kept), so a young record whose confidence fell is kept a
 *   while longer.
 */
export function shouldDrop(rec: MemoryRecord, now: number): boolean {
  if (rec.source === 'person') return false;
  const age = now - Date.parse(rec.createdAt);
  return Number.isFinite(age) && age > DROP_AFTER_DAYS * DAY_MS && standing(rec, now) < MIN_SCORE;
}

/** What one upkeep run found, as `memory.upkeep` carries it. Counts only: no text, ids or scope names. */
export interface UpkeepReport {
  /** Records read back whole. */
  records: number;
  dropped: number;
  kept: number;
  /** Records from a person, among those kept. */
  person: number;
  /** Keys under `mem:` that did not read back as a record. Left alone: upkeep does not drop what it cannot read. */
  unreadable: number;
  /** Scopes whose readable file was written again (scopes upkeep emptied included). */
  scopes: number;
}
