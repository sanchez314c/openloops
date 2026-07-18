/**
 * BYOK cloud LLM provider — supports Anthropic Messages API and OpenAI-compatible chat completions.
 */

import type { AnalysisResult } from '../../types.js';
import {
  type LLMProvider,
  ANALYSIS_SYSTEM_PROMPT,
  ANALYSIS_REPAIR_PROMPT,
  validateAnalysisResult,
} from './provider.js';

// ---------------------------------------------------------------------------
// Response types
// ---------------------------------------------------------------------------

interface AnthropicResponse {
  content?: Array<{ type: string; text?: string }>;
}

interface OpenAIResponse {
  choices?: Array<{ message?: { content?: string } }>;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Mask an API key for safe inclusion in error messages. */
function maskKey(key: string): string {
  if (key.length <= 8) return '***';
  return `${key.slice(0, 4)}...${key.slice(-4)}`;
}

/** Extract raw JSON from a response that might be wrapped in markdown fences. */
function extractJson(text: string): string {
  const fenced = /```(?:json)?\s*\n?([\s\S]*?)```/.exec(text);
  if (fenced?.[1]) return fenced[1].trim();
  return text.trim();
}

// ---------------------------------------------------------------------------
// CloudProvider
// ---------------------------------------------------------------------------

export class CloudProvider implements LLMProvider {
  readonly name: string;
  private readonly providerType: 'anthropic' | 'openai-compatible';
  private readonly model: string;
  private readonly apiKey: string;
  private readonly baseUrl: string | null;
  private readonly timeoutMs: number;

  constructor(
    provider: 'anthropic' | 'openai-compatible',
    model: string,
    apiKey: string,
    baseUrl: string | null,
    timeoutMs: number,
  ) {
    this.providerType = provider;
    this.model = model;
    this.apiKey = apiKey;
    this.baseUrl = baseUrl;
    this.timeoutMs = timeoutMs;
    this.name =
      provider === 'anthropic'
        ? `anthropic:${model}`
        : `openai-compat:${model}`;
  }

  async isAvailable(): Promise<boolean> {
    // Cloud providers are considered available if configured with a key and model.
    // We don't ping the API to avoid burning quota on availability checks.
    return this.apiKey.length > 0 && this.model.length > 0;
  }

  async analyze(digestText: string): Promise<AnalysisResult> {
    const rawResponse = await this.request(digestText, false);
    const first = this.tryParse(rawResponse);
    if (first) return first;

    // Retry with repair prompt.
    const retryResponse = await this.request(digestText, true);
    const second = this.tryParse(retryResponse);
    if (second) return second;

    throw new Error(
      `Cloud analysis failed: LLM returned invalid JSON after retry (provider: ${this.providerType}, model: ${this.model})`,
    );
  }

  // ---------------------------------------------------------------------------
  // Private
  // ---------------------------------------------------------------------------

  private async request(digestText: string, withRepair: boolean): Promise<string> {
    if (this.providerType === 'anthropic') {
      return this.requestAnthropic(digestText, withRepair);
    }
    return this.requestOpenAI(digestText, withRepair);
  }

  private async requestAnthropic(digestText: string, withRepair: boolean): Promise<string> {
    const systemAndDigest = withRepair
      ? `${ANALYSIS_REPAIR_PROMPT}\n\n${ANALYSIS_SYSTEM_PROMPT}\n\n${digestText}`
      : `${ANALYSIS_SYSTEM_PROMPT}\n\n${digestText}`;

    const body = JSON.stringify({
      model: this.model,
      max_tokens: 2048,
      messages: [{ role: 'user', content: systemAndDigest }],
    });

    let resp: Response;
    try {
      resp = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'x-api-key': this.apiKey,
          'anthropic-version': '2023-06-01',
          'content-type': 'application/json',
        },
        body,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      if (err instanceof DOMException && err.name === 'TimeoutError') {
        throw new Error(
          `Anthropic request timed out after ${this.timeoutMs}ms (model: ${this.model})`,
        );
      }
      throw new Error(
        `Anthropic request failed: ${err instanceof Error ? err.message : 'unknown error'}`,
      );
    }

    if (!resp.ok) {
      const text = await resp.text().catch(() => '');
      // Sanitize — never leak the key even if the server echoed it back.
      const safeText = text.replace(new RegExp(escapeRegExp(this.apiKey), 'g'), maskKey(this.apiKey));
      throw new Error(
        `Anthropic returned HTTP ${resp.status}: ${safeText.slice(0, 200)}`,
      );
    }

    const data = (await resp.json()) as AnthropicResponse;
    const textBlock = data.content?.find((c) => c.type === 'text');
    if (!textBlock?.text) {
      throw new Error('Anthropic response missing text content block');
    }
    return textBlock.text;
  }

  private async requestOpenAI(digestText: string, withRepair: boolean): Promise<string> {
    const base = this.baseUrl?.replace(/\/+$/, '') ?? 'https://api.openai.com';
    const systemContent = withRepair
      ? `${ANALYSIS_REPAIR_PROMPT}\n\n${ANALYSIS_SYSTEM_PROMPT}`
      : ANALYSIS_SYSTEM_PROMPT;

    const body = JSON.stringify({
      model: this.model,
      max_tokens: 2048,
      temperature: 0.3,
      messages: [
        { role: 'system', content: systemContent },
        { role: 'user', content: digestText },
      ],
    });

    let resp: Response;
    try {
      resp = await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'content-type': 'application/json',
        },
        body,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      if (err instanceof DOMException && err.name === 'TimeoutError') {
        throw new Error(
          `OpenAI-compatible request timed out after ${this.timeoutMs}ms (model: ${this.model})`,
        );
      }
      throw new Error(
        `OpenAI-compatible request failed: ${err instanceof Error ? err.message : 'unknown error'}`,
      );
    }

    if (!resp.ok) {
      const text = await resp.text().catch(() => '');
      const safeText = text.replace(new RegExp(escapeRegExp(this.apiKey), 'g'), maskKey(this.apiKey));
      throw new Error(
        `OpenAI-compatible returned HTTP ${resp.status}: ${safeText.slice(0, 200)}`,
      );
    }

    const data = (await resp.json()) as OpenAIResponse;
    const content = data.choices?.[0]?.message?.content;
    if (typeof content !== 'string') {
      throw new Error('OpenAI-compatible response missing choices[0].message.content');
    }
    return content;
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

/** Escape a string for use in a RegExp. */
function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
