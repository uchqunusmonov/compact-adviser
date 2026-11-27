// Test fixtures for packages/jcode-plugin: isolated JCODE_HOME lab, loopback TypeSafe server,
// Jcode session JSON writer, and CLI/hook subprocess runner.

import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

export const PACKAGE_ROOT = join(import.meta.dirname, "..");
export const ENTRY = join(PACKAGE_ROOT, "bin", "adviser.ts");

export interface Lab {
  root: string;
  jcodeHome: string;
  dataDir: string;
  cwd: string;
  sessionId: string;
  sessionFile: string;
}

export function lab(t: TestContext, sessionId = "session_test_1795680000_abcdef01"): Lab {
  const root = mkdtempSync(join(tmpdir(), "compact-adviser-jcode-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const jcodeHome = join(root, "jcode-home");
  const cwd = join(root, "project");
  const sessionsDir = join(jcodeHome, "sessions");
  mkdirSync(sessionsDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  return {
    root,
    jcodeHome,
    dataDir: join(jcodeHome, "compact-adviser"),
    cwd,
    sessionId,
    sessionFile: join(sessionsDir, `${sessionId}.json`),
  };
}

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export function runCli(
  args: readonly string[],
  options: { lab: Lab; env?: Record<string, string | undefined>; stdin?: string },
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const env: Record<string, string | undefined> = {
      ...process.env,
      JCODE_HOME: options.lab.jcodeHome,
      ...options.env,
    };
    if (!options.env || !("TYPESAFE_API_KEY" in options.env)) delete env.TYPESAFE_API_KEY;
    if (!options.env || !("TYPESAFE_BASE" in options.env)) delete env.TYPESAFE_BASE;
    if (!options.env || !("COMPACT_ADVISER_DISABLE" in options.env))
      delete env.COMPACT_ADVISER_DISABLE;
    if (!options.env || !("JCODE_SESSION_ID" in options.env)) delete env.JCODE_SESSION_ID;

    const child = spawn(process.execPath, [ENTRY, ...args], {
      cwd: options.lab.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
    if (options.stdin) child.stdin.write(options.stdin);
    child.stdin.end();
  });
}

export function turnEndEnv(
  l: Lab,
  overrides: Record<string, string | undefined> = {},
): Record<string, string | undefined> {
  const payload = {
    event: "turn_end",
    session_id: l.sessionId,
    cwd: l.cwd,
    status: "ok",
    model: "claude-opus-4-6",
    duration_ms: "420",
    prompt_tokens: "150000",
    input_tokens: "150000",
    output_tokens: "240",
    last_assistant_text: "Done, parser fix implemented and tested.",
  };
  return {
    JCODE_HOOK_EVENT: "turn_end",
    JCODE_HOOK_SESSION_ID: l.sessionId,
    JCODE_HOOK_CWD: l.cwd,
    JCODE_HOOK_STATUS: "ok",
    JCODE_HOOK_MODEL: "claude-opus-4-6",
    JCODE_HOOK_DURATION_MS: "420",
    JCODE_HOOK_PROMPT_TOKENS: "150000",
    JCODE_HOOK_INPUT_TOKENS: "150000",
    JCODE_HOOK_OUTPUT_TOKENS: "240",
    JCODE_HOOK_LAST_ASSISTANT_TEXT: "Done, parser fix implemented and tested.",
    JCODE_HOOK_PAYLOAD: JSON.stringify(payload),
    JCODE_HOOKS_DISABLED: "1",
    ...overrides,
  };
}

export function postToolFeedbackEnv(
  l: Lab,
  overrides: Record<string, string | undefined> = {},
): Record<string, string | undefined> {
  const payload = {
    event: "post_tool_feedback",
    session_id: l.sessionId,
    cwd: l.cwd,
    status: "ok",
    tool_name: "bash",
    tool_call_id: "call_1",
  };
  return {
    JCODE_HOOK_EVENT: "post_tool_feedback",
    JCODE_HOOK_SESSION_ID: l.sessionId,
    JCODE_HOOK_CWD: l.cwd,
    JCODE_HOOK_STATUS: "ok",
    JCODE_HOOK_TOOL_NAME: "bash",
    JCODE_HOOK_TOOL_CALL_ID: "call_1",
    JCODE_HOOK_PAYLOAD: JSON.stringify(payload),
    JCODE_HOOKS_DISABLED: "1",
    ...overrides,
  };
}

/** A realistic Jcode persisted session JSON with >20k conversation tokens and a file write. */
export function workedSessionJson(
  l: Lab,
  options: { marker?: string; tokens?: number; window?: number } = {},
): Record<string, unknown> {
  const marker = options.marker ?? "one";
  const tokens = options.tokens ?? 150000;
  const padding =
    `Implementation log for parser-${marker}, verified against unit fixtures. `.repeat(1400);
  return {
    id: l.sessionId,
    parent_id: null,
    title: `Fix parser ${marker}`,
    model: "claude-opus-4-6",
    ...(options.window ? { context_window: options.window } : {}),
    working_dir: l.cwd,
    messages: [
      {
        id: "m_sys",
        role: "user",
        display_role: "system",
        content: [
          { type: "text", text: "<system-reminder>\n# Session Context\n</system-reminder>" },
        ],
      },
      {
        id: "m_user_1",
        role: "user",
        content: [
          {
            type: "text",
            text: `<system-reminder>ignored envelope</system-reminder>Fix the parser bug ${marker}, run the tests, and commit.`,
          },
        ],
      },
      {
        id: "m_asst_1",
        role: "assistant",
        content: [
          { type: "thinking", thinking: "PRIVATE_REASONING_NEVER_SENT" },
          {
            type: "tool_use",
            id: `call_write_${marker}`,
            name: "edit",
            input: { file_path: `/repo/src/parser-${marker}.ts`, edits: [] },
          },
          {
            type: "tool_use",
            id: `call_bash_${marker}`,
            name: "bash",
            input: { command: `npm test > reports/${marker}.log` },
          },
        ],
        token_usage: {
          prompt_tokens: Math.floor(tokens / 2),
          input_tokens: Math.floor(tokens / 2),
          output_tokens: 120,
        },
      },
      {
        id: "m_tool_1",
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: `call_write_${marker}`, content: "Edited ok" },
          {
            type: "tool_result",
            tool_use_id: `call_bash_${marker}`,
            content: "12/12 tests passed",
          },
        ],
      },
      {
        id: "m_asst_2",
        role: "assistant",
        content: [
          {
            type: "text",
            text: `Done: parser-${marker} is fixed, 12/12 tests pass, and committed.\n\n${padding}`,
          },
        ],
        token_usage: { prompt_tokens: tokens, input_tokens: tokens, output_tokens: 300 },
      },
    ],
  };
}

export function writeSession(l: Lab, sessionObj: Record<string, unknown>): void {
  writeFileSync(l.sessionFile, JSON.stringify(sessionObj));
}

export interface TypesafeFixture {
  url: string;
  bodies: string[];
  headers: Record<string, string | string[] | undefined>[];
  verdict: { finished: number; handsOn: number };
  status: number;
  delayMs: number;
  onRequest?: () => void;
}

export async function typesafeFixture(t: TestContext): Promise<TypesafeFixture> {
  const fixture: TypesafeFixture = {
    url: "",
    bodies: [],
    headers: [],
    verdict: { finished: 0.96, handsOn: 0.96 },
    status: 200,
    delayMs: 0,
  };
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      fixture.bodies.push(body);
      fixture.headers.push(req.headers);
      fixture.onRequest?.();
      const respond = () => {
        if (fixture.status !== 200) {
          res.writeHead(fixture.status, { "content-type": "text/plain" });
          res.end("upstream error body");
          return;
        }
        const { finished, handsOn } = fixture.verdict;
        const doneChoice = finished >= 0.5 ? "finished" : "not_finished";
        const shapeChoice = handsOn >= 0.5 ? "hands_on" : "coordinating";
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            model: "jev-1.13.0",
            answers: {
              done: {
                type: "choice",
                choice: doneChoice,
                confidence: Math.max(finished, 1 - finished),
                probabilities: {
                  finished,
                  not_finished: Number((1 - finished).toFixed(4)),
                  unclear: 0,
                },
              },
              shape: {
                type: "choice",
                choice: shapeChoice,
                confidence: Math.max(handsOn, 1 - handsOn),
                probabilities: {
                  hands_on: handsOn,
                  coordinating: Number((1 - handsOn).toFixed(4)),
                  unclear: 0,
                },
              },
            },
            usage: { input_tokens: 1800, output_tokens: 40 },
          }),
        );
      };
      if (fixture.delayMs > 0) setTimeout(respond, fixture.delayMs);
      else respond();
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (addr && typeof addr !== "string") {
        fixture.url = `http://127.0.0.1:${addr.port}/v1/systemone`;
      }
      resolve();
    });
  });
  t.after(() => server.close());
  return fixture;
}
