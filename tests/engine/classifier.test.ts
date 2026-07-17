/**
 * Classifier tests -- pattern matching, session splitting, config loading.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { Session } from '../../src/types.js';
import type { ClassifierConfig } from '../../src/engine/classifier.js';
import {
  isAutomatedSession,
  classifySessions,
  loadClassifierConfig,
  DEFAULT_CLASSIFIER_CONFIG,
} from '../../src/engine/classifier.js';

/** Build a minimal Session object for testing. */
function makeSession(id: string, goalSeed: string | null, tool: 'claude' | 'codex' | 'opencode' = 'claude'): Session {
  return {
    sessionId: id,
    tool,
    projectPath: '/home/test',
    projectSlug: '-home-test',
    filePath: `/test/${id}.jsonl`,
    lastActivity: '2026-07-17T10:00:00.000Z',
    firstActivity: '2026-07-17T08:00:00.000Z',
    live: false,
    goalSeed,
    latestTodos: null,
    messageCount: 10,
  };
}

// ---------------------------------------------------------------------------
// isAutomatedSession — default pattern matching
// ---------------------------------------------------------------------------
describe('isAutomatedSession / default patterns', () => {
  it('detects HEARTBEAT PULSE', () => {
    expect(isAutomatedSession('HEARTBEAT PULSE — checking systems')).toBe(true);
  });

  it('detects HEARTBEAT\tPULSE (tab separator)', () => {
    expect(isAutomatedSession('HEARTBEAT\tPULSE')).toBe(true);
  });

  it('detects cron wakeup', () => {
    expect(isAutomatedSession('cron wakeup for daily build')).toBe(true);
  });

  it('detects scheduled trigger', () => {
    expect(isAutomatedSession('scheduled trigger for pipeline')).toBe(true);
  });

  it('detects timer run', () => {
    expect(isAutomatedSession('timer run at midnight')).toBe(true);
  });

  it('detects FORGE Phase with number', () => {
    expect(isAutomatedSession('FORGE Phase 12 — security audit')).toBe(true);
  });

  it('detects FORGE Skill with number', () => {
    expect(isAutomatedSession('FORGE Skill 33 ship')).toBe(true);
  });

  it('detects FORGE pipeline with number', () => {
    expect(isAutomatedSession('FORGE pipeline 7 build step')).toBe(true);
  });

  it('detects /loop command', () => {
    expect(isAutomatedSession('/loop 5m check deployment')).toBe(true);
  });

  it('detects automated run', () => {
    expect(isAutomatedSession('automated scan of repos')).toBe(true);
  });

  it('detects auto-run', () => {
    expect(isAutomatedSession('auto-run nightly tests')).toBe(true);
  });

  it('detects auto_run', () => {
    expect(isAutomatedSession('auto_run validation')).toBe(true);
  });

  it('detects batch processing', () => {
    expect(isAutomatedSession('batch processing of CSV files')).toBe(true);
  });

  it('detects babysit-prs', () => {
    expect(isAutomatedSession('babysit-prs until merged')).toBe(true);
  });

  it('detects babysit_pr (singular)', () => {
    expect(isAutomatedSession('babysit_pr #42')).toBe(true);
  });

  it('detects daily check', () => {
    expect(isAutomatedSession('daily check on production')).toBe(true);
  });

  it('detects hourly scan', () => {
    expect(isAutomatedSession('hourly scan for errors')).toBe(true);
  });

  it('detects nightly build', () => {
    expect(isAutomatedSession('nightly build and test')).toBe(true);
  });

  it('detects cortana:loop', () => {
    expect(isAutomatedSession('cortana:loop idle heartbeat')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// isAutomatedSession — case insensitivity
// ---------------------------------------------------------------------------
describe('isAutomatedSession / case insensitivity', () => {
  it('matches uppercase CRON WAKEUP', () => {
    expect(isAutomatedSession('CRON WAKEUP for builds')).toBe(true);
  });

  it('matches mixed case Scheduled Trigger', () => {
    expect(isAutomatedSession('Scheduled Trigger nightly')).toBe(true);
  });

  it('matches lowercase heartbeat pulse', () => {
    expect(isAutomatedSession('heartbeat pulse check')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// isAutomatedSession — negative cases
// ---------------------------------------------------------------------------
describe('isAutomatedSession / non-automated', () => {
  it('returns false for null goalSeed', () => {
    expect(isAutomatedSession(null)).toBe(false);
  });

  it('returns false for regular development goal', () => {
    expect(isAutomatedSession('Build the new user dashboard')).toBe(false);
  });

  it('returns false for bug fix goal', () => {
    expect(isAutomatedSession('Fix the login redirect issue')).toBe(false);
  });

  it('returns false for refactoring goal', () => {
    expect(isAutomatedSession('Refactor database connection pooling')).toBe(false);
  });

  it('returns false for goal with "forge" in different context', () => {
    expect(isAutomatedSession('forge a connection to the API')).toBe(false);
  });

  it('returns false for empty string', () => {
    expect(isAutomatedSession('')).toBe(false);
  });

  it('returns false for "schedule" not followed by trigger/wakeup/run/job', () => {
    expect(isAutomatedSession('schedule a meeting with the team')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// classifySessions
// ---------------------------------------------------------------------------
describe('classifySessions', () => {
  it('splits sessions into manual and automated', () => {
    const sessions = [
      makeSession('s1', 'Build the dashboard'),
      makeSession('s2', 'HEARTBEAT PULSE check'),
      makeSession('s3', 'Fix login bug'),
      makeSession('s4', '/loop 5m babysit-prs'),
    ];

    const { manual, automated } = classifySessions(sessions);

    expect(manual).toHaveLength(2);
    expect(automated).toHaveLength(2);
    expect(manual.map(s => s.sessionId)).toEqual(['s1', 's3']);
    expect(automated.map(s => s.sessionId)).toEqual(['s2', 's4']);
  });

  it('handles all-manual sessions', () => {
    const sessions = [
      makeSession('m1', 'Regular work'),
      makeSession('m2', 'More regular work'),
    ];

    const { manual, automated } = classifySessions(sessions);
    expect(manual).toHaveLength(2);
    expect(automated).toHaveLength(0);
  });

  it('handles all-automated sessions', () => {
    const sessions = [
      makeSession('a1', 'HEARTBEAT PULSE'),
      makeSession('a2', 'cron wakeup'),
    ];

    const { manual, automated } = classifySessions(sessions);
    expect(manual).toHaveLength(0);
    expect(automated).toHaveLength(2);
  });

  it('handles empty session list', () => {
    const { manual, automated } = classifySessions([]);
    expect(manual).toHaveLength(0);
    expect(automated).toHaveLength(0);
  });

  it('puts null goalSeed sessions in manual', () => {
    const sessions = [makeSession('n1', null)];
    const { manual, automated } = classifySessions(sessions);
    expect(manual).toHaveLength(1);
    expect(automated).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Custom config overrides
// ---------------------------------------------------------------------------
describe('isAutomatedSession / custom config', () => {
  it('matches custom patterns', () => {
    const customConfig: ClassifierConfig = {
      automatedPatterns: [
        { pattern: 'DEPLOY\\s+TO\\s+PROD', label: 'Production deploy' },
        { pattern: 'canary\\s+check', label: 'Canary health check' },
      ],
    };

    expect(isAutomatedSession('DEPLOY TO PROD v2.1.0', customConfig)).toBe(true);
    expect(isAutomatedSession('canary check on region-us', customConfig)).toBe(true);
  });

  it('does not match default patterns when custom config provided', () => {
    const customConfig: ClassifierConfig = {
      automatedPatterns: [
        { pattern: 'CUSTOM_PATTERN', label: 'Custom only' },
      ],
    };

    // HEARTBEAT PULSE is a default pattern, not in custom config
    expect(isAutomatedSession('HEARTBEAT PULSE', customConfig)).toBe(false);
    expect(isAutomatedSession('CUSTOM_PATTERN detected', customConfig)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// loadClassifierConfig
// ---------------------------------------------------------------------------
describe('loadClassifierConfig', () => {
  let tmpDir: string;
  const origXdg = process.env['XDG_CONFIG_HOME'];

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'openloops-classifier-config-'));
    process.env['XDG_CONFIG_HOME'] = tmpDir;
  });

  afterEach(() => {
    if (origXdg !== undefined) {
      process.env['XDG_CONFIG_HOME'] = origXdg;
    } else {
      delete process.env['XDG_CONFIG_HOME'];
    }
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('returns defaults when no config file exists', () => {
    const config = loadClassifierConfig();
    expect(config.automatedPatterns).toEqual(DEFAULT_CLASSIFIER_CONFIG.automatedPatterns);
  });

  it('merges user patterns with defaults', () => {
    const configDir = join(tmpDir, 'openloops');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(
      join(configDir, 'classifier.json'),
      JSON.stringify({
        automatedPatterns: [
          { pattern: 'CUSTOM_BOT', label: 'Custom bot' },
        ],
      }),
    );

    const config = loadClassifierConfig();
    // Should have all defaults plus the custom one
    expect(config.automatedPatterns.length).toBe(
      DEFAULT_CLASSIFIER_CONFIG.automatedPatterns.length + 1,
    );
    const labels = config.automatedPatterns.map(p => p.label);
    expect(labels).toContain('Custom bot');
    expect(labels).toContain('Heartbeat pulse'); // from defaults
  });

  it('returns defaults for malformed JSON', () => {
    const configDir = join(tmpDir, 'openloops');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'classifier.json'), '{ invalid json !!!');

    const config = loadClassifierConfig();
    expect(config.automatedPatterns).toEqual(DEFAULT_CLASSIFIER_CONFIG.automatedPatterns);
  });
});
