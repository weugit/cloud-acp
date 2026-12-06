import { stat } from "node:fs/promises";
import path from "node:path";

export const GITHUB_RELEASE_TGZ =
  "https://github.com/weugit/cloud-acp/releases/latest/download/cloud-acp.tgz";

export async function buildSelfUpgradeCommand(
  nodePath = process.execPath,
  platform = process.platform,
) {
  if (!path.isAbsolute(nodePath)) throw new Error("升级需要 Node.js 可执行文件的绝对路径。");
  const nodeDir = path.dirname(nodePath);
  const npmRoot = platform === "win32" ? nodeDir : path.resolve(nodeDir, "..", "lib");
  const npmCli = path.join(npmRoot, "node_modules", "npm", "bin", "npm-cli.js");
  const entry = await stat(npmCli).catch(() => undefined);
  if (!entry?.isFile()) {
    throw new Error(`当前 Node.js 安装中找不到 npm-cli.js（${npmCli}）。请使用自带 npm 的 Node.js 安装，或手动执行：npm i -g ${GITHUB_RELEASE_TGZ}`);
  }
  return { program: nodePath, args: [npmCli, "install", "-g", GITHUB_RELEASE_TGZ], shell: false as const };
}
