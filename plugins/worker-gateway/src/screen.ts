/**
 * THE GATEWAY'S SCREEN (ADR 0017 point 5, order of work step 5). The worker screened its own result with what it holds. This is the
 * second door, on the kernel's side of POST /result, and it screens again with what the kernel side holds: not one of the worker's
 * values (the kernel never has them), but the canary marker and the shape rules. It reads the whole result and the whole patch.
 *  - the canary marker: the stage fails closed and only a refusal note is kept (kinds and places, no text, no patch);
 *  - only a shape rule: the result goes on, with a flag the next card shows, merged with any flag the worker sent;
 *  - a screen that throws: a refusal, since nothing can then say the result is clean.
 * A result that is already a refusal is screened too: the wire schema keeps its result, evidence and patch out, but not its free-text
 * `error`. The error is then never kept: the gateway writes the refusal text itself from the note (kinds and places only).
 *
 * The patch is read two ways. Its added lines get both rule sets, as the worker's screen reads them. The patch as bytes gets the
 * refusing rules only: its headers hold long paths and its binary parts hold long runs, which the shape rules would flag every time.
 * A binary file travels as base85 in a git patch, which this screen does not decode (ADR 0017: not caught, by design).
 */
import { addedLines, type ScreenFn } from '@bulig/worker-claude-code';
import { GATEWAY_RESULT_FIELDS, UNCHECKED_NOTE, mergeNotes, noteOf, parseScreenNote, refusalsOf, screen as defaultScreen, type ScreenNote } from '@bulig/secret-scan';
import type { ResultRequest } from './protocol.ts';

/** The note for what this door found, or undefined when it found nothing. A refusal when the screen could not look. */
export function screenResult(r: ResultRequest, fn: ScreenFn = defaultScreen): ScreenNote | undefined {
  try {
    const { result, error, sessionId, evidence, repoFacts } = r.output;
    const fields = [...GATEWAY_RESULT_FIELDS];
    const notes = [noteOf(fn({ result, error, sessionId, evidence, repoFacts }, { fields }))];
    if (r.patch) {
      const patch = Buffer.from(r.patch, 'base64');
      notes.push(noteOf(fn({ changes: { added: addedLines(patch) } }, { fields })));
      notes.push(noteOf(refusalsOf(fn({ changes: { patch } }, { fields }))));
    }
    const found = mergeNotes(notes);
    // A refusal here is this door's, and the stored text says so (the worker's own refusals never carry this).
    return found?.refused ? { ...found, by: 'gateway' } : found;
  } catch {
    return { ...UNCHECKED_NOTE, kinds: [], fields: [], by: 'gateway' };
  }
}

/** The note to keep for a result: this door's finding merged with the worker's own flag, cleaned. A refusal here stands alone. */
export function noteFor(r: ResultRequest, found: ScreenNote | undefined): ScreenNote | undefined {
  const sent = parseScreenNote(r.output.screen);
  return found ? mergeNotes([sent, found]) : sent;
}
