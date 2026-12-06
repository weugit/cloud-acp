import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { isBinaryAvailable, runCommand } from "../src/core/subprocess.js";

test("multiline prompts reach the native CLI unchanged on stdin, with only the expected arguments", async () => {
  const prompt = '中文 & paired | fields ^ "quoted"\r\nsecond line\n';
  const result = await runCommand(
    path.basename(process.execPath, ".exe"),
    ["-e", 'process.stdout.write(JSON.stringify({ args: process.argv.slice(1), prompt: require("node:fs").readFileSync(0, "utf8") }))', "--", "expected"],
    {
      env: { PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH}` },
      stdin: prompt,
      timeoutMs: 5000,
    }
  );
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { args: ["expected"], prompt });
});

test("subprocess output preserves multibyte characters across pipe reads", async () => {
  const result = await runCommand(process.execPath, ["-e", `
    const bytes = Buffer.from("中文");
    process.stdout.write(bytes.subarray(0, 1));
    setTimeout(() => process.stdout.write(bytes.subarray(1)), 100);
  `], { shell: false, timeoutMs: 5000 });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, "中文");
});

test("binary checks accept an explicitly configured executable path", async () => {
  assert.equal(await isBinaryAvailable(process.execPath), true);
  assert.equal(await isBinaryAvailable(`${process.execPath}.missing`), false);
});
