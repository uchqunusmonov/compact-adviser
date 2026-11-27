// Reading Jcode's persisted session JSON (`$JCODE_HOME/sessions/<session-id>.json`) into the
// bounded message list `snapshot.ts` expects.
//
// Observed Jcode v1.1.2 session JSON shape:
//   - Top-level: `{ id, model, messages: [...], compaction?: ... }`
//   - Each message: `{ id, role: "user" | "assistant", display_role?: "system", content: [...], token_usage?: { prompt_tokens, input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens } }`
//   - Content blocks: `{ type: "text", text }`, `{ type: "tool_use", id, name, input }`,
//     `{ type: "tool_result", tool_use_id, content, is_error? }`, `{ type: "thinking", ... }`,
//     `{ type: "image", ... }`
//
// Every field is read defensively: hidden reasoning blocks (`thinking`) and system-injected
// reminders (`display_role === "system"`, `<system-reminder>`) are excluded so only visible
// conversation turns reach TypeSafe.

import { readFileSync } from "node:fs";
import { MESSAGE_LIMIT, type MessageLike, SUMMARY_PREFIX, type ToolUseLike } from "./snapshot.ts";

export interface JcodeTranscript {
  /** Whether a session JSON file was found and parsed successfully. */
  found: boolean;
  /** Whether the session file existed on disk but was unreadable or malformed JSON. */
  unreadable: boolean;
  messages: MessageLike[];
  /** Non-text image blocks were present in the conversation. */
  hasImages: boolean;
  /** Context tokens from the latest assistant message's `token_usage`, when recorded. */
  lastTokens?: number;
  /** Context window size if explicitly recorded in the session file. */
  window?: number;
  /** Active model id recorded on the session, when present. */
  model?: string;
}

const MISSING: JcodeTranscript = {
  found: false,
  unreadable: false,
  messages: [],
  hasImages: false,
};

const UNREADABLE: JcodeTranscript = {
  found: false,
  unreadable: true,
  messages: [],
  hasImages: false,
};

const SYSTEM_REMINDER = /<system-reminder>[\s\S]*?<\/system-reminder>/g;

/** Strips Jcode's injected `<system-reminder>` envelopes from user text. */
export function stripSystemEnvelopes(raw: string): string {
  return raw.replace(SYSTEM_REMINDER, "").trim();
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === "string") {
      parts.push(block);
      continue;
    }
    const b = block as { type?: unknown; text?: unknown } | null;
    if (b && typeof b.text === "string") parts.push(b.text);
  }
  return parts.join("\n");
}

function toolInputObject(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value !== "string") return {};
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

interface RawToolResult {
  text: string;
  isError: boolean;
}

function messageTokens(usage: unknown): number | undefined {
  if (!usage || typeof usage !== "object" || Array.isArray(usage)) return undefined;
  const u = usage as Record<string, unknown>;
  const prompt = positiveInt(u.prompt_tokens);
  if (prompt !== undefined && prompt > 0) return prompt;
  const input = positiveInt(u.input_tokens);
  const cacheRead = positiveInt(u.cache_read_input_tokens ?? u.cache_read_tokens) ?? 0;
  const cacheWrite = positiveInt(u.cache_creation_input_tokens ?? u.cache_write_tokens) ?? 0;
  if (input === undefined && cacheRead === 0 && cacheWrite === 0) return undefined;
  const total = (input ?? 0) + cacheRead + cacheWrite;
  return total > 0 ? total : undefined;
}

/** Parses one Jcode session JSON object into the snapshot's `MessageLike[]` plus latest usage. */
export function parseSessionJson(text: string): JcodeTranscript {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return UNREADABLE;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return UNREADABLE;
  const session = parsed as Record<string, unknown>;
  const rawMessages = Array.isArray(session.messages) ? session.messages : [];

  // First pass: index every `tool_result` block by `tool_use_id` so assistant `tool_use` blocks
  // can attach their corresponding outcome.
  const results = new Map<string, RawToolResult>();
  for (const item of rawMessages) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const msg = item as Record<string, unknown>;
    if (!Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (!block || typeof block !== "object" || Array.isArray(block)) continue;
      const b = block as Record<string, unknown>;
      if (b.type === "tool_result" && typeof b.tool_use_id === "string") {
        results.set(b.tool_use_id, {
          text: toolResultText(b.content),
          isError: b.is_error === true || b.isError === true,
        });
      }
    }
  }

  const messages: MessageLike[] = [];
  let hasImages = false;
  let lastTokens: number | undefined;

  // Include top-level compaction summary if Jcode recorded one on the session object.
  const compaction = session.compaction as Record<string, unknown> | null | undefined;
  const summaryText =
    typeof compaction?.summary_text === "string"
      ? compaction.summary_text.trim()
      : typeof compaction?.summary === "string"
        ? compaction.summary.trim()
        : "";
  if (summaryText) {
    messages.push({
      role: "user",
      text: `${SUMMARY_PREFIX}\n\n${summaryText}`,
      toolUses: [],
    });
  }

  for (const item of rawMessages) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const msg = item as Record<string, unknown>;
    if (msg.display_role === "system") continue;
    const role = msg.role;
    if (role !== "user" && role !== "assistant") continue;

    if (role === "assistant") {
      const tokens = messageTokens(msg.token_usage);
      if (tokens !== undefined) lastTokens = tokens;
    }

    const content = msg.content;
    if (typeof content === "string") {
      const text = role === "user" ? stripSystemEnvelopes(content) : content;
      if (text) messages.push({ role, text, toolUses: [] });
      continue;
    }
    if (!Array.isArray(content)) continue;

    const textParts: string[] = [];
    const toolUses: ToolUseLike[] = [];
    for (const block of content) {
      if (!block || typeof block !== "object" || Array.isArray(block)) continue;
      const b = block as Record<string, unknown>;
      const type = b.type;
      if (type === "text" && typeof b.text === "string") {
        textParts.push(b.text);
      } else if (type === "image" || type === "image_url" || type === "input_image") {
        hasImages = true;
      } else if (role === "assistant" && type === "tool_use" && typeof b.name === "string") {
        const id = typeof b.id === "string" ? b.id : undefined;
        const result = id ? results.get(id) : undefined;
        toolUses.push({
          ...(id ? { tool_use_id: id } : {}),
          tool: b.name,
          input: toolInputObject(b.input),
          text: result?.text ?? "",
          ...(result?.isError ? { isError: true as const } : {}),
        });
      }
      // `thinking`, `redacted_thinking`, `tool_result` (already indexed) are intentionally skipped.
    }

    const joined = textParts.join("\n");
    const text = role === "user" ? stripSystemEnvelopes(joined) : joined;
    if (!text && toolUses.length === 0) continue;
    messages.push({ role, text, toolUses });
  }

  const window = positiveInt(session.context_window ?? session.contextWindow);
  const model =
    typeof session.model === "string" && session.model.trim() ? session.model : undefined;
  return {
    found: true,
    unreadable: false,
    messages: messages.slice(-MESSAGE_LIMIT),
    hasImages,
    ...(lastTokens === undefined ? {} : { lastTokens }),
    ...(window === undefined || window === 0 ? {} : { window }),
    ...(model === undefined ? {} : { model }),
  };
}

/** Reads a Jcode session JSON file; missing files return `found: false`, corrupt files `unreadable: true`. */
export function readSessionTranscript(path: string | undefined): JcodeTranscript {
  if (!path) return MISSING;
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return MISSING;
    return UNREADABLE;
  }
  return parseSessionJson(text);
}
