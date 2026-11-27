// Validates that packages/jcode-plugin ships as dependency-free erasable TypeScript runnable
// directly by bare Node >= 22.18, and that its hook and install/uninstall entry points work.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ENTRY = join(PACKAGE, "bin", "adviser.ts");
const problems = [];

function fail(message) {
  problems.push(message);
}

const pkg = JSON.parse(readFileSync(join(PACKAGE, "package.json"), "utf8"));
if (pkg.dependencies && Object.keys(pkg.dependencies).length > 0) {
  fail("package.json must have zero runtime dependencies so Node can run bin/adviser.ts directly");
}
if (!existsSync(ENTRY)) {
  fail("bin/adviser.ts is missing");
}

const tempHome = mkdtempSync(join(tmpdir(), "compact-adviser-jcode-validate-"));
try {
  const runNode = (args, extraEnv = {}) => {
    const env = { ...process.env, JCODE_HOME: tempHome, ...extraEnv };
    delete env.COMPACT_ADVISER_DISABLE;
    return spawnSync(process.execPath, [ENTRY, ...args], {
      encoding: "utf8",
      cwd: PACKAGE,
      env,
      timeout: 30000,
    });
  };

  const turnEnd = runNode(["hook", "turn_end"], {
    JCODE_HOOK_EVENT: "turn_end",
    JCODE_HOOK_STATUS: "ok",
  });
  if (turnEnd.status !== 0) fail(`hook turn_end exited ${turnEnd.status}: ${turnEnd.stderr}`);
  if (turnEnd.stdout !== "") fail(`hook turn_end wrote stdout: ${turnEnd.stdout}`);

  const feedback = runNode(["hook", "post_tool_feedback"], {
    JCODE_HOOK_EVENT: "post_tool_feedback",
  });
  if (feedback.status !== 0)
    fail(`hook post_tool_feedback exited ${feedback.status}: ${feedback.stderr}`);
  if (feedback.stdout !== "") fail(`hook post_tool_feedback wrote stdout: ${feedback.stdout}`);

  const status = runNode(["status"]);
  if (status.status !== 0) fail(`status exited ${status.status}: ${status.stderr}`);
  if (!status.stdout.includes("Mode: hint")) fail(`status answered: ${status.stdout}`);

  const installed = runNode(["install"]);
  if (installed.status !== 0) fail(`install exited ${installed.status}: ${installed.stderr}`);
  const configToml = readFileSync(join(tempHome, "config.toml"), "utf8");
  for (const key of ["turn_end", "post_tool_feedback", "session_start", "session_end"]) {
    if (!configToml.includes(`${key} = `)) fail(`install did not register [hooks].${key}`);
  }
  if (!existsSync(join(tempHome, "compact-adviser", "adviser.sh"))) {
    fail("install did not create adviser.sh launcher");
  }

  const uninstalled = runNode(["uninstall"]);
  if (uninstalled.status !== 0)
    fail(`uninstall exited ${uninstalled.status}: ${uninstalled.stderr}`);
  if (existsSync(join(tempHome, "compact-adviser", "adviser.sh"))) {
    fail("uninstall left adviser.sh behind");
  }
} finally {
  rmSync(tempHome, { recursive: true, force: true });
}

if (problems.length > 0) {
  console.error(`Jcode plugin validation failed:\n  ${problems.join("\n  ")}`);
  process.exit(1);
}
console.log(
  `Jcode plugin dependency-free sources, hooks, and install/uninstall validated on ${process.version}.`,
);
