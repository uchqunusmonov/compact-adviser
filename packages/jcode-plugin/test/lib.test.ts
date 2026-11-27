// Unit tests for Jcode-specific modules: transcript parsing, token usage resolution,
// verdict/state store, config validation, path safety, dotenv key resolution, and the
// idempotent `[hooks]` TOML editor. Shared judge/cooldown/redaction/disable/profile
// lockstep invariants are verified in `packages/pi-extension/test/lockstep.test.ts`.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  DEFAULT_SETTINGS,
  formatTokens,
  parseBudget,
  parseMinimum,
  parseMode,
  parseSavedApiKey,
  parseSettings,
  readSettings,
  SettingsError,
  writeSettings,
} from "../lib/config.ts";
import { formatKeyStatus, parseDotenvKey, resolveTypesafeApiKey } from "../lib/env.ts";
import { ENDPOINT, typesafeEndpoint } from "../lib/judge.ts";
import { jcodeHome, jcodeSessionFile, safeId } from "../lib/paths.ts";
import { snapshot } from "../lib/snapshot.ts";
import {
  clearDiagnostic,
  consumeVerdict,
  diagnosticPath,
  loadDiagnostic,
  loadSessionState,
  loadVerdict,
  resetSessionState,
  saveDiagnostic,
  saveSessionState,
  saveVerdict,
  VERDICT_MAX_AGE_MS,
  type Verdict,
  verdictApplies,
} from "../lib/store.ts";
import {
  inspectInstalledHooks,
  installHooksIntoToml,
  isAdviserHookCommand,
  type ManagedHookCommands,
  uninstallHooksFromToml,
} from "../lib/toml.ts";
import {
  parseSessionJson,
  readSessionTranscript,
  stripSystemEnvelopes,
} from "../lib/transcript.ts";
import { parseTokenCount, resolveUsage, UNKNOWN_USAGE, usageFraction } from "../lib/usage.ts";

const MANAGED_COMMANDS: ManagedHookCommands = {
  turn_end: "/home/u/.jcode/compact-adviser/adviser.sh hook turn_end",
  post_tool_feedback: "/home/u/.jcode/compact-adviser/adviser.sh hook post_tool_feedback",
  session_start: "/home/u/.jcode/compact-adviser/adviser.sh hook session_start",
  session_end: "/home/u/.jcode/compact-adviser/adviser.sh hook session_end",
};

test("transcript parser pairs tool results, strips system envelopes, skips thinking, and reads usage", () => {
  const session = {
    id: "sess-1",
    model: "claude-opus-4-6",
    context_window: 200000,
    compaction: {
      summary_text: "Previously migrated auth middleware.",
    },
    messages: [
      {
        id: "m0",
        role: "user",
        display_role: "system",
        content: [{ type: "text", text: "System prompt that must not be sent." }],
      },
      {
        id: "m1",
        role: "user",
        content: [
          {
            type: "text",
            text: "<system-reminder>\nContext header\n</system-reminder>\nFix the parser and run tests.",
          },
          { type: "image", source: { type: "base64", data: "AAAA" } },
        ],
      },
      {
        id: "m2",
        role: "assistant",
        content: [
          { type: "thinking", thinking: "Internal hidden reasoning." },
          { type: "text", text: "Editing parser.ts." },
          {
            type: "tool_use",
            id: "call-1",
            name: "edit",
            input: { file_path: "/repo/src/parser.ts", edits: [] },
          },
          {
            type: "tool_use",
            id: "call-2",
            name: "bash",
            input: '{"command":"npm test > reports/out.log"}',
          },
        ],
        token_usage: {
          input_tokens: 10000,
          cache_read_input_tokens: 40000,
          cache_creation_input_tokens: 5000,
          output_tokens: 200,
        },
      },
      {
        id: "m3",
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "call-1", content: "Edited ok" },
          {
            type: "tool_result",
            tool_use_id: "call-2",
            content: [{ type: "text", text: "1 test failed" }],
            is_error: true,
          },
        ],
      },
      {
        id: "m4",
        role: "assistant",
        content: [{ type: "text", text: "Fixed and all tests pass." }],
        token_usage: { prompt_tokens: 62000, input_tokens: 62000, output_tokens: 150 },
      },
    ],
  };

  const parsed = parseSessionJson(JSON.stringify(session));
  assert.equal(parsed.found, true);
  assert.equal(parsed.unreadable, false);
  assert.equal(parsed.hasImages, true);
  assert.equal(parsed.lastTokens, 62000);
  assert.equal(parsed.window, 200000);
  assert.equal(parsed.model, "claude-opus-4-6");
  // Compaction summary + user + assistant(tools) + assistant(final); m0 and m3 (only tool_results) omitted.
  assert.deepEqual(
    parsed.messages.map((m) => m.role),
    ["user", "user", "assistant", "assistant"],
  );
  assert.match(parsed.messages[0]?.text ?? "", /Previously migrated auth middleware/);
  assert.equal(parsed.messages[1]?.text, "Fix the parser and run tests.");
  assert.equal(parsed.messages[2]?.text, "Editing parser.ts.");
  assert.deepEqual(
    parsed.messages[2]?.toolUses.map((u) => [u.tool, u.text, u.isError]),
    [
      ["edit", "Edited ok", undefined],
      ["bash", "1 test failed", true],
    ],
  );
  const view = snapshot(parsed.messages, [], parsed.hasImages);
  assert.equal(view.state.previousSummary?.includes("Previously migrated auth middleware"), true);
  // call-2 had is_error: true, so only the successful edit artifact is recorded.
  assert.deepEqual(view.state.savedArtifacts, ["/repo/src/parser.ts"]);
  assert.equal(view.state.coverage.hasImages, true);
  assert.ok(!JSON.stringify(view.state).includes("Internal hidden reasoning"));
  assert.ok(!JSON.stringify(view.state).includes("System prompt that must not be sent"));
});

test("stripSystemEnvelopes removes multiple system-reminder blocks", () => {
  assert.equal(
    stripSystemEnvelopes(
      "<system-reminder>a</system-reminder>Hello<system-reminder>b\nc</system-reminder>",
    ),
    "Hello",
  );
});

test("readSessionTranscript distinguishes missing files from corrupt JSON", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "jcode-transcript-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const missing = readSessionTranscript(join(dir, "missing.json"));
  assert.equal(missing.found, false);
  assert.equal(missing.unreadable, false);

  const corruptPath = join(dir, "corrupt.json");
  writeFileSync(corruptPath, "{ not json");
  const corrupt = readSessionTranscript(corruptPath);
  assert.equal(corrupt.found, false);
  assert.equal(corrupt.unreadable, true);

  assert.equal(readSessionTranscript(undefined).found, false);
});

test("snapshot recognizes Jcode write tools, apply_patch paths, and bash writes while filtering sensitive paths", () => {
  const { messages } = parseSessionJson(
    JSON.stringify({
      messages: [
        {
          role: "assistant",
          content: [
            { type: "tool_use", id: "1", name: "write", input: { file_path: "src/a.ts" } },
            { type: "tool_use", id: "2", name: "edit", input: { file_path: ".env" } },
            {
              type: "tool_use",
              id: "3",
              name: "apply_patch",
              input: {
                patch_text: [
                  "*** Begin Patch",
                  "*** Update File: src/b.ts",
                  "*** Add File: docs/notes.md",
                  "*** Add File: secrets/.env.local",
                  "*** End Patch",
                ].join("\n"),
              },
            },
            {
              type: "tool_use",
              id: "4",
              name: "patch",
              input: {
                patch_text: "--- a/src/c.ts\n+++ b/src/c.ts\n@@ -1 +1 @@\n-x\n+y\n",
              },
            },
            {
              type: "tool_use",
              id: "5",
              name: "bash",
              input: { command: "echo hi > out.txt && cat x | tee copy.txt && git status" },
            },
            {
              type: "tool_use",
              id: "6",
              name: "bash",
              input: { command: "npm test" },
            },
          ],
        },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "1", content: "ok" },
            { type: "tool_result", tool_use_id: "2", content: "ok" },
            { type: "tool_result", tool_use_id: "3", content: "ok" },
            { type: "tool_result", tool_use_id: "4", content: "ok" },
            { type: "tool_result", tool_use_id: "5", content: "ok" },
            { type: "tool_result", tool_use_id: "6", content: "ok" },
          ],
        },
      ],
    }),
  );
  assert.deepEqual(snapshot(messages).state.savedArtifacts, [
    "src/a.ts",
    "src/b.ts",
    "docs/notes.md",
    "src/c.ts",
    "out.txt",
    "copy.txt",
  ]);
});

test("usage resolution prefers session token_usage, falls back to hook fields, and computes fractions", () => {
  assert.equal(parseTokenCount(42000), 42000);
  assert.equal(parseTokenCount(" 42000 "), 42000);
  assert.equal(parseTokenCount(-1), undefined);
  assert.equal(parseTokenCount("12.5"), undefined);
  assert.equal(parseTokenCount(""), undefined);

  const emptyTranscript = { found: false, unreadable: false, messages: [], hasImages: false };
  assert.deepEqual(
    resolveUsage(
      { ...emptyTranscript, found: true, lastTokens: 90000, window: 200000 },
      { promptTokens: 150000 },
    ),
    { tokens: 90000, window: 200000, source: "session" },
  );
  assert.deepEqual(
    resolveUsage(emptyTranscript, {
      promptTokens: 80000,
      inputTokens: 10000,
      contextWindow: 200000,
    }),
    { tokens: 80000, window: 200000, source: "hook" },
  );
  assert.deepEqual(
    resolveUsage(emptyTranscript, {
      inputTokens: 20000,
      cacheReadTokens: 30000,
      cacheWriteTokens: 5000,
    }),
    { tokens: 55000, source: "hook" },
  );
  assert.deepEqual(resolveUsage(emptyTranscript, {}), UNKNOWN_USAGE);

  assert.equal(usageFraction({ tokens: 100000, window: 200000, source: "session" }, 0), 0.5);
  assert.equal(usageFraction({ tokens: 100000, window: 200000, source: "session" }, 125000), 0.8);
  assert.equal(usageFraction({ tokens: 100000, source: "hook" }, 200000), 0.5);
  assert.ok(Number.isNaN(usageFraction({ tokens: 100000, source: "hook" }, 0)));
  assert.ok(Number.isNaN(usageFraction(UNKNOWN_USAGE, 200000)));
});

test("store verdict expiry, atomic consumption, session state, and diagnostics", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "jcode-store-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const now = 1_700_000_000_000;
  const verdict: Verdict = {
    version: 1,
    sessionId: "sess-1",
    at: now,
    tokens: 100000,
    score: 0.92,
    floor: 0.7,
  };
  assert.equal(verdictApplies(verdict, now + 1000, 105000), true);
  assert.equal(verdictApplies(verdict, now + VERDICT_MAX_AGE_MS + 1, 105000), false);
  assert.equal(verdictApplies(verdict, now - 61000, 105000), false);
  assert.equal(verdictApplies(verdict, now + 1000, 79000), false);

  const vPath = join(dir, "verdicts", "sess-1.json");
  saveVerdict(vPath, verdict);
  assert.deepEqual(loadVerdict(vPath), verdict);
  assert.deepEqual(consumeVerdict(vPath, now + 500, 100000), verdict);
  // Second claim sees nothing: at-most-once delivery.
  assert.equal(consumeVerdict(vPath, now + 600, 100000), undefined);

  const sPath = join(dir, "sessions", "sess-1.json");
  const init = loadSessionState(sPath, now);
  assert.equal(init.completed, 0);
  saveSessionState(sPath, { ...init, completed: 5 });
  assert.equal(loadSessionState(sPath, now).completed, 5);
  const reset = resetSessionState(sPath, now + 1000);
  assert.equal(reset.compacted, true);
  assert.equal(reset.completed, 0);

  const dPath = diagnosticPath(dir, "sess-1");
  saveDiagnostic(dPath, "billing");
  assert.equal(loadDiagnostic(dPath), "billing");
  clearDiagnostic(dPath);
  assert.equal(loadDiagnostic(dPath), undefined);
});

test("config, paths, and env key resolution enforce contracts and safety boundaries", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "jcode-cfg-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  assert.equal(parseMode("hint"), "hint");
  assert.equal(parseMode("OFF"), "off");
  assert.throws(() => parseMode("auto"), /hint-only/);
  assert.throws(() => parseMode("bogus"), SettingsError);

  assert.equal(parseMinimum("50000"), 50000);
  assert.throws(() => parseMinimum("0"), SettingsError);
  assert.throws(() => parseMinimum("-10"), SettingsError);
  assert.equal(parseBudget("off"), 0);
  assert.equal(parseBudget("300000"), 300000);
  assert.throws(() => parseBudget("-5"), SettingsError);
  assert.equal(parseSavedApiKey("  tsk-abc  "), "tsk-abc");
  assert.throws(() => parseSavedApiKey(""), SettingsError);
  assert.throws(() => parseSavedApiKey("bad\nkey"), SettingsError);
  assert.equal(formatTokens(40000), "40,000");

  const sPath = join(dir, "settings.json");
  assert.deepEqual(readSettings(sPath), DEFAULT_SETTINGS);
  writeSettings(sPath, { ...DEFAULT_SETTINGS, minContextTokens: 60000, logRequests: true });
  assert.equal(readSettings(sPath).minContextTokens, 60000);
  assert.throws(() => parseSettings({ version: 2 }), SettingsError);
  writeFileSync(sPath, "{ bad json");
  assert.throws(() => readSettings(sPath), SettingsError);

  assert.equal(jcodeHome({ JCODE_HOME: "/tmp/custom///" }), "/tmp/custom");
  assert.equal(jcodeSessionFile("sess_1", { JCODE_HOME: "/tmp/h" }), "/tmp/h/sessions/sess_1.json");
  assert.equal(jcodeSessionFile("../escape", { JCODE_HOME: "/tmp/h" }), undefined);
  assert.equal(jcodeSessionFile("a/b", { JCODE_HOME: "/tmp/h" }), undefined);
  assert.equal(jcodeSessionFile("..", { JCODE_HOME: "/tmp/h" }), undefined);
  assert.equal(safeId("../weird id!"), "_weird_id_");

  const dotenv = [
    "# comment",
    "TYPESAFE_API_KEY=first",
    'export TYPESAFE_API_KEY="second-key"',
  ].join("\n");
  assert.equal(parseDotenvKey(dotenv, "TYPESAFE_API_KEY"), "second-key");
  assert.deepEqual(resolveTypesafeApiKey("env-k", "saved-k", "dotenv-k"), {
    value: "env-k",
    source: "env",
  });
  assert.deepEqual(resolveTypesafeApiKey("", "saved-k", "dotenv-k"), {
    value: "saved-k",
    source: "saved",
  });
  assert.deepEqual(resolveTypesafeApiKey(undefined, "", "dotenv-k"), {
    value: "dotenv-k",
    source: ".env",
  });
  assert.deepEqual(resolveTypesafeApiKey(undefined, "", ""), {
    value: undefined,
    source: "missing",
  });
  assert.equal(formatKeyStatus("saved"), "Key: saved");
  assert.equal(typesafeEndpoint(undefined), ENDPOINT);
});

test("TOML hook installer creates [hooks], preserves existing sections/hooks, and is idempotent", () => {
  const empty = installHooksIntoToml("", MANAGED_COMMANDS);
  assert.equal(empty.changed, true);
  assert.deepEqual(inspectInstalledHooks(empty.content), [
    "turn_end",
    "post_tool_feedback",
    "session_start",
    "session_end",
  ]);
  const emptyAgain = installHooksIntoToml(empty.content, MANAGED_COMMANDS);
  assert.equal(emptyAgain.changed, false);
  assert.equal(emptyAgain.content, empty.content);

  const rich = [
    "[providers.local]",
    'note = """',
    "[hooks]",
    'turn_end = "not a real hooks section"',
    '"""',
    'default_model = "gpt-4o"',
    "",
    "[hooks]",
    "# Keep my custom notifier",
    'turn_end = "notify-send done" # inline comment',
    "post_tool_feedback = [",
    '  "my-linter --check",',
    "]",
    'post_tool = "echo unrelated"',
    "",
    "[ui]",
    "theme = 'dark'",
    "",
  ].join("\n");

  const installed = installHooksIntoToml(rich, MANAGED_COMMANDS);
  assert.equal(installed.changed, true);
  assert.ok(installed.content.includes('[providers.local]\nnote = """\n[hooks]\n'));
  assert.ok(installed.content.includes('post_tool = "echo unrelated"'));
  assert.ok(installed.content.includes("# Keep my custom notifier"));
  assert.ok(installed.content.includes("[ui]\ntheme = 'dark'"));
  assert.ok(
    installed.content.includes(
      `turn_end = ["notify-send done", ${JSON.stringify(MANAGED_COMMANDS.turn_end)}] # inline comment`,
    ),
  );
  assert.ok(
    installed.content.includes(
      `post_tool_feedback = ["my-linter --check", ${JSON.stringify(MANAGED_COMMANDS.post_tool_feedback)}]`,
    ),
  );
  assert.deepEqual(inspectInstalledHooks(installed.content), [
    "turn_end",
    "post_tool_feedback",
    "session_start",
    "session_end",
  ]);

  // Idempotent on second install.
  const second = installHooksIntoToml(installed.content, MANAGED_COMMANDS);
  assert.equal(second.changed, false);
  assert.equal(second.content, installed.content);

  // Updating launcher path replaces our entry in place without duplicating.
  const movedCommands: ManagedHookCommands = {
    turn_end: "/opt/new/.jcode/compact-adviser/adviser.sh hook turn_end",
    post_tool_feedback: "/opt/new/.jcode/compact-adviser/adviser.sh hook post_tool_feedback",
    session_start: "/opt/new/.jcode/compact-adviser/adviser.sh hook session_start",
    session_end: "/opt/new/.jcode/compact-adviser/adviser.sh hook session_end",
  };
  const moved = installHooksIntoToml(installed.content, movedCommands);
  assert.equal(moved.changed, true);
  assert.ok(!moved.content.includes("/home/u/.jcode/compact-adviser/adviser.sh"));
  assert.ok(moved.content.includes("notify-send done"));
  assert.ok(moved.content.includes("/opt/new/.jcode/compact-adviser/adviser.sh hook turn_end"));

  // Uninstall removes only compact-adviser entries and downgrades single-item arrays back to strings.
  const removed = uninstallHooksFromToml(moved.content);
  assert.equal(removed.changed, true);
  assert.deepEqual(inspectInstalledHooks(removed.content), []);
  assert.ok(removed.content.includes('turn_end = "notify-send done" # inline comment'));
  assert.ok(removed.content.includes('post_tool_feedback = "my-linter --check"'));
  assert.ok(removed.content.includes('post_tool = "echo unrelated"'));
  assert.ok(!removed.content.includes("session_start = "));
  assert.ok(!removed.content.includes("session_end = "));
  assert.ok(removed.content.includes("[ui]\ntheme = 'dark'"));

  // Uninstall is strictly idempotent.
  const removedAgain = uninstallHooksFromToml(removed.content);
  assert.equal(removedAgain.changed, false);
  assert.equal(removedAgain.content, removed.content);
});

test("TOML uninstaller removes empty [hooks] section cleanly and rejects invalid hook value types", () => {
  const onlyOurs = ["[providers.x]", 'default_model = "m"', ""].join("\n");
  const installed = installHooksIntoToml(onlyOurs, MANAGED_COMMANDS);
  assert.ok(installed.content.includes("[hooks]"));
  const uninstalled = uninstallHooksFromToml(installed.content);
  assert.equal(uninstalled.changed, true);
  assert.ok(!uninstalled.content.includes("[hooks]"));
  assert.equal(uninstalled.content, onlyOurs);

  // Removing from a file that only had our hooks yields empty content.
  const standalone = installHooksIntoToml("", MANAGED_COMMANDS);
  const cleared = uninstallHooksFromToml(standalone.content);
  assert.equal(cleared.content, "");

  // Non-string/non-array value under [hooks] fails safely rather than clobbering.
  assert.throws(
    () => installHooksIntoToml("[hooks]\nturn_end = 123\n", MANAGED_COMMANDS),
    /Cannot safely update \[hooks\]\.turn_end/,
  );

  assert.equal(isAdviserHookCommand(MANAGED_COMMANDS.turn_end, "turn_end"), true);
  assert.equal(isAdviserHookCommand(MANAGED_COMMANDS.turn_end, "session_end"), false);
  assert.equal(isAdviserHookCommand("echo unrelated", "turn_end"), false);
});
