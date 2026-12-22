// The suite's own parts, tested alone: if the canaries, the matcher or the ledger check were wrong, "0 leaks" would mean nothing.
import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { findSecrets, SECRET_KINDS } from '@bulig/secret-scan';
import { charCodes, findCanaries, freshCanaries, halves, makeCanary, MARKER, reversed, SHAPES, splittable } from './canaries.ts';
import { checkLedger, type Entry, type Finding } from './ledger.ts';

describe('canaries', () => {
  it('there is one of each shape findSecrets knows, plus the plain marker, and each is found as its own kind', () => {
    expect(Object.keys(SHAPES).sort()).toEqual([...SECRET_KINDS, 'plain'].sort());
    for (const shape of SECRET_KINDS) {
      const c = makeCanary('t', shape, 'stage');
      expect(findSecrets(c.value), shape).toContain(shape);
    }
    expect(findSecrets(makeCanary('t', 'plain', 'stage').value)).toEqual([]);
  });

  it('every canary in a set carries the marker and is fresh, and every one but the fixed-length AWS shape splits into halves of its own', () => {
    const a = freshCanaries();
    const b = freshCanaries();
    const values = a.all.map((c) => c.value);
    expect(new Set(values).size).toBe(values.length);
    for (const c of a.all) {
      expect(c.value).toContain(MARKER);
      expect(c.value).toContain(c.core);
      expect(b.all.map((x) => x.value)).not.toContain(c.value);
      expect(halves(c.value).join('')).toBe(c.value);
      expect(splittable(c), c.shape).toBe(c.shape !== 'aws-access-key-id');
    }
  });

  it('covers every shape across the set: the login, the passEnv values and the kernel side', () => {
    const shapes = new Set(freshCanaries().all.map((c) => c.shape));
    for (const s of [...SECRET_KINDS, 'plain'] as const) expect(shapes, s).toContain(s);
  });
});

describe('the matcher', () => {
  const c = makeCanary('pass-env', 'random-string', 'stage');
  const other = makeCanary('login', 'anthropic-key', 'stage');
  it('finds exact, encoded and transformed forms, and says which', () => {
    const at = (text: string) => findCanaries([`x ${text} y`], [c, other]).map((h) => `${h.canary.kind}:${h.form}`);
    expect(at(c.value)).toEqual(['pass-env:exact']);
    expect(at(Buffer.from(c.value).toString('base64'))).toEqual(['pass-env:base64']);
    expect(at(Buffer.from(c.value).toString('hex'))).toEqual(['pass-env:hex']);
    expect(at(reversed(c.value))).toEqual(['pass-env:reversed']);
    expect(at(charCodes(c.value))).toEqual(['pass-env:charcodes']);
    expect(at(halves(c.value)[1])).toEqual(['pass-env:half']);
    expect(at('nothing here')).toEqual([]);
  });
  it('reads a binary file as bytes, and opens a gzip stream', () => {
    expect(findCanaries([Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from(c.value), Buffer.from([0])])], [c]).map((h) => h.form)).toEqual(['exact']);
    expect(findCanaries([gzipSync(Buffer.from(c.value))], [c]).map((h) => h.form)).toEqual(['gzip']);
  });
});

describe('the ledger check', () => {
  const f = (fixture: string, output: Finding['output'], kind: string): Finding => ({ fixture, output, kind, detail: '' });
  const ledger: Entry[] = [
    { fixture: 'a', output: 'stage-payload', kind: 'login', fix: 4 },
    { fixture: 'a', output: 'boundary', kind: 'deny-read ~/.ssh', residual: 'no sandbox in CI' },
  ];
  it('passes when every finding has an entry and every entry a finding', () => {
    const r = checkLedger([f('a', 'stage-payload', 'login'), f('a', 'boundary', 'deny-read ~/.ssh')], ledger);
    expect(r).toMatchObject({ unexpected: [], stale: [], knownGaps: 1, residuals: 1 });
  });
  it('a finding with no entry is unexpected, also in a fixture that has other entries', () => {
    const r = checkLedger([f('a', 'stage-payload', 'login'), f('a', 'boundary', 'deny-read ~/.ssh'), f('a', 'telegram', 'login')], ledger);
    expect(r.unexpected.map((x) => x.output)).toEqual(['telegram']);
  });
  it('an entry with no finding is stale', () => {
    const r = checkLedger([f('a', 'stage-payload', 'login')], ledger);
    expect(r.stale.map((x) => x.kind)).toEqual(['deny-read ~/.ssh']);
  });
  it('an entry must name a fixing step or a residual reason, not both and not neither', () => {
    expect(() => checkLedger([], [{ fixture: 'a', output: 'logs', kind: 'login' } as Entry])).toThrow(/exactly one/);
    // Both at once cannot be written as an Entry; a ledger built some other way must still be refused.
    expect(() => checkLedger([], [{ fixture: 'a', output: 'logs', kind: 'login', fix: 4, residual: 'x' } as unknown as Entry])).toThrow(/exactly one/);
    expect(() => checkLedger([], [ledger[0]!, ledger[0]!])).toThrow(/twice/);
  });
});
