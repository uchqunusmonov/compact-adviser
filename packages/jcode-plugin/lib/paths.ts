// Where the adviser keeps its own files, and where Jcode keeps its config and sessions.
//
// Jcode respects `JCODE_HOME` (defaulting to `~/.jcode`) for both `config.toml` and
// `sessions/<session-id>.json`. Keeping the adviser's own files under
// `${JCODE_HOME:-~/.jcode}/compact-adviser` lets one environment variable isolate the
// entire plugin for tests and alternate homes.

import { homedir } from "node:os";
import { join } from "node:path";

export type Env = Readonly<Record<string, string | undefined>>;

/** Jcode's own home, which `JCODE_HOME` moves; `config.toml`, `sessions/`, and our data live under it. */
export function jcodeHome(env: Env = process.env): string {
  const override = env.JCODE_HOME?.trim();
  return override ? override.replace(/[\\/]+$/, "") : join(homedir(), ".jcode");
}

export function configTomlPath(env: Env = process.env): string {
  return join(jcodeHome(env), "config.toml");
}

/** Settings, per-session cooldowns, verdicts, diagnostics, request logs, and launcher script. */
export function dataDir(env: Env = process.env): string {
  return join(jcodeHome(env), "compact-adviser");
}

export function settingsPath(env: Env = process.env): string {
  return join(dataDir(env), "settings.json");
}

export function launcherPath(env: Env = process.env): string {
  return join(dataDir(env), "adviser.sh");
}

export function sessionStatePath(sessionId: string, env: Env = process.env): string {
  return join(dataDir(env), "sessions", `${safeId(sessionId)}.json`);
}

export function verdictPath(sessionId: string, env: Env = process.env): string {
  return join(dataDir(env), "verdicts", `${safeId(sessionId)}.json`);
}

/**
 * Jcode's persisted session transcript file at `${JCODE_HOME:-~/.jcode}/sessions/<id>.json`.
 * Rejects path separators and traversal segments so a crafted session id cannot escape `sessions/`.
 */
export function jcodeSessionFile(sessionId: string, env: Env = process.env): string | undefined {
  const trimmed = sessionId.trim();
  if (
    !trimmed ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("\0")
  ) {
    return undefined;
  }
  return join(jcodeHome(env), "sessions", `${trimmed}.json`);
}

/** A session id reaches us from a hook payload, so sanitize before using as a filename. */
export function safeId(sessionId: string): string {
  return sessionId.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "") || "session";
}
