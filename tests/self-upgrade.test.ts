import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { buildSelfUpgradeCommand } from "../src/core/self-upgrade.js";

const releaseUrl = "https://github.com/weugit/cloud-acp/releases/latest/download/cloud-acp.tgz";

async function nodeInstall(t: TestContext) {
  const workspaceTmp = path.resolve("tmp");
  await fs.mkdir(workspaceTmp, { recursive: true });
  const prefix = await fs.mkdtemp(path.join(workspaceTmp, "node install "));
  t.after(() => fs.rm(prefix, { recursive: true, force: true }));
  return prefix;
}

test("Windows upgrade constructs the bundled npm invocation without PATH or ComSpec", async (t) => {
  const prefix = await nodeInstall(t);
  const node = path.join(prefix, "node.exe");
  const npmCli = path.join(prefix, "node_modules", "npm", "bin", "npm-cli.js");
  await fs.mkdir(path.dirname(npmCli), { recursive: true });
  await fs.writeFile(npmCli, "fixture");
  const original = { PATH: process.env.PATH, ComSpec: process.env.ComSpec };
  t.after(() => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.PATH = "";
  process.env.ComSpec = path.join(prefix, "missing-shell.exe");

  assert.deepEqual(await buildSelfUpgradeCommand(node, "win32"), {
    program: node, args: [npmCli, "install", "-g", releaseUrl], shell: false,
  });
});

test("Unix upgrade resolves npm relative to the Node installation prefix", async (t) => {
  const prefix = await nodeInstall(t);
  const node = path.join(prefix, "bin", "node");
  const npmCli = path.join(prefix, "lib", "node_modules", "npm", "bin", "npm-cli.js");
  await fs.mkdir(path.dirname(npmCli), { recursive: true });
  await fs.writeFile(npmCli, "fixture");

  assert.deepEqual(await buildSelfUpgradeCommand(node, "linux"), {
    program: node, args: [npmCli, "install", "-g", releaseUrl], shell: false,
  });
});

test("upgrade reports a missing npm-cli.js and rejects a relative Node path", async (t) => {
  const prefix = await nodeInstall(t);
  await assert.rejects(buildSelfUpgradeCommand(path.join(prefix, "node.exe"), "win32"), /npm-cli\.js/);
  await assert.rejects(buildSelfUpgradeCommand("node", "win32"), /绝对路径/);
});
