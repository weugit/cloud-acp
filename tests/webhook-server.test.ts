import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { runCommand } from "../src/core/subprocess.js";
import { LocalWebhookServer } from "../src/core/webhook-server.js";

test("the webhook listener requires a nonempty signing secret", async (t) => {
  const server = new LocalWebhookServer(0, " ");
  t.after(() => server.stop());
  await assert.rejects(server.start(), /CLOUD_ACP_WEBHOOK_SECRET/);
});

test("a configured public webhook URL is advertised and only signed callbacks are delivered", async (t) => {
  const secret = "test-secret";
  const server = new LocalWebhookServer(0, secret, {
    listenHost: "0.0.0.0",
    publicBaseUrl: "https://callbacks.example.test/cloud-acp/",
  });
  t.after(() => server.stop());
  await server.start();
  assert.equal(server.baseUrl, "https://callbacks.example.test/cloud-acp");
  const local = new URL(server.localUrl!);
  local.hostname = "127.0.0.1";
  const url = new URL("/callback/webhook-test", local);
  const body = JSON.stringify({ status: "completed", summary: "Verified" });
  const post = (signature?: string) => fetch(url, {
    method: "POST",
    body,
    headers: signature ? { "x-webhook-signature": signature } : {},
  });
  assert.equal((await post()).status, 401);
  assert.equal((await post("0".repeat(64))).status, 401);
  const signature = createHmac("sha256", secret).update(body).digest("hex");
  assert.equal((await post(`sha256=${signature}`)).status, 200);
  assert.equal((await server.waitForTask("webhook-test", 100, new AbortController().signal))?.summary, "Verified");
});

test("README and the configuration template describe the CLI default of callbacks disabled", async (t) => {
  const cli = path.resolve("dist/src/cli.js");
  const workspaceTmp = path.resolve("tmp");
  await fs.mkdir(workspaceTmp, { recursive: true });
  const home = await fs.mkdtemp(path.join(workspaceTmp, "cloud-acp-webhook-"));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const options = {
    env: { CLOUD_ACP_HOME: home, CLOUD_ACP_WEBHOOK_PORT: "", CLOUD_ACP_WEBHOOK_SECRET: "" },
    timeoutMs: 5000,
  };
  const disabled = await runCommand(process.execPath, [cli, "--vendor", "mock"], options);
  assert.equal(disabled.code, 0, disabled.stderr);
  assert.doesNotMatch(disabled.stderr, /webhook-server/);
  const enabled = await runCommand(process.execPath, [cli, "--vendor", "mock", "--webhook-port", "18765"], options);
  assert.notEqual(enabled.code, 0);
  assert.match(enabled.stderr, /CLOUD_ACP_WEBHOOK_SECRET/);
  assert.match(await fs.readFile("README.md", "utf8"), /Webhook 回调默认关闭[^\n]*CLOUD_ACP_WEBHOOK_PORT=0/);
  assert.match(await fs.readFile(".env.example", "utf8"), /^CLOUD_ACP_WEBHOOK_PORT=0\r?$/m);
});
