import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { client, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import { runCommand, type RunCommandResult } from "../core/subprocess.js";

const actions = {
  "codex-cloud": { name: "codex", envKey: "CODEX_CLI_BIN" },
  "kiro-cloud": { name: "kiro-cli", envKey: "KIRO_CLI_BIN" },
  "antigravity-cloud": { name: "agy", envKey: "AGY_CLI_BIN" },
};

type CliLoginVendor = keyof typeof actions;

export function isCliLoginVendor(vendor: string): vendor is CliLoginVendor {
  return Object.hasOwn(actions, vendor);
}

type CliOptions = {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  run?: typeof runCommand;
};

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

async function resolveVendorCli(vendor: CliLoginVendor, options: CliOptions): Promise<[string, ...string[]]> {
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

  for (const candidate of candidates) {
    if (windows && path.basename(candidate).toLowerCase() === `${name}.cmd`) {
      const entry = await npmShimEntry(candidate, name);
      if (!entry) continue;
      if (/\.exe$/i.test(entry)) return [entry];
      return [process.execPath, entry];
    }
    if (windows && !/\.exe$/i.test(candidate)) continue;
    const program = await executable(candidate);
    if (program && (!windows || /\.exe$/i.test(program))) return [program];
  }
  throw new Error(`无法解析 ${name} 的启动入口。请安装对应 CLI，或在启动环境中将 ${envKey} 设为受信任的可执行文件绝对路径。`);
}

export async function runVendorCli(
  vendor: CliLoginVendor,
  args: string[],
  launchOptions: Parameters<typeof runCommand>[2],
  options: CliOptions = {},
) {
  const [program, ...prefix] = await resolveVendorCli(vendor, options);
  return (options.run ?? runCommand)(program, [...prefix, ...args], { ...launchOptions, shell: false });
}

export async function runCliLogin(vendor: CliLoginVendor, options: CliOptions & {
  signal?: AbortSignal;
} = {}): Promise<RunCommandResult> {
  const launchOptions = { timeoutMs: 180000, ...(options.signal ? { signal: options.signal } : {}) };
  if (vendor !== "antigravity-cloud") return runVendorCli(vendor, ["login"], launchOptions, options);

  // The upstream `acp --login` asks for a code on stdin. Its ACP browser method waits for OAuth.
  const [program, ...prefix] = await resolveVendorCli(vendor, options);
  const timeout = AbortSignal.timeout(launchOptions.timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const child = spawn(program, [...prefix, "acp"], {
    stdio: ["pipe", "pipe", "ignore"], shell: false, windowsHide: true, signal, env: options.env,
  });
  let spawnError: Error | undefined;
  child.on("error", (error) => { spawnError = error; });
  const stream = ndJsonStream(
    Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
    Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>
  );
  const methodId = "oauth-personal";
  try {
    await client().connectWith(stream, async (connection) => {
      const init = await connection.request("initialize", { protocolVersion: PROTOCOL_VERSION });
      if (!init.authMethods?.some((method) => method.id === methodId)) {
        throw new Error("Antigravity CLI did not advertise Google browser login.");
      }
      await connection.request("authenticate", { methodId });
    });
    return { code: 0, stdout: "", stderr: "", timedOut: false, aborted: false };
  } catch (error) {
    if (!signal.aborted) throw spawnError ?? error;
    return { code: null, stdout: "", stderr: "", timedOut: timeout.aborted, aborted: Boolean(options.signal?.aborted) };
  } finally {
    child.kill();
  }
}
