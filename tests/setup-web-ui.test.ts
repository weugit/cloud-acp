import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { startSetupServer } from "../src/setup/web-ui.js";

const TOKEN_HEADER = "x-cloud-acp-setup-token";

function request(url: URL, pathname: string, options: http.RequestOptions = {}) {
  return new Promise<{ status: number | undefined; body: string; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
    const req = http.request(new URL(pathname, url), options, (res) => {
      res.setEncoding("utf8");
      let body = "";
      res.on("data", (chunk: string) => { body += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, body, headers: res.headers }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end();
  });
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
