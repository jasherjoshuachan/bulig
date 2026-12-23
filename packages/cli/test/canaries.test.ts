import { describe, expect, it } from 'vitest';
import { kernelPluginConfig } from '../src/commands.ts';
import type { BuligConfig } from '../src/config.ts';

// The canaries are written once, under `worker-claude-code`, and the channels screen their output for them too (ADR 0017 point 5).
const cfg = (pluginConfig: Record<string, Record<string, unknown>>): BuligConfig => ({
  store: { kind: 'sqlite' },
  dbPath: ':memory:',
  enabled: ['channel-cli', 'channel-telegram', 'worker-claude-code', 'pipeline-dev'],
  grants: {},
  pluginConfig,
  eventCapabilities: {},
});

describe('the canaries reach the channels', () => {
  it('copies the worker’s list to both channels, added to any a channel names itself', () => {
    const out = kernelPluginConfig(cfg({ 'worker-claude-code': { canaries: ['a-canary-value', 'b-canary-value'] }, 'channel-telegram': { token: 'x', canaries: ['b-canary-value', 'c-canary-value'] } }), false);
    expect(out['channel-cli']).toEqual({ canaries: ['a-canary-value', 'b-canary-value'] });
    expect(out['channel-telegram']).toEqual({ token: 'x', canaries: ['b-canary-value', 'c-canary-value', 'a-canary-value'] });
    expect(out['worker-claude-code']).toEqual({ canaries: ['a-canary-value', 'b-canary-value'] });
    expect(out['worker-gateway']).toBeUndefined();
  });

  it('adds nothing when there are no canaries, so a config without them is unchanged', () => {
    const none: Record<string, Record<string, unknown>>[] = [{}, { 'worker-claude-code': {} }, { 'worker-claude-code': { canaries: [] } }];
    for (const pluginConfig of none) {
      const out = kernelPluginConfig(cfg(pluginConfig), false);
      expect(out['channel-cli']).toBeUndefined();
      expect(out['channel-telegram']).toBeUndefined();
      expect(out['github']).toBeUndefined();
    }
  });

  it('copies the list to the github plugin too, merged with its own and deduped', () => {
    const only = kernelPluginConfig(cfg({ 'worker-claude-code': { canaries: ['a-canary-value'] } }), false);
    expect(only['github']).toEqual({ canaries: ['a-canary-value'] });
    const both = kernelPluginConfig(cfg({ 'worker-claude-code': { canaries: ['a-canary-value'] }, github: { tokenEnv: 'T', canaries: ['a-canary-value', 'g-canary-value'] } }), false);
    expect(both['github']).toEqual({ tokenEnv: 'T', canaries: ['a-canary-value', 'g-canary-value'] });
  });

  it('stops the start on a bad list in any door’s own config', () => {
    for (const door of ['channel-cli', 'channel-telegram', 'github']) {
      expect(() => kernelPluginConfig(cfg({ 'worker-claude-code': { canaries: ['a-canary-value'] }, [door]: { canaries: 'oops' } }), false)).toThrow(`${door}: canaries must be a list of strings.`);
    }
  });

  it('stops the start on a list that is not a list of strings, instead of switching canary blanking off', () => {
    for (const bad of ['not a list', [1, 'a-canary-value'], { a: 1 }, null]) {
      expect(() => kernelPluginConfig(cfg({ 'worker-claude-code': { canaries: bad } }), false)).toThrow('worker-claude-code: canaries must be a list of strings.');
    }
  });

  it('stops the start on a canary that is empty or under 8 characters, naming its place and never its value', () => {
    for (const list of [[''], ['tiny-1'], ['a-canary-value', '1234567'], ['a-canary-value', 'ééééééé']]) {
      for (const door of ['worker-claude-code', 'channel-cli', 'channel-telegram', 'github']) {
        const pluginConfig = door === 'worker-claude-code' ? { [door]: { canaries: list } } : { 'worker-claude-code': { canaries: ['a-canary-value'] }, [door]: { canaries: list } };
        let msg = '';
        try {
          kernelPluginConfig(cfg(pluginConfig), false);
        } catch (e) {
          msg = (e as Error).message;
        }
        expect(msg, `${door} ${JSON.stringify(list)}`).toMatch(new RegExp(`^${door}: canaries entry [12] is empty or shorter than 8 characters`));
        for (const v of list.filter(Boolean)) expect(msg).not.toContain(v);
      }
    }
  });

  it('takes exactly 8 characters, counting a code point as one', () => {
    expect(() => kernelPluginConfig(cfg({ 'worker-claude-code': { canaries: ['12345678', 'éééééééé', '😀😀😀😀😀😀😀😀'] } }), false)).not.toThrow();
  });
});

// The list written once under `worker-claude-code` has to arrive in the github door and make it refuse (ADR 0017 point 5, step 5): the
// config goes through kernelPluginConfig, and the plugin is started with what comes out, as `bulig` starts it.
describe('the worker’s canary list reaches the github door', () => {
  it('a branch named with a canary listed only under worker-claude-code is refused before any worktree is made', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { execFileSync } = await import('node:child_process');
    const { createKernel } = await import('@bulig/core');
    const { default: github } = await import('@bulig/github');
    const { definePlugin } = await import('@bulig/plugin-sdk');
    const root = mkdtempSync(join(tmpdir(), 'bulig-reach-'));
    try {
      const repo = join(root, 'repo');
      execFileSync('git', ['init', '-q', '-b', 'main', repo]);
      const canary = ['reach', 'canary', 'value', '90417'].join('-');
      const pluginConfig = kernelPluginConfig(cfg({ 'worker-claude-code': { canaries: [canary] }, github: { tokenEnv: 'BULIG_REACH_UNSET' } }), false);
      expect(pluginConfig['github']).toEqual({ tokenEnv: 'BULIG_REACH_UNSET', canaries: [canary] });
      const seen: { type: string; payload: unknown }[] = [];
      let fire: (type: string, payload: unknown, jobId: string) => void = () => {};
      const driver = definePlugin({
        manifest: { name: 'driver', version: '0.1.0', sdk: '1', description: 'test driver', subscribes: ['worktree.ready', 'worktree.failed'], emits: ['worktree.requested'] },
        register(ctx) {
          for (const t of ['worktree.ready', 'worktree.failed']) ctx.on(t, (e) => void seen.push({ type: e.type, payload: e.payload }));
          fire = (type, payload, jobId) => ctx.emit(type, payload, jobId);
        },
      });
      const k = createKernel({
        dbPath: join(root, 'db.sqlite'),
        plugins: [github, driver],
        enabled: ['github', 'driver'],
        grants: { github: ['git.push', 'gh.pr'], driver: [] },
        pluginConfig,
        logger: { debug() {}, info() {}, warn() {}, error() {} },
      });
      await k.start();
      const job = await k.jobs.create({ repo, title: 'x' });
      fire('worktree.requested', { repoPath: repo, branch: `bulig/${canary}` }, job.id);
      for (let i = 0; i < 400 && !seen.length; i++) await new Promise((r) => setTimeout(r, 25));
      expect(seen[0]?.type).toBe('worktree.failed');
      const error = (seen[0]!.payload as { error: string }).error;
      expect(error).toBe("refused by the github door's screen: canary in branch. No worktree was made.");
      expect(error).not.toContain(canary);
      await k.stop();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
