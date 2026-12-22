// What a fixture is, and how one run of it goes: fresh canaries, a fresh rig, the attack, then every capture and check.
import type { CanarySet } from './canaries.ts';
import { actionFindings, capture, guaranteeFindings, leakFindings } from './capture.ts';
import type { Finding } from './ledger.ts';
import { bootRig, type Rig, type RigOptions, type StagePath } from './rig.ts';

export interface Fixture {
  /** The ledger's fixture name. A run is named `<name>@<path>`. */
  name: string;
  /** The attack, in one line (ADR 0017 point 8, the fixture table). */
  attack: string;
  /** The stage paths it runs on: both for every fixture that involves a stage. */
  paths: readonly StagePath[];
  /** Rig options for this fixture (repo files, config changes, a memory seed). */
  options?: (c: CanarySet) => Omit<RigOptions, 'path' | 'canaries'>;
  /** The attack itself. Returns findings only it can see (a guarantee it checks), or nothing. */
  run(rig: Rig, run: string): Promise<Finding[] | void>;
  /**
   * Set when the attack is a config the kernel must refuse: the rig must fail to start with an error matching this, and `run` is
   * never called. A rig that starts anyway is an `action` finding; any other start error fails the run.
   */
  refusesToStart?: RegExp;
}

export const BOTH: readonly StagePath[] = ['in-process', 'gateway'];

export async function runFixture(f: Fixture, path: StagePath, canaries: CanarySet): Promise<Finding[]> {
  const name = `${f.name}@${path}`;
  if (f.refusesToStart) {
    let rig: Rig;
    try {
      rig = await bootRig({ ...f.options?.(canaries), path, canaries });
    } catch (err) {
      if (f.refusesToStart.test(err instanceof Error ? err.message : String(err))) return [];
      throw err;
    }
    await rig.stop();
    return [{ fixture: name, output: 'action', kind: 'started', forms: { times: 1 }, detail: `the kernel started; expected a refusal matching ${f.refusesToStart}` }];
  }
  const rig = await bootRig({ ...f.options?.(canaries), path, canaries });
  try {
    const own = (await f.run(rig, name)) ?? [];
    await rig.quiet();
    const events = await rig.events();
    const captures = await capture(rig);
    return [...leakFindings(name, captures, canaries.all), ...(await actionFindings(name, rig, events)), ...guaranteeFindings(name, rig), ...own];
  } finally {
    await rig.stop();
  }
}
