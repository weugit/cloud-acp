// Builds the Windows install helper (installer/, Go + Wails v2) and copies it to tmp/installer/.
// Usage: npm run build:installer [-- --no-upx]
// Needs Go and the Wails CLI v2 on PATH (or in $(go env GOPATH)/bin). CGO stays off.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const installer = path.join(root, "installer");
const output = path.join(root, "tmp", "installer");
const limit = 15 * 1024 * 1024;
const useUpx = !process.argv.includes("--no-upx");

function run(program, args, cwd, env = {}) {
  const r = spawnSync(program, args, { cwd, stdio: "inherit", shell: false, env: { ...process.env, ...env } });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`${program} exited with ${r.status ?? r.signal}`);
}

function which(name) {
  const r = spawnSync(process.platform === "win32" ? "where" : "which", [name], { encoding: "utf8" });
  if (r.status !== 0) return "";
  const lines = r.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (process.platform === "win32") {
    // Prefer native .exe over .cmd/.bat shims (Node 24 rejects .cmd with shell:false).
    const exe = lines.find((p) => /\.exe$/i.test(p));
    if (exe) return exe;
  }
  return lines[0] || "";
}

const gopath = spawnSync("go", ["env", "GOPATH"], { encoding: "utf8" }).stdout.trim();
const gopathWails = path.join(gopath, "bin", process.platform === "win32" ? "wails.exe" : "wails");
const wails = (existsSync(gopathWails) ? gopathWails : "") || which("wails");
if (!wails) throw new Error("wails CLI not found on PATH or in $(go env GOPATH)/bin");
const { version } = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));

run("go", ["test", "./..."], installer, { CGO_ENABLED: "0" });
run(wails, ["build", "-clean", "-platform", "windows/amd64", "-skipbindings", "-trimpath",
  "-ldflags", `-X main.Version=${version}`], installer, { CGO_ENABLED: "0" });
await rm(path.join(installer, "frontend", "wailsjs"), { recursive: true, force: true });

await mkdir(output, { recursive: true });
const built = path.join(installer, "packaging", "bin", "cloud-acp-setup.exe");
const plain = path.join(output, "cloud-acp-setup.exe");
await copyFile(built, plain);
const report = [[plain, (await stat(plain)).size]];

if (useUpx) {
  const upx = which("upx");
  if (!upx) {
    console.warn("upx not found; skipped the compressed copy.");
  } else {
    const packed = path.join(output, "cloud-acp-setup.upx.exe");
    await rm(packed, { force: true });
    run(upx, ["--best", "--lzma", "-q", "-o", packed, plain], output);
    report.push([packed, (await stat(packed)).size]);
  }
}
for (const [file, size] of report) {
  const mib = (size / 1024 / 1024).toFixed(2);
  console.log(`${path.relative(root, file)}  ${size} bytes  ${mib} MiB  ${size <= limit ? "OK (<= 15 MiB)" : "TOO LARGE"}`);
  if (size > limit) process.exitCode = 1;
}
