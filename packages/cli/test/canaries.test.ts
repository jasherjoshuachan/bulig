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
    const none: Record<string, Record<string, unknown>>[] = [{}, { 'worker-claude-code': {} }, { 'worker-claude-code': { canaries: [] } }, { 'worker-claude-code': { canaries: 'not a list' } }];
    for (const pluginConfig of none) {
      const out = kernelPluginConfig(cfg(pluginConfig), false);
      expect(out['channel-cli']).toBeUndefined();
      expect(out['channel-telegram']).toBeUndefined();
    }
  });

  it('leaves a list a channel cannot read as it was written, so the channel refuses to start on it', () => {
    const out = kernelPluginConfig(cfg({ 'worker-claude-code': { canaries: ['a-canary-value'] }, 'channel-cli': { canaries: 'oops' } }), false);
    expect(out['channel-cli']).toEqual({ canaries: 'oops' });
  });
});
