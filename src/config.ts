/**
 * Configuration and path resolution.
 * XDG-compliant data directory for the index database.
 */

import { join } from 'node:path';
import { homedir } from 'node:os';
import { mkdirSync, readFileSync, statSync } from 'node:fs';
import type { LoopsConfig, NudgeConfig } from './types.js';
import { DEFAULT_CONFIG, DEFAULT_NUDGE_CONFIG } from './types.js';

/** Get XDG data directory, creating it if needed. */
export function getDataDir(): string {
  const xdgData = process.env['XDG_DATA_HOME'] || join(homedir(), '.local', 'share');
  const dir = join(xdgData, 'openloops');
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Get the default database path. */
export function getDbPath(config?: LoopsConfig): string {
  if (config?.dbPath) return config.dbPath;
  return join(getDataDir(), 'openloops.db');
}

/** Default session store paths. */
export function getStorePaths(config?: LoopsConfig) {
  const home = homedir();
  return {
    claude: config?.storePaths?.claude || join(home, '.claude', 'projects'),
    codex: config?.storePaths?.codex || join(home, '.codex', 'sessions'),
    opencode: config?.storePaths?.opencode || join(home, '.local', 'share', 'opencode'),
  };
}

/** Merge partial config with defaults, deeply merging nudge sub-config. */
export function resolveConfig(partial?: Partial<LoopsConfig>): LoopsConfig {
  const nudge: NudgeConfig = { ...DEFAULT_NUDGE_CONFIG, ...(partial?.nudge ?? {}) };
  return { ...DEFAULT_CONFIG, ...partial, nudge };
}

/** Get XDG config directory. */
export function getConfigDir(): string {
  const xdgConfig = process.env['XDG_CONFIG_HOME'] || join(homedir(), '.config');
  return join(xdgConfig, 'openloops');
}

/** Read a JSON config file from the XDG config directory. Returns null if missing or invalid. */
export function readConfigFile<T>(filename: string): T | null {
  const configPath = join(getConfigDir(), filename);
  try {
    const raw = readFileSync(configPath, 'utf-8');
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

/** Load nudge config from XDG config dir with field-level validation. */
export function loadNudgeConfig(): NudgeConfig {
  const configPath = join(getConfigDir(), 'nudge.json');

  // File size guard
  try {
    const st = statSync(configPath);
    if (st.size > 100_000) {
      console.warn('[OpenLoops] nudge.json exceeds 100KB, using defaults');
      return { ...DEFAULT_NUDGE_CONFIG };
    }
  } catch {
    // File doesn't exist or can't be statted
    return { ...DEFAULT_NUDGE_CONFIG };
  }

  const raw = readConfigFile<unknown>('nudge.json');
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_NUDGE_CONFIG };
  }

  return normalizeNudgeConfig(raw as Record<string, unknown>);
}

function normalizeNudgeConfig(raw: Record<string, unknown>): NudgeConfig {
  const c = { ...DEFAULT_NUDGE_CONFIG };

  const pickNum = (k: keyof NudgeConfig, min: number, max: number) => {
    const v = raw[k];
    if (typeof v === 'number' && Number.isFinite(v)) {
      (c as any)[k] = Math.min(max, Math.max(min, Math.round(v)));
    } else if (v !== undefined) {
      console.warn(`[OpenLoops] nudge.json: invalid ${k}, using default ${(c as any)[k]}`);
    }
  };

  pickNum('urgentIdleThresholdMinutes', 1, 10_000);
  pickNum('cooldownMinutes', 0, 10_000);
  pickNum('globalMinIntervalMinutes', 0, 10_000);
  pickNum('maxVisibleNudges', 0, 10);

  if (typeof raw['enabled'] === 'boolean') c.enabled = raw['enabled'];
  else if (raw['enabled'] !== undefined) console.warn('[OpenLoops] nudge.json: invalid enabled, using default');

  if (typeof raw['doNotDisturb'] === 'boolean') c.doNotDisturb = raw['doNotDisturb'];
  else if (raw['doNotDisturb'] !== undefined) console.warn('[OpenLoops] nudge.json: invalid doNotDisturb, using default');

  return c;
}
