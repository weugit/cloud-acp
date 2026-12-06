import assert from "node:assert/strict";
import test from "node:test";
import type { runCommand } from "../src/core/subprocess.js";
import { AntigravityCloudAdapter } from "../src/vendors/antigravity-cloud.js";
import { turnContext } from "./vendor-fixtures.js";

test("Antigravity uses the configured project ID and interactive conversation arguments", async (t) => {
  const prior = process.env.ANTIGRAVITY_PROJECT;
  t.after(() => {
    if (prior === undefined) delete process.env.ANTIGRAVITY_PROJECT;
    else process.env.ANTIGRAVITY_PROJECT = prior;
  });

  const calls: string[][] = [];
  const run: typeof runCommand = async (_bin, args) => {
    calls.push(args);
    return { code: 0, stdout: "", stderr: "", timedOut: false, aborted: false };
  };
  const adapter = new AntigravityCloudAdapter(run);
  const ctx = turnContext("antigravity-cloud", { remoteTaskId: "conversation-1" });
  process.env.ANTIGRAVITY_PROJECT = " ";
  await assert.rejects(adapter.runTurn(ctx), /ANTIGRAVITY_PROJECT.*project ID/i);
  assert.equal(calls.length, 0);

  process.env.ANTIGRAVITY_PROJECT = " project-a19 ";
  await adapter.runTurn(ctx);
  assert.deepEqual(calls, [[
    "--remote-agent", "--project=project-a19", "--conversation", "conversation-1",
    "-i", ctx.promptText,
  ]]);
});
