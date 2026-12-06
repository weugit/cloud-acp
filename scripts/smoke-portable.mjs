import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const registry = JSON.parse(await readFile(path.join(root, "registry/cloud-acp.json"), "utf8"));
const [target, archiveArg] = process.argv.slice(2);
const distribution = registry.distribution.binary[target];
assert.ok(distribution, "Usage: smoke-portable.mjs <platform> [archive]");
const archive = path.resolve(archiveArg ?? path.join(root, "tmp/release", new URL(distribution.archive).pathname.split("/").at(-1)));
const temp = await mkdtemp(path.join(root, "tmp", "portable-smoke-"));
try {
  const extracted = path.join(temp, "bundle with spaces");
  const cwd = path.join(temp, "separate project");
  await mkdir(extracted);
  await mkdir(cwd);
  const extractedArchive = spawnSync("tar", ["-xf", archive, "-C", extracted], { stdio: "inherit", shell: false });
  assert.equal(extractedArchive.status, 0);
  const program = path.join(extracted, distribution.cmd);
  const entry = path.join(extracted, "dist/src/cli.js");
  const env = { PATH: "", CLOUD_ACP_HOME: path.join(temp, "home"), TEMP: temp, TMP: temp };
  if (process.platform === "win32") env.SystemRoot = process.env.SystemRoot;
  const version = spawnSync(program, ["--version"], { cwd, env, encoding: "utf8", shell: false });
  assert.equal(version.status, 0, version.error?.message);
  console.log(`${target}: ${version.stdout.trim()}, PATH is empty, cwd is outside the archive.`);

  await withAgent(program, distribution.args, cwd, env, async (rpc) => {
    const result = await rpc("initialize", { protocolVersion: 1 });
    assert.equal(result.agentInfo.name, "cloud-acp-smart-router");
    assert.deepEqual(result.authMethods[0].args, ["--login"]);
    await assert.rejects(rpc("session/new", { cwd, mcpServers: [] }), /Authentication required/i);
    console.log(`${target}: Registry entry starts and advertises terminal sign-in; unsigned session is refused.`);
  });
  const updates = [];
  await withAgent(program, [entry, "--vendor", "mock"], cwd, env, async (rpc) => {
    assert.equal((await rpc("initialize", { protocolVersion: 1 })).agentInfo.name, "cloud-acp-mock");
    const { sessionId } = await rpc("session/new", { cwd, mcpServers: [] });
    const result = await rpc("session/prompt", { sessionId, prompt: [{ type: "text", text: "只回复：安装成功" }] });
    assert.equal(result.stopReason, "end_turn");
    assert.match(JSON.stringify(updates), /安装成功/);
    console.log(`${target}: direct executable + script completes a mock ACP prompt (安装成功).`);
  }, updates);
} finally {
  await rm(temp, { recursive: true, force: true });
}

async function withAgent(program, args, cwd, env, task, updates = []) {
  const child = spawn(program, args, { cwd, env, shell: false, stdio: ["pipe", "pipe", "inherit"] });
  let fail;
  const exit = new Promise((resolve) => {
    child.once("close", (code) => {
      fail?.(new Error(`ACP process exited with ${code}.`));
      resolve();
    });
  });
  child.on("error", (error) => fail?.(error));
  const messages = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  try {
    await task(async (method, params) => {
      const current = ++id;
      let timer;
      try {
        return await Promise.race([
          new Promise((_, reject) => {
            fail = reject;
            timer = setTimeout(() => reject(new Error(`Timed out waiting for ${method}`)), 15_000);
          }),
          (async () => {
            child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: current, method, params })}\n`);
            while (true) {
              const line = await messages.next();
              if (line.done) throw new Error(`No response to ${method}.`);
              const message = JSON.parse(line.value);
              if (message.method === "session/update") {
                updates.push(message.params);
                continue;
              }
              assert.equal(message.id, current);
              if (message.error) throw new Error(message.error.message);
              return message.result;
            }
          })(),
        ]);
      } finally {
        fail = undefined;
        clearTimeout(timer);
      }
    });
  } finally {
    child.kill();
    await exit;
  }
}
