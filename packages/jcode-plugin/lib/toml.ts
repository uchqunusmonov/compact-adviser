// Idempotent `[hooks]` table editor for Jcode's `$JCODE_HOME/config.toml`.
//
// Jcode accepts either a single command string or an array of command strings for each
// `[hooks]` key (`turn_end`, `post_tool_feedback`, `session_start`, `session_end`, ...).
// This module adds, updates, or removes compact-adviser's own hook entries without clobbering
// unrelated hooks, inline comments, or other TOML sections, and without requiring any external
// TOML parser dependency.

export const MANAGED_HOOK_EVENTS = [
  "turn_end",
  "post_tool_feedback",
  "session_start",
  "session_end",
] as const;

export type ManagedHookEvent = (typeof MANAGED_HOOK_EVENTS)[number];

export type ManagedHookCommands = Readonly<Record<ManagedHookEvent, string>>;

/** Recognizes any hook command pointing at compact-adviser's Jcode launcher or CLI entry point. */
export function isAdviserHookCommand(command: string, event?: ManagedHookEvent): boolean {
  const normalized = command.replaceAll("\\", "/");
  const isEntry =
    normalized.includes("compact-adviser/adviser.sh") ||
    normalized.includes("jcode-plugin/bin/adviser.ts");
  if (!isEntry) return false;
  if (!event) return true;
  const escaped = event.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|\\s)hook(?:\\s+${escaped}(?:\\s|$)|$)`).test(normalized);
}

/** Strips an unquoted `# ...` comment from a single TOML line fragment. */
function stripLineComment(line: string): { code: string; comment: string } {
  let quote: '"' | "'" | undefined;
  for (let i = 0; i < line.length; i++) {
    const ch = line.charAt(i);
    if (quote === '"') {
      if (ch === "\\" && i + 1 < line.length) {
        i++;
        continue;
      }
      if (ch === '"') quote = undefined;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = undefined;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "#") {
      return { code: line.slice(0, i), comment: line.slice(i) };
    }
  }
  return { code: line, comment: "" };
}

/** Updates triple-quoted multi-line string state while scanning a TOML line. */
function advanceMultilineQuote(
  line: string,
  state: '"""' | "'''" | undefined,
): '"""' | "'''" | undefined {
  let active = state;
  let i = 0;
  while (i < line.length) {
    if (active === '"""') {
      if (line.charAt(i) === "\\" && i + 1 < line.length) {
        i += 2;
        continue;
      }
      if (line.startsWith('"""', i)) {
        active = undefined;
        i += 3;
        continue;
      }
      i++;
      continue;
    }
    if (active === "'''") {
      if (line.startsWith("'''", i)) {
        active = undefined;
        i += 3;
        continue;
      }
      i++;
      continue;
    }
    const ch = line.charAt(i);
    if (ch === "#") break;
    if (line.startsWith('"""', i)) {
      active = '"""';
      i += 3;
      continue;
    }
    if (line.startsWith("'''", i)) {
      active = "'''";
      i += 3;
      continue;
    }
    if (ch === '"') {
      i++;
      while (i < line.length) {
        if (line.charAt(i) === "\\" && i + 1 < line.length) {
          i += 2;
          continue;
        }
        if (line.charAt(i) === '"') {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === "'") {
      i++;
      while (i < line.length && line.charAt(i) !== "'") i++;
      if (i < line.length) i++;
      continue;
    }
    i++;
  }
  return active;
}

/** Returns the normalized table name when `line` is a TOML `[table]` or `[[table]]` header. */
function parseTableHeader(line: string): string | undefined {
  const trimmed = stripLineComment(line).code.trim();
  if (trimmed.startsWith("[[") && trimmed.endsWith("]]")) {
    return trimmed.slice(2, -2).trim();
  }
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    return trimmed.slice(1, -1).trim();
  }
  return undefined;
}

/** Parses one TOML string token (`"..."` or `'...'`) starting at `offset`. */
function parseTomlString(
  text: string,
  offset: number,
): { value: string; next: number } | undefined {
  const quote = text.charAt(offset);
  if (quote === "'") {
    const end = text.indexOf("'", offset + 1);
    if (end === -1) return undefined;
    return { value: text.slice(offset + 1, end), next: end + 1 };
  }
  if (quote !== '"') return undefined;
  let out = "";
  let i = offset + 1;
  while (i < text.length) {
    const ch = text.charAt(i);
    if (ch === '"') return { value: out, next: i + 1 };
    if (ch === "\\" && i + 1 < text.length) {
      const esc = text.charAt(i + 1);
      if (esc === "n") out += "\n";
      else if (esc === "r") out += "\r";
      else if (esc === "t") out += "\t";
      else if (esc === "b") out += "\b";
      else if (esc === "f") out += "\f";
      else if (esc === '"') out += '"';
      else if (esc === "\\") out += "\\";
      else if (esc === "u" && i + 5 < text.length) {
        const hex = text.slice(i + 2, i + 6);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) return undefined;
        out += String.fromCodePoint(Number.parseInt(hex, 16));
        i += 4;
      } else if (esc === "U" && i + 9 < text.length) {
        const hex = text.slice(i + 2, i + 10);
        if (!/^[0-9a-fA-F]{8}$/.test(hex)) return undefined;
        out += String.fromCodePoint(Number.parseInt(hex, 16));
        i += 8;
      } else {
        out += esc;
      }
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return undefined;
}

/** Parses a TOML string or array-of-strings value (comments already stripped per line). */
function parseHookValue(raw: string): string[] | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
    const parsed = parseTomlString(trimmed, 0);
    if (!parsed || trimmed.slice(parsed.next).trim() !== "") return undefined;
    return parsed.value.trim() ? [parsed.value] : [];
  }
  if (!trimmed.startsWith("[")) return undefined;
  const items: string[] = [];
  let i = 1;
  while (i < trimmed.length) {
    while (i < trimmed.length && /[\s,]/.test(trimmed.charAt(i))) i++;
    if (i >= trimmed.length) return undefined;
    if (trimmed.charAt(i) === "]") {
      return trimmed.slice(i + 1).trim() === "" ? items : undefined;
    }
    const parsed = parseTomlString(trimmed, i);
    if (!parsed) return undefined;
    if (parsed.value.trim()) items.push(parsed.value);
    i = parsed.next;
    while (i < trimmed.length && /\s/.test(trimmed.charAt(i))) i++;
    if (i < trimmed.length && trimmed.charAt(i) === ",") {
      i++;
      continue;
    }
    if (i < trimmed.length && trimmed.charAt(i) === "]") continue;
    return undefined;
  }
  return undefined;
}

/** Counts net `[` minus `]` outside quotes on a comment-stripped TOML fragment. */
function bracketDelta(code: string): number {
  let depth = 0;
  let quote: '"' | "'" | undefined;
  for (let i = 0; i < code.length; i++) {
    const ch = code.charAt(i);
    if (quote === '"') {
      if (ch === "\\" && i + 1 < code.length) {
        i++;
        continue;
      }
      if (ch === '"') quote = undefined;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = undefined;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "[") depth++;
    else if (ch === "]") depth--;
  }
  return depth;
}

interface HooksSection {
  headerIndex: number;
  /** First line index after `[hooks]` (either next `[section]` header or `lines.length`). */
  endIndex: number;
}

function findHooksSection(lines: readonly string[]): HooksSection | undefined {
  let multiline: '"""' | "'''" | undefined;
  let headerIndex = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (!multiline) {
      const table = parseTableHeader(line);
      if (table !== undefined) {
        if (headerIndex !== -1) return { headerIndex, endIndex: i };
        if (table === "hooks") headerIndex = i;
      }
    }
    multiline = advanceMultilineQuote(line, multiline);
  }
  if (headerIndex === -1) return undefined;
  return { headerIndex, endIndex: lines.length };
}

interface KeySpan {
  key: string;
  startLine: number;
  endLine: number;
  rawValue: string;
  trailingComment: string;
}

function parseHooksKeys(lines: readonly string[], section: HooksSection): KeySpan[] {
  const spans: KeySpan[] = [];
  let i = section.headerIndex + 1;
  while (i < section.endIndex) {
    const line = lines[i] ?? "";
    const { code, comment } = stripLineComment(line);
    const trimmed = code.trim();
    if (!trimmed) {
      i++;
      continue;
    }
    const eq = code.indexOf("=");
    if (eq === -1) {
      i++;
      continue;
    }
    const key = code.slice(0, eq).trim();
    if (!/^[A-Za-z0-9_-]+$/.test(key)) {
      i++;
      continue;
    }
    const firstValue = code.slice(eq + 1);
    let rawValue = firstValue;
    let endLine = i;
    let trailingComment = comment;
    if (firstValue.trimStart().startsWith("[")) {
      let depth = bracketDelta(firstValue);
      while (depth > 0 && endLine + 1 < section.endIndex) {
        endLine++;
        const nextPart = stripLineComment(lines[endLine] ?? "");
        rawValue += `\n${nextPart.code}`;
        trailingComment = nextPart.comment;
        depth += bracketDelta(nextPart.code);
      }
    }
    spans.push({ key, startLine: i, endLine, rawValue, trailingComment });
    i = endLine + 1;
  }
  return spans;
}

function formatHookAssignment(
  key: string,
  entries: readonly string[],
  trailingComment: string,
): string {
  const value =
    entries.length === 1
      ? JSON.stringify(entries[0])
      : `[${entries.map((entry) => JSON.stringify(entry)).join(", ")}]`;
  return trailingComment ? `${key} = ${value} ${trailingComment}` : `${key} = ${value}`;
}

function normalizeEol(content: string): { lines: string[]; eol: string } {
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  if (content === "") return { lines: [], eol };
  const stripped = content.endsWith("\r\n")
    ? content.slice(0, -2)
    : content.endsWith("\n")
      ? content.slice(0, -1)
      : content;
  return { lines: stripped.split(/\r?\n/), eol };
}

/**
 * Installs or updates compact-adviser's hook entries inside `[hooks]` of a Jcode `config.toml`.
 * Existing non-adviser hooks on the same events are preserved by upgrading single strings to
 * TOML arrays; unrelated keys, comments, and sections remain untouched. Strictly idempotent.
 */
export function installHooksIntoToml(
  content: string,
  commands: ManagedHookCommands,
): { content: string; changed: boolean } {
  const { lines, eol } = normalizeEol(content);
  const section = findHooksSection(lines);

  if (!section) {
    const out = [...lines];
    while (out.length > 0 && (out[out.length - 1] ?? "").trim() === "") out.pop();
    if (out.length > 0) out.push("");
    out.push("[hooks]");
    for (const event of MANAGED_HOOK_EVENTS) {
      out.push(`${event} = ${JSON.stringify(commands[event])}`);
    }
    const next = `${out.join(eol)}${eol}`;
    return { content: next, changed: next !== content };
  }

  const spans = parseHooksKeys(lines, section);
  const byKey = new Map<string, KeySpan>();
  for (const span of spans) byKey.set(span.key, span);

  const edits: Array<{ startLine: number; endLine: number; replacement: string[] }> = [];
  const missing: ManagedHookEvent[] = [];

  for (const event of MANAGED_HOOK_EVENTS) {
    const command = commands[event];
    const span = byKey.get(event);
    if (!span) {
      missing.push(event);
      continue;
    }
    const existing = parseHookValue(span.rawValue);
    if (existing === undefined) {
      throw new Error(
        `Cannot safely update [hooks].${event} in config.toml: expected a string or array of strings.`,
      );
    }
    const updated: string[] = [];
    let replaced = false;
    for (const entry of existing) {
      if (isAdviserHookCommand(entry, event)) {
        if (!replaced) {
          updated.push(command);
          replaced = true;
        }
      } else {
        updated.push(entry);
      }
    }
    if (!replaced) updated.push(command);
    edits.push({
      startLine: span.startLine,
      endLine: span.endLine,
      replacement: [formatHookAssignment(event, updated, span.trailingComment)],
    });
  }

  // Apply replacements bottom-up so line indices stay valid.
  const out = [...lines];
  let endIndex = section.endIndex;
  for (const edit of edits.sort((a, b) => b.startLine - a.startLine)) {
    const removed = edit.endLine - edit.startLine + 1;
    out.splice(edit.startLine, removed, ...edit.replacement);
    endIndex += edit.replacement.length - removed;
  }

  if (missing.length > 0) {
    // Insert missing keys right after the last non-blank line inside `[hooks]`, before any
    // blank separator line that precedes the following `[section]`.
    let insertAt = endIndex;
    while (insertAt > section.headerIndex + 1 && (out[insertAt - 1] ?? "").trim() === "") {
      insertAt--;
    }
    const added = missing.map((event) => `${event} = ${JSON.stringify(commands[event])}`);
    out.splice(insertAt, 0, ...added);
  }

  const next = `${out.join(eol)}${eol}`;
  return { content: next, changed: next !== content };
}

/**
 * Removes compact-adviser's hook entries from `[hooks]` in `config.toml`, preserving all other
 * hooks, keys, comments, and sections. Removes `[hooks]` only if it becomes completely empty.
 * Strictly idempotent.
 */
export function uninstallHooksFromToml(content: string): { content: string; changed: boolean } {
  const { lines, eol } = normalizeEol(content);
  const section = findHooksSection(lines);
  if (!section) return { content, changed: false };

  const spans = parseHooksKeys(lines, section);
  const edits: Array<{ startLine: number; endLine: number; replacement: string[] }> = [];

  for (const span of spans) {
    if (!MANAGED_HOOK_EVENTS.includes(span.key as ManagedHookEvent)) continue;
    const existing = parseHookValue(span.rawValue);
    if (existing === undefined) continue;
    const remaining = existing.filter(
      (entry) => !isAdviserHookCommand(entry, span.key as ManagedHookEvent),
    );
    if (remaining.length === existing.length) continue;
    edits.push({
      startLine: span.startLine,
      endLine: span.endLine,
      replacement:
        remaining.length === 0
          ? []
          : [formatHookAssignment(span.key, remaining, span.trailingComment)],
    });
  }

  if (edits.length === 0) return { content, changed: false };

  const out = [...lines];
  let endIndex = section.endIndex;
  for (const edit of edits.sort((a, b) => b.startLine - a.startLine)) {
    const removed = edit.endLine - edit.startLine + 1;
    out.splice(edit.startLine, removed, ...edit.replacement);
    endIndex += edit.replacement.length - removed;
  }

  // If `[hooks]` now holds no remaining keys or comments, remove the empty section header too.
  const bodyHasContent = out
    .slice(section.headerIndex + 1, endIndex)
    .some((line) => line.trim() !== "");
  if (!bodyHasContent) {
    let removeStart = section.headerIndex;
    const removeEnd = endIndex;
    // Also remove one preceding blank separator line if `[hooks]` was at the end of the file.
    if (removeEnd === out.length && removeStart > 0 && (out[removeStart - 1] ?? "").trim() === "") {
      removeStart--;
    }
    out.splice(removeStart, removeEnd - removeStart);
  }

  if (out.length === 0 || out.every((line) => line.trim() === "")) {
    return { content: "", changed: content !== "" };
  }
  const next = `${out.join(eol)}${eol}`;
  return { content: next, changed: next !== content };
}

/** Reports which managed events in `config.toml` currently reference compact-adviser. */
export function inspectInstalledHooks(content: string): ManagedHookEvent[] {
  const { lines } = normalizeEol(content);
  const section = findHooksSection(lines);
  if (!section) return [];
  const installed: ManagedHookEvent[] = [];
  for (const span of parseHooksKeys(lines, section)) {
    if (!MANAGED_HOOK_EVENTS.includes(span.key as ManagedHookEvent)) continue;
    const entries = parseHookValue(span.rawValue);
    if (entries?.some((entry) => isAdviserHookCommand(entry, span.key as ManagedHookEvent))) {
      installed.push(span.key as ManagedHookEvent);
    }
  }
  return installed;
}
