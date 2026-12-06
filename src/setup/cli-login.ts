import { constants } from "node:fs";
import { access, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { runCommand } from "../core/subprocess.js";

const actions = {
  "codex-cloud": { name: "codex", envKey: "CODEX_CLI_BIN" },
  "kiro-cloud": { name: "kiro-cli", envKey: "KIRO_CLI_BIN" },
  "antigravity-cloud": { name: "agy", envKey: "AGY_CLI_BIN" },
};

type CliLoginVendor = keyof typeof actions;

export function isCliLoginVendor(vendor: string): vendor is CliLoginVendor {
  return Object.hasOwn(actions, vendor);
}

async function executable(file: string): Promise<string | undefined> {
  try {
    const target = await realpath(file);
    await access(target, constants.X_OK);
    if ((await stat(target)).isFile()) return target;
  } catch {
    return undefined;
  }
}

async function npmShimEntry(shim: string, name: string): Promise<string | undefined> {
  try {
    const contents = await readFile(shim, "utf8");
    // Recognize npm's generated invocation line. Its batch instructions are never run.
    const entries = [...contents.matchAll(/^(?:(?:endLocal & goto #_undefined_# 2>NUL \|\| title %COMSPEC% & )?"%_prog%"[ \t]+)?"%dp0%\\(node_modules\\[^"\r\n]+)"[ \t]+%\*\r?$/gim)];
    if (entries.length !== 1) return;

    const dir = path.dirname(shim);
    const modules = await realpath(path.join(dir, "node_modules"));
    const target = await executable(path.join(dir, ...entries[0][1].split("\\")));
    if (!target) return;
    const relative = path.relative(modules, target);
    if (!relative || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return;

    const parts = relative.split(path.sep);
    const packageDepth = parts[0].startsWith("@") ? 2 : 1;
    if (parts.length <= packageDepth || parts[0] === "..") return;
    const root = path.join(modules, ...parts.slice(0, packageDepth));
    const manifest = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
    const bin = typeof manifest.bin === "string"
      ? (typeof manifest.name === "string" && manifest.name.split("/").pop() === name ? manifest.bin : undefined)
      : (manifest.bin && Object.hasOwn(manifest.bin, name) ? manifest.bin[name] : undefined);
    if (typeof bin !== "string" || await realpath(path.resolve(root, bin)) !== target) return;

    if (/\.exe$/i.test(target)) return target;
    if (/\.(?:c|m)?js$/i.test(target) && /^\s*SET "_prog=node"\s*$/im.test(contents)) return target;
  } catch {
    return undefined;
  }
}

export async function runCliLogin(vendor: CliLoginVendor, options: {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  run?: typeof runCommand;
} = {}) {
  const { name, envKey } = actions[vendor];
  const env = options.env ?? process.env;
  const windows = (options.platform ?? process.platform) === "win32";
  const configured = env[envKey] || name;
  const shortNames = windows ? [name, `${name}.exe`, `${name}.cmd`] : [name];
  const candidates: string[] = [];
  if (path.isAbsolute(configured)) {
    candidates.push(configured);
  } else if (shortNames.includes(configured)) {
    const names = windows && configured === name ? shortNames.slice(1) : [configured];
    const currentDir = await realpath(process.cwd());
    for (const entry of (env.PATH ?? env.Path ?? "").split(windows ? ";" : ":")) {
      const dir = entry.replace(/^"(.*)"$/, "$1");
      if (!path.isAbsolute(dir)) continue;
      const resolved = await realpath(dir).catch(() => undefined);
      if (!resolved || resolved === currentDir) continue;
      candidates.push(...names.map((file) => path.join(resolved, file)));
    }
  }

  const run = options.run ?? runCommand;
  const launchOptions = { shell: false, timeoutMs: 180000 };
  for (const candidate of candidates) {
    if (windows && path.basename(candidate).toLowerCase() === `${name}.cmd`) {
      const entry = await npmShimEntry(candidate, name);
      if (!entry) continue;
      if (/\.exe$/i.test(entry)) return run(entry, ["login"], launchOptions);
      return run(process.execPath, [entry, "login"], launchOptions);
    }
    if (windows && !/\.exe$/i.test(candidate)) continue;
    const program = await executable(candidate);
    if (program && (!windows || /\.exe$/i.test(program))) return run(program, ["login"], launchOptions);
  }
  throw new Error(`无法解析 ${name} 的登录入口。请安装对应 CLI，或在启动环境中将 ${envKey} 设为受信任的可执行文件绝对路径。`);
}
