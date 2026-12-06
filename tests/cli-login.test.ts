import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import type { runCommand } from "../src/core/subprocess.js";
import { isCliLoginVendor, runCliLogin } from "../src/setup/cli-login.js";

async function fixture(t: TestContext) {
  const workspaceTmp = path.resolve("tmp");
  await fs.mkdir(workspaceTmp, { recursive: true });
  const directory = await fs.mkdtemp(path.join(workspaceTmp, "cli login "));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const calls: Parameters<typeof runCommand>[] = [];
  const run: typeof runCommand = async (...args) => {
    calls.push(args);
    return { code: 0, stdout: "", stderr: "", timedOut: false, aborted: false };
  };
  return { directory, calls, run };
}

test("Windows CLI login executes a native absolute path with spaces and without a shell", async (t) => {
  const { directory, calls, run } = await fixture(t);
  const exe = path.join(directory, "kiro-cli.exe");
  await fs.writeFile(exe, "fixture", { mode: 0o700 });
  await runCliLogin("kiro-cloud", { platform: "win32", env: { KIRO_CLI_BIN: exe, PATH: "" }, run });
  assert.deepEqual(calls, [[await fs.realpath(exe), ["login"], { shell: false, timeoutMs: 180000 }]]);
});

test("Windows CLI login resolves a known global npm cmd shim through the current Node", async (t) => {
  const { directory, calls, run } = await fixture(t);
  const root = path.join(directory, "node_modules", "@openai", "codex");
  const script = path.join(root, "bin", "codex.js");
  await fs.mkdir(path.dirname(script), { recursive: true });
  await fs.writeFile(script, "fixture", { mode: 0o700 });
  await fs.writeFile(path.join(root, "package.json"), JSON.stringify({ bin: { codex: "bin/codex.js" } }));
  await fs.writeFile(path.join(directory, "codex.cmd"), [
    "@ECHO off",
    '  SET "_prog=node"',
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*',
    "",
  ].join("\r\n"));

  await runCliLogin("codex-cloud", { platform: "win32", env: { PATH: `.;"${directory}"` }, run });
  assert.deepEqual(calls, [[process.execPath, [await fs.realpath(script), "login"], { shell: false, timeoutMs: 180000 }]]);
});

test("Windows CLI login resolves a global npm shim with a native entry without running the shim", async (t) => {
  const { directory, calls, run } = await fixture(t);
  const root = path.join(directory, "node_modules", "agy");
  const exe = path.join(root, "agy.exe");
  await fs.mkdir(root, { recursive: true });
  await fs.writeFile(exe, "fixture", { mode: 0o700 });
  await fs.writeFile(path.join(root, "package.json"), JSON.stringify({ name: "agy", bin: "agy.exe" }));
  const shim = path.join(directory, "agy.cmd");
  await fs.writeFile(shim, '"%dp0%\\node_modules\\agy\\agy.exe"  %*\r\n');

  await runCliLogin("antigravity-cloud", { platform: "win32", env: { AGY_CLI_BIN: shim }, run });
  assert.deepEqual(calls, [[await fs.realpath(exe), ["login"], { shell: false, timeoutMs: 180000 }]]);
});

test("CLI login rejects unsupported vendors, missing entries and arbitrary wrappers", async (t) => {
  const { directory, calls, run } = await fixture(t);
  assert.equal(isCliLoginVendor("codex-cloud"), true);
  for (const vendor of ["constructor", "__proto__", "other-cli"]) assert.equal(isCliLoginVendor(vendor), false);
  const shim = path.join(directory, "codex.cmd");
  await fs.writeFile(shim, '@echo off\r\nnode "%dp0%\\unverified.js" %*\r\n');
  for (const value of [shim, path.join(directory, "missing.exe"), "relative\\codex.exe"]) {
    await assert.rejects(runCliLogin("codex-cloud", { platform: "win32", env: { CODEX_CLI_BIN: value, PATH: directory }, run }), /CODEX_CLI_BIN/);
  }
  assert.deepEqual(calls, []);
});
