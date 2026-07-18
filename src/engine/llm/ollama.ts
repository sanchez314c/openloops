/**
 * Ollama local LLM provider implementation.
 */

import type { AnalysisResult } from '../../types.js';
import {
  type LLMProvider,
  ANALYSIS_SYSTEM_PROMPT,
  ANALYSIS_REPAIR_PROMPT,
  validateAnalysisResult,
} from './provider.js';

// ---------------------------------------------------------------------------
// Types for Ollama API responses
// ---------------------------------------------------------------------------

interface OllamaTag {
  name: string;
  size: number;
  details?: { parameter_size?: string; family?: string };
}

interface OllamaTagsResponse {
  models?: OllamaTag[];
}

interface OllamaGenerateResponse {
  response?: string;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Extract raw JSON from a response that might be wrapped in markdown fences. */
function extractJson(text: string): string {
  const fenced = /```(?:json)?\s*\n?([\s\S]*?)```/.exec(text);
  if (fenced?.[1]) return fenced[1].trim();
  return text.trim();
}

/**
 * Parse a parameter-size string like "8B", "14.2B", "70B" to a number in billions.
 * Returns null if unparseable.
 */
function parseParamSize(raw: string | undefined): number | null {
  if (!raw) return null;
  const m = /^([\d.]+)\s*[bB]/.exec(raw);
  if (!m?.[1]) return null;
  const n = parseFloat(m[1]);
  return Number.isFinite(n) ? n : null;
}

/** Score a model for auto-pick suitability. Higher = better. -1 = rejected. */
function scoreModel(tag: OllamaTag): number {
  const name = tag.name.toLowerCase();

  // Reject embedding models.
  if (name.includes('embed') || name.includes('nomic') || name.includes('bge')) return -1;

  const paramSize = parseParamSize(tag.details?.parameter_size);

  // Reject models >30B — too slow for interactive use.
  if (paramSize !== null && paramSize > 30) return -1;

  let score = 0;

  // Prefer 4-14B parameter range.
  const inSweetSpot = paramSize !== null && paramSize >= 4 && paramSize <= 14;

  // Tier 1: instruct/nothink variants in sweet spot.
  if ((name.includes('instruct') || name.includes('nothink')) && inSweetSpot) {
    score += 100;
  }

  // Tier 2: preferred families in sweet spot.
  const preferredFamily = /qwen3|gemma3|llama3/.test(name);
  if (preferredFamily && inSweetSpot) {
    score += 80;
  }

  // Bonus for sweet spot size.
  if (inSweetSpot) score += 30;

  // Bonus for preferred families outside sweet spot.
  if (preferredFamily) score += 20;

  // Baseline: any non-rejected model gets 1 so it beats the rejection threshold.
  if (score === 0) score = 1;

  return score;
}

// ---------------------------------------------------------------------------
// OllamaProvider
// ---------------------------------------------------------------------------

export class OllamaProvider implements LLMProvider {
  readonly name: string;
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly timeoutMs: number;

  constructor(baseUrl: string, model: string, timeoutMs: number) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.model = model;
    this.timeoutMs = timeoutMs;
    this.name = `ollama:${model}`;
  }

  async isAvailable(): Promise<boolean> {
    try {
      const resp = await fetch(`${this.baseUrl}/api/tags`, {
        signal: AbortSignal.timeout(5_000),
      });
      if (!resp.ok) return false;
      const data = (await resp.json()) as OllamaTagsResponse;
      const models = data.models ?? [];
      return models.some((m) => m.name === this.model || m.name.startsWith(`${this.model}:`));
    } catch {
      return false;
    }
  }

  async analyze(digestText: string): Promise<AnalysisResult> {
    const prompt = `${ANALYSIS_SYSTEM_PROMPT}\n\n${digestText}`;
    const rawResponse = await this.generate(prompt);
    const first = this.tryParse(rawResponse);
    if (first) return first;

    // Retry with repair prompt.
    const retryPrompt = `${ANALYSIS_REPAIR_PROMPT}\n\n${ANALYSIS_SYSTEM_PROMPT}\n\n${digestText}`;
    const retryResponse = await this.generate(retryPrompt);
    const second = this.tryParse(retryResponse);
    if (second) return second;

    throw new Error(
      `Ollama analysis failed: LLM returned invalid JSON after retry (model: ${this.model})`,
    );
  }

  // ---------------------------------------------------------------------------
  // Static helpers
  // ---------------------------------------------------------------------------

  /**
   * Auto-pick the best available model from Ollama.
   * Returns null if no suitable model is found or Ollama is unreachable.
   */
  static async autoPickModel(baseUrl: string, timeoutMs: number): Promise<string | null> {
    try {
      const resp = await fetch(`${baseUrl.replace(/\/+$/, '')}/api/tags`, {
        signal: AbortSignal.timeout(Math.min(timeoutMs, 10_000)),
      });
      if (!resp.ok) return null;
      const data = (await resp.json()) as OllamaTagsResponse;
      const models = data.models ?? [];
      if (models.length === 0) return null;

      let bestName: string | null = null;
      let bestScore = -1;

      for (const tag of models) {
        const s = scoreModel(tag);
        if (s > bestScore) {
          bestScore = s;
          bestName = tag.name;
        }
      }

      return bestScore > 0 ? bestName : null;
    } catch {
      return null;
    }
  }

  // ---------------------------------------------------------------------------
  // Private
  // ---------------------------------------------------------------------------

  private async generate(prompt: string): Promise<string> {
    const body = JSON.stringify({
      model: this.model,
      prompt,
      stream: false,
      format: 'json',
      options: { temperature: 0.3, num_predict: 2048 },
    });

    let resp: Response;
    try {
      resp = await fetch(`${this.baseUrl}/api/generate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      if (err instanceof DOMException && err.name === 'TimeoutError') {
        throw new Error(`Ollama request timed out after ${this.timeoutMs}ms (model: ${this.model})`);
      }
      throw new Error(
        `Ollama request failed: ${err instanceof Error ? err.message : 'unknown error'}`,
      );
    }

    if (!resp.ok) {
      const text = await resp.text().catch(() => '');
      throw new Error(
        `Ollama returned HTTP ${resp.status}: ${text.slice(0, 200)}`,
      );
    }

    const data = (await resp.json()) as OllamaGenerateResponse;
    if (typeof data.response !== 'string') {
      throw new Error('Ollama response missing "response" field');
    }
    return data.response;
  }

  private tryParse(raw: string): AnalysisResult | null {
    try {
      const cleaned = extractJson(raw);
      const parsed: unknown = JSON.parse(cleaned);
      return validateAnalysisResult(parsed);
    } catch {
      return null;
    }
  }
}
