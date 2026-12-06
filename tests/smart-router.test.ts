import assert from "node:assert/strict";
import test from "node:test";
import { SessionLedger } from "../src/core/ledger.js";
import type { TurnContext, TurnResult, VendorAdapter, VendorId } from "../src/core/types.js";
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
