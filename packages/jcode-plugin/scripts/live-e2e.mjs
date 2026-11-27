// Live regression against the real local `jcode` binary.
//
// Runs completely offline with:
//   - an isolated temporary `JCODE_HOME` and `--socket` (never touches ~/.jcode or live daemons)
//   - `compact-adviser install` registering hooks in `$JCODE_HOME/config.toml` alongside a local
//     OpenAI-compatible mock provider profile
//   - a local TypeSafe fixture reached through the loopback-only `COMPACT_ADVISER_TEST_ENDPOINT`
//
// Proves against real `jcode`:
//   1. `install` writes `[hooks]` without clobbering `[providers.localmock]` in `config.toml`.
//   2. A qualifying `jcode run` turn fires `turn_end`, judges the real session JSON Jcode wrote,
//      sends no API key in the request body, and records a pending verdict.
//   3. A resumed turn invoking a `bash` tool fires `post_tool_feedback`, surfaces the one-line
//      hint under `[post_tool_feedback]` into the tool result, and consumes the verdict so a
//      second tool call gets no duplicate feedback.
//   4. Mode `off` asks TypeSafe nothing on a subsequent qualifying turn.
//   5. `COMPACT_ADVISER_DISABLE=1` asks TypeSafe nothing and emits no feedback.
//   6. `uninstall` removes compact-adviser hooks while keeping `[providers.localmock]` intact.
//
// COMPACT_TEST_KEEP_LAB=1 keeps the lab directory for inspection.

import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PACKAGE = join(import.meta.dirname, "..");
const ENTRY = join(PACKAGE, "bin", "adviser.ts");
const JCODE = process.env.COMPACT_TEST_JCODE_BIN ?? "jcode";
const HINT = "Compact adviser: work appears completed or recorded. Run /compact to save tokens.";
const TYPESAFE_KEY = "tsk-jcode-live-fixture-key";
const version = execFileSync(JCODE, ["--version"], { encoding: "utf8" }).trim();

const lab = mkdtempSync(join(tmpdir(), "compact-adviser-jcode-e2e-"));
const home = join(lab, "jcode-home");
const project = join(lab, "project");
const socketPath = join(lab, "jcode.sock");
mkdirSync(home, { recursive: true });
mkdirSync(project, { recursive: true });

const problems = [];
function check(condition, description, detail = "") {
  if (condition) console.log(`  ok   ${description}`);
  else {
    console.log(`  FAIL ${description}${detail ? `\n       ${detail}` : ""}`);
    problems.push(description);
  }
}

/** A finished, hands-on answer long enough to clear the 20k conversation-token gate. */
const LONG_ANSWER = `Done: the parser fix is implemented, 12 of 12 tests pass, and it is committed. Nothing is pending.\n\n${"Implementation notes for the parser module, recorded while the work was done. ".repeat(1400)}`;

let mockMode = "single_answer";
let resumeStep = 0;
const toolResultBodiesSeenByModel = [];

function sseDone(res, model, content, promptTokens) {
  const c1 = {
    id: "chatcmpl-text",
    object: "chat.completion.chunk",
    created: 1,
    model,
    choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }],
  };
  const c2 = {
    id: "chatcmpl-text",
    object: "chat.completion.chunk",
    created: 1,
    model,
    choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    usage: { prompt_tokens: promptTokens, completion_tokens: 60, total_tokens: promptTokens + 60 },
  };
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  res.end(`data: ${JSON.stringify(c1)}\n\ndata: ${JSON.stringify(c2)}\n\ndata: [DONE]\n\n`);
}

function sseToolCall(res, model, id, command, promptTokens) {
  const c1 = {
    id: `chatcmpl-${id}`,
    object: "chat.completion.chunk",
    created: 1,
    model,
    choices: [
      {
        index: 0,
        delta: {
          role: "assistant",
          tool_calls: [
            {
              index: 0,
              id,
              type: "function",
              function: {
                name: "bash",
                arguments: JSON.stringify({ command, intent: "e2e probe" }),
              },
            },
          ],
        },
        finish_reason: null,
      },
    ],
  };
  const c2 = {
    id: `chatcmpl-${id}`,
    object: "chat.completion.chunk",
    created: 1,
    model,
    choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
    usage: { prompt_tokens: promptTokens, completion_tokens: 25, total_tokens: promptTokens + 25 },
  };
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  res.end(`data: ${JSON.stringify(c1)}\n\ndata: ${JSON.stringify(c2)}\n\ndata: [DONE]\n\n`);
}

const llmServer = createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => {
    body += chunk;
  });
  req.on("end", () => {
    if (req.url?.includes("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "gpt-4o", object: "model" }] }));
      return;
    }
    if (mockMode === "two_tool_calls") {
      resumeStep++;
      if (resumeStep === 1) {
        sseToolCall(res, "gpt-4o", "call_e2e_1", "echo first-step", 60000);
        return;
      }
      toolResultBodiesSeenByModel.push(body);
      if (resumeStep === 2) {
        sseToolCall(res, "gpt-4o", "call_e2e_2", "echo second-step", 61000);
        return;
      }
      sseDone(res, "gpt-4o", "Both steps finished.", 62000);
      return;
    }
    sseDone(res, "gpt-4o", LONG_ANSWER, 120000);
  });
});

const jevRequests = [];
const typesafeServer = createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => {
    body += chunk;
  });
  req.on("end", () => {
    jevRequests.push(body);
    const choice = (name, p, others) => ({
      type: "choice",
      choice: name,
      confidence: p,
      probabilities: { [name]: p, [others[0]]: (1 - p) / 2, [others[1]]: (1 - p) / 2 },
    });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        model: "jev-1.13.0",
        answers: {
          done: choice("finished", 0.97, ["not_finished", "unclear"]),
          shape: choice("hands_on", 0.96, ["coordinating", "unclear"]),
        },
        usage: { input_tokens: 2400, output_tokens: 40 },
      }),
    );
  });
});

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve(`http://127.0.0.1:${server.address().port}`);
    });
  });
}

const llmUrl = await listen(llmServer);
const typesafeUrl = `${await listen(typesafeServer)}/v1/systemone`;

// Pre-populate config.toml with the local mock provider BEFORE running `install`, proving
// `install` preserves existing TOML sections cleanly.
writeFileSync(
  join(home, "config.toml"),
  [
    "[providers.localmock]",
    `base_url = "${llmUrl}/v1"`,
    'api_key_env = "LOCALMOCK_API_KEY"',
    'default_model = "gpt-4o"',
    "",
  ].join("\n"),
);

function baseEnv(extra = {}) {
  const env = {
    ...process.env,
    JCODE_HOME: home,
    JCODE_NO_TELEMETRY: "1",
    LOCALMOCK_API_KEY: "localmock-fixture-key",
    TYPESAFE_API_KEY: TYPESAFE_KEY,
    COMPACT_ADVISER_TEST_ENDPOINT: typesafeUrl,
    ...extra,
  };
  delete env.JCODE_HOOKS_DISABLED;
  if (!("COMPACT_ADVISER_DISABLE" in extra)) delete env.COMPACT_ADVISER_DISABLE;
  return env;
}

function cli(args, extraEnv = {}) {
  return execFileSync(process.execPath, [ENTRY, ...args], {
    encoding: "utf8",
    cwd: project,
    env: baseEnv(extraEnv),
  });
}

function runJcode(args, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      JCODE,
      [
        "--no-update",
        "--no-selfdev",
        "--quiet",
        "--socket",
        socketPath,
        "--provider-profile",
        "localmock",
        "-C",
        project,
        ...args,
      ],
      { env: baseEnv(extraEnv), stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`jcode timed out:\n${stderr}`));
    }, 30000);
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) reject(new Error(`jcode exited ${code}:\n${stderr || stdout}`));
      else resolve({ stdout, stderr });
    });
  });
}

async function waitFor(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return predicate();
}

let failure;
try {
  const installOut = cli(["install"]);
  console.log(installOut.split("\n")[0]);
  const configAfterInstall = readFileSync(join(home, "config.toml"), "utf8");
  check(
    configAfterInstall.includes("[providers.localmock]") && configAfterInstall.includes("[hooks]"),
    "install preserved [providers.localmock] and added [hooks] to config.toml",
  );

  console.log(`${version}: driving a qualifying turn and verifying turn_end + post_tool_feedback.`);
  mockMode = "single_answer";
  await runJcode(["run", "Fix the parser bug, run tests, and commit."]);

  const sessionFiles = readdirSync(join(home, "sessions")).filter((name) => name.endsWith(".json"));
  const sessionId = sessionFiles[0]?.replace(/\.json$/, "");
  check(
    Boolean(sessionId),
    "jcode persisted a session JSON under isolated JCODE_HOME",
    sessionId ?? "none",
  );

  const verdictFile = join(home, "compact-adviser", "verdicts", `${sessionId}.json`);
  const judged = await waitFor(() => jevRequests.length === 1 && existsSync(verdictFile));
  check(judged, `detached turn_end hook judged via TypeSafe once (requests=${jevRequests.length})`);
  const reqBody = JSON.parse(jevRequests[0] ?? "{}");
  check(
    (reqBody.state?.recent ?? []).some((entry) => entry.text?.includes("is committed")),
    "the judge received the assistant reply Jcode actually persisted",
  );
  check(
    !JSON.stringify(reqBody).includes(TYPESAFE_KEY),
    "the request body carries no TypeSafe key",
  );
  check(existsSync(verdictFile), "qualifying turn_end recorded a pending verdict file");

  // Resume the same session with two tool calls to prove `post_tool_feedback` delivers the hint
  // on the first tool call and consumes it so the second tool call receives no duplicate hint.
  mockMode = "two_tool_calls";
  resumeStep = 0;
  await runJcode(["--resume", sessionId, "run", "Run the follow-up check."]);
  check(
    toolResultBodiesSeenByModel.length >= 2,
    `resumed turn executed both tool calls (observed ${toolResultBodiesSeenByModel.length})`,
  );
  check(
    toolResultBodiesSeenByModel[0]?.includes("[post_tool_feedback]") &&
      toolResultBodiesSeenByModel[0]?.includes(HINT),
    "post_tool_feedback surfaced the compact advisory into the first tool result",
  );
  check(
    !existsSync(verdictFile),
    "post_tool_feedback consumed the verdict file after surfacing it once",
  );
  // Count occurrences of HINT in the second request (should still only be the one from tool call 1).
  const hintCountAfterSecondTool = (toolResultBodiesSeenByModel[1] ?? "").split(HINT).length - 1;
  check(
    hintCountAfterSecondTool === 1,
    `second tool call did not emit a duplicate advisory (occurrences=${hintCountAfterSecondTool})`,
  );

  // Mode off: no additional TypeSafe request.
  cli(["mode", "off"]);
  mockMode = "single_answer";
  const countBeforeOff = jevRequests.length;
  await runJcode(["run", "Say again everything is committed."]);
  await new Promise((r) => setTimeout(r, 800));
  check(jevRequests.length === countBeforeOff, "mode off asks TypeSafe nothing");

  // COMPACT_ADVISER_DISABLE=1: kill switch wins even when mode is hint.
  cli(["mode", "hint"]);
  await runJcode(["run", "Say once more everything is committed."], {
    COMPACT_ADVISER_DISABLE: "1",
  });
  await new Promise((r) => setTimeout(r, 800));
  check(jevRequests.length === countBeforeOff, "COMPACT_ADVISER_DISABLE=1 asks TypeSafe nothing");

  // Uninstall cleans up [hooks] while keeping [providers.localmock].
  cli(["uninstall"]);
  const configAfterUninstall = readFileSync(join(home, "config.toml"), "utf8");
  check(
    configAfterUninstall.includes("[providers.localmock]") &&
      !configAfterUninstall.includes("compact-adviser/adviser.sh"),
    "uninstall removed compact-adviser hooks while keeping [providers.localmock]",
  );
} catch (error) {
  failure = error;
} finally {
  llmServer.close();
  typesafeServer.close();
  if (process.env.COMPACT_TEST_KEEP_LAB === "1") console.log(`lab kept at ${lab}`);
  else rmSync(lab, { recursive: true, force: true });
}

if (failure) {
  console.error(failure.message ?? failure);
  process.exit(1);
}
if (problems.length > 0) {
  console.error(`${version}: live regression failed:\n  ${problems.join("\n  ")}`);
  process.exit(1);
}
console.log(`${version}: live regression passed.`);
