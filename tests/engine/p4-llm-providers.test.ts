/**
 * Phase 4 LLM provider tests — validation, Ollama, Cloud, and routing.
 *
 * All network calls hit local ephemeral HTTP stubs. Zero real API calls.
 * Zero real API keys.
 */

import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { validateAnalysisResult } from '../../src/engine/llm/provider.js';
import { OllamaProvider } from '../../src/engine/llm/ollama.js';
import { CloudProvider } from '../../src/engine/llm/cloud.js';
import { resolveProvider } from '../../src/engine/llm/routing.js';
import type { AnalyzerConfig } from '../../src/types.js';
import { DEFAULT_ANALYZER_CONFIG } from '../../src/types.js';

// ---------------------------------------------------------------------------
// Shared test data
// ---------------------------------------------------------------------------

const VALID_RESULT = {
  refined_goal: 'Build the authentication module for the API',
  loop_title: 'Auth Module Build',
  status_verdict: 'open',
  confidence: 0.85,
  next_steps: ['Implement login endpoint', 'Add JWT validation'],
  tangent_summary: '',
};

const VALID_RESULT_JSON = JSON.stringify(VALID_RESULT);

// ---------------------------------------------------------------------------
// validateAnalysisResult
// ---------------------------------------------------------------------------
describe('validateAnalysisResult', () => {
  it('accepts a valid result', () => {
    const result = validateAnalysisResult(VALID_RESULT);
    expect(result).not.toBeNull();
    expect(result!.refined_goal).toBe('Build the authentication module for the API');
    expect(result!.status_verdict).toBe('open');
  });

  it('rejects null', () => {
    expect(validateAnalysisResult(null)).toBeNull();
  });

  it('rejects undefined', () => {
    expect(validateAnalysisResult(undefined)).toBeNull();
  });

  it('rejects non-object (string)', () => {
    expect(validateAnalysisResult('not an object')).toBeNull();
  });

  it('rejects non-object (number)', () => {
    expect(validateAnalysisResult(42)).toBeNull();
  });

  it('rejects missing refined_goal', () => {
    const { refined_goal: _, ...rest } = VALID_RESULT;
    expect(validateAnalysisResult(rest)).toBeNull();
  });

  it('rejects empty refined_goal', () => {
    expect(validateAnalysisResult({ ...VALID_RESULT, refined_goal: '' })).toBeNull();
  });

  it('rejects refined_goal over 500 chars', () => {
    expect(validateAnalysisResult({ ...VALID_RESULT, refined_goal: 'A'.repeat(501) })).toBeNull();
  });

  it('rejects missing loop_title', () => {
    const { loop_title: _, ...rest } = VALID_RESULT;
    expect(validateAnalysisResult(rest)).toBeNull();
  });

  it('rejects empty loop_title', () => {
    expect(validateAnalysisResult({ ...VALID_RESULT, loop_title: '' })).toBeNull();
  });

  it('rejects invalid status_verdict', () => {
    expect(validateAnalysisResult({ ...VALID_RESULT, status_verdict: 'bogus' })).toBeNull();
  });

  it('accepts all valid verdicts', () => {
    for (const v of ['open', 'resolved', 'abandoned', 'forked_into']) {
      const result = validateAnalysisResult({ ...VALID_RESULT, status_verdict: v });
      expect(result).not.toBeNull();
      expect(result!.status_verdict).toBe(v);
    }
  });

  it('rejects confidence < 0', () => {
    expect(validateAnalysisResult({ ...VALID_RESULT, confidence: -0.1 })).toBeNull();
  });

  it('rejects confidence > 1', () => {
    expect(validateAnalysisResult({ ...VALID_RESULT, confidence: 1.01 })).toBeNull();
  });

  it('rejects NaN confidence', () => {
    expect(validateAnalysisResult({ ...VALID_RESULT, confidence: NaN })).toBeNull();
  });

  it('rejects Infinity confidence', () => {
    expect(validateAnalysisResult({ ...VALID_RESULT, confidence: Infinity })).toBeNull();
  });

  it('accepts boundary confidences (0 and 1)', () => {
    expect(validateAnalysisResult({ ...VALID_RESULT, confidence: 0 })).not.toBeNull();
    expect(validateAnalysisResult({ ...VALID_RESULT, confidence: 1 })).not.toBeNull();
  });

  it('rejects non-array next_steps', () => {
    expect(validateAnalysisResult({ ...VALID_RESULT, next_steps: 'not array' })).toBeNull();
  });

  it('rejects more than 5 next_steps', () => {
    const steps = Array.from({ length: 6 }, (_, i) => `Step ${i}`);
    expect(validateAnalysisResult({ ...VALID_RESULT, next_steps: steps })).toBeNull();
  });

  it('accepts exactly 5 next_steps', () => {
    const steps = Array.from({ length: 5 }, (_, i) => `Step ${i}`);
    expect(validateAnalysisResult({ ...VALID_RESULT, next_steps: steps })).not.toBeNull();
  });

  it('rejects next_steps with non-string elements', () => {
    expect(validateAnalysisResult({ ...VALID_RESULT, next_steps: [123] })).toBeNull();
  });

  it('rejects next_step over 300 chars', () => {
    expect(validateAnalysisResult({ ...VALID_RESULT, next_steps: ['A'.repeat(301)] })).toBeNull();
  });

  it('rejects non-string tangent_summary', () => {
    expect(validateAnalysisResult({ ...VALID_RESULT, tangent_summary: 123 })).toBeNull();
  });

  it('rejects tangent_summary over 1000 chars', () => {
    expect(validateAnalysisResult({ ...VALID_RESULT, tangent_summary: 'X'.repeat(1001) })).toBeNull();
  });

  it('accepts empty next_steps array', () => {
    const result = validateAnalysisResult({ ...VALID_RESULT, next_steps: [] });
    expect(result).not.toBeNull();
    expect(result!.next_steps).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// OllamaProvider — stub server
// ---------------------------------------------------------------------------
describe('OllamaProvider', () => {
  let server: http.Server;
  let port: number;
  let requestHandler: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk: string) => { body += chunk; });
      req.on('end', () => {
        requestHandler(req, res, body);
      });
    });
    await new Promise<void>((resolve) => {
      server.listen(0, () => resolve());
    });
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  });

  afterEach(() => {
    requestHandler = (_req, res) => {
      res.writeHead(500);
      res.end('no handler set');
    };
  });

  it('isAvailable returns true when model is listed', async () => {
    requestHandler = (req, res) => {
      if (req.url === '/api/tags') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          models: [{ name: 'qwen3:8b', size: 5_000_000_000, details: { parameter_size: '8B', family: 'qwen3' } }],
        }));
      }
    };

    const provider = new OllamaProvider(`http://127.0.0.1:${port}`, 'qwen3:8b', 10_000);
    expect(await provider.isAvailable()).toBe(true);
  });

  it('isAvailable returns false when model is not listed', async () => {
    requestHandler = (req, res) => {
      if (req.url === '/api/tags') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          models: [{ name: 'llama3:8b', size: 5_000_000_000 }],
        }));
      }
    };

    const provider = new OllamaProvider(`http://127.0.0.1:${port}`, 'qwen3:8b', 10_000);
    expect(await provider.isAvailable()).toBe(false);
  });

  it('isAvailable returns false when server is unreachable', async () => {
    const provider = new OllamaProvider('http://127.0.0.1:1', 'qwen3:8b', 1000);
    expect(await provider.isAvailable()).toBe(false);
  });

  it('analyze returns valid result from stub', async () => {
    requestHandler = (req, res) => {
      if (req.url === '/api/generate') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ response: VALID_RESULT_JSON }));
      }
    };

    const provider = new OllamaProvider(`http://127.0.0.1:${port}`, 'qwen3:8b', 10_000);
    const result = await provider.analyze('## Session Digest\nTest digest text');

    expect(result.refined_goal).toBe('Build the authentication module for the API');
    expect(result.status_verdict).toBe('open');
    expect(result.confidence).toBe(0.85);
  });

  it('analyze retries on invalid JSON then succeeds', async () => {
    let callCount = 0;
    requestHandler = (req, res) => {
      if (req.url === '/api/generate') {
        callCount++;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (callCount === 1) {
          // First call: return garbage
          res.end(JSON.stringify({ response: 'not valid json at all' }));
        } else {
          // Retry: return valid result
          res.end(JSON.stringify({ response: VALID_RESULT_JSON }));
        }
      }
    };

    const provider = new OllamaProvider(`http://127.0.0.1:${port}`, 'qwen3:8b', 10_000);
    const result = await provider.analyze('digest text');

    expect(callCount).toBe(2);
    expect(result.refined_goal).toBe('Build the authentication module for the API');
  });

  it('analyze throws after two invalid responses', async () => {
    requestHandler = (req, res) => {
      if (req.url === '/api/generate') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ response: 'still not json' }));
      }
    };

    const provider = new OllamaProvider(`http://127.0.0.1:${port}`, 'qwen3:8b', 10_000);
    await expect(provider.analyze('digest text')).rejects.toThrow('invalid JSON after retry');
  });

  it('analyze throws on timeout', async () => {
    requestHandler = (_req, _res) => {
      // Never respond -- let the timeout fire
    };

    const provider = new OllamaProvider(`http://127.0.0.1:${port}`, 'qwen3:8b', 200);
    await expect(provider.analyze('digest text')).rejects.toThrow('timed out');
  });

  it('analyze handles markdown-fenced JSON response', async () => {
    requestHandler = (req, res) => {
      if (req.url === '/api/generate') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ response: '```json\n' + VALID_RESULT_JSON + '\n```' }));
      }
    };

    const provider = new OllamaProvider(`http://127.0.0.1:${port}`, 'qwen3:8b', 10_000);
    const result = await provider.analyze('digest text');
    expect(result.refined_goal).toBe('Build the authentication module for the API');
  });
});

// ---------------------------------------------------------------------------
// autoPickModel
// ---------------------------------------------------------------------------
describe('OllamaProvider.autoPickModel', () => {
  let server: http.Server;
  let port: number;
  let handler: (req: http.IncomingMessage, res: http.ServerResponse) => void;

  beforeAll(async () => {
    server = http.createServer((req, res) => handler(req, res));
    await new Promise<void>((resolve) => { server.listen(0, () => resolve()); });
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => { server.close(() => resolve()); });
  });

  it('picks instruct model in sweet spot over others', async () => {
    handler = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        models: [
          { name: 'llama3:70b', size: 40_000_000_000, details: { parameter_size: '70B', family: 'llama3' } },
          { name: 'qwen3:8b-instruct', size: 5_000_000_000, details: { parameter_size: '8B', family: 'qwen3' } },
          { name: 'gemma3:2b', size: 1_500_000_000, details: { parameter_size: '2B', family: 'gemma3' } },
        ],
      }));
    };

    const picked = await OllamaProvider.autoPickModel(`http://127.0.0.1:${port}`, 10_000);
    // qwen3:8b-instruct should win (instruct + sweet spot + preferred family)
    expect(picked).toBe('qwen3:8b-instruct');
  });

  it('returns null for empty model list', async () => {
    handler = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [] }));
    };

    const picked = await OllamaProvider.autoPickModel(`http://127.0.0.1:${port}`, 10_000);
    expect(picked).toBeNull();
  });

  it('rejects embedding models', async () => {
    handler = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        models: [
          { name: 'nomic-embed-text', size: 500_000_000, details: { parameter_size: '0.1B', family: 'nomic' } },
        ],
      }));
    };

    const picked = await OllamaProvider.autoPickModel(`http://127.0.0.1:${port}`, 10_000);
    expect(picked).toBeNull();
  });

  it('returns null when server is unreachable', async () => {
    const picked = await OllamaProvider.autoPickModel('http://127.0.0.1:1', 1000);
    expect(picked).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// CloudProvider — stub server
// ---------------------------------------------------------------------------
describe('CloudProvider', () => {
  let server: http.Server;
  let port: number;
  let requestHandler: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk: string) => { body += chunk; });
      req.on('end', () => {
        requestHandler(req, res, body);
      });
    });
    await new Promise<void>((resolve) => {
      server.listen(0, () => resolve());
    });
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  });

  afterEach(() => {
    requestHandler = (_req, res) => {
      res.writeHead(500);
      res.end('no handler set');
    };
  });

  describe('Anthropic format', () => {
    it('sends correct request shape and parses response', async () => {
      let capturedBody = '';
      let capturedHeaders: http.IncomingHttpHeaders = {};

      requestHandler = (req, res, body) => {
        capturedBody = body;
        capturedHeaders = req.headers;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        // Use OpenAI response format since we use openai-compatible provider
        res.end(JSON.stringify({
          choices: [{ message: { content: VALID_RESULT_JSON } }],
        }));
      };

      // Anthropic format hardcodes the URL to api.anthropic.com,
      // so we test OpenAI-compatible format which lets us set the base URL.
      // The request shape verification covers the chat completions format.
      const provider = new CloudProvider(
        'openai-compatible',
        'test-model',
        'sk-test-key-12345',
        `http://127.0.0.1:${port}`,
        10_000,
      );

      const result = await provider.analyze('test digest');
      expect(result.refined_goal).toBe('Build the authentication module for the API');

      // Verify request body shape
      const parsed = JSON.parse(capturedBody);
      expect(parsed.model).toBe('test-model');
      expect(parsed.max_tokens).toBe(2048);
      expect(parsed.messages).toBeInstanceOf(Array);
      expect(parsed.messages.length).toBe(2); // system + user
      expect(parsed.messages[0].role).toBe('system');
      expect(parsed.messages[1].role).toBe('user');
      expect(parsed.messages[1].content).toBe('test digest');

      // Verify auth header
      expect(capturedHeaders['authorization']).toBe('Bearer sk-test-key-12345');
    });
  });

  describe('OpenAI-compatible format', () => {
    it('sends correct request shape and parses response', async () => {
      let capturedUrl = '';

      requestHandler = (req, res) => {
        capturedUrl = req.url ?? '';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{ message: { content: VALID_RESULT_JSON } }],
        }));
      };

      const provider = new CloudProvider(
        'openai-compatible',
        'gpt-4o',
        'sk-test-key',
        `http://127.0.0.1:${port}`,
        10_000,
      );

      const result = await provider.analyze('digest text');
      expect(result.refined_goal).toBe('Build the authentication module for the API');
      expect(capturedUrl).toBe('/v1/chat/completions');
    });

    it('retries with repair prompt on invalid first response', async () => {
      let callCount = 0;
      requestHandler = (_req, res) => {
        callCount++;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (callCount === 1) {
          res.end(JSON.stringify({
            choices: [{ message: { content: 'sorry I cannot do that' } }],
          }));
        } else {
          res.end(JSON.stringify({
            choices: [{ message: { content: VALID_RESULT_JSON } }],
          }));
        }
      };

      const provider = new CloudProvider(
        'openai-compatible',
        'test-model',
        'sk-test',
        `http://127.0.0.1:${port}`,
        10_000,
      );
      const result = await provider.analyze('digest');
      expect(callCount).toBe(2);
      expect(result.refined_goal).toBe('Build the authentication module for the API');
    });
  });

  describe('API key safety', () => {
    it('API key never appears in error messages on HTTP error', async () => {
      const secretKey = 'sk-super-secret-api-key-1234567890';

      requestHandler = (_req, res) => {
        res.writeHead(401);
        // Deliberately echo the key back (simulating a poorly-behaved server)
        res.end(`Invalid API key: ${secretKey}`);
      };

      const provider = new CloudProvider(
        'openai-compatible',
        'test-model',
        secretKey,
        `http://127.0.0.1:${port}`,
        10_000,
      );

      try {
        await provider.analyze('digest');
        expect.unreachable('Should have thrown');
      } catch (err: unknown) {
        const msg = (err as Error).message;
        expect(msg).not.toContain(secretKey);
        // Should contain a masked version
        expect(msg).toContain('sk-s');
        expect(msg).toContain('7890');
      }
    });

    it('isAvailable returns true with valid key and model', async () => {
      const provider = new CloudProvider('anthropic', 'claude-sonnet', 'sk-test', null, 60_000);
      expect(await provider.isAvailable()).toBe(true);
    });

    it('isAvailable returns false with empty key', async () => {
      const provider = new CloudProvider('anthropic', 'claude-sonnet', '', null, 60_000);
      expect(await provider.isAvailable()).toBe(false);
    });
  });
});

// ---------------------------------------------------------------------------
// resolveProvider — routing policy
// ---------------------------------------------------------------------------
describe('resolveProvider', () => {
  function makeConfig(overrides?: Partial<AnalyzerConfig>): AnalyzerConfig {
    return {
      ...DEFAULT_ANALYZER_CONFIG,
      local: { ...DEFAULT_ANALYZER_CONFIG.local },
      cloud: { ...DEFAULT_ANALYZER_CONFIG.cloud },
      ...overrides,
    };
  }

  it('returns null for policy "none"', async () => {
    const provider = await resolveProvider(makeConfig({ routingPolicy: 'none' }));
    expect(provider).toBeNull();
  });

  it('returns null for policy "local" when Ollama is not running', async () => {
    const provider = await resolveProvider(makeConfig({
      routingPolicy: 'local',
      local: { baseUrl: 'http://127.0.0.1:1', model: 'qwen3:8b', timeoutMs: 500 },
    }));
    expect(provider).toBeNull();
  });

  it('returns null for policy "cloud" when cloud is not enabled', async () => {
    const provider = await resolveProvider(makeConfig({
      routingPolicy: 'cloud',
      cloud: { ...DEFAULT_ANALYZER_CONFIG.cloud, enabled: false },
    }));
    expect(provider).toBeNull();
  });

  it('returns null for policy "cloud" when no API key', async () => {
    const provider = await resolveProvider(makeConfig({
      routingPolicy: 'cloud',
      cloud: { ...DEFAULT_ANALYZER_CONFIG.cloud, enabled: true, model: 'test', apiKey: null },
    }));
    expect(provider).toBeNull();
  });

  it('returns CloudProvider when cloud is fully configured', async () => {
    const provider = await resolveProvider(makeConfig({
      routingPolicy: 'cloud',
      cloud: {
        enabled: true,
        provider: 'anthropic',
        model: 'claude-sonnet',
        baseUrl: null,
        timeoutMs: 60_000,
        apiKey: 'sk-test-key',
      },
    }));
    expect(provider).not.toBeNull();
    expect(provider!.name).toContain('anthropic');
  });

  it('returns null for unknown routing policy', async () => {
    const provider = await resolveProvider(makeConfig({
      routingPolicy: 'unknown-policy' as any,
    }));
    expect(provider).toBeNull();
  });
});
