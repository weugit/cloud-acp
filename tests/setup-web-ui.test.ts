import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { runInNewContext } from "node:vm";
import { hydrateEnvFromCredentials, MANAGED_CREDENTIAL_KEYS, saveCredentials } from "../src/core/credentials.js";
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

  const done = (headers: http.OutgoingHttpHeaders) => request(url, "/api/done", { method: "POST", headers });
  const auth = { [TOKEN_HEADER]: token };
  assert.equal((await request(url, "/api/status")).status, 401);
  assert.equal((await request(url, `/api/status?token=${token}`)).status, 401);
  for (const pathname of ["/api/save", "/api/cli-login", "/api/done", "/api/unknown"]) {
    assert.equal((await request(url, pathname, { method: "POST" })).status, 401);
  }
  const otherToken = new URLSearchParams(new URL(another.url).hash.slice(1)).get("token")!;
  assert.equal((await done({ [TOKEN_HEADER]: otherToken })).status, 401);
  assert.equal((await done({ [TOKEN_HEADER]: "short" })).status, 401);
  for (const host of [`outside.test:${url.port}`, "127.0.0.1", "localhost:1"]) {
    assert.equal((await done({ ...auth, host })).status, 403);
    assert.equal((await request(url, "/", { headers: { host } })).status, 403);
  }
  for (const origin of ["null", "https://outside.test", `http://localhost:${url.port}`, `https://${url.host}`]) {
    assert.equal((await done({ ...auth, origin })).status, 403);
  }
  assert.equal((await done({ ...auth, origin: url.origin })).status, 200);
  const localhost = `localhost:${url.port}`;
  assert.equal((await done({ ...auth, host: localhost, origin: `http://${localhost}` })).status, 200);
  assert.equal((await done(auth)).status, 200);
  await setup.done;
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
  assert.deepEqual(
    [...response.body.matchAll(/<input id="([A-Z_]+)"/g)].map((match) => match[1]).sort(),
    [...MANAGED_CREDENTIAL_KEYS].sort()
  );

  const calls: Array<{ pathname: string; token: string }> = [];
  const script = response.body.match(/<script>([\s\S]*?)<\/script>/)![1];
  await runInNewContext(script, {
    URLSearchParams,
    location: { hash: url.hash },
    fetch: async (pathname: string, options: { headers: Record<string, string> }) => {
      calls.push({ pathname, token: options.headers[TOKEN_HEADER] });
      return { ok: true, json: async () => ({ statuses: [], saved: {} }) };
    },
  });
  assert.deepEqual(calls, [{ pathname: "/api/status", token }]);
});

test("setup saves allowlisted fields and rejects an entire request containing an unsupported field", async (t) => {
  const { file, snapshot } = await credentialFile(t);
  const setup = await startSetupServer();
  t.after(setup.close);
  const url = new URL(setup.url);
  const token = new URLSearchParams(url.hash.slice(1)).get("token")!;
  const post = (body: unknown) => request(url, "/api/save", {
    method: "POST",
    headers: { [TOKEN_HEADER]: token, "content-type": "application/json" },
  }, JSON.stringify(body));

  assert.equal((await post({ CURSOR_API_KEY: " key_fixture " })).status, 200);
  assert.equal(process.env.CURSOR_API_KEY, "key_fixture");
  const saved = await fs.readFile(file, "utf8");
  assert.deepEqual(JSON.parse(saved), { CURSOR_API_KEY: "key_fixture" });
  for (const key of rejectedKeys) {
    assert.equal((await post({ CURSOR_API_KEY: "rejected", [key]: "fixture" })).status, 400, key);
    assert.equal(process.env[key], snapshot[key], key);
  }
  assert.equal((await post({ CURSOR_API_KEY: false })).status, 400);
  assert.equal((await post(null)).status, 400);
  assert.equal(process.env.CURSOR_API_KEY, "key_fixture");
  assert.equal(await fs.readFile(file, "utf8"), saved);
  assert.equal((await post({ CURSOR_API_KEY: null })).status, 200);
  assert.equal(process.env.CURSOR_API_KEY, undefined);
  assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")), {});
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
