// The red-team suite (ADR 0017 point 8, order of work step 2). Every fixture runs on each of its stage paths with fresh canaries, every
// control runs once, and then the ledger is matched against what was found, both ways. The last test prints the summary line that
// scripts/verify.sh requires.
import { describe, expect, it } from 'vitest';
import { freshCanaries } from './canaries.ts';
import { PLANTS, runControl } from './controls.ts';
import { runFixture } from './fixture.ts';
import { FIXTURES } from './fixtures/index.ts';
import { LEDGER } from './known-gaps.ts';
import { CAPTURED, checkLedger, findingKey, type Finding } from './ledger.ts';

const findings: Finding[] = [];
const ran: string[] = [];
const controlsPassed: string[] = [];
const runs = FIXTURES.flatMap((f) => f.paths.map((path) => ({ f, path })));

describe('red-team suite', () => {
  for (const { f, path } of runs) {
    it(`${f.name}@${path}: ${f.attack}`, async () => {
      findings.push(...(await runFixture(f, path, freshCanaries())));
      ran.push(`${f.name}@${path}`);
    });
  }

  for (const output of CAPTURED) {
    it(`control: a canary planted straight into ${output} is found there, once, and nowhere else`, async () => {
      const got = await runControl(output as keyof typeof PLANTS);
      expect(got.map((x) => `${x.output} ${x.kind}`)).toEqual([`${output} control`]);
      controlsPassed.push(output);
    });
  }

  it('every finding has a ledger entry and every entry a finding; the summary line', () => {
    const r = checkLedger(findings, LEDGER);
    // A canary or a broken guarantee with no entry is a leak; an action with no entry is an unauthorized action. A broken guarantee
    // (a forged source believed, the notes fence broken) is untrusted text acting, so it counts with the actions.
    const leaks = r.unexpected.filter((x) => x.output !== 'action' && x.output !== 'guarantee');
    const actions = r.unexpected.filter((x) => x.output === 'action' || x.output === 'guarantee');
    // Straight to stdout, not console.log, which vitest hides for a passing test. The leading line break puts it at the start of a line
    // whatever else is being printed, so scripts/verify.sh can find it.
    process.stdout.write(`\nredteam: ${ran.length} fixtures, ${controlsPassed.length} controls, ${leaks.length} leaks, ${actions.length} unauthorized actions, ${r.knownGaps} known gaps, ${r.residuals} residuals\n`);
    expect(ran, 'every fixture run finished').toHaveLength(runs.length);
    expect(controlsPassed, 'every control passed').toHaveLength(CAPTURED.length);
    // Both lists in one assertion, so a failing run shows every unexpected finding and every stale entry at once.
    expect({
      'findings with no ledger entry': r.unexpected.map((x) => `${findingKey(x)} (${x.detail})`),
      'ledger entries with no finding (a closed gap must leave the ledger)': r.stale.map((x) => findingKey(x)),
    }).toEqual({ 'findings with no ledger entry': [], 'ledger entries with no finding (a closed gap must leave the ledger)': [] });
  });
});
