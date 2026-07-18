/**
 * LLM provider interface and shared utilities for session analysis.
 */

import type { AnalysisResult, StatusVerdict } from '../../types.js';

// ---------------------------------------------------------------------------
// Provider interface
// ---------------------------------------------------------------------------

/** LLM provider interface for session analysis. */
export interface LLMProvider {
  /** Human-readable name (e.g., 'ollama:qwen3:8b', 'anthropic:claude-sonnet'). */
  readonly name: string;
  /** Check if this provider is reachable and has a usable model. */
  isAvailable(): Promise<boolean>;
  /** Analyze a session digest text. Returns parsed, validated result. */
  analyze(digestText: string): Promise<AnalysisResult>;
}

// ---------------------------------------------------------------------------
// System prompts
// ---------------------------------------------------------------------------

export const ANALYSIS_SYSTEM_PROMPT = `You are an engineering session analyzer. You will receive a digest of a coding session and must produce a structured analysis.

OUTPUT RULES:
- Output ONLY a single JSON object. No markdown fences, no explanation, no text before or after.
- The JSON must conform exactly to this shape:

{
  "refined_goal": "<string: clearer restatement of what the session is trying to accomplish, max 500 chars>",
  "loop_title": "<string: short 3-8 word title for this work loop>",
  "status_verdict": "<one of: open | resolved | abandoned | forked_into>",
  "confidence": <number 0-1: how confident you are in this assessment>,
  "next_steps": ["<string: concrete next action, max 300 chars>", ...up to 5],
  "tangent_summary": "<string: summary of any drift or tangent observed, empty string if none, max 1000 chars>"
}

ANALYSIS GUIDELINES:
- refined_goal: Restate the session's goal more precisely than the original goal seed. Use the evidence from messages, tool calls, and files touched.
- loop_title: A concise label (3-8 words) capturing what this loop is about.
- status_verdict: "open" if work is ongoing or paused mid-task. "resolved" if the goal appears met. "abandoned" if the session drifted away without completing. "forked_into" if the session split into a different task.
- confidence: Rate 0-1 based on how much evidence you have. Low message count or ambiguous goals = lower confidence.
- next_steps: Up to 5 specific, actionable steps. Be concrete (file names, function names, commands) when possible.
- tangent_summary: Note any drift from the original goal. Empty string if the session stayed on track.`;

export const ANALYSIS_REPAIR_PROMPT = `Your previous response was not valid JSON. You must output ONLY a raw JSON object with no markdown fences, no backticks, no explanation text, and no trailing content. Output the JSON object and nothing else.`;

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

const VALID_VERDICTS: ReadonlySet<StatusVerdict> = new Set([
  'open',
  'resolved',
  'abandoned',
  'forked_into',
]);

/**
 * Strict shape validation for LLM analysis output.
 * Returns a valid AnalysisResult or null if any field is wrong.
 */
export function validateAnalysisResult(raw: unknown): AnalysisResult | null {
  if (raw == null || typeof raw !== 'object') return null;

  const obj = raw as Record<string, unknown>;

  // refined_goal
  if (typeof obj['refined_goal'] !== 'string') return null;
  const refinedGoal = obj['refined_goal'];
  if (refinedGoal.length === 0 || refinedGoal.length > 500) return null;

  // loop_title
  if (typeof obj['loop_title'] !== 'string') return null;
  const loopTitle = obj['loop_title'];
  if (loopTitle.length === 0 || loopTitle.length > 200) return null;

  // status_verdict
  if (typeof obj['status_verdict'] !== 'string') return null;
  if (!VALID_VERDICTS.has(obj['status_verdict'] as StatusVerdict)) return null;
  const statusVerdict = obj['status_verdict'] as StatusVerdict;

  // confidence
  if (typeof obj['confidence'] !== 'number') return null;
  if (!Number.isFinite(obj['confidence'])) return null;
  if (obj['confidence'] < 0 || obj['confidence'] > 1) return null;
  const confidence = obj['confidence'];

  // next_steps
  if (!Array.isArray(obj['next_steps'])) return null;
  if (obj['next_steps'].length > 5) return null;
  for (const step of obj['next_steps']) {
    if (typeof step !== 'string') return null;
    if (step.length > 300) return null;
  }
  const nextSteps = obj['next_steps'] as string[];

  // tangent_summary
  if (typeof obj['tangent_summary'] !== 'string') return null;
  if (obj['tangent_summary'].length > 1000) return null;
  const tangentSummary = obj['tangent_summary'];

  return {
    refined_goal: refinedGoal,
    loop_title: loopTitle,
    status_verdict: statusVerdict,
    confidence,
    next_steps: nextSteps,
    tangent_summary: tangentSummary,
  };
}
