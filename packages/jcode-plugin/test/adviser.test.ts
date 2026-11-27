// End-to-end subprocess tests for the Jcode compact-adviser CLI and lifecycle hooks.
//
// Drives `bin/adviser.ts` against isolated JCODE_HOME labs and a local loopback TypeSafe
// fixture, covering turn_end, post_tool_feedback, session_start, session_end, install/uninstall,
// COMPACT_ADVISER_DISABLE, cooldowns, compaction resets, request logging, and profiles.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

import { HINT } from "../lib/config.ts";
import {
  lab,
  postToolFeedbackEnv,
  runCli,
  turnEndEnv,
  typesafeFixture,
  workedSessionJson,
  writeSession,
} from "./support.ts";

function keyed(fixture: { url: string }, key = "tsk-test-key") {
  return { COMPACT_ADVISER_TEST_ENDPOINT: fixture.url, TYPESAFE_API_KEY: key };
}

async function setupWorkedLab(
  t: Parameters<typeof lab>[0],
  options: { tokens?: number; window?: number; marker?: string } = {},
) {
  const l = lab(t);
  const fixture = await typesafeFixture(t);
  writeSession(l, workedSessionJson(l, options));
  return { l, fixture };
}

test("qualifying turn_end stays silent and records verdict; post_tool_feedback surfaces HINT once", async (t) => {
  const { l, fixture } = await setupWorkedLab(t);
  const turn = await runCli(["hook", "turn_end"], {
    lab: l,
    env: { ...turnEndEnv(l), ...keyed(fixture) },
  });
  assert.equal(turn.code, 0);
  assert.equal(turn.stdout, "");
  assert.equal(fixture.bodies.length, 1);

  const fb1 = await runCli(["hook", "post_tool_feedback"], {
    lab: l,
    env: postToolFeedbackEnv(l),
  });
  assert.equal(fb1.code, 0);
  assert.equal(fb1.stdout.trim(), HINT);

  // Second tool call in the same turn receives nothing: verdict was atomically consumed.
  const fb2 = await runCli(["hook", "post_tool_feedback"], {
    lab: l,
    env: postToolFeedbackEnv(l),
  });
  assert.equal(fb2.code, 0);
  assert.equal(fb2.stdout, "");
});

test("judge receives visible user constraints and saved artifacts, never system prompts, thinking, or API key", async (t) => {
  const { l, fixture } = await setupWorkedLab(t);
  const secretKey = "tsk-secret-never-in-body";
  await runCli(["hook", "turn_end"], {
    lab: l,
    env: { ...turnEndEnv(l), ...keyed(fixture, secretKey) },
  });
  assert.equal(fixture.bodies.length, 1);
  const rawBody = fixture.bodies[0] ?? "";
  assert.ok(!rawBody.includes(secretKey));
  assert.ok(!rawBody.includes("PRIVATE_REASONING_NEVER_SENT"));
  assert.ok(!rawBody.includes("ignored envelope"));
  assert.ok(!rawBody.includes("# Session Context"));

  const body = JSON.parse(rawBody) as {
    state: { userConstraints: { text: string }[]; savedArtifacts: string[] };
  };
  assert.deepEqual(
    body.state.userConstraints.map((entry) => entry.text),
    ["Fix the parser bug one, run the tests, and commit."],
  );
  assert.deepEqual(body.state.savedArtifacts, ["/repo/src/parser-one.ts", "reports/one.log"]);
});

test("hook falls back to JCODE_HOOK_PAYLOAD JSON when individual env vars are absent or empty", async (t) => {
  const l = lab(t);
  const fixture = await typesafeFixture(t);
  // No session JSON on disk: turn_end falls back to last_assistant_text + payload token counts.
  const payload = {
    event: "turn_end",
    session_id: l.sessionId,
    cwd: l.cwd,
    status: "ok",
    prompt_tokens: 120000,
    last_assistant_text: "All parser changes are done and committed.",
  };
  const turn = await runCli(["hook"], {
    lab: l,
    env: {
      JCODE_HOOK_PAYLOAD: JSON.stringify(payload),
      JCODE_HOOK_PROMPT_TOKENS: "",
      ...keyed(fixture),
    },
  });
  assert.equal(turn.code, 0);
  assert.equal(fixture.bodies.length, 1);

  const fb = await runCli(["hook"], {
    lab: l,
    env: {
      JCODE_HOOK_PAYLOAD: JSON.stringify({
        event: "post_tool_feedback",
        session_id: l.sessionId,
        cwd: l.cwd,
      }),
    },
  });
  assert.equal(fb.stdout.trim(), HINT);
});

test("non-ok turn_end status is ignored and never calls TypeSafe", async (t) => {
  const { l, fixture } = await setupWorkedLab(t);
  for (const status of ["error", "cancelled", ""]) {
    const turn = await runCli(["hook", "turn_end"], {
      lab: l,
      env: {
        ...turnEndEnv(l, {
          JCODE_HOOK_STATUS: status,
          JCODE_HOOK_PAYLOAD: JSON.stringify({
            event: "turn_end",
            session_id: l.sessionId,
            status,
          }),
        }),
        ...keyed(fixture),
      },
    });
    assert.equal(turn.code, 0);
  }
  assert.equal(fixture.bodies.length, 0);
});

test("below-floor judgment records no verdict and emits no feedback", async (t) => {
  const { l, fixture } = await setupWorkedLab(t);
  fixture.verdict = { finished: 0.25, handsOn: 0.2 };
  await runCli(["hook", "turn_end"], {
    lab: l,
    env: { ...turnEndEnv(l), ...keyed(fixture) },
  });
  assert.equal(fixture.bodies.length, 1);
  const fb = await runCli(["hook", "post_tool_feedback"], {
    lab: l,
    env: postToolFeedbackEnv(l),
  });
  assert.equal(fb.stdout, "");
});

test("context below minContextTokens is skipped until threshold is lowered", async (t) => {
  const { l, fixture } = await setupWorkedLab(t, { tokens: 30000 });
  await runCli(["hook", "turn_end"], {
    lab: l,
    env: { ...turnEndEnv(l, { JCODE_HOOK_PROMPT_TOKENS: "30000" }), ...keyed(fixture) },
  });
  assert.equal(fixture.bodies.length, 0);

  const updated = await runCli(["threshold", "25000"], { lab: l });
  assert.equal(updated.code, 0);
  assert.match(updated.stdout, /25,000 tokens/);

  await runCli(["hook", "turn_end"], {
    lab: l,
    env: { ...turnEndEnv(l, { JCODE_HOOK_PROMPT_TOKENS: "30000" }), ...keyed(fixture) },
  });
  assert.equal(fixture.bodies.length, 1);
});

test("tiny full-transcript conversation (<20k conversation tokens) is skipped even with high prompt tokens", async (t) => {
  const l = lab(t);
  const fixture = await typesafeFixture(t);
  writeSession(l, {
    id: l.sessionId,
    messages: [
      { role: "user", content: [{ type: "text", text: "Hi" }] },
      {
        role: "assistant",
        content: [{ type: "text", text: "Hello!" }],
        token_usage: { prompt_tokens: 150000 },
      },
    ],
  });
  await runCli(["hook", "turn_end"], {
    lab: l,
    env: { ...turnEndEnv(l), ...keyed(fixture) },
  });
  assert.equal(fixture.bodies.length, 0);
});

test("COMPACT_ADVISER_DISABLE=1 silences hooks, clears nothing, makes no requests, and blocks CLI", async (t) => {
  const { l, fixture } = await setupWorkedLab(t);
  // Seed a verdict first while enabled.
  await runCli(["hook", "turn_end"], {
    lab: l,
    env: { ...turnEndEnv(l), ...keyed(fixture) },
  });
  assert.equal(fixture.bodies.length, 1);

  for (const val of ["1", "true", "YES", " on "]) {
    const turn = await runCli(["hook", "turn_end"], {
      lab: l,
      env: { ...turnEndEnv(l), ...keyed(fixture), COMPACT_ADVISER_DISABLE: val },
    });
    assert.equal(turn.code, 0);
    assert.equal(turn.stdout, "");

    const fb = await runCli(["hook", "post_tool_feedback"], {
      lab: l,
      env: { ...postToolFeedbackEnv(l), COMPACT_ADVISER_DISABLE: val },
    });
    assert.equal(fb.code, 0);
    assert.equal(fb.stdout, "");

    const cli = await runCli(["status"], {
      lab: l,
      env: { COMPACT_ADVISER_DISABLE: val },
    });
    assert.equal(cli.code, 1);
    assert.match(cli.stderr, /COMPACT_ADVISER_DISABLE/);
  }
  assert.equal(fixture.bodies.length, 1);
});

test("API key resolution supports saved key, cwd .env, and env override", async (t) => {
  const { l, fixture } = await setupWorkedLab(t);
  // No key -> no request.
  await runCli(["hook", "turn_end"], {
    lab: l,
    env: { ...turnEndEnv(l), COMPACT_ADVISER_TEST_ENDPOINT: fixture.url },
  });
  assert.equal(fixture.bodies.length, 0);
  assert.match((await runCli(["key", "status"], { lab: l })).stdout, /Key: missing/);

  // cwd .env key.
  writeFileSync(join(l.cwd, ".env"), "TYPESAFE_API_KEY=tsk-from-dotenv\n");
  assert.match((await runCli(["key", "status"], { lab: l })).stdout, /Key: \.env/);
  await runCli(["hook", "turn_end"], {
    lab: l,
    env: { ...turnEndEnv(l), COMPACT_ADVISER_TEST_ENDPOINT: fixture.url },
  });
  assert.equal(fixture.bodies.length, 1);
  assert.equal(fixture.headers[0]?.authorization, "Bearer tsk-from-dotenv");

  // Saved key beats .env.
  const save = await runCli(["key", "tsk-saved-value"], { lab: l });
  assert.equal(save.code, 0);
  assert.ok(!save.stdout.includes("tsk-saved-value"));
  assert.match((await runCli(["key", "status"], { lab: l })).stdout, /Key: saved/);
  writeSession(l, workedSessionJson(l, { marker: "two" }));
  await runCli(["hook", "turn_end"], {
    lab: l,
    env: { ...turnEndEnv(l), COMPACT_ADVISER_TEST_ENDPOINT: fixture.url },
  });
  assert.equal(fixture.bodies.length, 2);
  assert.equal(fixture.headers[1]?.authorization, "Bearer tsk-saved-value");

  // Clear saved key returns to .env.
  await runCli(["key", "clear"], { lab: l });
  assert.match((await runCli(["key", "status"], { lab: l })).stdout, /Key: \.env/);
});

test("unchanged checkpoint is judged once; new work is judged again", async (t) => {
  const { l, fixture } = await setupWorkedLab(t, { marker: "one" });
  await runCli(["hook", "turn_end"], {
    lab: l,
    env: { ...turnEndEnv(l), ...keyed(fixture) },
  });
  assert.equal(fixture.bodies.length, 1);

  // Same checkpoint again -> deduplicated by lastHintKey.
  await runCli(["hook", "turn_end"], {
    lab: l,
    env: { ...turnEndEnv(l), ...keyed(fixture) },
  });
  assert.equal(fixture.bodies.length, 1);

  // New work -> judged again.
  writeSession(l, workedSessionJson(l, { marker: "two" }));
  await runCli(["hook", "turn_end"], {
    lab: l,
    env: { ...turnEndEnv(l), ...keyed(fixture) },
  });
  assert.equal(fixture.bodies.length, 2);
});

test("sharp token drop resets compaction cooldown and clears pending verdict", async (t) => {
  const { l, fixture } = await setupWorkedLab(t, { tokens: 160000, marker: "one" });
  await runCli(["hook", "turn_end"], {
    lab: l,
    env: { ...turnEndEnv(l, { JCODE_HOOK_PROMPT_TOKENS: "160000" }), ...keyed(fixture) },
  });
  assert.equal(fixture.bodies.length, 1);

  // Simulate compaction: tokens drop from 160k to 50k (< 50%), which must clear verdict
  // and enforce the 3-exchange + 20k-new-tokens post-compaction cooldown.
  writeSession(l, workedSessionJson(l, { tokens: 50000, marker: "post-compact-1" }));
  await runCli(["hook", "turn_end"], {
    lab: l,
    env: { ...turnEndEnv(l, { JCODE_HOOK_PROMPT_TOKENS: "50000" }), ...keyed(fixture) },
  });
  assert.equal(fixture.bodies.length, 1);
  // Previous verdict was cleared when compaction was detected.
  assert.equal(
    (await runCli(["hook", "post_tool_feedback"], { lab: l, env: postToolFeedbackEnv(l) })).stdout,
    "",
  );

  // 2nd exchange after compaction (60k, only +10k above 50k baseline): still cooling down.
  writeSession(l, workedSessionJson(l, { tokens: 60000, marker: "post-compact-2" }));
  await runCli(["hook", "turn_end"], {
    lab: l,
    env: { ...turnEndEnv(l, { JCODE_HOOK_PROMPT_TOKENS: "60000" }), ...keyed(fixture) },
  });
  assert.equal(fixture.bodies.length, 1);

  // 3rd exchange with +25k above 50k baseline (75k): cooldown clears and judges again.
  writeSession(l, workedSessionJson(l, { tokens: 75000, marker: "post-compact-3" }));
  await runCli(["hook", "turn_end"], {
    lab: l,
    env: { ...turnEndEnv(l, { JCODE_HOOK_PROMPT_TOKENS: "75000" }), ...keyed(fixture) },
  });
  assert.equal(fixture.bodies.length, 2);
});

test("mode off, snooze, and dismiss suppress or clear advisories", async (t) => {
  const { l, fixture } = await setupWorkedLab(t);
  await runCli(["hook", "turn_end"], {
    lab: l,
    env: { ...turnEndEnv(l), ...keyed(fixture) },
  });
  assert.equal(fixture.bodies.length, 1);

  // dismiss clears pending verdict.
  const dismissed = await runCli(["dismiss", l.sessionId], { lab: l });
  assert.equal(dismissed.code, 0);
  assert.match(dismissed.stdout, /Hint dismissed/);
  assert.equal(
    (await runCli(["hook", "post_tool_feedback"], { lab: l, env: postToolFeedbackEnv(l) })).stdout,
    "",
  );

  // snooze suppresses the next 3 completed exchanges.
  const snoozed = await runCli(["snooze", l.sessionId], { lab: l });
  assert.equal(snoozed.code, 0);
  for (let i = 1; i <= 3; i++) {
    writeSession(l, workedSessionJson(l, { marker: `snoozed-${i}` }));
    await runCli(["hook", "turn_end"], {
      lab: l,
      env: { ...turnEndEnv(l), ...keyed(fixture) },
    });
  }
  assert.equal(fixture.bodies.length, 1);
  // 4th exchange clears snooze.
  writeSession(l, workedSessionJson(l, { marker: "after-snooze" }));
  await runCli(["hook", "turn_end"], {
    lab: l,
    env: { ...turnEndEnv(l), ...keyed(fixture) },
  });
  assert.equal(fixture.bodies.length, 2);

  // mode off clears pending verdict and asks nothing further.
  await runCli(["mode", "off"], { lab: l });
  assert.equal(
    (await runCli(["hook", "post_tool_feedback"], { lab: l, env: postToolFeedbackEnv(l) })).stdout,
    "",
  );
  writeSession(l, workedSessionJson(l, { marker: "while-off" }));
  await runCli(["hook", "turn_end"], {
    lab: l,
    env: { ...turnEndEnv(l), ...keyed(fixture) },
  });
  assert.equal(fixture.bodies.length, 2);

  // mode auto is explicitly refused.
  const auto = await runCli(["mode", "auto"], { lab: l });
  assert.equal(auto.code, 1);
  assert.match(auto.stderr, /hint-only/);
});

test("profile override controls verdict and invalid in-flight profile settles session", async (t) => {
  const { l, fixture } = await setupWorkedLab(t);
  mkdirSync(l.dataDir, { recursive: true });
  writeFileSync(
    join(l.dataDir, "settings.json"),
    JSON.stringify({
      version: 1,
      profile: JSON.stringify({ version: 1, coordinationWeight: 1, floors: [[0, 1]] }),
    }),
  );
  await runCli(["hook", "turn_end"], {
    lab: l,
    env: { ...turnEndEnv(l), ...keyed(fixture) },
  });
  assert.equal(fixture.bodies.length, 1);
  assert.equal(
    (await runCli(["hook", "post_tool_feedback"], { lab: l, env: postToolFeedbackEnv(l) })).stdout,
    "",
  );

  // Reset to default settings, earn a verdict, then corrupt profile while judge is in-flight.
  writeFileSync(join(l.dataDir, "settings.json"), JSON.stringify({ version: 1 }));
  writeSession(l, workedSessionJson(l, { marker: "valid-turn" }));
  await runCli(["hook", "turn_end"], {
    lab: l,
    env: { ...turnEndEnv(l), ...keyed(fixture) },
  });
  const statePath = join(l.dataDir, "sessions", `${l.sessionId}.json`);
  const seeded = JSON.parse(readFileSync(statePath, "utf8")) as { failures: number };
  writeFileSync(statePath, JSON.stringify({ ...seeded, failures: 2 }));

  writeSession(l, workedSessionJson(l, { marker: "corrupt-mid-flight" }));
  fixture.onRequest = () => {
    writeFileSync(join(l.dataDir, "settings.json"), '{"version":1,"profile":"not-a-profile"}');
  };
  await runCli(["hook", "turn_end"], {
    lab: l,
    env: { ...turnEndEnv(l), ...keyed(fixture) },
  });
  assert.equal(
    (await runCli(["hook", "post_tool_feedback"], { lab: l, env: postToolFeedbackEnv(l) })).stdout,
    "",
  );
  const settled = JSON.parse(readFileSync(statePath, "utf8")) as {
    failures: number;
    retryAfter: number;
  };
  assert.equal(settled.failures, 0);
  assert.equal(settled.retryAfter, 0);
});

test("TypeSafe billing/server errors record sanitized diagnostic, back off, and log without key", async (t) => {
  const { l, fixture } = await setupWorkedLab(t);
  await runCli(["log", "on"], { lab: l });
  fixture.status = 402;
  const secretKey = "tsk-never-in-logs";
  await runCli(["hook", "turn_end"], {
    lab: l,
    env: { ...turnEndEnv(l), ...keyed(fixture, secretKey) },
  });
  assert.equal(fixture.bodies.length, 1);

  const status = await runCli(["status"], {
    lab: l,
    env: { JCODE_SESSION_ID: l.sessionId, TYPESAFE_API_KEY: secretKey },
  });
  assert.equal(status.code, 0);
  assert.match(status.stdout, /Last TypeSafe outcome: billing\./);
  assert.match(status.stdout, /TypeSafe backoff/);
  assert.ok(!status.stdout.includes(secretKey));

  // Backoff skips the immediate next turn.
  writeSession(l, workedSessionJson(l, { marker: "during-backoff" }));
  await runCli(["hook", "turn_end"], {
    lab: l,
    env: { ...turnEndEnv(l), ...keyed(fixture, secretKey) },
  });
  assert.equal(fixture.bodies.length, 1);

  // Request log recorded request + error without leaking key or response body.
  const logFile = readdirSync(l.dataDir).find((name) => name.endsWith(".jsonl"));
  assert.ok(logFile);
  const logContent = readFileSync(join(l.dataDir, logFile), "utf8");
  assert.ok(logContent.includes('"kind":"billing"'));
  assert.ok(!logContent.includes(secretKey));
  assert.ok(!logContent.includes("upstream error body"));
});

test("invalid TYPESAFE_BASE fails closed with configuration diagnostic and makes no request", async (t) => {
  const { l } = await setupWorkedLab(t);
  const turn = await runCli(["hook", "turn_end"], {
    lab: l,
    env: {
      ...turnEndEnv(l),
      TYPESAFE_API_KEY: "tsk-test-key",
      TYPESAFE_BASE: "http://remote.example.test",
    },
  });
  assert.equal(turn.code, 0);
  const status = await runCli(["status"], {
    lab: l,
    env: { JCODE_SESSION_ID: l.sessionId, TYPESAFE_API_KEY: "tsk-test-key" },
  });
  assert.match(status.stdout, /Last TypeSafe outcome: configuration\./);
});

test("session_end clears verdict and session_start/session_end prune stale files", async (t) => {
  const { l, fixture } = await setupWorkedLab(t);
  await runCli(["hook", "turn_end"], {
    lab: l,
    env: { ...turnEndEnv(l), ...keyed(fixture) },
  });
  const stalePath = join(l.dataDir, "sessions", "old_session.json");
  writeFileSync(stalePath, "{}");
  const oldTime = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
  utimesSync(stalePath, oldTime, oldTime);

  const end = await runCli(["hook", "session_end"], {
    lab: l,
    env: {
      JCODE_HOOK_EVENT: "session_end",
      JCODE_HOOK_SESSION_ID: l.sessionId,
      JCODE_HOOK_CWD: l.cwd,
    },
  });
  assert.equal(end.code, 0);
  assert.equal(existsSync(stalePath), false);
  assert.equal(
    (await runCli(["hook", "post_tool_feedback"], { lab: l, env: postToolFeedbackEnv(l) })).stdout,
    "",
  );
});

test("install and uninstall CLI preserve existing config.toml sections/hooks and wire executable launcher", async (t) => {
  const { l, fixture } = await setupWorkedLab(t);
  const configPath = join(l.jcodeHome, "config.toml");
  writeFileSync(
    configPath,
    [
      "[providers.custom]",
      'default_model = "gpt-4o"',
      "",
      "[hooks]",
      'turn_end = "echo user-hook"',
      'post_tool = "echo keep-me"',
      "",
    ].join("\n"),
  );

  const firstInstall = await runCli(["install"], { lab: l });
  assert.equal(firstInstall.code, 0);
  assert.match(firstInstall.stdout, /Installed compact-adviser Jcode hooks/);
  const afterFirst = readFileSync(configPath, "utf8");
  assert.ok(afterFirst.includes("[providers.custom]"));
  assert.ok(afterFirst.includes('post_tool = "echo keep-me"'));
  assert.ok(afterFirst.includes('"echo user-hook"'));
  assert.ok(afterFirst.includes("adviser.sh hook turn_end"));
  assert.ok(afterFirst.includes("adviser.sh hook post_tool_feedback"));
  assert.ok(afterFirst.includes("adviser.sh hook session_start"));
  assert.ok(afterFirst.includes("adviser.sh hook session_end"));

  // Second install is strictly idempotent.
  const secondInstall = await runCli(["install"], { lab: l });
  assert.equal(secondInstall.code, 0);
  assert.equal(readFileSync(configPath, "utf8"), afterFirst);

  // Generated launcher is executable and runs hooks cleanly.
  const launcher = join(l.dataDir, "adviser.sh");
  assert.equal(existsSync(launcher), true);
  assert.ok((statSync(launcher).mode & 0o100) !== 0);
  const launcherEnv: Record<string, string | undefined> = {
    ...process.env,
    JCODE_HOME: l.jcodeHome,
    ...turnEndEnv(l),
    ...keyed(fixture),
  };
  delete launcherEnv.COMPACT_ADVISER_DISABLE;
  await execFileAsync(launcher, ["hook", "turn_end"], { cwd: l.cwd, env: launcherEnv });
  assert.equal(fixture.bodies.length, 1);

  const { stdout: fbOut } = await execFileAsync(launcher, ["hook", "post_tool_feedback"], {
    cwd: l.cwd,
    encoding: "utf8",
    env: {
      ...launcherEnv,
      ...postToolFeedbackEnv(l),
    },
  });
  assert.equal(fbOut.trim(), HINT);

  // status reports installed hooks.
  const status = await runCli(["status"], { lab: l });
  assert.match(status.stdout, /turn_end, post_tool_feedback, session_start, session_end/);

  // Uninstall removes only compact-adviser hooks and launcher.
  const uninstalled = await runCli(["uninstall"], { lab: l });
  assert.equal(uninstalled.code, 0);
  assert.equal(existsSync(launcher), false);
  const afterUninstall = readFileSync(configPath, "utf8");
  assert.ok(afterUninstall.includes("[providers.custom]"));
  assert.ok(afterUninstall.includes('turn_end = "echo user-hook"'));
  assert.ok(afterUninstall.includes('post_tool = "echo keep-me"'));
  assert.ok(!afterUninstall.includes("adviser.sh"));

  // Second uninstall is idempotent.
  const uninstalledAgain = await runCli(["uninstall"], { lab: l });
  assert.equal(uninstalledAgain.code, 0);
  assert.match(uninstalledAgain.stdout, /not installed/);
});
