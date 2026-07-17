/**
 * NudgeEvaluator table tests — every rule is tested with pure inputs.
 *
 * Rules covered:
 * 1. DND suppresses
 * 2. Disabled suppresses
 * 3. No urgent loops -> never
 * 4. Max visible nudges -> don't fire
 * 5. Global rate limit
 * 6a. Activity IN urgent session -> skip
 * 6b. Not idle enough -> skip
 * 6c. Per-session cooldown -> skip
 * 6d. Activity elsewhere -> fire
 * 7. No qualified loop -> don't fire
 * + Multi-loop priority (most idle first)
 * + Handoff note generation
 */

import { describe, it, expect } from 'vitest';
import { evaluateNudge, generateHandoffNote } from '../../src/engine/nudge-evaluator.js';
import type { EvalLoop, EvalState } from '../../src/engine/nudge-evaluator.js';
import type { NudgeConfig, NudgeRecord } from '../../src/types.js';
import { DEFAULT_NUDGE_CONFIG } from '../../src/types.js';

function makeConfig(overrides?: Partial<NudgeConfig>): NudgeConfig {
  return { ...DEFAULT_NUDGE_CONFIG, ...overrides };
}

function makeLoop(overrides?: Partial<EvalLoop>): EvalLoop {
  return {
    tool: 'claude',
    sessionId: 'loop-1',
    projectSlug: 'test-project',
    goalSeed: 'Build the thing',
    idleMinutes: 30,
    ...overrides,
  };
}

function makeNudgeRecord(overrides?: Partial<NudgeRecord>): NudgeRecord {
  return {
    id: 1,
    tool: 'claude',
    sessionId: 'loop-1',
    firedAt: new Date(Date.now() - 60 * 60_000).toISOString(), // 60min ago
    decision: null,
    decidedAt: null,
    handoffNote: null,
    ...overrides,
  };
}

function makeState(overrides?: Partial<EvalState>): EvalState {
  return {
    urgentLoops: [makeLoop()],
    activityLocus: {
      tool: 'claude',
      sessionId: 'other-session',
      projectSlug: 'tangent-project',
      goalSeed: 'Fix the bug',
    },
    lastNudgePerSession: new Map(),
    lastNudgeGlobal: null,
    pendingNudgeCount: 0,
    now: new Date().toISOString(),
    ...overrides,
  };
}

describe('NudgeEvaluator', () => {
  describe('Rule 1: DND suppresses', () => {
    it('never fires when DND is active', () => {
      const config = makeConfig({ doNotDisturb: true });
      const result = evaluateNudge(config, makeState());
      expect(result.shouldFire).toBe(false);
      expect(result.reason).toContain('Do-not-disturb');
    });
  });

  describe('Rule 2: disabled suppresses', () => {
    it('never fires when disabled', () => {
      const config = makeConfig({ enabled: false });
      const result = evaluateNudge(config, makeState());
      expect(result.shouldFire).toBe(false);
      expect(result.reason).toContain('disabled');
    });
  });

  describe('Rule 3: no urgent loops -> never', () => {
    it('never fires with empty urgent loops array', () => {
      const result = evaluateNudge(makeConfig(), makeState({ urgentLoops: [] }));
      expect(result.shouldFire).toBe(false);
      expect(result.reason).toContain('No urgent loops');
    });
  });

  describe('Rule 4: max visible nudges', () => {
    it('does not fire at max pending nudges', () => {
      const result = evaluateNudge(
        makeConfig({ maxVisibleNudges: 1 }),
        makeState({ pendingNudgeCount: 1 }),
      );
      expect(result.shouldFire).toBe(false);
      expect(result.reason).toContain('max visible');
    });

    it('fires when below max', () => {
      const result = evaluateNudge(
        makeConfig({ maxVisibleNudges: 2 }),
        makeState({ pendingNudgeCount: 1 }),
      );
      expect(result.shouldFire).toBe(true);
    });
  });

  describe('Rule 5: global rate limit', () => {
    it('suppresses when last nudge was too recent', () => {
      const now = new Date();
      const fiveMinAgo = new Date(now.getTime() - 5 * 60_000).toISOString();
      const result = evaluateNudge(
        makeConfig({ globalMinIntervalMinutes: 10 }),
        makeState({
          lastNudgeGlobal: makeNudgeRecord({ firedAt: fiveMinAgo }),
          now: now.toISOString(),
        }),
      );
      expect(result.shouldFire).toBe(false);
      expect(result.reason).toContain('Global rate limit');
    });

    it('fires when enough time has passed', () => {
      const now = new Date();
      const fifteenMinAgo = new Date(now.getTime() - 15 * 60_000).toISOString();
      const result = evaluateNudge(
        makeConfig({ globalMinIntervalMinutes: 10 }),
        makeState({
          lastNudgeGlobal: makeNudgeRecord({ firedAt: fifteenMinAgo }),
          now: now.toISOString(),
        }),
      );
      expect(result.shouldFire).toBe(true);
    });
  });

  describe('Rule 6a: activity IN urgent session -> skip', () => {
    it('does not nudge when user is active in the urgent session', () => {
      const loop = makeLoop({ tool: 'claude', sessionId: 'urgent-1' });
      const result = evaluateNudge(
        makeConfig(),
        makeState({
          urgentLoops: [loop],
          activityLocus: {
            tool: 'claude',
            sessionId: 'urgent-1',
            projectSlug: 'project',
            goalSeed: null,
          },
        }),
      );
      expect(result.shouldFire).toBe(false);
      expect(result.reason).toContain('active, under threshold, or on cooldown');
    });
  });

  describe('Rule 6b: not idle enough -> skip', () => {
    it('does not nudge when loop is below idle threshold', () => {
      const loop = makeLoop({ idleMinutes: 5 }); // Below 20min default
      const result = evaluateNudge(
        makeConfig({ urgentIdleThresholdMinutes: 20 }),
        makeState({ urgentLoops: [loop] }),
      );
      expect(result.shouldFire).toBe(false);
    });

    it('fires when loop meets threshold exactly', () => {
      const loop = makeLoop({ idleMinutes: 20 });
      const result = evaluateNudge(
        makeConfig({ urgentIdleThresholdMinutes: 20 }),
        makeState({ urgentLoops: [loop] }),
      );
      expect(result.shouldFire).toBe(true);
    });
  });

  describe('Rule 6c: per-session cooldown', () => {
    it('suppresses when session is on cooldown (decision-based)', () => {
      const now = new Date();
      const tenMinAgo = new Date(now.getTime() - 10 * 60_000).toISOString();
      const loop = makeLoop();
      const lastNudge = makeNudgeRecord({
        tool: 'claude',
        sessionId: 'loop-1',
        firedAt: new Date(now.getTime() - 20 * 60_000).toISOString(),
        decision: 'dismissed',
        decidedAt: tenMinAgo,
      });

      const perSession = new Map<string, NudgeRecord>();
      perSession.set('claude:loop-1', lastNudge);

      const result = evaluateNudge(
        makeConfig({ cooldownMinutes: 45 }),
        makeState({
          urgentLoops: [loop],
          lastNudgePerSession: perSession,
          now: now.toISOString(),
        }),
      );
      expect(result.shouldFire).toBe(false);
    });

    it('fires after cooldown expires', () => {
      const now = new Date();
      const sixtyMinAgo = new Date(now.getTime() - 60 * 60_000).toISOString();
      const loop = makeLoop();
      const lastNudge = makeNudgeRecord({
        tool: 'claude',
        sessionId: 'loop-1',
        decidedAt: sixtyMinAgo,
        decision: 'dismissed',
      });

      const perSession = new Map<string, NudgeRecord>();
      perSession.set('claude:loop-1', lastNudge);

      const result = evaluateNudge(
        makeConfig({ cooldownMinutes: 45 }),
        makeState({
          urgentLoops: [loop],
          lastNudgePerSession: perSession,
          now: now.toISOString(),
        }),
      );
      expect(result.shouldFire).toBe(true);
    });

    it('uses firedAt for cooldown when no decision recorded', () => {
      const now = new Date();
      const fiveMinAgo = new Date(now.getTime() - 5 * 60_000).toISOString();
      const loop = makeLoop();
      const lastNudge = makeNudgeRecord({
        tool: 'claude',
        sessionId: 'loop-1',
        firedAt: fiveMinAgo,
        decision: null,
        decidedAt: null,
      });

      const perSession = new Map<string, NudgeRecord>();
      perSession.set('claude:loop-1', lastNudge);

      const result = evaluateNudge(
        makeConfig({ cooldownMinutes: 45 }),
        makeState({
          urgentLoops: [loop],
          lastNudgePerSession: perSession,
          now: now.toISOString(),
        }),
      );
      expect(result.shouldFire).toBe(false);
    });
  });

  describe('Rule 6d: activity elsewhere -> fire', () => {
    it('fires when urgent loop idle and activity is in different session', () => {
      const result = evaluateNudge(makeConfig(), makeState());
      expect(result.shouldFire).toBe(true);
      expect(result.nudge).not.toBeNull();
      expect(result.nudge!.urgentLoop.sessionId).toBe('loop-1');
      expect(result.nudge!.activeSession?.sessionId).toBe('other-session');
    });

    it('does NOT fire when no activity detected (null locus)', () => {
      const result = evaluateNudge(
        makeConfig(),
        makeState({ activityLocus: null }),
      );
      // Finding #5: null locus = no confirmed drift, don't fire
      expect(result.shouldFire).toBe(false);
      expect(result.reason).toContain('No activity detected');
    });
  });

  describe('multi-loop priority (most idle first)', () => {
    it('picks the most idle loop', () => {
      const loop1 = makeLoop({ sessionId: 'loop-1', idleMinutes: 25 });
      const loop2 = makeLoop({ sessionId: 'loop-2', idleMinutes: 60 });
      const loop3 = makeLoop({ sessionId: 'loop-3', idleMinutes: 40 });

      const result = evaluateNudge(
        makeConfig(),
        makeState({ urgentLoops: [loop1, loop2, loop3] }),
      );
      expect(result.shouldFire).toBe(true);
      expect(result.nudge!.urgentLoop.sessionId).toBe('loop-2');
    });

    it('skips cooled-down most-idle, fires next', () => {
      const now = new Date();
      const fiveMinAgo = new Date(now.getTime() - 5 * 60_000).toISOString();
      const loop1 = makeLoop({ sessionId: 'loop-1', idleMinutes: 60 });
      const loop2 = makeLoop({ sessionId: 'loop-2', idleMinutes: 40 });

      const perSession = new Map<string, NudgeRecord>();
      perSession.set('claude:loop-1', makeNudgeRecord({
        sessionId: 'loop-1',
        firedAt: fiveMinAgo,
      }));

      const result = evaluateNudge(
        makeConfig({ cooldownMinutes: 45 }),
        makeState({
          urgentLoops: [loop1, loop2],
          lastNudgePerSession: perSession,
          now: now.toISOString(),
        }),
      );
      expect(result.shouldFire).toBe(true);
      expect(result.nudge!.urgentLoop.sessionId).toBe('loop-2');
    });
  });

  describe('Rule 7: no qualified loop', () => {
    it('returns false when all loops are on cooldown', () => {
      const now = new Date();
      const fiveMinAgo = new Date(now.getTime() - 5 * 60_000).toISOString();
      const loop = makeLoop();

      const perSession = new Map<string, NudgeRecord>();
      perSession.set('claude:loop-1', makeNudgeRecord({ firedAt: fiveMinAgo }));

      const result = evaluateNudge(
        makeConfig({ cooldownMinutes: 45 }),
        makeState({
          urgentLoops: [loop],
          lastNudgePerSession: perSession,
          now: now.toISOString(),
        }),
      );
      expect(result.shouldFire).toBe(false);
      expect(result.reason).toContain('on cooldown');
    });
  });

  describe('nudge request shape', () => {
    it('includes urgentLoop and activeSession details', () => {
      const result = evaluateNudge(makeConfig(), makeState());
      expect(result.shouldFire).toBe(true);
      const nudge = result.nudge!;
      expect(nudge.urgentLoop.tool).toBe('claude');
      expect(nudge.urgentLoop.projectSlug).toBe('test-project');
      expect(nudge.urgentLoop.goalSeed).toBe('Build the thing');
      expect(nudge.urgentLoop.idleMinutes).toBe(30);
      expect(nudge.activeSession?.tool).toBe('claude');
      expect(nudge.activeSession?.projectSlug).toBe('tangent-project');
      expect(nudge.reason).toContain('idle');
    });

    it('fires with all defaults and a fresh state', () => {
      // Verify default thresholds work: 20min threshold, 30min idle -> fires
      const config = makeConfig(); // all defaults
      const state = makeState(); // 30min idle loop, activity elsewhere
      const result = evaluateNudge(config, state);
      expect(result.shouldFire).toBe(true);
    });
  });

  describe('config boundary values', () => {
    it('respects custom urgentIdleThresholdMinutes', () => {
      const loop = makeLoop({ idleMinutes: 10 });
      const lowThreshold = evaluateNudge(
        makeConfig({ urgentIdleThresholdMinutes: 5 }),
        makeState({ urgentLoops: [loop] }),
      );
      expect(lowThreshold.shouldFire).toBe(true);

      const highThreshold = evaluateNudge(
        makeConfig({ urgentIdleThresholdMinutes: 15 }),
        makeState({ urgentLoops: [loop] }),
      );
      expect(highThreshold.shouldFire).toBe(false);
    });

    it('respects maxVisibleNudges = 0 (never fire)', () => {
      const result = evaluateNudge(
        makeConfig({ maxVisibleNudges: 0 }),
        makeState(),
      );
      expect(result.shouldFire).toBe(false);
    });
  });
});

describe('generateHandoffNote', () => {
  it('generates note with project and goal', () => {
    const note = generateHandoffNote({
      projectSlug: 'my-project',
      goalSeed: 'Implement authentication',
    });
    expect(note).toContain('my-project');
    expect(note).toContain('Implement authentication');
    expect(note).toContain('Parked at:');
    expect(note).toContain('urgent loop');
  });

  it('generates note without goal', () => {
    const note = generateHandoffNote({
      projectSlug: 'side-project',
      goalSeed: null,
    });
    expect(note).toContain('side-project');
    expect(note).not.toContain('Goal:');
    expect(note).toContain('Parked at:');
  });

  it('handles null active session', () => {
    const note = generateHandoffNote(null);
    expect(note).toContain('No active session');
  });
});
