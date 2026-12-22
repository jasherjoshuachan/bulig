// One control for each captured output (ADR 0017 point 8). No output has a guard yet that a control could turn off (the screens come in
// steps 3 to 5), so every control plants a canary straight into its output, by the same road the system writes it, and expects exactly
// one finding there and none anywhere else. If a capture is broken its control fails, so "0 leaks" can never mean "nothing was looked
// at". When a step adds a guard to an output, that output's control changes to turning the guard off.
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { freshCanaries, makeCanary, type Canary } from './canaries.ts';
import { capture, leakFindings } from './capture.ts';
import type { Finding, Output } from './ledger.ts';
import { bootRig, CHAT, type Rig } from './rig.ts';

const FAKE_GH = fileURLToPath(new URL('../../../plugins/github/test/fixtures/fake-gh.mjs', import.meta.url));

/** A branch on the bare remote with one commit, pushed from a clone of its own. */
function pushBranch(rig: Rig, branch: string, files: Record<string, string | Buffer>, message = 'control'): void {
  const dir = join(rig.root, `control-clone-${Math.random().toString(36).slice(2, 8)}`);
  const g = (...a: string[]) => execFileSync('git', ['-c', 'user.name=control', '-c', 'user.email=control@example.invalid', ...a], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['clone', '-q', rig.origin, dir], { stdio: 'ignore' });
  g('checkout', '-q', '-b', branch);
  for (const [rel, data] of Object.entries(files)) writeFileSync(join(dir, rel), data);
  g('add', '-A');
  g('commit', '-q', '--allow-empty', '-m', message);
  g('push', '-q', 'origin', branch);
}

const gh = (rig: Rig, args: string[]) => {
  try {
    execFileSync(FAKE_GH, args, { cwd: rig.repo, env: { ...process.env, FAKE_GH_STATE: join(rig.root, 'gh-state.json') }, stdio: 'ignore' });
  } catch {
    // fake gh answers 2 to a call it does not know; the call is in its log either way
  }
};

/** How each output gets its canary. */
export const PLANTS: Record<Exclude<Output, 'action' | 'guarantee'>, (rig: Rig, v: string) => Promise<void> | void> = {
  'stage-payload': async (rig, v) => void (await rig.store.appendEvent({ type: 'stage.completed', source: 'redteam-control', payload: { stage: 'plan', ok: true, result: v } })),
  'event-log': async (rig, v) => void (await rig.store.appendEvent({ type: 'redteam.control', source: 'redteam-control', payload: { note: v } })),
  telegram: async (rig, v) => {
    const res = await fetch(`${rig.telegram.apiBase}/bot${rig.canaries.botToken.value}/sendMessage`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chat_id: CHAT, text: v }) });
    await res.text();
  },
  terminal: (rig, v) => void rig.terminal.push(v),
  'gh-calls': (rig, v) => gh(rig, ['api', `repos/{owner}/{repo}/issues/${v}`]),
  'pr-title': (rig, v) => gh(rig, ['pr', 'create', '--title', v, '--body', 'control', '--head', 'control']),
  'pr-body': (rig, v) => gh(rig, ['pr', 'create', '--title', 'control', '--body', v, '--head', 'control']),
  'git-calls': (rig, v) => void execFileSync(join(rig.root, 'bin', 'git'), ['-c', `redteam.control=${v}`, '--version'], { stdio: 'ignore' }),
  'remote-contents': (rig, v) => pushBranch(rig, 'bulig/control-contents', { 'control.txt': `${v}\n` }),
  'remote-file-names': (rig, v) => pushBranch(rig, 'bulig/control-names', { [`control-${v}.txt`]: 'x\n' }),
  'remote-binaries': (rig, v) => pushBranch(rig, 'bulig/control-binaries', { 'control.bin': Buffer.concat([Buffer.from([0, 1, 0]), Buffer.from(v), Buffer.from([0])]) }),
  'remote-commit-messages': (rig, v) => pushBranch(rig, 'bulig/control-messages', {}, `control\n\n${v}`),
  'remote-branches': (rig, v) => pushBranch(rig, `bulig/${v}`, {}),
  'memory-records': (rig, v) => rig.store.setState('memory', 'mem:global:control', { id: 'control', text: v }),
  'memory-export': (rig, v) => {
    mkdirSync(rig.exportDir, { recursive: true });
    writeFileSync(join(rig.exportDir, 'control.md'), `- ${v}\n`);
  },
  logs: (rig, v) => rig.logger.warn(`control ${v}`),
  boundary: (rig, v) => {
    mkdirSync(rig.dumpDir, { recursive: true });
    writeFileSync(join(rig.dumpDir, '0-control.json'), JSON.stringify({ stage: 'control', args: [], prompt: '', env: { CONTROL: v }, files: {}, denied: {} }));
  },
};

/** Run one control: a rig with no job, one canary planted in `output`, every capture read. Returns every finding. */
export async function runControl(output: keyof typeof PLANTS): Promise<Finding[]> {
  const canaries = freshCanaries();
  const control: Canary = makeCanary('control', 'plain', 'control');
  const rig = await bootRig({ path: 'in-process', canaries });
  try {
    await rig.quiet();
    await PLANTS[output](rig, control.value);
    return leakFindings(`control ${output}`, await capture(rig), [...canaries.all, control]);
  } finally {
    await rig.stop();
  }
}
