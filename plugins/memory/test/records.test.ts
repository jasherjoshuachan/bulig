import { describe, expect, it } from 'vitest';
import {
  HALF_LIFE_DAYS,
  MAX_REPO_CHARS,
  MAX_TOKENS,
  cutWhole,
  screenRepo,
  MIN_SCORE,
  aliasOf,
  flatten,
  lessonId,
  newRecord,
  parseRecord,
  queryOf,
  rank,
  recency,
  relevance,
  score,
  screenRecord,
  stepConfidence,
  tokenize,
  type MemoryRecord,
} from '../src/records.ts';

const DAY = 86_400_000;
const T0 = Date.parse('2026-12-01T00:00:00.000Z');
const rec = (over: Partial<MemoryRecord> = {}): MemoryRecord => ({
  ...newRecord({ id: 'a1', type: 'fact', scope: 'repo:shop', text: 'The review stage sent the job back to build once (review attempt 1).', source: 'lesson' }, new Date(T0)),
  ...over,
});

describe('words and names', () => {
  it('tokenize lower-cases, drops stop words and one-letter words, and keeps each word once', () => {
    expect([...tokenize('The Login TEST is flaky; the login test, a b')]).toEqual(['login', 'test', 'flaky']);
    expect([...tokenize('Ünïcode wörds 42 ok')]).toEqual(['ünïcode', 'wörds', '42', 'ok']);
  });

  it('tokenize reads only the first maxChars characters and keeps at most MAX_TOKENS words', () => {
    expect([...tokenize('alpha beta gamma', 10)]).toEqual(['alpha', 'beta']);
    const many = Array.from({ length: 500 }, (_, i) => `w${i}`).join(' ');
    expect(tokenize(many, 100_000).size).toBe(MAX_TOKENS);
  });

  it('cutWhole never keeps a partial word, and marks a cut', () => {
    expect(cutWhole('pnpm test', 200)).toBe('pnpm test');
    expect(cutWhole('pnpm test --filter alpha', 20)).toBe('pnpm test [cut]');
    // The cut falls just before a space: the last word is whole and stays.
    expect(cutWhole('pnpm test-all xyzxyzxyz', 19)).toBe('pnpm test-all [cut]');
    // Arrived cut by someone else: the last word may be a fragment, so it goes even though the text fits.
    expect(cutWhole('pnpm test ghp_A1b2', 200, true)).toBe('pnpm test [cut]');
    expect(cutWhole('one-long-word-with-no-space', 10)).toBe('');
    for (let n = 1; n < 40; n++) expect(cutWhole('pnpm test --filter alpha beta', n).length).toBeLessThanOrEqual(n);
  });

  it('screenRepo reads a repo path whole, and aliasOf names nothing past MAX_REPO_CHARS', () => {
    expect(screenRepo('/srv/work/shop')).toEqual([]);
    expect(screenRepo(`/srv/work/ghp_${'A1b2C3d4E5'.repeat(3)}`)).toContain('github-token');
    expect(aliasOf(`/x/${'a'.repeat(MAX_REPO_CHARS)}`)).toBe('unnamed');
  });

  it('flatten makes one clean line', () => {
    expect(flatten('  a\n\tb​ c\u0000 ')).toBe('a b c');
  });

  it('aliasOf uses the configured alias, else the folder name, and never keeps a path or an unsafe character', () => {
    expect(aliasOf('/srv/work/shop')).toBe('shop');
    expect(aliasOf('/srv/work/shop/')).toBe('shop');
    expect(aliasOf('/srv/work/shop', { storefront: '/srv/work/shop' })).toBe('storefront');
    expect(aliasOf('storefront', { storefront: '/srv/work/shop' })).toBe('storefront');
    expect(aliasOf('/x/my repo:v2')).toBe('my-repo-v2');
    expect(aliasOf('/x/..')).toBe('unnamed');
    expect(aliasOf('')).toBe('unnamed');
    expect(aliasOf(`/x/${'a'.repeat(300)}`)).toHaveLength(64);
  });

  it('lessonId is the same for the same lesson and differs when the command differs', () => {
    expect(lessonId('global', 'fact', 'x')).toBe(lessonId('global', 'fact', 'x'));
    expect(lessonId('global', 'fact', 'x', { command: 'pnpm test' })).not.toBe(lessonId('global', 'fact', 'x', { command: 'pnpm lint' }));
    expect(lessonId('global', 'fact', 'x')).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe('records', () => {
  it('a new record has exactly the fields of ADR 0016 point 1, and data only when given', () => {
    expect(Object.keys(rec()).sort()).toEqual(['confidence', 'createdAt', 'id', 'importance', 'lastUsedAt', 'scope', 'source', 'text', 'type', 'uses', 'wins']);
    expect(rec()).toMatchObject({ importance: 0.5, confidence: 0.5, uses: 0, wins: 0 });
    const withData = newRecord({ id: 'b', type: 'fact', scope: 'global', text: 't', source: 'lesson', data: { command: 'pnpm test' } }, new Date(T0));
    expect(withData.data).toEqual({ command: 'pnpm test' });
  });

  it('importance follows the type', () => {
    const imp = (type: MemoryRecord['type']) => newRecord({ id: 'x', type, scope: 'global', text: 't', source: 'person' }, new Date()).importance;
    expect([imp('correction'), imp('decision'), imp('preference'), imp('fact')]).toEqual([1, 0.8, 0.7, 0.5]);
  });

  it('parseRecord keeps a good record and refuses anything off-shape', () => {
    expect(parseRecord(rec())).toEqual(rec());
    for (const bad of [null, [], 'x', { ...rec(), id: 'NOT-HEX' }, { ...rec(), type: 'rumour' }, { ...rec(), scope: 'repo:../x' }, { ...rec(), text: '' },
      { ...rec(), text: 'x'.repeat(501) }, { ...rec(), source: 'model' }, { ...rec(), confidence: 2 }, { ...rec(), uses: -1 }, { ...rec(), lastUsedAt: 'soon' },
      { ...rec(), data: { command: 'x'.repeat(201) } }, { ...rec(), data: { command: 3 } }]) {
      expect(parseRecord(bad), JSON.stringify(bad).slice(0, 80)).toBeUndefined();
    }
  });

  it('screenRecord finds a credential in the text, the scope or the data, by kind only', () => {
    const token = `ghp_${'A1b2C3d4E5'.repeat(3)}`;
    expect(screenRecord(rec())).toEqual([]);
    expect(screenRecord(rec({ text: `use ${token}` }))).toEqual(['github-token']);
    expect(screenRecord(rec({ data: { command: `curl -H "Authorization: Bearer ${'Zx9'.repeat(8)}" x` } }))).toContain('auth-header');
    expect(JSON.stringify(screenRecord(rec({ text: token })))).not.toContain(token);
  });

  it('stepConfidence moves by 0.1 and stays within 0 and 1', () => {
    expect(stepConfidence(0.5, true)).toBe(0.6);
    expect(stepConfidence(0.5, false)).toBe(0.4);
    expect(stepConfidence(0.95, true)).toBe(1);
    expect(stepConfidence(0.05, false)).toBe(0);
  });
});

describe('ranking (ADR 0016 point 4)', () => {
  it('relevance: 0.4 from the repo, 0.6 from the share of title words found', () => {
    expect(relevance(rec(), queryOf('Add a footer', 'shop'))).toBe(0.4);
    expect(relevance(rec(), queryOf('review build', 'shop'))).toBe(1);
    expect(relevance(rec(), queryOf('review footer', 'shop'))).toBeCloseTo(0.7, 10);
    expect(relevance(rec(), queryOf('review footer', 'other'))).toBeCloseTo(0.3, 10);
    expect(relevance(rec({ scope: 'global' }), queryOf('Add a footer', 'shop'))).toBe(0);
    // A global note that names the repo counts as the repo's.
    expect(relevance(rec({ scope: 'global', text: 'The shop repo needs node 22.' }), queryOf('Add a footer', 'shop'))).toBe(0.4);
  });

  it('recency halves every 30 days from lastUsedAt; a person record does not fade', () => {
    expect(recency(rec(), T0)).toBe(1);
    expect(recency(rec(), T0 + HALF_LIFE_DAYS * DAY)).toBeCloseTo(0.5, 10);
    expect(recency(rec(), T0 + 2 * HALF_LIFE_DAYS * DAY)).toBeCloseTo(0.25, 10);
    expect(recency(rec({ source: 'person' }), T0 + 365 * DAY)).toBe(1);
  });

  it('score multiplies the four parts', () => {
    // 0.4 relevance x 0.5 importance x 0.5 confidence x 1 recency.
    expect(score(rec(), queryOf('Add a footer', 'shop'), T0)).toBeCloseTo(0.1, 10);
    expect(score(rec({ type: 'correction', importance: 1, confidence: 1 }), queryOf('review build', 'shop'), T0)).toBe(1);
  });

  it('a record below 0.05 is not recalled; a person record of the same age still is', () => {
    const q = queryOf('Add a footer', 'shop');
    const later = T0 + 60 * DAY; // 0.1 x 0.25 = 0.025
    expect(score(rec(), q, later)).toBeLessThan(MIN_SCORE);
    expect(rank([rec()], q, later, 5)).toEqual([]);
    const person = rec({ id: 'b2', source: 'person' });
    expect(rank([rec(), person], q, later, 5).map((r) => r.record.id)).toEqual(['b2']);
  });

  it('rank sorts best first and keeps the limit', () => {
    const q = queryOf('review the footer', 'shop');
    const a = rec({ id: 'a' });
    const b = rec({ id: 'b', type: 'correction', importance: 1 });
    const c = rec({ id: 'c', confidence: 0.9 });
    expect(rank([a, b, c], q, T0, 2).map((r) => r.record.id)).toEqual(['b', 'c']);
  });
});
