import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import { once } from "node:events";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { runInNewContext } from "node:vm";
import { hydrateEnvFromCredentials, saveCredentials } from "../src/core/credentials.js";
import { startSetupServer } from "../src/setup/web-ui.js";

const TOKEN_HEADER = "x-cloud-acp-setup-token";

function request(url: URL, pathname: string, options: http.RequestOptions = {}, body?: string) {
  return new Promise<{ status: number | undefined; body: string; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
    const req = http.request(new URL(pathname, url), options, (res) => {
      res.setEncoding("utf8");
      let response = "";
      res.on("data", (chunk: string) => { response += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, body: response, headers: res.headers }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(body);
  });
}

const rejectedKeys = [
  "PATH", "Path", "ComSpec", "GEMINI_WEB_DISPATCH_CMD", "CODEX_CLI_BIN", "KIRO_CLI_BIN", "AGY_CLI_BIN",
  "GEMINI_WEB_DISPATCH_PROGRAM", "GEMINI_WEB_DISPATCH_ARGS", "OTHER_CLI_BIN", "NODE_OPTIONS", "UNKNOWN_CLOUD_ACP_OPTION", "__proto__",
];

async function credentialFile(t: TestContext) {
  const tmp = path.resolve("tmp");
  await fs.mkdir(tmp, { recursive: true });
  const home = await fs.mkdtemp(path.join(tmp, "cloud-acp-setup-"));
  const snapshot = Object.fromEntries(
    ["CLOUD_ACP_HOME", "CURSOR_API_KEY", "OPENHANDS_LLM_MODEL", ...rejectedKeys].map((key) => [key, process.env[key]])
  );
  const previousHome = process.env.CLOUD_ACP_HOME;
  process.env.CLOUD_ACP_HOME = home;
  t.after(async () => {
    for (const key of ["CURSOR_API_KEY", "OPENHANDS_LLM_MODEL", "CLOUD_ACP_HOME"]) {
      const value = key === "CLOUD_ACP_HOME" ? previousHome : snapshot[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fs.rm(home, { recursive: true, force: true });
  });
  return { file: path.join(home, "credentials.json"), snapshot };
}

test("setup rejects missing or wrong tokens and enforces the exact loopback host and origin", async (t) => {
  const setup = await startSetupServer();
  t.after(setup.close);
  const url = new URL(setup.url);
  const token = new URLSearchParams(url.hash.slice(1)).get("token")!;
  assert.match(token, /^[0-9a-f]{64}$/);
  assert.equal(url.hostname, "127.0.0.1");
  const another = await startSetupServer();
  t.after(another.close);
  assert.notEqual(new URL(another.url).hash, url.hash);

  const status = (headers: http.OutgoingHttpHeaders) => request(url, "/api/status", { headers });
  const auth = { [TOKEN_HEADER]: token };
  assert.equal((await request(url, "/api/status")).status, 401);
  assert.equal((await request(url, `/api/status?token=${token}`)).status, 401);
  for (const pathname of ["/api/save", "/api/cli-login", "/api/done", "/api/unknown"]) {
    assert.equal((await request(url, pathname, { method: "POST" })).status, 401);
  }
  const otherToken = new URLSearchParams(new URL(another.url).hash.slice(1)).get("token")!;
  assert.equal((await status({ [TOKEN_HEADER]: otherToken })).status, 401);
  assert.equal((await status({ [TOKEN_HEADER]: "short" })).status, 401);
  for (const host of [`outside.test:${url.port}`, "127.0.0.1", "localhost:1"]) {
    assert.equal((await status({ ...auth, host })).status, 403);
    assert.equal((await request(url, "/", { headers: { host } })).status, 403);
  }
  for (const origin of ["null", "https://outside.test", `http://localhost:${url.port}`, `https://${url.host}`]) {
    assert.equal((await status({ ...auth, origin })).status, 403);
  }
  assert.equal((await request(url, "/api/unknown", { headers: { ...auth, origin: url.origin } })).status, 404);
  const localhost = `localhost:${url.port}`;
  assert.equal((await request(url, "/api/unknown", { headers: {
    ...auth, host: localhost, origin: `http://${localhost}`,
  } })).status, 404);
});

test("the setup HTML sends the URL fragment token in an API header", async (t) => {
  const setup = await startSetupServer();
  t.after(setup.close);
  const url = new URL(setup.url);
  const token = new URLSearchParams(url.hash.slice(1)).get("token")!;
  const response = await request(url, "/");
  assert.equal(response.status, 200);
  assert.equal(response.headers["cache-control"], "no-store");
  assert.equal(response.headers["referrer-policy"], "no-referrer");
  assert.ok(!response.body.includes(token));
  assert.doesNotMatch(response.body, /<(input|textarea|select)\b|\/api\/save/);
  assert.match(response.body, /使用 Google 或 GitHub 登录 Kiro/);

  const calls: Array<{ pathname: string; token: string }> = [];
  const script = response.body.match(/<script>([\s\S]*?)<\/script>/)![1];
  await runInNewContext(script, {
    URLSearchParams,
    location: { hash: url.hash },
    document: {
      getElementById: () => ({}),
      querySelectorAll: () => [],
    },
    fetch: async (pathname: string, options: { headers: Record<string, string> }) => {
      calls.push({ pathname, token: options.headers[TOKEN_HEADER] });
      return { status: 200, json: async () => ({}) };
    },
  });
  assert.deepEqual(calls, [{ pathname: "/api/status", token }]);
});

test("setup has no write endpoint and rejects vendors and OAuth options outside the allowlist", async (t) => {
  const { file, snapshot } = await credentialFile(t);
  let releaseLogin!: () => void;
  let startLogin!: () => void;
  const didStart = new Promise<void>((resolve) => { startLogin = resolve; });
  const loginCanFinish = new Promise<void>((resolve) => { releaseLogin = resolve; });
  const seen: unknown[] = [];
  const setup = await startSetupServer({}, async (vendor) => {
    seen.push(vendor);
    startLogin();
    await loginCanFinish;
    return { stdout: "private-fixture", stderr: "", aborted: false, timedOut: false, code: 1 };
  });
  t.after(releaseLogin);
  t.after(setup.close);
  const url = new URL(setup.url);
  const token = new URLSearchParams(url.hash.slice(1)).get("token")!;
  const post = (pathname: string, body: unknown) => request(url, pathname, {
    method: "POST",
    headers: { [TOKEN_HEADER]: token, "content-type": "application/json" },
  }, JSON.stringify(body));

  assert.equal((await post("/api/save", { CURSOR_API_KEY: "fixture", PATH: "fixture" })).status, 404);
  for (const body of [
    null, { vendor: "cursor-cloud" }, { vendor: "__proto__" }, { vendor: "kiro-cloud", social: "--help" },
    { vendor: "codex-cloud", social: "github" }, { vendor: "kiro-cloud", social: "x".repeat(4096) },
  ]) {
    assert.equal((await post("/api/cli-login", body)).status, 400);
  }
  const first = post("/api/cli-login", { vendor: "kiro-cloud" });
  await didStart;
  try {
    assert.equal((await post("/api/cli-login", { vendor: "codex-cloud" })).status, 409);
  } finally {
    releaseLogin();
  }
  const result = await first;
  assert.equal(result.status, 200);
  assert.deepEqual(JSON.parse(result.body), { ok: false, message: "授权未完成，请重试。" });
  assert.deepEqual(seen, ["kiro-cloud"]);
  assert.equal(process.env.CURSOR_API_KEY, snapshot.CURSOR_API_KEY);
  await assert.rejects(fs.access(file), { code: "ENOENT" });
});

test("T3 login exits even with an unfinished browser connection and keeps credentials private", { timeout: 15000 }, async (t) => {
  const fields = ["GROK_BOT_WEBHOOK_URL", "GROK_BOT_WEBHOOK_SECRET"] as const;
  const saved = fields.map((key) => process.env[key]);
  t.after(() => fields.forEach((key, index) => {
    const value = saved[index];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }));
  process.env.GROK_BOT_WEBHOOK_URL = "https://example.invalid/private-hook";
  process.env.GROK_BOT_WEBHOOK_SECRET = "private-secret";
  const setup = await startSetupServer({ returnToClient: true });
  t.after(setup.close);
  const url = new URL(setup.url);
  const preconnect = net.connect(Number(url.port), url.hostname);
  t.after(() => { preconnect.destroy(); });
  await once(preconnect, "connect");
  preconnect.write("GET / HTTP/1.1\r\n");
  const token = new URLSearchParams(url.hash.slice(1)).get("token")!;
  const response = await request(url, "/api/status", { headers: { [TOKEN_HEADER]: token } });
  assert.equal(response.status, 200);
  const status = JSON.parse(response.body);
  assert.equal(status.canReturn, true);
  assert.equal(status.executable, process.execPath);
  assert.deepEqual(status.args.slice(1), ["--vendor", "smart-router"]);
  assert.ok(path.isAbsolute(status.args[0]));
  assert.doesNotMatch(response.body, /private-hook|private-secret|GROK_BOT_WEBHOOK_SECRET/);
  await setup.done;
  try {
    await Promise.race([
      setup.close(),
      new Promise<void>((_, reject) => {
        setTimeout(() => reject(new Error("Login server is still waiting for a browser connection.")), 500).unref();
      }),
    ]);
  } finally {
    preconnect.destroy();
  }
});

test("legacy credential files only hydrate allowlisted fields and are pruned on save", async (t) => {
  const { file, snapshot } = await credentialFile(t);
  await fs.writeFile(file, JSON.stringify({
    ...Object.fromEntries(rejectedKeys.map((key) => [key, "legacy-fixture"])),
    CURSOR_API_KEY: "persisted-fixture",
    OPENHANDS_LLM_MODEL: "persisted-model",
  }), "utf8");
  delete process.env.CURSOR_API_KEY;
  process.env.OPENHANDS_LLM_MODEL = "explicit-model";

  hydrateEnvFromCredentials();
  assert.equal(process.env.CURSOR_API_KEY, "persisted-fixture");
  assert.equal(process.env.OPENHANDS_LLM_MODEL, "explicit-model");
  for (const key of rejectedKeys) assert.equal(process.env[key], snapshot[key], key);
  await assert.rejects(saveCredentials({ CURSOR_API_KEY: "rejected", PATH: "rejected" }), /Unsupported credential field/);
  assert.equal(process.env.CURSOR_API_KEY, "persisted-fixture");
  await saveCredentials({ CURSOR_API_KEY: "updated-fixture" });
  assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")), {
    CURSOR_API_KEY: "updated-fixture",
    OPENHANDS_LLM_MODEL: "persisted-model",
  });
});
