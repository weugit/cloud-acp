import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
import { chmod, copyFile, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const tmp = path.join(root, "tmp");
const output = path.join(tmp, "release");
const registry = JSON.parse(await readFile(path.join(root, "registry/cloud-acp.json"), "utf8"));
const { name, version } = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
const binaries = registry.distribution.binary;
const nodeVersion = "v22.23.5";
const hostTarget = `${process.platform === "win32" ? "windows" : process.platform}-${process.arch === "x64" ? "x86_64" : "aarch64"}`;

async function sha256(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

function run(program, args, cwd) {
  const result = spawnSync(program, args, { cwd, shell: false, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${program} exited with ${result.status ?? result.signal}`);
}

async function download(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  if (!res.ok || !res.body) throw new Error(`Download failed (HTTP ${res.status}): ${url}`);
  return res;
}

async function pack(target) {
  if (!Object.hasOwn(binaries, target)) throw new Error(`Unsupported release target: ${target}`);
  if (!process.env.npm_execpath) throw new Error("Run this command using npm run release:portable.");
  const windows = target.startsWith("windows-");
  if (!windows && process.platform === "win32") {
    throw new Error("Build Unix archives on macOS or Linux to preserve executable permissions.");
  }
  const platform = windows ? "win" : target.split("-")[0];
  const arch = target.endsWith("-x86_64") ? "x64" : "arm64";
  const runtimeName = `node-${nodeVersion}-${platform}-${arch}`;
  const runtimeArchive = `${runtimeName}.${windows ? "zip" : "tar.gz"}`;
  const baseUrl = `https://nodejs.org/dist/${nodeVersion}`;
  const staging = await mkdtemp(path.join(tmp, "portable-build-"));
  try {
    const nodeArchive = path.join(staging, runtimeArchive);
    const unpacked = path.join(staging, "runtime");
    const bundle = path.join(staging, "bundle");
    await mkdir(unpacked);
    await mkdir(bundle);
    const checksums = await (await download(`${baseUrl}/SHASUMS256.txt`)).text();
    const expected = checksums.split(/\r?\n/).map((line) => line.trim().split(/\s+/))
      .find(([, file]) => file === runtimeArchive)?.[0];
    if (!expected || !/^[0-9a-f]{64}$/i.test(expected)) throw new Error(`No Node checksum for ${runtimeArchive}`);
    await pipeline(Readable.fromWeb((await download(`${baseUrl}/${runtimeArchive}`)).body), createWriteStream(nodeArchive));
    if (await sha256(nodeArchive) !== expected) throw new Error(`Node checksum mismatch: ${runtimeArchive}`);
    if (windows && process.platform !== "win32") run("unzip", ["-q", nodeArchive, "-d", unpacked], staging);
    else run("tar", ["-xf", nodeArchive, "-C", unpacked], staging);
    const node = windows ? "node.exe" : "node";
    const nodePath = path.join(bundle, node);
    await copyFile(path.join(unpacked, runtimeName, ...(windows ? [] : ["bin"]), node), nodePath);
    if (!windows) await chmod(nodePath, 0o755);
    await copyFile(path.join(unpacked, runtimeName, "LICENSE"), path.join(bundle, "NODE-LICENSE"));

    for (const file of ["package.json", "package-lock.json", "LICENSE", "README.md"]) {
      await copyFile(path.join(root, file), path.join(bundle, file));
    }
    await copyFile(path.join(root, "scripts/registry.cjs"), path.join(bundle, "registry.cjs"));
    await cp(path.join(root, "dist/src"), path.join(bundle, "dist/src"), {
      recursive: true,
      filter: (file) => !/\.(?:map|d\.ts)$/.test(file),
    });
    run(process.execPath, [process.env.npm_execpath, "ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], bundle);
    // The package's bin link just points back into dist and isn't used by portable clients.
    await rm(path.join(bundle, "node_modules/.bin"), { recursive: true, force: true });
    await rm(path.join(bundle, "node_modules/.package-lock.json"), { force: true });
    await rm(path.join(bundle, "package-lock.json"));

    const asset = `cloud-acp-${target}.${windows ? "zip" : "tar.gz"}`;
    const archive = path.join(staging, asset);
    const files = [node, "registry.cjs", "dist", "node_modules", "package.json", "LICENSE", "NODE-LICENSE", "README.md"];
    if (windows && process.platform !== "win32") run("zip", ["-qr", archive, ...files], bundle);
    else run("tar", [windows ? "-acf" : "-czf", archive, ...files], bundle);
    const hash = await sha256(archive);
    await copyFile(archive, path.join(output, asset));
    await writeFile(path.join(output, `${asset}.sha256`), `${hash}  ${asset}\n`, "utf8");
    console.log(`${hash}  ${asset}`);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function makeManifest(tag) {
  if (tag !== `v${version}`) throw new Error(`Expected v${version} for ${name}, received ${tag}.`);
  registry.version = version;
  for (const target of Object.values(binaries)) {
    const file = new URL(target.archive).pathname.split("/").at(-1);
    const hash = await sha256(path.join(output, file));
    if ((await readFile(path.join(output, `${file}.sha256`), "utf8")).trim() !== `${hash}  ${file}`) {
      throw new Error(`Release checksum mismatch: ${file}`);
    }
    target.archive = `${registry.repository}/releases/download/${tag}/${file}`;
    target.sha256 = hash;
  }
  await writeFile(path.join(output, "cloud-acp-registry.json"), `${JSON.stringify(registry, null, 2)}\n`, "utf8");
  console.log(`Generated cloud-acp-registry.json for ${tag} with ${Object.keys(binaries).length} verified archives.`);
}

await mkdir(output, { recursive: true });
const [action, value] = process.argv.slice(2);
if (action === "manifest") await makeManifest(value);
else if (action === undefined || action === "--target") await pack(value ?? hostTarget);
else throw new Error("Usage: package-portable.mjs [--target PLATFORM | manifest TAG]");
