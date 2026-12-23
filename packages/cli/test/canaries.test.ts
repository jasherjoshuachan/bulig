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
});
