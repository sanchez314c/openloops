/**
 * Configuration and path resolution.
 * XDG-compliant data directory for the index database.
 */

import { join } from 'node:path';
import { homedir } from 'node:os';
import { mkdirSync, readFileSync } from 'node:fs';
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

/** Load nudge config from XDG config dir, merging with defaults. */
export function loadNudgeConfig(): NudgeConfig {
  const userConfig = readConfigFile<Partial<NudgeConfig>>('nudge.json');
  if (!userConfig) return { ...DEFAULT_NUDGE_CONFIG };
  return { ...DEFAULT_NUDGE_CONFIG, ...userConfig };
}
