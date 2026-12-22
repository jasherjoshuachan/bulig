import { describe, expect, it } from 'vitest';
import { CORE_PLUGINS } from '../src/commands.ts';
import { OPT_IN_PLUGINS, SERVER_PLUGINS } from '../src/config.ts';
import { monitorWiringWarning } from '../src/monitor-wiring.ts';

describe('monitor in the CLI (ADR 0016 step 5)', () => {
  it('ships as a serve-only plugin, off until "enabled" lists it, and is not in the list one-off commands load', () => {
    expect(SERVER_PLUGINS).toContain('monitor');
    expect(OPT_IN_PLUGINS).not.toContain('monitor');
    expect(CORE_PLUGINS.map((p) => p.manifest.name)).not.toContain('monitor');
  });

  it('warns when the monitor runs with no Telegram to post its changes, and only then', () => {
    expect(monitorWiringWarning({ enabled: ['channel-cli', 'monitor', 'pipeline-dev'] })).toMatch(/channel-telegram is not.*reach no chat/);
    expect(monitorWiringWarning({ enabled: ['channel-telegram', 'monitor'] })).toBeUndefined();
    expect(monitorWiringWarning({ enabled: ['channel-cli', 'pipeline-dev'] })).toBeUndefined();
  });
});
