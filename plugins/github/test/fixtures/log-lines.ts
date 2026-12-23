/**
 * The finished lines of a log another process is appending to, one JSON object per line. A line is finished once its `\n` is there: a
 * read that lands in the middle of a write (a long line can reach the reader in pieces) sees the start of a line with no `\n` yet, and
 * that piece is left for the next read instead of being parsed.
 */
export function finishedLines<T>(text: string): T[] {
  const end = text.lastIndexOf('\n');
  return end === -1 ? [] : text.slice(0, end).split('\n').filter(Boolean).map((l) => JSON.parse(l) as T);
}
