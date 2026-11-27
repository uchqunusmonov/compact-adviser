// Per-session records passed between Jcode's detached `turn_end` observer hook and
// synchronous `post_tool_feedback` delivery hook.
//
// `turn_end` owns cooldown state and writes a verdict when a checkpoint qualifies.
// `post_tool_feedback` atomically claims (renames + unlinks) any applicable verdict so an
// advisory is surfaced once per qualifying checkpoint rather than on every tool call.

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { safeId } from "./paths.ts";
import { initialState, restoreState, type SessionState } from "./state.ts";

/** A verdict older than this is never delivered, whatever else happened. */
export const VERDICT_MAX_AGE_MS = 6 * 60 * 60 * 1000;

export interface Verdict {
  version: 1;
  sessionId: string;
  at: number;
  /** Context tokens when the hint was earned; a sharp drop means a compaction already ran. */
  tokens: number | null;
  score: number;
  floor: number;
}

function writeAtomic(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = join(
    dirname(path),
    `.${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.tmp`,
  );
  writeFileSync(temporary, text, { mode: 0o600 });
  renameSync(temporary, path);
}

function parseVerdictValue(value: unknown): Verdict | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const v = value as Partial<Verdict>;
  if (
    v.version !== 1 ||
    typeof v.sessionId !== "string" ||
    typeof v.at !== "number" ||
    !Number.isFinite(v.at) ||
    !(v.tokens === null || (typeof v.tokens === "number" && Number.isFinite(v.tokens))) ||
    typeof v.score !== "number" ||
    typeof v.floor !== "number"
  ) {
    return undefined;
  }
  return v as Verdict;
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

export function loadSessionState(path: string, now: number): SessionState {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return initialState(false, now);
    throw new Error("Cannot read the compact-adviser session state file; no action is taken.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(
      "The compact-adviser session state file is not valid JSON; no action is taken.",
    );
  }
  return restoreState(parsed, now);
}

export function saveSessionState(path: string, state: SessionState): void {
  writeAtomic(path, `${JSON.stringify(state)}\n`);
}

export function resetSessionState(path: string, now: number): SessionState {
  const state = initialState(true, now);
  saveSessionState(path, state);
  return state;
}

export function saveVerdict(path: string, verdict: Verdict): void {
  writeAtomic(path, `${JSON.stringify(verdict)}\n`);
}

export function clearVerdict(path: string): void {
  rmSync(path, { force: true });
}

export function loadVerdict(path: string): Verdict | undefined {
  return parseVerdictValue(readJson(path));
}

/**
 * Atomically claims and removes the pending verdict at `path` via rename-then-unlink so two
 * concurrent `post_tool_feedback` hooks cannot deliver the same verdict twice.
 */
export function consumeVerdict(
  path: string,
  now: number,
  currentTokens?: number,
): Verdict | undefined {
  const claimed = `${path}.claim.${process.pid}.${now}.${Math.random().toString(16).slice(2, 8)}`;
  try {
    renameSync(path, claimed);
  } catch {
    return undefined;
  }
  try {
    const verdict = parseVerdictValue(readJson(claimed));
    if (!verdict) return undefined;
    return verdictApplies(verdict, now, currentTokens) ? verdict : undefined;
  } finally {
    rmSync(claimed, { force: true });
  }
}

export function verdictApplies(verdict: Verdict, now: number, currentTokens?: number): boolean {
  if (now - verdict.at > VERDICT_MAX_AGE_MS || now < verdict.at - 60000) return false;
  if (
    currentTokens !== undefined &&
    verdict.tokens !== null &&
    currentTokens < verdict.tokens * 0.8
  ) {
    return false;
  }
  return true;
}

/**
 * A one-line note about the last TypeSafe outcome, for `status`. The `turn_end` observer hook
 * runs detached and silent, so a rejected key or billing error would otherwise be invisible.
 * Never holds a key or a judgment, only the error kind.
 */
export function diagnosticPath(dir: string, sessionId: string): string {
  return join(dir, "diagnostics", `${safeId(sessionId)}.txt`);
}

export function saveDiagnostic(path: string, kind: string): void {
  writeAtomic(path, `${kind}\n`);
}

export function clearDiagnostic(path: string): void {
  rmSync(path, { force: true });
}

export function loadDiagnostic(path: string): string | undefined {
  try {
    const text = readFileSync(path, "utf8").trim();
    return text && text.length <= 64 ? text : undefined;
  } catch {
    return undefined;
  }
}
