/**
 * Automated session classifier v0 — heuristic pattern matching.
 *
 * Detects automated/cron/heartbeat sessions by matching goal seeds
 * against configurable regex patterns. No LLM involved.
 */

import { readConfigFile } from '../config.js';
import type { Session } from '../types.js';

export interface ClassifierConfig {
  automatedPatterns: Array<{
    pattern: string;   // regex string
    label: string;     // human description
  }>;
}

export const DEFAULT_CLASSIFIER_CONFIG: ClassifierConfig = {
  automatedPatterns: [
    { pattern: 'HEARTBEAT\\s*PULSE', label: 'Heartbeat pulse' },
    // Anchored near start: require the automation keyword to lead the goal
    { pattern: '^\\s*(?:cron|scheduled|timer)\\s+(?:wakeup|trigger|run|job)\\b', label: 'Scheduled wakeup' },
    { pattern: '^\\s*FORGE\\s+(?:Phase|Skill|pipeline)\\s+\\d+', label: 'Forge pipeline resume' },
    { pattern: '^\\s*/loop\\s+', label: 'Loop command invocation' },
    // Word-bounded: "automated run" but not "the automated run button"
    { pattern: '^\\s*(?:automated|auto[_-]?run|batch)\\s+', label: 'Automated run' },
    { pattern: '\\bbabysit[_-]?prs?\\b', label: 'PR babysitter' },
    // Anchored near start to prevent matching "Document nightly build failures"
    { pattern: '^\\s*(?:daily|hourly|nightly)\\s+(?:check|scan|run|build|report)\\b', label: 'Scheduled check' },
    { pattern: '\\bcortana:loop\\b', label: 'Cortana heartbeat' },
  ],
};

/** Maximum goal seed length that will be matched against patterns.
 *  This bounds regex evaluation time as defense against ReDoS. */
export const GOAL_SEED_MATCH_LIMIT = 500;

/** Check if a regex pattern contains nested quantifiers (a+)+, (a*)+, etc.
 *  These are the primary source of catastrophic backtracking. */
export function hasNestedQuantifiers(pattern: string): boolean {
  // Detect patterns like (x+)+, (x*)+, (x{n})+, (x+)*, etc.
  return /\([^)]*[+*}][^)]*\)[+*{]/.test(pattern) ||
         /\([^)]*[+*}]\)[+*{]/.test(pattern);
}

/**
 * Precompile patterns from a config, skipping invalid regexes with a diagnostic.
 * Call once at startup, not per-session.
 */
export function compilePatterns(config: ClassifierConfig): Array<{ re: RegExp; label: string }> {
  const compiled: Array<{ re: RegExp; label: string }> = [];
  for (const entry of config.automatedPatterns) {
    try {
      if (hasNestedQuantifiers(entry.pattern)) {
        console.error(`[classifier] skipping pattern with nested quantifiers (ReDoS risk): "${entry.pattern}"`);
        continue;
      }
      compiled.push({ re: new RegExp(entry.pattern, 'i'), label: entry.label });
    } catch (err) {
      console.error(`[classifier] skipping invalid pattern "${entry.pattern}":`, err);
    }
  }
  return compiled;
}

/** Check if a single goal seed matches any automated pattern. */
export function isAutomatedSession(
  goalSeed: string | null,
  config?: ClassifierConfig,
): boolean {
  if (!goalSeed) return false;

  // Bound goal seed length to prevent ReDoS on pathological inputs
  const bounded = goalSeed.length > GOAL_SEED_MATCH_LIMIT
    ? goalSeed.slice(0, GOAL_SEED_MATCH_LIMIT)
    : goalSeed;

  const patterns = (config ?? DEFAULT_CLASSIFIER_CONFIG).automatedPatterns;
  for (const entry of patterns) {
    try {
      if (hasNestedQuantifiers(entry.pattern)) continue;
      const regex = new RegExp(entry.pattern, 'i');
      if (regex.test(bounded)) return true;
    } catch {
      // Skip invalid patterns at runtime too (defense in depth)
    }
  }
  return false;
}

/** Split sessions into manual and automated buckets. */
export function classifySessions(
  sessions: Session[],
  config?: ClassifierConfig,
): { manual: Session[]; automated: Session[] } {
  const manual: Session[] = [];
  const automated: Session[] = [];

  for (const session of sessions) {
    if (isAutomatedSession(session.goalSeed, config)) {
      automated.push(session);
    } else {
      manual.push(session);
    }
  }

  return { manual, automated };
}

/** Load classifier config from XDG config dir, merging with defaults. */
export function loadClassifierConfig(): ClassifierConfig {
  const userConfig = readConfigFile<Partial<ClassifierConfig>>('classifier.json');

  if (!userConfig) {
    return DEFAULT_CLASSIFIER_CONFIG;
  }

  // Merge: user patterns are appended to defaults
  return {
    automatedPatterns: [
      ...DEFAULT_CLASSIFIER_CONFIG.automatedPatterns,
      ...(userConfig.automatedPatterns ?? []),
    ],
  };
}
