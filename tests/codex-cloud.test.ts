import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { RunCommandResult } from "../src/core/subprocess.js";
import { CodexCloudAdapter } from "../src/vendors/codex-cloud.js";
import { turnContext } from "./vendor-fixtures.js";

const taskId = "task_evidence";
const taskUrl = `https://chatgpt.com/codex/tasks/${taskId}`;

function commandResult(stdout: string, code = 0): RunCommandResult {
  return { code, stdout, stderr: "", timedOut: false, aborted: false };
}

function configure(t: TestContext, overrides: NodeJS.ProcessEnv = {}) {
  const env = {
    CODEX_CLOUD_ENV_ID: "env_123",
    CODEX_CLOUD_ATTEMPTS: "",
    CODEX_CLOUD_POLL_INTERVAL_MS: "1",
    CODEX_CLOUD_TIMEOUT_MS: "1000",
    CLOUD_ACP_HYDRATE_WORKTREE: "true",
    ...overrides,
  };
  for (const [name, value] of Object.entries(env)) {
    const prior = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
    t.after(() => {
      if (prior === undefined) delete process.env[name];
      else process.env[name] = prior;
    });
  }
}

test("Codex requires an environment ID before making a CLI call", async (t) => {
  configure(t, { CODEX_CLOUD_ENV_ID: " " });
  const adapter = new CodexCloudAdapter(async () => {
    assert.fail("The CLI must not run before environment validation");
  });
  await assert.rejects(adapter.runTurn(turnContext("codex-cloud")), /CODEX_CLOUD_ENV_ID.*--env/);
  assert.equal((await adapter.healthCheck()).ok, false);
});

test("Codex sends the prompt on stdin, saves the task ID, and waits for READY before diff and apply", async (t) => {
  configure(t);
  const ctx = turnContext("codex-cloud");
  const calls: string[][] = [];
  let pollCount = 0;
  const adapter = new CodexCloudAdapter(async (_bin, args, options) => {
    calls.push(args);
    switch (args[1]) {
      case "exec":
        assert.equal(options?.stdin, ctx.promptText);
        return commandResult(taskUrl);
      case "status":
        assert.equal(ctx.session.remoteTaskId, taskId);
        return ++pollCount === 1
          ? commandResult("[PENDING] Check [READY] in the title", 1)
          : commandResult("[READY] Review complete");
      case "diff":
        return commandResult("diff --git a/x b/x");
      case "apply":
        return commandResult("Applied");
      default:
        assert.fail(`Unexpected command ${args.join(" ")}`);
    }
  });
  assert.equal((await adapter.runTurn(ctx)).remoteTaskId, taskId);
  assert.deepEqual(calls, [
    ["cloud", "exec", "--env", "env_123", "-"],
    ["cloud", "status", taskId], ["cloud", "status", taskId],
    ["cloud", "diff", taskId], ["cloud", "apply", taskId],
  ]);
});

test("Codex reports remote failure and polling timeout without diff or apply", async (t) => {
  configure(t, { CODEX_CLOUD_TIMEOUT_MS: "100", CODEX_CLOUD_POLL_INTERVAL_MS: "10" });
  for (const state of ["ERROR", "PENDING"]) {
    const calls: string[] = [];
    const adapter = new CodexCloudAdapter(async (_bin, args) => {
      calls.push(args[1]);
      return args[1] === "exec" ? commandResult(taskUrl) : commandResult(`[${state}] Review`, 1);
    });
    await assert.rejects(
      adapter.runTurn(turnContext("codex-cloud")),
      state === "ERROR" ? /task_evidence.*ERROR/ : /task_evidence.*timed out/
    );
    assert.equal(calls[0], "exec");
    assert.ok(calls.slice(1).every((call) => call === "status"));
  }
});

test("Codex resumes by querying the saved task without a new environment or submit", async (t) => {
  configure(t, { CODEX_CLOUD_ENV_ID: undefined });
  const ctx = turnContext("codex-cloud", { remoteTaskId: taskId });
  ctx.resumeRemoteTask = true;
  const calls: string[][] = [];
  const adapter = new CodexCloudAdapter(async (_bin, args) => {
    calls.push(args);
    return args[1] === "status" ? commandResult("[APPLIED] Review", 1) : commandResult("");
  });
  assert.equal((await adapter.runTurn(ctx)).remoteTaskId, taskId);
  assert.deepEqual(calls, [["cloud", "status", taskId], ["cloud", "diff", taskId]]);
});
