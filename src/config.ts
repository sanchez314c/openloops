/**
 * Configuration and path resolution.
 * XDG-compliant data directory for the index database.
 */

import { join } from 'node:path';
import { homedir } from 'node:os';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import type { LoopsConfig, NudgeConfig, AnalyzerConfig, AnalyzerRoutingPolicy } from './types.js';
import { DEFAULT_CONFIG, DEFAULT_NUDGE_CONFIG, DEFAULT_ANALYZER_CONFIG } from './types.js';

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

// ---------------------------------------------------------------------------
// Analyzer config
// ---------------------------------------------------------------------------

const VALID_ROUTING_POLICIES: ReadonlySet<string> = new Set(['none', 'local', 'cloud', 'local-first']);
const VALID_CLOUD_PROVIDERS: ReadonlySet<string> = new Set(['anthropic', 'openai-compatible']);

/** Load analyzer config from XDG config dir with field-level validation. */
export function loadAnalyzerConfig(): AnalyzerConfig {
  const configPath = join(getConfigDir(), 'analyzer.json');

  // File size guard
  try {
    const st = statSync(configPath);
    if (st.size > 100_000) {
      console.warn('[OpenLoops] analyzer.json exceeds 100KB, using defaults');
      return { ...DEFAULT_ANALYZER_CONFIG, local: { ...DEFAULT_ANALYZER_CONFIG.local }, cloud: { ...DEFAULT_ANALYZER_CONFIG.cloud } };
    }
  } catch {
    return { ...DEFAULT_ANALYZER_CONFIG, local: { ...DEFAULT_ANALYZER_CONFIG.local }, cloud: { ...DEFAULT_ANALYZER_CONFIG.cloud } };
  }

  const raw = readConfigFile<unknown>('analyzer.json');
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_ANALYZER_CONFIG, local: { ...DEFAULT_ANALYZER_CONFIG.local }, cloud: { ...DEFAULT_ANALYZER_CONFIG.cloud } };
  }

  return normalizeAnalyzerConfig(raw as Record<string, unknown>);
}

function normalizeAnalyzerConfig(raw: Record<string, unknown>): AnalyzerConfig {
  const c: AnalyzerConfig = {
    ...DEFAULT_ANALYZER_CONFIG,
    local: { ...DEFAULT_ANALYZER_CONFIG.local },
    cloud: { ...DEFAULT_ANALYZER_CONFIG.cloud },
  };

  // routingPolicy
  if (typeof raw['routingPolicy'] === 'string' && VALID_ROUTING_POLICIES.has(raw['routingPolicy'])) {
    c.routingPolicy = raw['routingPolicy'] as AnalyzerRoutingPolicy;
  } else if (raw['routingPolicy'] !== undefined) {
    console.warn(`[OpenLoops] analyzer.json: invalid routingPolicy, using default "${c.routingPolicy}"`);
  }

  // local sub-config
  if (raw['local'] && typeof raw['local'] === 'object' && !Array.isArray(raw['local'])) {
    const local = raw['local'] as Record<string, unknown>;
    if (typeof local['baseUrl'] === 'string' && local['baseUrl'].length > 0) {
      c.local.baseUrl = local['baseUrl'];
    } else if (local['baseUrl'] !== undefined) {
      console.warn('[OpenLoops] analyzer.json: invalid local.baseUrl, using default');
    }
    if (typeof local['model'] === 'string' && local['model'].length > 0) {
      c.local.model = local['model'];
    } else if (local['model'] !== undefined && local['model'] !== null) {
      console.warn('[OpenLoops] analyzer.json: invalid local.model, using default');
    }
    if (typeof local['timeoutMs'] === 'number' && Number.isFinite(local['timeoutMs'])) {
      c.local.timeoutMs = Math.min(600_000, Math.max(5_000, Math.round(local['timeoutMs'])));
    } else if (local['timeoutMs'] !== undefined) {
      console.warn('[OpenLoops] analyzer.json: invalid local.timeoutMs, using default');
    }
  }

  // cloud sub-config
  if (raw['cloud'] && typeof raw['cloud'] === 'object' && !Array.isArray(raw['cloud'])) {
    const cloud = raw['cloud'] as Record<string, unknown>;
    if (typeof cloud['enabled'] === 'boolean') {
      c.cloud.enabled = cloud['enabled'];
    } else if (cloud['enabled'] !== undefined) {
      console.warn('[OpenLoops] analyzer.json: invalid cloud.enabled, using default');
    }
    if (typeof cloud['provider'] === 'string' && VALID_CLOUD_PROVIDERS.has(cloud['provider'])) {
      c.cloud.provider = cloud['provider'] as 'anthropic' | 'openai-compatible';
    } else if (cloud['provider'] !== undefined) {
      console.warn('[OpenLoops] analyzer.json: invalid cloud.provider, using default');
    }
    if (typeof cloud['model'] === 'string' && cloud['model'].length > 0) {
      c.cloud.model = cloud['model'];
    } else if (cloud['model'] !== undefined && cloud['model'] !== null) {
      console.warn('[OpenLoops] analyzer.json: invalid cloud.model, using default');
    }
    if (typeof cloud['baseUrl'] === 'string' && cloud['baseUrl'].length > 0) {
      c.cloud.baseUrl = cloud['baseUrl'];
    } else if (cloud['baseUrl'] !== undefined && cloud['baseUrl'] !== null) {
      console.warn('[OpenLoops] analyzer.json: invalid cloud.baseUrl, using default');
    }
    if (typeof cloud['timeoutMs'] === 'number' && Number.isFinite(cloud['timeoutMs'])) {
      c.cloud.timeoutMs = Math.min(300_000, Math.max(5_000, Math.round(cloud['timeoutMs'])));
    } else if (cloud['timeoutMs'] !== undefined) {
      console.warn('[OpenLoops] analyzer.json: invalid cloud.timeoutMs, using default');
    }
    // apiKey: read but NEVER echo in warnings
    if (typeof cloud['apiKey'] === 'string' && cloud['apiKey'].length > 0) {
      c.cloud.apiKey = cloud['apiKey'];
    }
    // No warning for invalid apiKey — silent for security
  }

  // Top-level numeric fields
  if (typeof raw['maxDigestChars'] === 'number' && Number.isFinite(raw['maxDigestChars'])) {
    c.maxDigestChars = Math.min(50_000, Math.max(500, Math.round(raw['maxDigestChars'] as number)));
  } else if (raw['maxDigestChars'] !== undefined) {
    console.warn('[OpenLoops] analyzer.json: invalid maxDigestChars, using default');
  }

  if (typeof raw['concurrency'] === 'number' && Number.isFinite(raw['concurrency'])) {
    c.concurrency = Math.min(10, Math.max(1, Math.round(raw['concurrency'] as number)));
  } else if (raw['concurrency'] !== undefined) {
    console.warn('[OpenLoops] analyzer.json: invalid concurrency, using default');
  }

  if (typeof raw['maxRequestsPerMinute'] === 'number' && Number.isFinite(raw['maxRequestsPerMinute'])) {
    c.maxRequestsPerMinute = Math.min(100, Math.max(1, Math.round(raw['maxRequestsPerMinute'] as number)));
  } else if (raw['maxRequestsPerMinute'] !== undefined) {
    console.warn('[OpenLoops] analyzer.json: invalid maxRequestsPerMinute, using default');
  }

  return c;
}

/** Save analyzer config to XDG config dir. STRIPS apiKey before writing (keys stored separately). */
export function saveAnalyzerConfig(config: AnalyzerConfig): void {
  const configDir = getConfigDir();
  mkdirSync(configDir, { recursive: true });
  const configPath = join(configDir, 'analyzer.json');

  // Strip apiKey — stored in separate 0600 file
  const sanitized = {
    ...config,
    cloud: { ...config.cloud, apiKey: undefined },
  };

  writeFileSync(configPath, JSON.stringify(sanitized, null, 2) + '\n', { encoding: 'utf-8', mode: 0o600 });
}

/** Get the path for the analyzer API key file (separate, 0600). */
export function getAnalyzerKeyPath(): string {
  return join(getConfigDir(), 'analyzer-key.json');
}

/** Load the analyzer API key from its dedicated file. Returns null if missing/invalid. */
export function loadAnalyzerApiKey(): string | null {
  const keyPath = getAnalyzerKeyPath();
  try {
    const raw = readFileSync(keyPath, 'utf-8');
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>;
      if (typeof obj['apiKey'] === 'string' && obj['apiKey'].length > 0) {
        return obj['apiKey'];
      }
    }
  } catch {
    // File missing, unreadable, or malformed
  }
  return null;
}

/** Save the analyzer API key to its dedicated 0600 file. */
export function saveAnalyzerApiKey(key: string): void {
  const configDir = getConfigDir();
  mkdirSync(configDir, { recursive: true });
  const keyPath = getAnalyzerKeyPath();
  writeFileSync(keyPath, JSON.stringify({ apiKey: key }) + '\n', { encoding: 'utf-8', mode: 0o600 });
}

// ---------------------------------------------------------------------------
// Nudge config normalization (internal)
// ---------------------------------------------------------------------------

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
