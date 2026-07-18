/**
 * LLM provider routing — resolves the active provider based on analyzer config.
 */

import type { AnalyzerConfig } from '../../types.js';
import type { LLMProvider } from './provider.js';
import { OllamaProvider } from './ollama.js';
import { CloudProvider } from './cloud.js';

// ---------------------------------------------------------------------------
// Runtime detection
// ---------------------------------------------------------------------------

/**
 * Detect whether Ollama is running and which models are available.
 * Used by the settings UI to show detected local runtime status.
 */
export async function detectOllamaRuntime(
  baseUrl: string,
): Promise<{ available: boolean; models: string[] }> {
  try {
    const resp = await fetch(`${baseUrl.replace(/\/+$/, '')}/api/tags`, {
      signal: AbortSignal.timeout(5_000),
    });
    if (!resp.ok) return { available: false, models: [] };

    const data = (await resp.json()) as { models?: Array<{ name: string }> };
    const models = (data.models ?? []).map((m) => m.name);
    return { available: true, models };
  } catch {
    return { available: false, models: [] };
  }
}

// ---------------------------------------------------------------------------
// Provider resolution
// ---------------------------------------------------------------------------

/**
 * Resolve the active LLM provider based on routing policy.
 * Returns null for policy 'none' or when no provider is available/configured.
 */
export async function resolveProvider(
  config: AnalyzerConfig,
): Promise<LLMProvider | null> {
  switch (config.routingPolicy) {
    case 'none':
      return null;

    case 'local':
      return resolveLocal(config);

    case 'cloud':
      return resolveCloud(config);

    case 'local-first': {
      const local = await resolveLocal(config);
      if (local) return local;

      // Fall back to cloud if local unavailable and cloud is enabled.
      if (config.cloud.enabled) {
        return resolveCloud(config);
      }
      return null;
    }

    default:
      return null;
  }
}

// ---------------------------------------------------------------------------
// Internal resolvers
// ---------------------------------------------------------------------------

async function resolveLocal(config: AnalyzerConfig): Promise<LLMProvider | null> {
  const { baseUrl, model, timeoutMs } = config.local;

  // If model is specified, use it directly.
  if (model) {
    const provider = new OllamaProvider(baseUrl, model, timeoutMs);
    const available = await provider.isAvailable();
    return available ? provider : null;
  }

  // Auto-pick the best available model.
  const picked = await OllamaProvider.autoPickModel(baseUrl, timeoutMs);
  if (!picked) return null;

  const provider = new OllamaProvider(baseUrl, picked, timeoutMs);
  const available = await provider.isAvailable();
  return available ? provider : null;
}

function resolveCloud(config: AnalyzerConfig): LLMProvider | null {
  if (!config.cloud.enabled) return null;
  if (!config.cloud.apiKey) return null;
  if (!config.cloud.model) return null;

  return new CloudProvider(
    config.cloud.provider,
    config.cloud.model,
    config.cloud.apiKey,
    config.cloud.baseUrl,
    config.cloud.timeoutMs,
  );
}
