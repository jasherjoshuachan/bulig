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
