#!/usr/bin/env node
// compact-adviser for Jcode: the single entry point behind lifecycle hooks and the CLI.
//
// Jcode executes configured lifecycle hooks directly from `$JCODE_HOME/config.toml` `[hooks]`:
//   - `turn_end` (detached observer) reads the session transcript and token counts, runs the
//     shared cheap local gates and TypeSafe Jev judgment (`../lib/judge.ts`), and records a
//     per-session verdict file when the checkpoint qualifies.
//   - `post_tool_feedback` (synchronous after successful tool calls) atomically consumes any
//     pending verdict for that session and prints the one-line advisory to stdout, which Jcode
//     appends under `[post_tool_feedback]`. Fast, local-only, and at-most-once per checkpoint.
//   - `session_start` / `session_end` clean up closed-session verdicts and prune stale records.
//
// Every hook path is fail-open and respects `COMPACT_ADVISER_DISABLE`. This package ships as
// erasable TypeScript with zero runtime dependencies and runs directly under Node >= 22.18.

import { createHash } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_MINIMUM,
  formatTokens,
  HINT,
  parseBudget,
  parseMinimum,
  parseMode,
  parseSavedApiKey,
  readSettings,
  type Settings,
  SettingsError,
  writeSettings,
} from "../lib/config.ts";
import { DISABLE_ENV, disabledByEnv } from "../lib/disable.ts";
import { formatKeyStatus, parseDotenvKey, resolveTypesafeApiKey } from "../lib/env.ts";
import {
  effectiveBudget,
  floorFor,
  JudgeError,
  judge,
  MAX_RESPONSE_BYTES,
  qualifies,
  requestBody,
  score,
  typesafeEndpoint,
} from "../lib/judge.ts";
import {
  errorLogLine,
  loggedJudgeErrorKind,
  requestLogLine,
  requestLogPath,
  responseLogLine,
} from "../lib/log.ts";
import {
  configTomlPath,
  dataDir,
  type Env,
  jcodeHome,
  jcodeSessionFile,
  launcherPath,
  sessionStatePath,
  settingsPath,
  verdictPath,
} from "../lib/paths.ts";
import { parseProfile } from "../lib/profile.ts";
import { type MessageLike, snapshot } from "../lib/snapshot.ts";
import {
  backoff,
  completeExchange,
  cooldownReason,
  initialState,
  SESSION_RETENTION_MS,
} from "../lib/state.ts";
import {
  clearDiagnostic,
  clearVerdict,
  consumeVerdict,
  diagnosticPath,
  loadDiagnostic,
  loadSessionState,
  loadVerdict,
  saveDiagnostic,
  saveSessionState,
  saveVerdict,
  verdictApplies,
} from "../lib/store.ts";
import {
  inspectInstalledHooks,
  installHooksIntoToml,
  MANAGED_HOOK_EVENTS,
  type ManagedHookCommands,
  type ManagedHookEvent,
  uninstallHooksFromToml,
} from "../lib/toml.ts";
import { readSessionTranscript } from "../lib/transcript.ts";
import { type HookTokens, parseTokenCount, resolveUsage, usageFraction } from "../lib/usage.ts";

const LOOPBACK_ENDPOINT = /^http:\/\/127\.0\.0\.1:\d{1,5}\/[\x21-\x7e]*$/;
/** Conversation tokens below which a full transcript is too small to be worth judging yet. */
export const MINIMUM_CONVERSATION_TOKENS = 20000;

const USAGE = `compact-adviser (Jcode)

  install                    register lifecycle hooks in $JCODE_HOME/config.toml (idempotent)
  uninstall                  remove compact-adviser hooks from $JCODE_HOME/config.toml
  status                     what the adviser would do right now
  mode hint|off              hint shows advice; off disables it (Jcode's own compaction is unaffected)
  threshold <tokens|default> minimum context tokens before a checkpoint is judged
  budget <tokens|off>        relax the hint floor toward this context size, or the window if smaller
  key <value>|key clear      save or clear the TypeSafe API key (TYPESAFE_API_KEY still wins)
  key status                 report where the active TypeSafe API key comes from (never prints it)
  log on|off                 TypeSafe request logging, off by default
  snooze [session-id]        no advice for three more completed exchanges in this session
  dismiss [session-id]       clear any pending advisory for this session`;

// --- small helpers ------------------------------------------------------------------

function out(text: string): void {
  process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
}

function fail(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

function currentEnv(): Env {
  return process.env;
}

function settingsOrThrow(env: Env = currentEnv()): Settings {
  return readSettings(settingsPath(env));
}

function updateSettings(patch: Partial<Settings>, env: Env = currentEnv()): Settings {
  const current = settingsOrThrow(env);
  const next: Settings = { ...current, ...patch, version: 1 };
  writeSettings(settingsPath(env), next);
  return next;
}

function dotenvKey(cwd: string): string | undefined {
  try {
    return parseDotenvKey(readFileSync(join(cwd, ".env"), "utf8"), "TYPESAFE_API_KEY");
  } catch {
    return undefined;
  }
}

function resolveKey(settings: Settings, cwd: string, env: Env = currentEnv()) {
  return resolveTypesafeApiKey(env.TYPESAFE_API_KEY, settings.typesafeApiKey, dotenvKey(cwd));
}

function testEndpoint(env: Env = currentEnv()): string | undefined {
  const value = env.COMPACT_ADVISER_TEST_ENDPOINT;
  return value !== undefined && LOOPBACK_ENDPOINT.test(value) ? value : undefined;
}

/** The live regression's fixture, else TypeSafe under `TYPESAFE_BASE` from the hook environment. */
function judgeEndpoint(env: Env = currentEnv()): string {
  const endpoint = testEndpoint(env) ?? typesafeEndpoint(env.TYPESAFE_BASE);
  if (endpoint === undefined) throw new JudgeError("configuration");
  return endpoint;
}

async function readBoundedText(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > MAX_RESPONSE_BYTES) return "x".repeat(MAX_RESPONSE_BYTES + 1);
      chunks.push(next.value);
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // Already closed.
    }
  }
  const all = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    all.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(all);
}

function cancellableJudgeTransport(): {
  fetch: (
    url: string,
    init: { method: string; headers: Record<string, string>; body: string },
  ) => Promise<{ status: number; ok: boolean; text: string }>;
  sleep: (ms: number) => Promise<void>;
} {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stopTimer = () => {
    if (timer === undefined) return;
    clearTimeout(timer);
    timer = undefined;
  };
  return {
    fetch: async (url, init) => {
      try {
        const response = await fetch(url, { ...init, signal: controller.signal });
        const text = await readBoundedText(response);
        stopTimer();
        return { status: response.status, ok: response.ok, text };
      } catch (error) {
        stopTimer();
        if (controller.signal.aborted) {
          return await new Promise<{ status: number; ok: boolean; text: string }>(() => undefined);
        }
        throw error;
      }
    },
    sleep: (ms) =>
      new Promise((resolve) => {
        timer = setTimeout(() => {
          timer = undefined;
          resolve();
          controller.abort();
        }, ms);
      }),
  };
}

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** Formats a launcher command string for Jcode's shell-style direct-exec hook parser. */
export function formatHookCommand(launcher: string, event: ManagedHookEvent): string {
  const safe = /^[A-Za-z0-9_./:@+-]+$/.test(launcher) ? launcher : shellQuote(launcher);
  return `${safe} hook ${event}`;
}

function appendLog(sessionId: string, line: string, env: Env = currentEnv()): void {
  try {
    const dir = dataDir(env);
    const path = requestLogPath(dir, sessionId);
    mkdirSync(dir, { recursive: true });
    appendFileSync(path, line, { mode: 0o600 });
  } catch {
    // Logging must never replace or delay a judgment.
  }
}

function checkpointKey(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function writeFileAtomic(path: string, content: string, mode = 0o600): void {
  mkdirSync(dirname(path), { recursive: true });
  let finalMode = mode;
  try {
    finalMode = statSync(path).mode & 0o777;
  } catch {
    // New file: keep default mode.
  }
  const temporary = join(
    dirname(path),
    `.${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.tmp`,
  );
  writeFileSync(temporary, content, { mode: finalMode });
  renameSync(temporary, path);
}

// --- Jcode hook payload parsing -----------------------------------------------------

export interface JcodeHookContext {
  event: string;
  sessionId?: string;
  cwd: string;
  status?: string;
  model?: string;
  lastAssistantText?: string;
  tokens: HookTokens;
}

function nonemptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

/**
 * Reads Jcode hook metadata from `JCODE_HOOK_PAYLOAD` JSON and individual `JCODE_HOOK_*`
 * environment variables. Individual env vars win when both are present.
 */
export function readHookContext(
  env: Env = currentEnv(),
  cwdFallback = process.cwd(),
): JcodeHookContext {
  let payload: Record<string, unknown> = {};
  const rawPayload = env.JCODE_HOOK_PAYLOAD;
  if (typeof rawPayload === "string" && rawPayload.trim()) {
    try {
      const parsed = JSON.parse(rawPayload) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        payload = parsed as Record<string, unknown>;
      }
    } catch {
      payload = {};
    }
  }

  const event = nonemptyString(env.JCODE_HOOK_EVENT) ?? nonemptyString(payload.event) ?? "";
  const sessionId = nonemptyString(env.JCODE_HOOK_SESSION_ID) ?? nonemptyString(payload.session_id);
  const cwd = nonemptyString(env.JCODE_HOOK_CWD) ?? nonemptyString(payload.cwd) ?? cwdFallback;
  const status = nonemptyString(env.JCODE_HOOK_STATUS) ?? nonemptyString(payload.status);
  const model = nonemptyString(env.JCODE_HOOK_MODEL) ?? nonemptyString(payload.model);
  const lastAssistantText =
    typeof env.JCODE_HOOK_LAST_ASSISTANT_TEXT === "string" &&
    env.JCODE_HOOK_LAST_ASSISTANT_TEXT.trim() !== ""
      ? env.JCODE_HOOK_LAST_ASSISTANT_TEXT
      : typeof payload.last_assistant_text === "string" && payload.last_assistant_text.trim() !== ""
        ? payload.last_assistant_text
        : undefined;

  const tokens: HookTokens = {
    promptTokens:
      parseTokenCount(env.JCODE_HOOK_PROMPT_TOKENS) ?? parseTokenCount(payload.prompt_tokens),
    inputTokens:
      parseTokenCount(env.JCODE_HOOK_INPUT_TOKENS) ?? parseTokenCount(payload.input_tokens),
    outputTokens:
      parseTokenCount(env.JCODE_HOOK_OUTPUT_TOKENS) ?? parseTokenCount(payload.output_tokens),
    cacheReadTokens:
      parseTokenCount(env.JCODE_HOOK_CACHE_READ_TOKENS) ??
      parseTokenCount(payload.cache_read_tokens),
    cacheWriteTokens:
      parseTokenCount(env.JCODE_HOOK_CACHE_WRITE_TOKENS) ??
      parseTokenCount(payload.cache_write_tokens),
    contextWindow: parseTokenCount(payload.context_window),
  };

  return {
    event,
    ...(sessionId === undefined ? {} : { sessionId }),
    cwd,
    ...(status === undefined ? {} : { status }),
    ...(model === undefined ? {} : { model }),
    ...(lastAssistantText === undefined ? {} : { lastAssistantText }),
    tokens,
  };
}

// --- lifecycle hook handlers --------------------------------------------------------

/**
 * Detached `turn_end` observer: evaluates cheap local gates, asks TypeSafe Jev when eligible,
 * and writes a per-session verdict file that `post_tool_feedback` surfaces once.
 * Never writes to stdout.
 */
async function runTurnEnd(context: JcodeHookContext, env: Env = currentEnv()): Promise<void> {
  if (context.status !== "ok") return;
  const sessionId = context.sessionId;
  if (!sessionId) return;
  const now = Date.now();

  let settings: Settings;
  try {
    settings = settingsOrThrow(env);
  } catch {
    return;
  }

  const statePath = sessionStatePath(sessionId, env);
  const verdict = verdictPath(sessionId, env);
  const transcript = readSessionTranscript(jcodeSessionFile(sessionId, env));
  const usage = resolveUsage(transcript, context.tokens);

  let stored = loadSessionState(statePath, now);
  // Jcode does not emit a separate post-compaction hook event yet; a sharp drop in context
  // tokens signals that compaction ran and resets cooldowns cleanly.
  if (
    stored.lastTokens !== null &&
    stored.lastTokens >= MINIMUM_CONVERSATION_TOKENS &&
    usage.tokens !== undefined &&
    usage.tokens < stored.lastTokens * 0.5
  ) {
    clearVerdict(verdict);
    stored = initialState(true, now);
  }

  let state = completeExchange(stored, usage.tokens, now);
  saveSessionState(statePath, state);

  if (settings.mode === "off") {
    clearVerdict(verdict);
    return;
  }

  const key = resolveKey(settings, context.cwd, env);
  const activeKey = key.value?.trim() ?? "";
  if (!activeKey) return;

  if (transcript.unreadable) return;

  let messages: MessageLike[];
  if (transcript.found) {
    if (transcript.messages.length === 0) return;
    messages = transcript.messages;
  } else {
    if (!context.lastAssistantText?.trim()) return;
    messages = [{ role: "assistant", text: context.lastAssistantText, toolUses: [] }];
  }

  const view = snapshot(messages, [activeKey, settings.typesafeApiKey], transcript.hasImages);
  // Guard against judging a tiny conversation inflated only by system prompts when a full
  // transcript is available. Hook-only invocations only carry a 4 KB last-assistant snippet.
  if (transcript.found && view.conversationTokens <= MINIMUM_CONVERSATION_TOKENS) return;

  const tokens = usage.tokens;
  if (tokens === undefined || tokens < settings.minContextTokens) return;
  if (cooldownReason(state, tokens, now) !== undefined) return;

  let profile: ReturnType<typeof parseProfile>;
  try {
    profile = parseProfile(settings.profile);
  } catch {
    return;
  }

  const fingerprint = checkpointKey(view.checkpointText);
  if (state.lastHintKey === fingerprint) return;

  let loggedBody: string | undefined;
  if (settings.logRequests) {
    try {
      loggedBody = requestBody(view.state, profile);
      appendLog(sessionId, requestLogLine(loggedBody), env);
    } catch {
      // Request logging must never replace or delay a judgment.
    }
  }

  let judgment: Awaited<ReturnType<typeof judge>>;
  try {
    judgment = await judge(
      view.state,
      activeKey,
      {
        ...cancellableJudgeTransport(),
        endpoint: judgeEndpoint(env),
      },
      profile,
    );
  } catch (error) {
    if (settings.logRequests) {
      appendLog(sessionId, errorLogLine(loggedJudgeErrorKind(error), loggedBody), env);
    }
    saveSessionState(statePath, backoff(state, now));
    saveDiagnostic(diagnosticPath(dataDir(env), sessionId), loggedJudgeErrorKind(error));
    clearVerdict(verdict);
    return;
  }

  const fraction = usageFraction(usage, settings.contextBudgetTokens);
  if (settings.logRequests) {
    appendLog(
      sessionId,
      responseLogLine(
        loggedBody ?? requestBody(view.state, profile),
        judgment,
        fraction,
        undefined,
        profile,
        effectiveBudget(usage.window ?? Number.NaN, settings.contextBudgetTokens),
      ),
      env,
    );
  }

  state = { ...state, failures: 0, retryAfter: 0, updatedAt: now };
  clearDiagnostic(diagnosticPath(dataDir(env), sessionId));
  let settingsChanged = true;
  try {
    const latest = settingsOrThrow(env);
    settingsChanged =
      latest.mode === "off" ||
      tokens < latest.minContextTokens ||
      latest.profile !== settings.profile ||
      latest.contextBudgetTokens !== settings.contextBudgetTokens;
  } catch {
    settingsChanged = true;
  }

  if (settingsChanged || !qualifies(judgment, fraction, profile)) {
    saveSessionState(statePath, state);
    clearVerdict(verdict);
    return;
  }

  state = { ...state, lastHintAt: state.completed, lastHintKey: fingerprint };
  saveSessionState(statePath, state);
  saveVerdict(verdict, {
    version: 1,
    sessionId,
    at: now,
    tokens,
    score: score(judgment, profile),
    floor: floorFor(fraction, profile),
  });
}

/**
 * Synchronous `post_tool_feedback` hook: fast, zero-network delivery of a pending qualifying
 * verdict. Atomically consumes the verdict so it surfaces once under `[post_tool_feedback]`.
 */
function runPostToolFeedback(context: JcodeHookContext, env: Env = currentEnv()): void {
  const sessionId = context.sessionId;
  if (!sessionId) return;
  let settings: Settings;
  try {
    settings = settingsOrThrow(env);
  } catch {
    return;
  }
  const path = verdictPath(sessionId, env);
  if (settings.mode === "off") {
    clearVerdict(path);
    return;
  }
  const verdict = consumeVerdict(path, Date.now());
  if (!verdict) return;
  out(HINT);
}

function runSessionStart(env: Env = currentEnv()): void {
  pruneStale(env);
}

function runSessionEnd(context: JcodeHookContext, env: Env = currentEnv()): void {
  if (context.sessionId) clearVerdict(verdictPath(context.sessionId, env));
  pruneStale(env);
}

function pruneStale(env: Env = currentEnv()): void {
  const now = Date.now();
  for (const kind of ["sessions", "verdicts", "diagnostics"]) {
    const dir = join(dataDir(env), kind);
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of entries) {
      const path = join(dir, name);
      try {
        if (now - statSync(path).mtimeMs > SESSION_RETENTION_MS) rmSync(path, { force: true });
      } catch {
        // Leave files we cannot stat/remove alone.
      }
    }
  }
}

// --- installer / uninstaller --------------------------------------------------------

export function launcherBody(
  nodePath = process.execPath,
  entryPath = fileURLToPath(import.meta.url),
): string {
  return [
    "#!/bin/sh",
    "# Written by compact-adviser. Do not edit: `compact-adviser install` rewrites it.",
    // biome-ignore lint/suspicious/noTemplateCurlyInString: POSIX shell parameter expansion
    'NODE_BIN="${COMPACT_ADVISER_NODE:-}"',
    'if [ -z "$NODE_BIN" ] || [ ! -x "$NODE_BIN" ]; then',
    `  if [ -x ${shellQuote(nodePath)} ]; then`,
    `    NODE_BIN=${shellQuote(nodePath)}`,
    "  else",
    '    NODE_BIN="$(command -v node 2>/dev/null || true)"',
    "  fi",
    "fi",
    'if [ -z "$NODE_BIN" ]; then',
    "  exit 0",
    "fi",
    `exec "$NODE_BIN" ${shellQuote(entryPath)} "$@"`,
    "",
  ].join("\n");
}

function managedCommands(env: Env = currentEnv()): ManagedHookCommands {
  const launcher = launcherPath(env);
  return {
    turn_end: formatHookCommand(launcher, "turn_end"),
    post_tool_feedback: formatHookCommand(launcher, "post_tool_feedback"),
    session_start: formatHookCommand(launcher, "session_start"),
    session_end: formatHookCommand(launcher, "session_end"),
  };
}

function install(env: Env = currentEnv()): string {
  const launcher = launcherPath(env);
  mkdirSync(dirname(launcher), { recursive: true });
  writeFileSync(launcher, launcherBody(), { mode: 0o700 });
  chmodSync(launcher, 0o700);

  const configPath = configTomlPath(env);
  let existing = "";
  try {
    existing = readFileSync(configPath, "utf8");
  } catch (error) {
    if ((error as { code?: string }).code !== "ENOENT") {
      throw new SettingsError(`Cannot read ${configPath}: ${(error as Error).message}`);
    }
  }

  const result = installHooksIntoToml(existing, managedCommands(env));
  if (result.changed || !existsSync(configPath)) {
    writeFileAtomic(configPath, result.content, 0o600);
  }

  return [
    `Installed compact-adviser Jcode hooks in ${configPath}.`,
    `Launcher: ${launcher}`,
    `Registered hooks: ${MANAGED_HOOK_EVENTS.join(", ")}.`,
    "Existing hooks and other config.toml sections were preserved.",
    "Jcode picks up hook changes automatically on config reload; export COMPACT_ADVISER_DISABLE=1 to silence unattended sessions.",
  ].join("\n");
}

function uninstall(env: Env = currentEnv()): string {
  const configPath = configTomlPath(env);
  let removedFromConfig = false;
  try {
    const existing = readFileSync(configPath, "utf8");
    const result = uninstallHooksFromToml(existing);
    if (result.changed) {
      writeFileAtomic(configPath, result.content, 0o600);
      removedFromConfig = true;
    }
  } catch (error) {
    if ((error as { code?: string }).code !== "ENOENT") {
      throw new SettingsError(`Cannot read ${configPath}: ${(error as Error).message}`);
    }
  }

  const launcher = launcherPath(env);
  const hadLauncher = existsSync(launcher);
  rmSync(launcher, { force: true });

  if (!removedFromConfig && !hadLauncher) {
    return `compact-adviser hooks are not installed in ${configPath}.`;
  }
  return [
    `Removed compact-adviser Jcode hooks from ${configPath}.`,
    "Unrelated hooks and other config.toml sections were preserved.",
  ].join("\n");
}

// --- person-facing commands ---------------------------------------------------------

function activeSessionId(
  explicit: string | undefined,
  env: Env = currentEnv(),
): string | undefined {
  const value =
    explicit?.trim() || env.JCODE_SESSION_ID?.trim() || env.JCODE_HOOK_SESSION_ID?.trim();
  return value || undefined;
}

function statusText(env: Env = currentEnv()): string {
  const settings = settingsOrThrow(env);
  const home = jcodeHome(env);
  const configPath = configTomlPath(env);
  const key = resolveKey(settings, process.cwd(), env);
  let installedHooks: ManagedHookEvent[] = [];
  try {
    installedHooks = inspectInstalledHooks(readFileSync(configPath, "utf8"));
  } catch {
    installedHooks = [];
  }

  const lines = [
    `Mode: ${settings.mode} (Jcode is hint-only; lifecycle hooks cannot run /compact directly).`,
    `Minimum context: ${formatTokens(settings.minContextTokens)} tokens.`,
    `Budget: ${settings.contextBudgetTokens > 0 ? `${formatTokens(settings.contextBudgetTokens)} tokens` : "off"}.`,
    `${formatKeyStatus(key.source)}.`,
    `Request log: ${settings.logRequests ? requestLogPath(dataDir(env), "<session-id>") : "off"}.`,
    `Hooks in ${configPath}: ${installedHooks.length > 0 ? installedHooks.join(", ") : "not installed"}.`,
    `Settings file: ${settingsPath(env)}.`,
    `Jcode home: ${home}.`,
  ];

  const sessionId = activeSessionId(undefined, env);
  if (sessionId) {
    const now = Date.now();
    const state = loadSessionState(sessionStatePath(sessionId, env), now);
    const transcript = readSessionTranscript(jcodeSessionFile(sessionId, env));
    const usage = resolveUsage(transcript, {});
    const fraction = usageFraction(usage, settings.contextBudgetTokens);
    const pending = loadVerdict(verdictPath(sessionId, env));
    const pendingActive = pending !== undefined && verdictApplies(pending, now, usage.tokens);
    lines.push(
      `Session ${sessionId}: ${state.completed} completed exchange(s) since the last compaction.`,
      `Context: ${usage.tokens === undefined ? "unknown" : formatTokens(usage.tokens)}${
        Number.isFinite(fraction)
          ? ` (${Math.round(fraction * 100)}% of the ${effectiveBudget(usage.window ?? Number.NaN, settings.contextBudgetTokens) > 0 ? "budget" : "window"}; hint floor ${floorFor(fraction, parseProfile(settings.profile)).toFixed(2)})`
          : ` (usage unknown; hint floor ${floorFor(Number.NaN, parseProfile(settings.profile)).toFixed(2)})`
      }.`,
      `Cooldown: ${
        usage.tokens === undefined
          ? "unknown until Jcode records this session's token usage."
          : (cooldownReason(state, usage.tokens, now) ?? "none; semantic checks still apply.")
      }`,
      `Pending advisory: ${pendingActive ? "yes" : "none"}.`,
    );
    const diagnostic = loadDiagnostic(diagnosticPath(dataDir(env), sessionId));
    if (diagnostic) lines.push(`Last TypeSafe outcome: ${diagnostic}.`);
  }
  return lines.join("\n");
}

function snooze(explicitSessionId: string | undefined, env: Env = currentEnv()): string {
  const sessionId = activeSessionId(explicitSessionId, env);
  if (!sessionId) {
    return "No session id provided or found in JCODE_SESSION_ID; pass a session id or run inside a Jcode session.";
  }
  const now = Date.now();
  const path = sessionStatePath(sessionId, env);
  const state = loadSessionState(path, now);
  saveSessionState(path, {
    ...state,
    snoozeUntil: state.completed + 4,
    updatedAt: now,
  });
  clearVerdict(verdictPath(sessionId, env));
  return "Advice snoozed for three completed exchanges.";
}

function dismiss(explicitSessionId: string | undefined, env: Env = currentEnv()): string {
  const sessionId = activeSessionId(explicitSessionId, env);
  if (!sessionId) {
    return "No session id provided or found in JCODE_SESSION_ID; pass a session id or run inside a Jcode session.";
  }
  clearVerdict(verdictPath(sessionId, env));
  return "Hint dismissed.";
}

function runCommand(argv: readonly string[], env: Env = currentEnv()): string {
  const [command = "", ...rest] = argv;
  const value = rest.join(" ").trim();
  switch (command) {
    case "install":
      return install(env);
    case "uninstall":
      return uninstall(env);
    case "status":
      return statusText(env);
    case "mode":
      return `Mode saved: ${updateSettings({ mode: parseMode(value) }, env).mode}.`;
    case "hint":
    case "off":
    case "auto":
      return `Mode saved: ${updateSettings({ mode: parseMode(command) }, env).mode}.`;
    case "threshold": {
      const count = value === "default" ? DEFAULT_MINIMUM : parseMinimum(value);
      return `Minimum context saved: ${formatTokens(updateSettings({ minContextTokens: count }, env).minContextTokens)} tokens.`;
    }
    case "budget": {
      const count = updateSettings(
        { contextBudgetTokens: parseBudget(value) },
        env,
      ).contextBudgetTokens;
      return count > 0
        ? `Context budget saved: ${formatTokens(count)} tokens.`
        : "Context budget off: the hint floor follows the model's window.";
    }
    case "key":
      if (value === "status" || value === "") {
        const settings = settingsOrThrow(env);
        return formatKeyStatus(resolveKey(settings, process.cwd(), env).source);
      }
      if (value === "clear") {
        updateSettings({ typesafeApiKey: "" }, env);
        return "Saved TypeSafe API key cleared. TYPESAFE_API_KEY and a cwd .env still apply.";
      }
      updateSettings({ typesafeApiKey: parseSavedApiKey(value) }, env);
      return "TypeSafe API key saved. Status shows the source, never the value.";
    case "log": {
      if (value !== "on" && value !== "off") throw new SettingsError("Choose on or off.");
      updateSettings({ logRequests: value === "on" }, env);
      return `TypeSafe request logging ${value}.`;
    }
    case "snooze":
      return snooze(value || undefined, env);
    case "dismiss":
      return dismiss(value || undefined, env);
    case "":
    case "help":
    case "--help":
    case "-h":
      return USAGE;
    default:
      throw new SettingsError(`Unknown command "${command}".\n\n${USAGE}`);
  }
}

// --- entry point --------------------------------------------------------------------

function normalizeHookEvent(raw: string): string {
  return raw.trim().toLowerCase().replaceAll("-", "_");
}

export async function main(argv: readonly string[]): Promise<void> {
  const [command = "", ...rest] = argv;
  if (disabledByEnv(process.env[DISABLE_ENV])) {
    if (command === "hook") process.exit(0);
    fail("COMPACT_ADVISER_DISABLE is set; compact-adviser is taking no action.");
  }
  if (command === "hook") {
    // Every hook path is fail-open: an adviser error must never disrupt a Jcode turn or tool call.
    try {
      const context = readHookContext(process.env, process.cwd());
      const event = normalizeHookEvent(rest[0] ?? context.event);
      if (event === "turn_end") await runTurnEnd(context, process.env);
      else if (event === "post_tool_feedback") runPostToolFeedback(context, process.env);
      else if (event === "session_start") runSessionStart(process.env);
      else if (event === "session_end") runSessionEnd(context, process.env);
      // `turn_start` and `post_tool` are accepted as silent no-ops if configured.
    } catch {
      // Fail open and silent.
    }
    process.exit(0);
  }
  try {
    out(runCommand([command, ...rest], process.env));
  } catch (error) {
    fail(error instanceof Error ? error.message : "Could not run that command.");
  }
}

const isMain =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) await main(process.argv.slice(2));
