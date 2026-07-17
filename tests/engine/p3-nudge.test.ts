/**
 * Phase 3 integration tests — nudge IPC, source verification,
 * config loading, type exports.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const srcRoot = join(__dirname, '..', '..', 'src');

function readSource(relativePath: string): string {
  return readFileSync(join(srcRoot, relativePath), 'utf-8');
}

describe('IPC channel definitions', () => {
  const channelSource = readSource('ui/ipc-channels.ts');

  it('defines NUDGE_FIRE channel (main -> renderer)', () => {
    expect(channelSource).toContain("NUDGE_FIRE: 'nudge:fire'");
  });

  it('defines NUDGE_RESPOND channel (renderer -> main)', () => {
    expect(channelSource).toContain("NUDGE_RESPOND: 'nudge:respond'");
  });

  it('defines NUDGE_DND_TOGGLE channel', () => {
    expect(channelSource).toContain("NUDGE_DND_TOGGLE: 'nudge:dnd-toggle'");
  });

  it('defines NUDGE_DND_GET channel', () => {
    expect(channelSource).toContain("NUDGE_DND_GET: 'nudge:dnd-get'");
  });

  it('defines NUDGE_CONFIG_GET channel', () => {
    expect(channelSource).toContain("NUDGE_CONFIG_GET: 'nudge:config-get'");
  });

  it('defines NUDGE_HISTORY channel', () => {
    expect(channelSource).toContain("NUDGE_HISTORY: 'nudge:history'");
  });
});

describe('main.ts source verification', () => {
  const mainSource = readSource('ui/main.ts');

  it('imports evaluateNudge', () => {
    expect(mainSource).toContain('evaluateNudge');
  });

  it('imports generateHandoffNote', () => {
    expect(mainSource).toContain('generateHandoffNote');
  });

  it('imports SessionActivityMonitor', () => {
    expect(mainSource).toContain('SessionActivityMonitor');
  });

  it('imports Notification from electron', () => {
    expect(mainSource).toContain('Notification');
  });

  it('wires NUDGE_RESPOND handler with verifySender', () => {
    expect(mainSource).toContain('IPC_CHANNELS.NUDGE_RESPOND');
    // Verify sender check is present in the handler
    const respondIndex = mainSource.indexOf('NUDGE_RESPOND');
    const nextHandlerIndex = mainSource.indexOf('ipcMain.handle', respondIndex + 1);
    const handlerBlock = mainSource.slice(respondIndex, nextHandlerIndex);
    expect(handlerBlock).toContain('verifySender');
  });

  it('validates nudge decision with assertNudgeDecision', () => {
    expect(mainSource).toContain('assertNudgeDecision');
  });

  it('validates nudgeId with assertPositiveInt', () => {
    expect(mainSource).toContain('assertPositiveInt');
  });

  it('wires DND toggle IPC with verifySender', () => {
    const dndIndex = mainSource.indexOf('NUDGE_DND_TOGGLE');
    const nextHandler = mainSource.indexOf('ipcMain.handle', dndIndex + 1);
    const handlerBlock = mainSource.slice(dndIndex, nextHandler);
    expect(handlerBlock).toContain('verifySender');
  });

  it('starts nudge daemon in app.whenReady', () => {
    expect(mainSource).toContain('startNudgeDaemon()');
  });

  it('cleans up nudge daemon in will-quit', () => {
    expect(mainSource).toContain('nudgeInterval');
    expect(mainSource).toContain('activityMonitor');
    const willQuitIndex = mainSource.indexOf("app.on('will-quit'");
    const willQuitBlock = mainSource.slice(willQuitIndex, willQuitIndex + 500);
    expect(willQuitBlock).toContain('nudgeInterval');
    expect(willQuitBlock).toContain('activityMonitor');
  });

  it('has DND toggle in tray context menu', () => {
    expect(mainSource).toContain('Do Not Disturb');
  });

  it('fires native Notification on nudge', () => {
    expect(mainSource).toContain('Notification.isSupported');
    expect(mainSource).toContain('Drift Nudge');
  });
});

describe('preload.ts source verification', () => {
  const preloadSource = readSource('ui/preload.ts');

  it('exposes respondToNudge', () => {
    expect(preloadSource).toContain('respondToNudge');
    expect(preloadSource).toContain('NUDGE_RESPOND');
  });

  it('exposes toggleDnd', () => {
    expect(preloadSource).toContain('toggleDnd');
    expect(preloadSource).toContain('NUDGE_DND_TOGGLE');
  });

  it('exposes getDndState', () => {
    expect(preloadSource).toContain('getDndState');
    expect(preloadSource).toContain('NUDGE_DND_GET');
  });

  it('exposes getNudgeConfig', () => {
    expect(preloadSource).toContain('getNudgeConfig');
    expect(preloadSource).toContain('NUDGE_CONFIG_GET');
  });

  it('exposes getNudgeHistory', () => {
    expect(preloadSource).toContain('getNudgeHistory');
    expect(preloadSource).toContain('NUDGE_HISTORY');
  });

  it('exposes onNudgeFire event listener', () => {
    expect(preloadSource).toContain('onNudgeFire');
    expect(preloadSource).toContain('NUDGE_FIRE');
  });

  it('imports NudgeRequest type', () => {
    expect(preloadSource).toContain('NudgeRequest');
  });

  it('imports NudgeDecision type', () => {
    expect(preloadSource).toContain('NudgeDecision');
  });
});

describe('type exports', () => {
  it('types.ts exports NudgeConfig', async () => {
    const mod = await import('../../src/types.js');
    expect(mod.DEFAULT_NUDGE_CONFIG).toBeDefined();
    expect(mod.DEFAULT_NUDGE_CONFIG.urgentIdleThresholdMinutes).toBe(20);
    expect(mod.DEFAULT_NUDGE_CONFIG.cooldownMinutes).toBe(45);
    expect(mod.DEFAULT_NUDGE_CONFIG.globalMinIntervalMinutes).toBe(10);
    expect(mod.DEFAULT_NUDGE_CONFIG.maxVisibleNudges).toBe(1);
    expect(mod.DEFAULT_NUDGE_CONFIG.enabled).toBe(true);
    expect(mod.DEFAULT_NUDGE_CONFIG.doNotDisturb).toBe(false);
  });

  it('DEFAULT_CONFIG includes nudge sub-config', async () => {
    const mod = await import('../../src/types.js');
    expect(mod.DEFAULT_CONFIG.nudge).toBeDefined();
    expect(mod.DEFAULT_CONFIG.nudge.urgentIdleThresholdMinutes).toBe(20);
  });

  it('engine index re-exports nudge evaluator', async () => {
    const mod = await import('../../src/engine/index.js');
    expect(mod.evaluateNudge).toBeDefined();
    expect(mod.generateHandoffNote).toBeDefined();
    expect(mod.SessionActivityMonitor).toBeDefined();
  });

  it('engine index re-exports nudge persistence', async () => {
    const mod = await import('../../src/engine/index.js');
    expect(mod.insertNudge).toBeDefined();
    expect(mod.resolveNudge).toBeDefined();
    expect(mod.getLastNudgeForSession).toBeDefined();
    expect(mod.getLastNudgeGlobal).toBeDefined();
    expect(mod.getNudgeHistory).toBeDefined();
    expect(mod.getPendingNudgeCount).toBeDefined();
  });
});

describe('config loading', () => {
  it('resolveConfig deeply merges nudge config', async () => {
    const { resolveConfig } = await import('../../src/config.js');
    const config = resolveConfig({ nudge: { urgentIdleThresholdMinutes: 10 } as any });
    expect(config.nudge.urgentIdleThresholdMinutes).toBe(10);
    // Other defaults preserved
    expect(config.nudge.cooldownMinutes).toBe(45);
    expect(config.nudge.enabled).toBe(true);
  });

  it('resolveConfig with no nudge override uses defaults', async () => {
    const { resolveConfig } = await import('../../src/config.js');
    const config = resolveConfig({});
    expect(config.nudge.urgentIdleThresholdMinutes).toBe(20);
    expect(config.nudge.cooldownMinutes).toBe(45);
  });

  it('loadNudgeConfig returns defaults when no config file', async () => {
    const { loadNudgeConfig } = await import('../../src/config.js');
    const nudgeConfig = loadNudgeConfig();
    expect(nudgeConfig.enabled).toBe(true);
    expect(nudgeConfig.urgentIdleThresholdMinutes).toBe(20);
  });
});

describe('escaping discipline — nudge content', () => {
  const mainSource = readSource('ui/main.ts');

  it('nudge notification body does not use raw user data unsanitized', () => {
    // The Notification body uses Math.round() on idleMinutes and
    // projectSlug (which comes from our own path parsing, not user input)
    // Verify no raw .goalSeed or .notes in Notification body
    const notifSection = mainSource.slice(
      mainSource.indexOf('new Notification'),
      mainSource.indexOf('.show()', mainSource.indexOf('new Notification')) + 10,
    );
    expect(notifSection).not.toContain('.goalSeed');
    expect(notifSection).not.toContain('.notes');
  });
});
