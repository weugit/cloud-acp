import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import test from "node:test";
import { client, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import { createCloudAcpApp } from "../src/acp/server.js";
import { SessionLedger } from "../src/core/ledger.js";
import type { ModelChoice, TurnContext, TurnResult, VendorAdapter } from "../src/core/types.js";
import { LocalWebhookServer } from "../src/core/webhook-server.js";
import { GeminiWebAdapter } from "../src/vendors/gemini-web.js";
import { MockCloudAdapter } from "../src/vendors/mock.js";
import { SmartRouterAdapter } from "../src/vendors/smart-router.js";

async function makeTempDir(prefix: string): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

test("ACP in-process full lifecycle: initialize, session/new, model switch, prompt, load replay, close", async () => {
  const tmpHome = await makeTempDir("cloud-acp-home-");
  const ledger = new SessionLedger(tmpHome);
  const app = createCloudAcpApp({ vendor: new MockCloudAdapter(), ledger });

  const receivedChunks: string[] = [];
  const receivedThoughts: string[] = [];

  const acpClient = client().onNotification("session/update", ({ params }) => {
    if (params.update.sessionUpdate === "agent_message_chunk" && params.update.content.type === "text") {
      receivedChunks.push(params.update.content.text);
    }
    if (params.update.sessionUpdate === "agent_thought_chunk" && params.update.content.type === "text") {
      receivedThoughts.push(params.update.content.text);
    }
  });

  const conn = app.connect(acpClient);
  try {
    // We test via client.connectWith against our AgentApp directly
    conn.close();
  } catch {
    // ignore
  }

  await acpClient.connectWith(app, async (cx) => {
    const init = await cx.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      clientInfo: { name: "test-harness", version: "1.0.0" },
    });
    assert.equal(init.agentInfo?.name, "cloud-acp-mock");
    assert.equal(init.agentCapabilities?.loadSession, true);

    const created = await cx.request("session/new", {
      cwd: tmpHome,
      mcpServers: [],
    });
    assert.ok(created.sessionId.startsWith("mock-"));
    assert.ok(created.configOptions && created.configOptions.length > 0);

    const updated = await cx.request("session/set_config_option", {
      sessionId: created.sessionId,
      configId: "model",
      value: "mock-cloud-pro",
    });
    const modelOpt = updated.configOptions.find((o) => o.id === "model");
    assert.equal(modelOpt?.type === "select" ? modelOpt.currentValue : "", "mock-cloud-pro");

    const turn = await cx.request("session/prompt", {
      sessionId: created.sessionId,
      prompt: [{ type: "text", text: "Verify multi-cloud ACP flow" }],
    });
    assert.equal(turn.stopReason, "end_turn");
    assert.ok(receivedThoughts.join("").includes("mock-cloud-pro"));
    assert.ok(receivedChunks.join("").includes("Verify multi-cloud ACP flow"));

    const listed = await cx.request("session/list", {});
    assert.equal(listed.sessions.length, 1);
    assert.equal(listed.sessions[0]?.sessionId, created.sessionId);

    // Replay persisted session events via session/load
    receivedChunks.length = 0;
    await cx.request("session/load", {
      sessionId: created.sessionId,
      cwd: tmpHome,
      mcpServers: [],
    });
    assert.ok(receivedChunks.join("").includes("Mock Cloud Response"));

    await cx.request("session/close", { sessionId: created.sessionId });
  });

  await fs.rm(tmpHome, { recursive: true, force: true });
});

test("Model allowlist guardrail blocks unauthorized model escalation (T3 Issue #29470)", async () => {
  const tmpHome = await makeTempDir("cloud-acp-guard-");
  const ledger = new SessionLedger(tmpHome);
  const app = createCloudAcpApp({
    vendor: new MockCloudAdapter(),
    ledger,
    allowedModels: ["mock-cloud-fast"],
  });

  const acpClient = client();
  await acpClient.connectWith(app, async (cx) => {
    await cx.request("initialize", { protocolVersion: PROTOCOL_VERSION });
    const created = await cx.request("session/new", { cwd: tmpHome, mcpServers: [] });

    await assert.rejects(
      () =>
        cx.request("session/set_config_option", {
          sessionId: created.sessionId,
          configId: "model",
          value: "mock-cloud-pro",
        }),
      (err: unknown) => { const e = err as { code?: number; data?: unknown }; return e.code === -32602 && String(e.data).includes("blocked by CLOUD_ACP_ALLOWED_MODELS"); }
    );
  });

  await fs.rm(tmpHome, { recursive: true, force: true });
});

test("Real stdio subprocess ACP round-trip verifies 100% pure JSON-RPC stdout", async () => {
  const tmpHome = await makeTempDir("cloud-acp-stdio-");
  const cliPath = path.resolve(process.cwd(), "dist", "src", "cli.js");
  const child = spawn(process.execPath, [cliPath, "--vendor", "mock"], {
    env: { ...process.env, CLOUD_ACP_HOME: tmpHome },
    stdio: ["pipe", "pipe", "pipe"],
  });

  const output = Writable.toWeb(child.stdin) as WritableStream<Uint8Array>;
  const input = Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>;
  const stream = ndJsonStream(output, input);

  const chunks: string[] = [];
  const acpClient = client().onNotification("session/update", ({ params }) => {
    if (params.update.sessionUpdate === "agent_message_chunk" && params.update.content.type === "text") {
      chunks.push(params.update.content.text);
    }
  });

  try {
    await acpClient.connectWith(stream, async (cx) => {
      const init = await cx.request("initialize", { protocolVersion: PROTOCOL_VERSION });
      assert.equal(init.agentInfo?.name, "cloud-acp-mock");

      const sess = await cx.request("session/new", { cwd: tmpHome, mcpServers: [] });
      const res = await cx.request("session/prompt", {
        sessionId: sess.sessionId,
        prompt: [{ type: "text", text: "Hello over real stdio!" }],
      });
      assert.equal(res.stopReason, "end_turn");
      assert.ok(chunks.join("").includes("Hello over real stdio!"));
    });
  } finally {
    child.kill("SIGTERM");
    await fs.rm(tmpHome, { recursive: true, force: true });
  }
});

test("LocalWebhookServer verifies HMAC-SHA256 signatures and wakes waiting Gemini Web task", async () => {
  const tmpHome = await makeTempDir("cloud-acp-gw-");
  const secret = "test-secret-123";
  const wh = new LocalWebhookServer(0, secret);
  const baseUrl = await wh.start();

  // Create tiny cross-platform dispatch command that reads stdin envelope and posts signed webhook callback
  const dispatchScript = path.join(tmpHome, "mock dispatch.mjs");
  const dispatchArgs = ["%PATH% $HOME * & | > ^", ""];
  const prompt = 'Deep research ACP architecture t3_thread_id=thr_demo\nSecond line & | "quoted"';
  await fs.writeFile(
    dispatchScript,
    `
import assert from "node:assert/strict";
import crypto from "node:crypto";
let raw = "";
for await (const c of process.stdin) raw += c;
const data = JSON.parse(raw);
assert.deepEqual(process.argv.slice(2), ${JSON.stringify(dispatchArgs)});
assert.ok(data.body.includes(${JSON.stringify(prompt)}));
const taskId = data.envelope.taskId;
const cbUrl = data.envelope.callbackUrl;
const body = JSON.stringify({
  taskId,
  status: "completed",
  summary: "Gemini Web research completed for " + taskId
});
const sig = crypto.createHmac("sha256", "${secret}").update(body).digest("hex");
setTimeout(async () => {
  await fetch(cbUrl, {
    method: "POST",
    headers: { "content-type": "application/json", "x-webhook-signature": sig },
    body
  });
}, 80);
`,
    "utf8"
  );

  const previousEnv = [
    "GEMINI_WEB_DISPATCH_PROGRAM", "GEMINI_WEB_DISPATCH_ARGS", "GEMINI_WEB_DISPATCH_CMD", "GEMINI_WEB_POLL_INTERVAL_MS",
  ].map((key) => [key, process.env[key]] as const);
  const quote = (arg: string) => process.platform === "win32"
    ? `"${arg}"`
    : `'${arg.replace(/'/g, "'\\''")}'`;
  delete process.env.GEMINI_WEB_DISPATCH_PROGRAM;
  delete process.env.GEMINI_WEB_DISPATCH_ARGS;
  process.env.GEMINI_WEB_DISPATCH_CMD = [process.execPath, dispatchScript, ...dispatchArgs].map(quote).join(" ");
  process.env.GEMINI_WEB_POLL_INTERVAL_MS = "1000";

  try {
    // Verify unsigned request is rejected with 401
    const badRes = await fetch(`${baseUrl}/callback/fake`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "completed" }),
    });
    assert.equal(badRes.status, 401);

    const ledger = new SessionLedger(tmpHome);
    const app = createCloudAcpApp({
      vendor: new GeminiWebAdapter(),
      ledger,
      webhookServer: wh,
    });

    const out: string[] = [];
    const acpClient = client().onNotification("session/update", ({ params }) => {
      if (params.update.sessionUpdate === "agent_message_chunk" && params.update.content.type === "text") {
        out.push(params.update.content.text);
      }
    });

    await acpClient.connectWith(app, async (cx) => {
      await cx.request("initialize", { protocolVersion: PROTOCOL_VERSION });
      const sess = await cx.request("session/new", { cwd: tmpHome, mcpServers: [] });
      const turn = await cx.request("session/prompt", {
        sessionId: sess.sessionId,
        prompt: [{ type: "text", text: prompt }],
      });
      assert.equal(turn.stopReason, "end_turn");
      assert.ok(out.join("").includes("Gemini Web research completed for gw-"));
    });
  } finally {
    for (const [key, value] of previousEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await wh.stop();
    await fs.rm(tmpHome, { recursive: true, force: true });
  }
});

test("SmartRouter auto-falls back and sets cooldown on 429 rate-limit error", async () => {
  const tmpHome = await makeTempDir("cloud-acp-router-");
  const ledger = new SessionLedger(tmpHome);

  const failingCursor: VendorAdapter = {
    id: "cursor-cloud",
    displayName: "Failing Cursor",
    version: "0.1.0",
    capabilities: {
      loadSession: true,
      resumeSession: true,
      supportsStreamingThought: true,
      supportsWorktreeHydration: false,
      supportsFollowUp: true,
    },
    defaultModel: () => "auto",
    listModels: async (): Promise<ModelChoice[]> => [{ id: "auto", name: "Auto" }],
    healthCheck: async () => ({ ok: true, details: "ok" }),
    runTurn: async (): Promise<TurnResult> => {
      throw new Error("HTTP 429 rate limit exceeded");
    },
  };

  const healthyCodex: VendorAdapter = {
    id: "codex-cloud",
    displayName: "Healthy Codex",
    version: "0.1.0",
    capabilities: {
      loadSession: true,
      resumeSession: true,
      supportsStreamingThought: true,
      supportsWorktreeHydration: false,
      supportsFollowUp: false,
    },
    defaultModel: () => "codex-cloud-default",
    listModels: async () => [{ id: "codex-cloud-default", name: "Codex" }],
    healthCheck: async () => ({ ok: true, details: "ok" }),
    runTurn: async (ctx: TurnContext): Promise<TurnResult> => {
      await ctx.emit.message("Handled cleanly by Codex Cloud fallback!");
      return { stopReason: "end_turn", remoteTaskId: "task_fallback_1" };
    },
  };

  const router = new SmartRouterAdapter(
    new Map([
      ["cursor-cloud", failingCursor],
      ["codex-cloud", healthyCodex],
    ]),
    ledger
  );

  const app = createCloudAcpApp({ vendor: router, ledger });
  const msgs: string[] = [];
  const acpClient = client().onNotification("session/update", ({ params }) => {
    if (params.update.sessionUpdate === "agent_message_chunk" && params.update.content.type === "text") {
      msgs.push(params.update.content.text);
    }
  });

  await acpClient.connectWith(app, async (cx) => {
    await cx.request("initialize", { protocolVersion: PROTOCOL_VERSION });
    const sess = await cx.request("session/new", { cwd: tmpHome, mcpServers: [] });
    const res = await cx.request("session/prompt", {
      sessionId: sess.sessionId,
      prompt: [{ type: "text", text: "Fix frontend UI button layout" }],
    });
    assert.equal(res.stopReason, "end_turn");
    assert.ok(msgs.join("").includes("Handled cleanly by Codex Cloud fallback!"));
  });

  const cooldowns = await ledger.getVendorCooldowns();
  assert.ok(cooldowns["cursor-cloud"] && cooldowns["cursor-cloud"].until > Date.now());
  await fs.rm(tmpHome, { recursive: true, force: true });
});


import { hydrateEnvFromCredentials, loadCredentialsSync, saveCredentials } from "../src/core/credentials.js";

test("ACP terminal auth requires a ready backend before T3 can create a session", async () => {
  const tmpHome = await makeTempDir("cloud-acp-auth-");
  await saveCredentials({ CURSOR_API_KEY: "key_test_1234567890" }, tmpHome);
  const loaded = loadCredentialsSync(tmpHome);
  assert.equal(loaded.CURSOR_API_KEY, "key_test_1234567890");
  delete process.env.CURSOR_API_KEY;
  hydrateEnvFromCredentials(tmpHome);
  assert.equal(process.env.CURSOR_API_KEY, "key_test_1234567890");
  delete process.env.CURSOR_API_KEY;

  const ledger = new SessionLedger(tmpHome);
  let ready = false;
  const backend = new MockCloudAdapter();
  backend.healthCheck = async () => ({ ok: ready, details: "fixture" });
  const router = new SmartRouterAdapter(new Map([["mock", backend]]), ledger);
  const app = createCloudAcpApp({ vendor: router, ledger });
  const acpClient = client();
  await acpClient.connectWith(app, async (cx) => {
    const init = await cx.request("initialize", { protocolVersion: PROTOCOL_VERSION });
    assert.ok(Array.isArray(init.authMethods) && init.authMethods.length === 1);
    const m = init.authMethods[0] as { type?: string; args?: string[] };
    assert.equal(m.type, "terminal");
    assert.deepEqual(m.args, ["--login"]);
    const params = { cwd: process.cwd(), mcpServers: [] };
    await assert.rejects(cx.request("session/new", params), /Authentication required/i);
    await assert.rejects(cx.request("authenticate", { methodId: "unknown" }), /Invalid params/i);
    ready = true;
    await cx.request("authenticate", { methodId: init.authMethods![0].id });
    assert.match((await cx.request("session/new", params) as { sessionId: string }).sessionId, /^smart-router-/);
  });

  await fs.rm(tmpHome, { recursive: true, force: true });
});
