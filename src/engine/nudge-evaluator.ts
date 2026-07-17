/**
 * NudgeEvaluator — pure-function nudge decision engine.
 *
 * Inputs: urgent loops with idle times, current activity locus,
 * cooldown/DND state, rate-limit state.
 * Output: whether to fire a nudge, and for which loop.
 *
 * Every rule is table-testable with no side effects.
 */

import type {
  AgentTool,
  NudgeConfig,
  NudgeEvalResult,
  NudgeRecord,
} from '../types.js';

/** Minimal loop info needed for evaluation. */
export interface EvalLoop {
  tool: AgentTool;
  sessionId: string;
  projectSlug: string;
  goalSeed: string | null;
  /** Minutes since last activity in this session. */
  idleMinutes: number;
}

/** Minimal representation of where activity is happening. */
export interface ActivityLocus {
  tool: AgentTool;
  sessionId: string;
  projectSlug: string;
  goalSeed: string | null;
}

/** State snapshot for evaluation (no DB dependency). */
export interface EvalState {
  /** All loops currently marked urgent. */
  urgentLoops: EvalLoop[];
  /** Where the user is currently active, if detectable. Null = no recent activity. */
  activityLocus: ActivityLocus | null;
  /** Most recent nudge per session key ("tool:sessionId" -> NudgeRecord). */
  lastNudgePerSession: Map<string, NudgeRecord>;
  /** Most recent nudge globally. */
  lastNudgeGlobal: NudgeRecord | null;
  /** Number of currently pending (unresolved) nudges. */
  pendingNudgeCount: number;
  /** Current timestamp (ISO) for deterministic testing. */
  now: string;
}

function sessionKey(tool: string, sessionId: string): string {
  return `${tool}:${sessionId}`;
}

/**
 * Evaluate whether a nudge should fire.
 *
 * Rules (in priority order):
 * 1. DND on -> never fire
 * 2. Nudges disabled -> never fire
 * 3. No urgent loops -> never fire
 * 4. Already at max visible nudges -> don't fire
 * 5. Global rate limit: if last nudge fired < globalMinIntervalMinutes ago -> don't fire
 * 6. For each urgent loop (most idle first):
 *    a. If activity is IN this urgent session -> skip (user is working on it)
 *    b. If idle < urgentIdleThresholdMinutes -> skip (not idle enough)
 *    c. If per-session cooldown active -> skip
 *    d. If activity is elsewhere (or no activity) -> fire
 * 7. No loop qualified -> don't fire
 */
export function evaluateNudge(
  config: NudgeConfig,
  state: EvalState,
): NudgeEvalResult {
  const noFire = (reason: string): NudgeEvalResult => ({
    shouldFire: false,
    nudge: null,
    reason,
  });

  // Rule 1: DND
  if (config.doNotDisturb) {
    return noFire('Do-not-disturb is active');
  }

  // Rule 2: Disabled
  if (!config.enabled) {
    return noFire('Nudge daemon is disabled');
  }

  // Rule 3: No urgent loops
  if (state.urgentLoops.length === 0) {
    return noFire('No urgent loops');
  }

  // Rule 4: Max visible nudges
  if (state.pendingNudgeCount >= config.maxVisibleNudges) {
    return noFire(`Already at max visible nudges (${config.maxVisibleNudges})`);
  }

  // Rule 5: Global rate limit
  if (state.lastNudgeGlobal) {
    const lastFiredMs = Date.parse(state.lastNudgeGlobal.firedAt);
    const nowMs = Date.parse(state.now);
    const elapsedMinutes = (nowMs - lastFiredMs) / 60_000;
    if (elapsedMinutes < config.globalMinIntervalMinutes) {
      return noFire(
        `Global rate limit: ${elapsedMinutes.toFixed(1)}m since last nudge, need ${config.globalMinIntervalMinutes}m`,
      );
    }
  }

  // Rule 6: Check each urgent loop (most idle first)
  const sorted = [...state.urgentLoops].sort((a, b) => b.idleMinutes - a.idleMinutes);

  for (const loop of sorted) {
    const key = sessionKey(loop.tool, loop.sessionId);

    // 6a: Activity is IN this session -> skip
    if (
      state.activityLocus &&
      state.activityLocus.tool === loop.tool &&
      state.activityLocus.sessionId === loop.sessionId
    ) {
      continue; // User is working on the urgent loop, no nudge needed
    }

    // 6b: Not idle enough
    if (loop.idleMinutes < config.urgentIdleThresholdMinutes) {
      continue;
    }

    // 6c: Per-session cooldown
    const lastNudge = state.lastNudgePerSession.get(key);
    if (lastNudge) {
      const lastInteractionTime = lastNudge.decidedAt ?? lastNudge.firedAt;
      const lastMs = Date.parse(lastInteractionTime);
      const nowMs = Date.parse(state.now);
      const cooldownElapsed = (nowMs - lastMs) / 60_000;
      if (cooldownElapsed < config.cooldownMinutes) {
        continue;
      }
    }

    // 6d: Fire nudge
    return {
      shouldFire: true,
      nudge: {
        urgentLoop: {
          tool: loop.tool,
          sessionId: loop.sessionId,
          projectSlug: loop.projectSlug,
          goalSeed: loop.goalSeed,
          idleMinutes: loop.idleMinutes,
        },
        activeSession: state.activityLocus
          ? {
              tool: state.activityLocus.tool,
              sessionId: state.activityLocus.sessionId,
              projectSlug: state.activityLocus.projectSlug,
              goalSeed: state.activityLocus.goalSeed,
            }
          : null,
        reason: `Urgent loop "${loop.projectSlug}" idle for ${loop.idleMinutes}m while activity is ${
          state.activityLocus ? `in "${state.activityLocus.projectSlug}"` : 'elsewhere'
        }`,
      },
      reason: 'Urgent loop idle with activity elsewhere',
    };
  }

  // Rule 7: No loop qualified
  return noFire('All urgent loops either active, under threshold, or on cooldown');
}

/**
 * Generate a mechanical handoff note for the current tangent.
 * Used when user chooses "Park" on a nudge.
 */
export function generateHandoffNote(
  activeSession: { projectSlug: string; goalSeed: string | null } | null,
): string {
  if (!activeSession) {
    return 'No active session context available for handoff.';
  }

  const lines: string[] = [];
  lines.push(`Tangent: ${activeSession.projectSlug}`);
  if (activeSession.goalSeed) {
    lines.push(`Goal: ${activeSession.goalSeed}`);
  }
  lines.push(`Parked at: ${new Date().toISOString()}`);
  lines.push('Status: work paused to return to urgent loop');

  return lines.join('\n');
}
