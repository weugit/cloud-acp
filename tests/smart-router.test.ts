import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { SessionLedger } from "../src/core/ledger.js";
import type { runCommand } from "../src/core/subprocess.js";
import {
  RemoteSubmissionRejected,
  type SessionRecord,
  type TurnContext,
  type TurnResult,
  type VendorAdapter,
  type VendorId,
} from "../src/core/types.js";
import { AntigravityCloudAdapter } from "../src/vendors/antigravity-cloud.js";
import { CodexCloudAdapter } from "../src/vendors/codex-cloud.js";
import { KiroCloudAdapter } from "../src/vendors/kiro-cloud.js";
import { SmartRouterAdapter } from "../src/vendors/smart-router.js";
import { turnContext } from "./vendor-fixtures.js";

function vendor(id: VendorId, runTurn: (ctx: TurnContext) => Promise<TurnResult>): VendorAdapter {
  return {
    id,
    displayName: id,
    version: "test",
    capabilities: {
      loadSession: true, resumeSession: true, supportsFollowUp: true,
      supportsStreamingThought: false, supportsWorktreeHydration: false,
    },
    defaultModel: () => "vendor-model",
    healthCheck: async () => ({ ok: true, details: "" }),
    listModels: async () => [],
    runTurn,
  };
}

function router(...backends: VendorAdapter[]): SmartRouterAdapter {
  const ledger = new SessionLedger();
  ledger.getVendorCooldowns = async () => ({});
  return new SmartRouterAdapter(new Map(backends.map((backend) => [backend.id, backend])), ledger);
}

async function withMockKiroCli(t: TestContext, chatScript: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "cloud-acp-kiro-mock-"));
  const priorBin = process.env.KIRO_CLI_BIN;
  t.after(async () => {
    if (priorBin === undefined) delete process.env.KIRO_CLI_BIN;
    else process.env.KIRO_CLI_BIN = priorBin;
    await fs.rm(dir, { recursive: true, force: true });
  });

  const body = `
const args = process.argv.slice(2);
if (args[0] === "whoami") {
  process.stdout.write(JSON.stringify({ loggedIn: true }) + "\\n");
  process.exit(0);
}
${chatScript}
`;

  if (process.platform === "win32") {
    const pkgDir = path.join(dir, "node_modules", "kiro-cli");
    await fs.mkdir(pkgDir, { recursive: true });
    await fs.writeFile(path.join(pkgDir, "package.json"), JSON.stringify({ name: "kiro-cli", bin: "kiro-cli.cjs" }));
    await fs.writeFile(path.join(pkgDir, "kiro-cli.cjs"), body, { mode: 0o700 });
    const shim = path.join(dir, "kiro-cli.cmd");
    await fs.writeFile(shim, 'SET "_prog=node"\r\n"%_prog%" "%dp0%\\node_modules\\kiro-cli\\kiro-cli.cjs" %*\r\n');
    process.env.KIRO_CLI_BIN = shim;
  } else {
    const bin = path.join(dir, "kiro-cli");
    await fs.writeFile(bin, `#!/usr/bin/env node\n${body}`, { mode: 0o700 });
    process.env.KIRO_CLI_BIN = bin;
  }
  return dir;
}

function pendingEntries(session: SessionRecord): Record<string, { vendor?: VendorId; remoteTaskId?: string }> {
  return (session.metadata.routedPending as Record<string, { vendor?: VendorId; remoteTaskId?: string }> | undefined) ?? {};
}

test("concurrent routed turns keep IDs tied to their backend and session", async () => {
  const seen: Array<[string, VendorId, string | undefined]> = [];
  let cursorStarted!: () => void;
  let codexStarted!: () => void;
  const cursorReady = new Promise<void>((resolve) => { cursorStarted = resolve; });
  const codexReady = new Promise<void>((resolve) => { codexStarted = resolve; });
  const cursor = vendor("cursor-cloud", async (ctx) => {
    seen.push([ctx.session.sessionId, ctx.session.vendor, ctx.session.remoteTaskId]);
    await ctx.updateSession({ remoteTaskId: "cursor-a", remoteBranch: "cursor-only" });
    cursorStarted();
    await codexReady;
    return { stopReason: "end_turn" };
  });
  const codex = vendor("codex-cloud", async (ctx) => {
    seen.push([ctx.session.sessionId, ctx.session.vendor, ctx.session.remoteTaskId]);
    await ctx.updateSession({ remoteTaskId: `codex-${ctx.session.sessionId}` });
    codexStarted();
    return { stopReason: "end_turn" };
  });
  const route = router(cursor, codex);
  const a = turnContext("smart-router", { sessionId: "a", model: "auto-intent" }, "frontend UI");
  const b = turnContext("smart-router", { sessionId: "b", model: "auto-intent" }, "review");
  const runA = route.runTurn(a);
  await cursorReady;
  await Promise.all([runA, route.runTurn(b)]);
  assert.equal(a.session.remoteTaskId, "cursor-a");
  assert.equal(b.session.remoteTaskId, "codex-b");

  a.promptText = "review";
  await route.runTurn(a);
  assert.deepEqual(seen, [
    ["a", "cursor-cloud", undefined],
    ["b", "codex-cloud", undefined],
    ["a", "codex-cloud", undefined],
  ]);
  assert.equal(a.session.vendor, "smart-router");
  assert.equal(a.session.remoteTaskId, "codex-a");
  assert.equal(a.session.remoteBranch, undefined);
});

test("retry after an accepted task reuses its backend and ID across router restarts", async () => {
  let submissions = 0;
  let fallbackCalls = 0;
  const cursor = vendor("cursor-cloud", async (ctx) => {
    if (!ctx.resumeRemoteTask) {
      submissions++;
      await ctx.beforeRemoteSubmit?.();
      await ctx.updateSession({ remoteTaskId: "accepted-1" });
      throw new Error("status request disconnected");
    }
    assert.equal(ctx.session.remoteTaskId, "accepted-1");
    return { stopReason: "end_turn", remoteTaskId: "accepted-1" };
  });
  const fallback = vendor("codex-cloud", async () => {
    fallbackCalls++;
    return { stopReason: "end_turn", remoteTaskId: "duplicate" };
  });
  const ctx = turnContext("smart-router", { model: "auto-intent" }, "frontend UI");
  await assert.rejects(router(cursor, fallback).runTurn(ctx), /status request disconnected/);
  assert.equal(ctx.session.remoteTaskId, "accepted-1");
  const restarted = turnContext("smart-router", JSON.parse(JSON.stringify(ctx.session)), ctx.promptText);
  assert.equal((await router(cursor, fallback).runTurn(restarted)).remoteTaskId, "accepted-1");
  assert.equal(submissions, 1);
  assert.equal(fallbackCalls, 0);
});

test("an interrupted submission with no ID is kept pending instead of repeated", async () => {
  let submissions = 0;
  const cursor = vendor("cursor-cloud", async (ctx) => {
    await ctx.beforeRemoteSubmit?.();
    submissions++;
    throw new Error("connection reset while submitting");
  });
  const fallback = vendor("codex-cloud", async () => assert.fail("Ambiguous submission must not fall back"));
  const ctx = turnContext("smart-router", { model: "auto-intent" }, "frontend UI");
  await assert.rejects(router(cursor, fallback).runTurn(ctx), /connection reset/);
  const restarted = turnContext("smart-router", JSON.parse(JSON.stringify(ctx.session)), ctx.promptText);
  await assert.rejects(router(cursor, fallback).runTurn(restarted), /no remote task ID/);
  assert.equal(submissions, 1);
});

test("smart-router falls back when vendor fails before remote acceptance", async (t) => {
  const workDir = await withMockKiroCli(
    t,
    `
process.stderr.write("Error: A subscription is required to create a space. (Request ID: req-test) (ForbiddenException)\\n");
process.stderr.write("error: ACP new_session failed\\n");
process.exit(1);
`
  );
  let fallbackCalls = 0;
  const kiro = new KiroCloudAdapter();
  const fallback = vendor("antigravity-cloud", async (ctx) => {
    fallbackCalls++;
    await ctx.updateSession({ remoteTaskId: "agy-fallback-1" });
    return { stopReason: "end_turn", remoteTaskId: "agy-fallback-1" };
  });

  const ctx = turnContext("smart-router", { cwd: workDir, model: "auto-intent" }, "write a spec document for billing");
  const result = await router(kiro, fallback).runTurn(ctx);

  assert.equal(result.stopReason, "end_turn");
  assert.equal(result.remoteTaskId, "agy-fallback-1");
  assert.equal(fallbackCalls, 1);
  assert.equal(ctx.session.metadata.lastRoutedVendor, "antigravity-cloud");
  assert.deepEqual(pendingEntries(ctx.session), {});
});

test("smart-router clears routedPending and aggregates errors when all vendors fail before remote acceptance", async (t) => {
  const workDir = await withMockKiroCli(
    t,
    `
process.stderr.write("error: Attaching a repository (--repo) requires a connected source provider.\\n");
process.exit(1);
`
  );
  const order: VendorId[] = [];
  const kiro = new KiroCloudAdapter();
  const rejectedCodex = vendor("codex-cloud", async (ctx) => {
    order.push("codex-cloud");
    await ctx.beforeRemoteSubmit?.();
    throw new RemoteSubmissionRejected("HTTP 403 forbidden before remote acceptance");
  });

  const ctx = turnContext("smart-router", { cwd: workDir, model: "auto-intent" }, "write a spec document for billing");
  await assert.rejects(
    router(kiro, rejectedCodex).runTurn(ctx),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /All routed cloud vendors failed/);
      assert.match(err.message, /kiro-cloud:[\s\S]*connected source provider/);
      assert.match(err.message, /codex-cloud:.*HTTP 403 forbidden/);
      assert.ok(
        err.message.indexOf("- kiro-cloud:") < err.message.indexOf("- codex-cloud:"),
        "kiro-cloud must be attempted before codex-cloud fallback"
      );
      return true;
    }
  );
  assert.deepEqual(order, ["codex-cloud"]);
  assert.deepEqual(pendingEntries(ctx.session), {});

  // A subsequent retry with a healthy fallback must not be blocked by any leftover pending entry.
  const healthyFallback = vendor("gemini-web", async () => ({
    stopReason: "end_turn",
    remoteTaskId: "gw-recovered-1",
  }));
  const restarted = turnContext("smart-router", JSON.parse(JSON.stringify(ctx.session)), ctx.promptText);
  const recovered = await router(kiro, healthyFallback).runTurn(restarted);
  assert.equal(recovered.remoteTaskId, "gw-recovered-1");
  assert.deepEqual(pendingEntries(restarted.session), {});
});

test("smart-router does not fall back after kiro-cloud observes a remote session ID", async (t) => {
  const workDir = await withMockKiroCli(
    t,
    `
process.stderr.write("Created cloud session sess_accepted_42\\n");
process.stderr.write("error: stream disconnected mid-turn\\n");
process.exit(1);
`
  );
  const kiro = new KiroCloudAdapter();
  const fallback = vendor("antigravity-cloud", async () =>
    assert.fail("Accepted Kiro Cloud session must not fall back")
  );

  const ctx = turnContext("smart-router", { cwd: workDir, model: "auto-intent" }, "write a spec document for billing");
  await assert.rejects(router(kiro, fallback).runTurn(ctx), /exited with code 1/);
  assert.equal(ctx.session.remoteTaskId, "sess_accepted_42");
  const pending = Object.values(pendingEntries(ctx.session));
  assert.equal(pending.length, 1);
  assert.equal(pending[0]?.vendor, "kiro-cloud");
  assert.equal(pending[0]?.remoteTaskId, "sess_accepted_42");
});

test("smart-router falls back when codex-cloud or antigravity-cloud fails before remote acceptance", async (t) => {
  const priorCodexEnv = process.env.CODEX_CLOUD_ENV_ID;
  const priorAgyProject = process.env.ANTIGRAVITY_PROJECT;
  process.env.CODEX_CLOUD_ENV_ID = "env_test";
  process.env.ANTIGRAVITY_PROJECT = "proj_test";
  t.after(() => {
    if (priorCodexEnv === undefined) delete process.env.CODEX_CLOUD_ENV_ID;
    else process.env.CODEX_CLOUD_ENV_ID = priorCodexEnv;
    if (priorAgyProject === undefined) delete process.env.ANTIGRAVITY_PROJECT;
    else process.env.ANTIGRAVITY_PROJECT = priorAgyProject;
  });

  const failingCodexRun: typeof runCommand = async (_bin, args) => {
    if (args[1] === "list") return { code: 0, stdout: "[]", stderr: "", timedOut: false, aborted: false };
    return { code: 1, stdout: "", stderr: "403 subscription required", timedOut: false, aborted: false };
  };
  const failingAgyRun: typeof runCommand = async (_bin, args) => {
    if (args[0] === "usage") return { code: 0, stdout: "{}", stderr: "", timedOut: false, aborted: false };
    return { code: 1, stdout: "", stderr: "403 project access denied", timedOut: false, aborted: false };
  };

  let fallbackCalls = 0;
  const fallback = vendor("gemini-web", async () => {
    fallbackCalls++;
    return { stopReason: "end_turn", remoteTaskId: `gw-fb-${fallbackCalls}` };
  });

  const ctxCodex = turnContext("smart-router", { model: "auto-intent" }, "review backend logic");
  const resCodex = await router(new CodexCloudAdapter(failingCodexRun), fallback).runTurn(ctxCodex);
  assert.equal(resCodex.remoteTaskId, "gw-fb-1");
  assert.deepEqual(pendingEntries(ctxCodex.session), {});

  const ctxAgy = turnContext("smart-router", { model: "auto-intent" }, "fix frontend UI");
  const resAgy = await router(new AntigravityCloudAdapter(failingAgyRun), fallback).runTurn(ctxAgy);
  assert.equal(resAgy.remoteTaskId, "gw-fb-2");
  assert.deepEqual(pendingEntries(ctxAgy.session), {});
  assert.equal(fallbackCalls, 2);
});

test("SessionLedger self-heals stale routedPending entries without remoteTaskId on load", async (t) => {
  const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), "cloud-acp-heal-"));
  t.after(() => fs.rm(tmpHome, { recursive: true, force: true }));

  const ledger = new SessionLedger(tmpHome);
  const now = Date.now();
  const oneHourAgo = new Date(now - 60 * 60 * 1000).toISOString();
  const fiveSecondsAgo = new Date(now - 5 * 1000).toISOString();

  const record: SessionRecord = {
    sessionId: "smart-router-self-heal",
    vendor: "smart-router",
    cwd: tmpHome,
    model: "auto-intent",
    metadata: {
      routedPending: {
        staleWithTimestamp: { vendor: "kiro-cloud", metadata: {}, updatedAt: oneHourAgo },
        legacyStaleNoTimestamp: { vendor: "kiro-cloud", metadata: {} },
        freshAmbiguous: { vendor: "cursor-cloud", metadata: {}, updatedAt: fiveSecondsAgo },
        staleAccepted: {
          vendor: "kiro-cloud",
          remoteTaskId: "sess_keep_1",
          metadata: {},
          updatedAt: oneHourAgo,
        },
      },
    },
    createdAt: oneHourAgo,
    updatedAt: oneHourAgo,
    status: "active",
  };
  await ledger.saveSession(record);

  const loaded = await ledger.getSession(record.sessionId);
  assert.ok(loaded);
  const loadedPending = pendingEntries(loaded);
  assert.equal("staleWithTimestamp" in loadedPending, false);
  assert.equal("legacyStaleNoTimestamp" in loadedPending, false);
  assert.equal(loadedPending.freshAmbiguous?.vendor, "cursor-cloud");
  assert.equal(loadedPending.staleAccepted?.remoteTaskId, "sess_keep_1");

  // Verify the self-healed state was persisted to disk as well.
  const rawOnDisk = JSON.parse(
    await fs.readFile(path.join(tmpHome, "sessions", `${record.sessionId}.json`), "utf8")
  ) as SessionRecord;
  assert.deepEqual(Object.keys(pendingEntries(rawOnDisk)).sort(), ["freshAmbiguous", "staleAccepted"]);
});
