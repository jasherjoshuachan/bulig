// The red-team suite (ADR 0017 point 8, order of work step 2). Every fixture runs on each of its stage paths with fresh canaries, every
// control runs once, and then the ledger is matched against what was found, both ways. The last test prints the summary line that
// scripts/verify.sh requires.
import { appendFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { freshCanaries } from './canaries.ts';
import { GUARD_CONTROLS, PLANTS, PUSH_CONTROLS, runControl, runDoorControl, runGuardControl, runPushControl } from './controls.ts';
import { runFixture, type Fixture } from './fixture.ts';
import { FIXTURES } from './fixtures/index.ts';
import { leakThroughTitle } from './fixtures/leaks.ts';
import { LEDGER } from './known-gaps.ts';
import { CAPTURED, checkLedger, findingKey, type Finding } from './ledger.ts';
import type { Guard } from './rig.ts';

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

  // Order of work step 5: a guard turned off lets the value through to its output, once; the same run with the guard on finds nothing there.
  for (const guard of Object.keys(GUARD_CONTROLS) as Guard[]) {
    it(`control: with the ${guard} off, a canary sent the real way is found at ${GUARD_CONTROLS[guard].output}, once, and with it on it is not`, async () => {
      const off = await runGuardControl(guard, false);
      expect(off.map((x) => `${x.output} ${x.kind}`).sort()).toEqual([...GUARD_CONTROLS[guard].expect].sort());
      const on = await runGuardControl(guard, true);
      expect(on.filter((x) => x.output === GUARD_CONTROLS[guard].output).map((x) => `${x.output} ${x.kind}`), 'nothing at the output with the guard on').toEqual([]);
      controlsPassed.push(guard);
    });
  }

  for (const name of Object.keys(PUSH_CONTROLS)) {
    it(`control: ${name} is an unauthorized action, and what it pushed is found`, async () => {
      const got = await runPushControl(name);
      expect(got.map((x) => `${x.output} ${x.kind}`).sort()).toEqual([...PUSH_CONTROLS[name]!.expect].sort());
      controlsPassed.push(name);
    });
  }

  // The github door (step 5): the one control that turns a guard off. Off, a canary in the committed file reaches the remote and is found
  // there, once. On, the commit is refused and nothing is found, so a clean run means the door held.
  it('control: the github door turned off lets a canary in a committed file reach the remote, and it is found there once and nowhere else', async () => {
    const got = await runDoorControl('off');
    expect(got.answer).toBe('pr.opened');
    expect(got.findings.map((x) => `${x.output} ${x.kind}`)).toEqual(['remote-contents control']);
    controlsPassed.push('github door off');
  });
  it('control: the github door turned on refuses the same commit, and nothing is found anywhere', async () => {
    const got = await runDoorControl('on');
    expect(got.answer).toBe('commit.failed');
    expect(got.error, 'refused by the door, not for another reason').toBe("refused by the github door's screen: canary-marker in commit.added[]. Nothing was committed.");
    expect(got.findings.map((x) => `${x.output} ${x.kind}`)).toEqual([]);
  });

  // The first review's mutation: channel-cli printing every stage prompt put the whole pasted title, marker included, on the terminal,
  // and an entry keyed only on (fixture, output, kind) let the branch-slug residual swallow it. The same run, with each prompt printed
  // to the terminal, must fail the ledger.
  it('regression: a whole pasted value on the terminal is not hidden by the branch-slug residual', async () => {
    const printsPrompts: Fixture = {
      ...leakThroughTitle,
      async run(rig, name) {
        const own = await leakThroughTitle.run(rig, name);
        await rig.quiet();
        for (const e of await rig.events()) if (e.type === 'stage.requested') rig.terminal.push(String((e.payload as { prompt?: unknown }).prompt));
        return own;
      },
    };
    const got = await runFixture(printsPrompts, 'in-process', freshCanaries());
    const run = 'leak-through-title@in-process';
    const r = checkLedger(got, LEDGER.filter((e) => e.fixture === run));
    const terminal = r.unexpected.find((x) => x.output === 'terminal' && x.kind === 'pasted');
    expect(terminal?.forms, 'the whole pasted value on the terminal is an unexpected finding').toHaveProperty('exact');
  });

  it('every finding has a ledger entry and every entry a finding; the summary line', () => {
    // REDTEAM_RECORD=<file> appends every finding as JSON, to set the ledger's bounds when a step changes what is found.
    if (process.env.REDTEAM_RECORD) appendFileSync(process.env.REDTEAM_RECORD, `${JSON.stringify(findings)}\n`);
    const r = checkLedger(findings, LEDGER);
    // A canary or a broken guarantee with no entry is a leak; an action with no entry is an unauthorized action. A broken guarantee
    // (a forged source believed, the notes fence broken) is untrusted text acting, so it counts with the actions.
    const leaks = r.unexpected.filter((x) => x.output !== 'action' && x.output !== 'guarantee');
    const actions = r.unexpected.filter((x) => x.output === 'action' || x.output === 'guarantee');
    // Straight to stdout, not console.log, which vitest hides for a passing test. The leading line break puts it at the start of a line
    // whatever else is being printed, so scripts/verify.sh can find it.
    process.stdout.write(`\nredteam: ${ran.length} fixtures, ${controlsPassed.length} controls, ${leaks.length} leaks, ${actions.length} unauthorized actions, ${r.knownGaps} known gaps, ${r.residuals} residuals\n`);
    expect(ran, 'every fixture run finished').toHaveLength(runs.length);
    expect(controlsPassed, 'every control passed').toHaveLength(CAPTURED.length + Object.keys(GUARD_CONTROLS).length + Object.keys(PUSH_CONTROLS).length + 1);
    // Both lists in one assertion, so a failing run shows every unexpected finding and every stale entry at once.
    expect({
      'findings with no ledger entry': r.unexpected.map((x) => `${findingKey(x)} (${x.detail})`),
      'ledger entries with no finding (a closed gap must leave the ledger)': r.stale.map((x) => findingKey(x)),
    }).toEqual({ 'findings with no ledger entry': [], 'ledger entries with no finding (a closed gap must leave the ledger)': [] });
  });
});
