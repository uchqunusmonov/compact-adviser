// Context token usage resolution for Jcode.
//
// Primary source: the latest assistant message's `token_usage` in `$JCODE_HOME/sessions/<id>.json`,
// which reports the actual prompt size of the final LLM request in the turn.
// Fallback: `turn_end` hook env/payload token fields (`prompt_tokens`, or `input_tokens` plus
// cache read/write tokens). Note that Jcode sums turn-end hook token fields across tool rounds in
// one turn, so the persisted session's last assistant message is preferred whenever present.
//
// When no context window is reported, `window` stays undefined so `usageFraction` returns NaN
// (which takes the strictest floor unless the person configured a context budget).

import { contextPressure } from "./judge.ts";
import type { JcodeTranscript } from "./transcript.ts";

export interface ContextUsage {
  tokens?: number;
  window?: number;
  source: "session" | "hook" | "unknown";
}

export const UNKNOWN_USAGE: ContextUsage = { source: "unknown" };

export interface HookTokens {
  promptTokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  contextWindow?: number;
}

export function parseTokenCount(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) return undefined;
    const n = Number(trimmed);
    return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
  }
  return undefined;
}

/** Context tokens over the budget or the window; NaN when neither is known (strictest floor). */
export function usageFraction(usage: ContextUsage, budget: number): number {
  if (usage.tokens === undefined) return Number.NaN;
  return contextPressure(usage.tokens, usage.window ?? Number.NaN, budget);
}

/** Resolves usage from the Jcode session transcript first, falling back to `turn_end` hook fields. */
export function resolveUsage(transcript: JcodeTranscript, hook: HookTokens): ContextUsage {
  const window = transcript.window ?? hook.contextWindow;
  if (transcript.lastTokens !== undefined && transcript.lastTokens > 0) {
    return {
      tokens: transcript.lastTokens,
      ...(window !== undefined && window > 0 ? { window } : {}),
      source: "session",
    };
  }
  const hookPrompt = hook.promptTokens;
  if (hookPrompt !== undefined && hookPrompt > 0) {
    return {
      tokens: hookPrompt,
      ...(window !== undefined && window > 0 ? { window } : {}),
      source: "hook",
    };
  }
  const input = hook.inputTokens;
  const cacheRead = hook.cacheReadTokens ?? 0;
  const cacheWrite = hook.cacheWriteTokens ?? 0;
  if (input !== undefined || cacheRead > 0 || cacheWrite > 0) {
    const total = (input ?? 0) + cacheRead + cacheWrite;
    if (total > 0) {
      return {
        tokens: total,
        ...(window !== undefined && window > 0 ? { window } : {}),
        source: "hook",
      };
    }
  }
  return window !== undefined && window > 0 ? { window, source: "hook" } : UNKNOWN_USAGE;
}
