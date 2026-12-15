// Drives the installer frontend (frontend/src) against mock-backend.js in headless Chromium.
// Usage: PLAYWRIGHT_DIR=/path/with/node_modules/playwright SHOTS=/dir node installer/uitest/ui-flow.mjs
import { createRequire } from "node:module";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.join(process.env.PLAYWRIGHT_DIR || process.cwd(), "noop.js"));
const { chromium } = require("playwright");
const shots = process.env.SHOTS || path.join(here, "..", "..", "tmp", "installer-ui");
await mkdir(shots, { recursive: true });
const indexUrl = pathToFileURL(path.join(here, "..", "frontend", "src", "index.html")).href;
const mock = await readFile(path.join(here, "mock-backend.js"), "utf8");

async function launchBrowser() {
  if (process.env.PLAYWRIGHT_EXECUTABLE) {
    return chromium.launch({ executablePath: process.env.PLAYWRIGHT_EXECUTABLE });
  }
  try {
    return await chromium.launch();
  } catch (err) {
    for (const channel of ["msedge", "chrome"]) {
      try {
        return await chromium.launch({ channel });
      } catch {}
    }
    throw err;
  }
}
const browser = await launchBrowser();
const results = [];
const saved = [];
async function check(name, fn) {
  try { await fn(); results.push(["PASS", name]); } catch (e) { results.push(["FAIL", name, e.message]); }
}
async function page(scenario) {
  const p = await browser.newPage({ viewport: { width: 860, height: 640 } });
  const errors = [];
  p.on("pageerror", (e) => errors.push(e.message));
  await p.addInitScript(`window.__scenario = ${JSON.stringify(scenario)};\n${mock}`);
  await p.goto(indexUrl);
  p.errors = errors;
  return p;
}
async function shot(p, name) {
  const file = path.join(shots, name);
  await p.screenshot({ path: file, fullPage: true });
  saved.push(file);
}
const calls = (p, name) => p.evaluate((n) => window.__calls.filter((c) => c.name === n), name);

// 1. Missing T3 stops at step 1
{
  const p = await page("missing-t3");
  await p.waitForSelector("#block-1:not(.hidden)");
  await check("missing T3: blocked message shown", async () => assert.match(await p.textContent("#block-1"), /已停在“环境检测”.*没有找到 T3/));
  await check("missing T3: next disabled", async () => assert.equal(await p.isDisabled("#btn-next-1"), true));
  await check("missing T3: stepper marked blocked", async () => assert.equal(await p.getAttribute('.stepper li[data-step="1"]', "class"), "blocked"));
  await shot(p, "01-missing-t3-stop.png");
  await check("missing T3: no JS errors", async () => assert.deepEqual(p.errors, []));
  await p.close();
}

// 2. Happy path with existing conflicting entry
{
  const p = await page("happy");
  await p.waitForSelector("#chk-t3.ok");
  await check("checks: T3 ok, node warn before install", async () => {
    assert.equal(await p.getAttribute("#chk-node", "class"), "warn");
    assert.equal(await p.isDisabled("#btn-next-1"), false);
  });
  await shot(p, "02-checks-ok.png");
  await p.click("#btn-next-1");
  await check("install step: next disabled before install", async () => assert.equal(await p.isDisabled("#btn-next-2"), true));
  await shot(p, "03-install-before.png");
  await p.click("#btn-install");
  await p.waitForSelector("#msg-2.success");
  await check("install step: success + node decision shown", async () => assert.match(await p.textContent("#msg-2"), /便携包内的 node\.exe/));
  await check("install step: next enabled", async () => assert.equal(await p.isDisabled("#btn-next-2"), false));
  await shot(p, "04-install-done.png");
  await p.click("#btn-next-2");
  await p.waitForSelector("button[data-provider=kiro-cloud]");
  await check("login: PKCE providers without client id disabled", async () => {
    assert.equal(await p.isDisabled("button[data-provider=github]"), true);
    assert.equal(await p.isDisabled("button[data-provider=google]"), true);
    assert.equal(await p.isDisabled("button[data-provider=kiro-cloud]"), false);
  });
  await p.click("button[data-provider=kiro-cloud]");
  await p.waitForSelector("#msg-3.success");
  await check("login: Login(kiro-cloud) called", async () => assert.deepEqual((await calls(p, "Login")).map((c) => c.args[0]), ["kiro-cloud"]));
  await p.click("#btn-check-login");
  await p.waitForFunction(() => document.querySelector("#msg-3").textContent.includes("kiro-cloud"));
  await check("login: CheckCLIStatus displays ready backend", async () => assert.match(await p.textContent("#msg-3"), /已就绪后端：kiro-cloud/));
  await shot(p, "05-login.png");
  await p.click("#btn-next-3");
  await p.waitForFunction(() => document.querySelector("#plan-entry").textContent.includes("acpRegistry"));
  await check("finish: checkbox unchecked by default", async () => assert.equal(await p.isChecked("#chk-register"), false));
  await shot(p, "06-finish-default-unchecked.png");
  await p.click("#btn-finish");
  await p.waitForSelector("#msg-4.success");
  await check("finish (unchecked): Register NOT called", async () => assert.equal((await calls(p, "Register")).length, 0));
  await check("finish (unchecked): message says T3 untouched", async () => assert.match(await p.textContent("#msg-4"), /未修改 T3 设置/));
  await shot(p, "07-finish-unchecked-done.png");
  await p.check("#chk-register");
  await p.click("#btn-finish");
  await p.waitForSelector("#conflict:not(.hidden)");
  await check("finish (checked): conflict shown with existing entry, nothing written", async () => {
    assert.match(await p.textContent("#conflict-existing"), /old cloud-acp/);
    const regs = await calls(p, "Register");
    assert.deepEqual(regs.map((c) => c.args[0]), [false]);
    assert.equal(await p.evaluate(() => window.__providers.acpRegistry_cloud_acp_local.displayName), "old cloud-acp");
  });
  await shot(p, "08-finish-checked-conflict.png");
  await p.click("#btn-overwrite");
  await p.waitForSelector("#msg-4.success");
  await check("finish (overwrite): Register(true), backup path shown", async () => {
    assert.deepEqual((await calls(p, "Register")).map((c) => c.args[0]), [false, true]);
    assert.match(await p.textContent("#msg-4"), /bak-cloud-acp-/);
    assert.equal(await p.evaluate(() => window.__providers.acpRegistry_cloud_acp_local.displayName), "cloud-acp");
  });
  await shot(p, "09-finish-registered.png");
  await p.click("#btn-check-update");
  await p.waitForSelector("#btn-apply-update:not(.hidden)");
  await check("update: new version offered", async () => assert.match(await p.textContent("#update-status"), /v0\.2\.0/));
  await shot(p, "10-update-available.png");
  await p.click("#btn-uninstall");
  await p.waitForSelector("#dlg-uninstall[open]");
  await shot(p, "11-uninstall-dialog.png");
  await p.check("#chk-remove-files");
  await p.click("#btn-confirm-uninstall");
  await p.waitForSelector("#toast.success");
  await check("uninstall: only own entry removed, other entries kept", async () => {
    const keys = await p.evaluate(() => Object.keys(window.__providers).sort());
    assert.deepEqual(keys, ["acpRegistry_cloud_acp", "acpRegistry_cloud_acp_zero_dep"]);
    assert.deepEqual((await calls(p, "Unregister")).map((c) => c.args[0]), [true]);
    assert.match(await p.textContent("#toast-text"), /已从 T3 删除/);
    assert.equal(await p.isChecked("#chk-register"), false);
  });
  await shot(p, "12-uninstalled.png");
  await p.click("#btn-close-toast");
  await check("uninstall: toast dismisses cleanly", async () => assert.equal(await p.isHidden("#toast"), true));
  await check("happy: no JS errors", async () => assert.deepEqual(p.errors, []));
  await p.close();
}

// 3. Fresh machine: no existing entry -> plain insert
{
  const p = await page("fresh");
  await p.waitForSelector("#chk-t3.ok");
  await p.click("#btn-next-1");
  await p.click("#btn-install");
  await p.waitForSelector("#msg-2.success");
  await p.click("#btn-next-2");
  await p.click("#btn-next-3");
  await p.waitForFunction(() => document.querySelector("#plan-entry").textContent.includes("acpRegistry"));
  await p.check("#chk-register");
  await p.click("#btn-finish");
  await p.waitForSelector("#msg-4.success");
  await check("fresh: inserted without conflict prompt", async () => {
    assert.equal(await p.isHidden("#conflict"), true);
    assert.match(await p.textContent("#msg-4"), /inserted/);
  });
  await p.click("#btn-check-update");
  await p.waitForSelector("#btn-open-releases:not(.hidden)");
  await check("fresh: friendly no-release message shown", async () => {
    assert.match(await p.textContent("#update-status"), /尚未发布正式版本/);
    assert.equal(await p.isHidden("#btn-apply-update"), true);
  });
  await shot(p, "13-fresh-registered.png");
  await p.close();
}

await browser.close();
for (const r of results) console.log(r.join("  "));
const failed = results.filter((r) => r[0] === "FAIL").length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
console.log("screenshots:\n" + saved.join("\n"));
process.exitCode = failed ? 1 : 0;
