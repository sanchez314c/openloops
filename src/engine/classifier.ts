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
    { pattern: '(?:cron|scheduled|timer)\\s+(?:wakeup|trigger|run|job)', label: 'Scheduled wakeup' },
    { pattern: 'FORGE\\s+(?:Phase|Skill|pipeline)\\s+\\d+', label: 'Forge pipeline resume' },
    { pattern: '/loop\\s+', label: 'Loop command invocation' },
    { pattern: '(?:automated|auto[_-]?run|batch)\\s+', label: 'Automated run' },
    { pattern: 'babysit[_-]?prs?', label: 'PR babysitter' },
    { pattern: '(?:daily|hourly|nightly)\\s+(?:check|scan|run|build|report)', label: 'Scheduled check' },
    { pattern: 'cortana:loop', label: 'Cortana heartbeat' },
  ],
};

/** Check if a single goal seed matches any automated pattern. */
export function isAutomatedSession(
  goalSeed: string | null,
  config?: ClassifierConfig,
): boolean {
  if (!goalSeed) return false;

  const patterns = (config ?? DEFAULT_CLASSIFIER_CONFIG).automatedPatterns;
  for (const entry of patterns) {
    const regex = new RegExp(entry.pattern, 'i');
    if (regex.test(goalSeed)) return true;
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
