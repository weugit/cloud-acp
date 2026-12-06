#!/usr/bin/env node
import { Readable, Writable } from "node:stream";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ndJsonStream } from "@agentclientprotocol/sdk";
import { createCloudAcpApp } from "./acp/server.js";
import { hydrateEnvFromCredentials } from "./core/credentials.js";
import { SessionLedger } from "./core/ledger.js";
import { Logger } from "./core/logger.js";
import { buildSelfUpgradeCommand, GITHUB_RELEASE_TGZ } from "./core/self-upgrade.js";
import { runCommand } from "./core/subprocess.js";
import { LocalWebhookServer } from "./core/webhook-server.js";
import { runVisualSetupServer } from "./setup/web-ui.js";
import { ALL_VENDOR_IDS, createAllVendors, resolveVendor } from "./vendors/index.js";

const isBuilt = existsSync(new URL("../../package.json", import.meta.url));
const packageRoot = new URL(isBuilt ? "../../" : "../", import.meta.url);
const version: string = JSON.parse(readFileSync(new URL("package.json", packageRoot), "utf8")).version;
const releasePage = "https://github.com/weugit/cloud-acp/releases/latest";
const portable = path.dirname(process.execPath) === path.resolve(fileURLToPath(packageRoot)) &&
  existsSync(new URL("registry.cjs", packageRoot));

function parseArgs(argv: string[]): {
  command: string;
  vendor?: string;
  webhookPort?: number;
  login: boolean;
  returnToClient: boolean;
  noBrowser: boolean;
  help: boolean;
} {
  let command = "serve";
  let vendor: string | undefined;
  let webhookPort: number | undefined;
  let login = false;
  let returnToClient = false;
  let noBrowser = false;
  let help = false;

  const positional: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--login" || arg === "login" || arg === "setup") {
      login = true;
      if (arg === "--login") returnToClient = true;
    } else if (arg === "--no-browser") {
      noBrowser = true;
    } else if (arg === "--vendor" || arg === "-v") {
      vendor = argv[++i];
    } else if (arg.startsWith("--vendor=")) {
      vendor = arg.slice("--vendor=".length);
    } else if (arg === "--webhook-port") {
      webhookPort = Number(argv[++i]);
    } else if (arg.startsWith("--webhook-port=")) {
      webhookPort = Number(arg.slice("--webhook-port=".length));
    } else if (!arg.startsWith("-")) {
      positional.push(arg);
    }
  }

  if (positional[0] && ["doctor", "vendors", "sessions", "upgrade", "serve"].includes(positional[0])) {
    command = positional[0];
  }

  return { command, vendor, webhookPort, login, returnToClient, noBrowser, help };
}

function printHelp(): void {
  process.stderr.write(
    [
      "cloud-acp — Unified Multi-Cloud Agent Client Protocol (ACP) Adapter",
      "",
      "Usage:",
      "  cloud-acp --vendor <id> [--webhook-port <port>]   Start ACP stdio server",
      "  cloud-acp setup [--vendor <id>]                   Open Visual Browser Login Dashboard",
      "  cloud-acp --vendor <id> --login                   Sign in flow (used by T3 Code Sign in button)",
      "  cloud-acp upgrade                                 Upgrade to latest GitHub Release",
      "  cloud-acp doctor                                  Check health of all cloud vendors",
      "  cloud-acp vendors                                 List supported cloud vendors",
      "  cloud-acp sessions                                List persisted cloud sessions",
      "",
      `Vendors: ${ALL_VENDOR_IDS.join(", ")}`,
      "",
      `Portable releases: ${releasePage}`,
      "T3 local ACP command: use the absolute path to the bundled Node executable.",
      "Arguments: the absolute path to dist/src/cli.js, then --vendor and smart-router.",
      "",
    ].join("\n")
  );
}

async function runSelfUpgrade(): Promise<void> {
  if (portable) {
    process.stdout.write(`便携版升级请下载新版并解压到新目录，再更新 ACP 提供方路径。\n${releasePage}\n`);
    return;
  }
  const { program, args, shell } = await buildSelfUpgradeCommand();
  process.stdout.write(`正在从 GitHub Releases 拉取最新版 cloud-acp...\n  ${GITHUB_RELEASE_TGZ}\n\n`);
  const res = await runCommand(program, args, {
    shell,
    timeoutMs: 180000,
    onStdoutLine: (l) => process.stdout.write(`${l}\n`),
    onStderrLine: (l) => process.stderr.write(`${l}\n`),
  });
  if (res.code !== 0) {
    throw new Error(`升级失败（退出码 ${res.code}）。你也可以手动执行：npm i -g ${GITHUB_RELEASE_TGZ}`);
  }
  process.stdout.write("\ncloud-acp 已升级到最新版本！请重启 T3 Code 或刷新提供方列表。\n");
}

async function main(): Promise<void> {
  // Always hydrate saved browser-login credentials before anything else
  hydrateEnvFromCredentials();

  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    process.exit(0);
  }

  // Handle T3 Code's Sign-in button (`cloud-acp --vendor <id> --login`) and `cloud-acp setup`
  if (args.login) {
    await runVisualSetupServer({
      focusVendor: args.vendor || process.env.CLOUD_ACP_VENDOR || "smart-router",
      openBrowser: !args.noBrowser,
      returnToClient: args.returnToClient,
    });
    return;
  }

  if (args.command === "upgrade") {
    await runSelfUpgrade();
    return;
  }

  const ledger = new SessionLedger();

  if (args.command === "vendors") {
    const vendors = createAllVendors(ledger);
    for (const [id, adapter] of vendors.entries()) {
      process.stdout.write(`${id.padEnd(20)} ${adapter.displayName}\n`);
    }
    return;
  }

  if (args.command === "doctor") {
    const vendors = createAllVendors(ledger);
    process.stdout.write("cloud-acp doctor — Cloud Vendor Readiness Check\n\n");
    for (const [id, adapter] of vendors.entries()) {
      const res = await adapter.healthCheck();
      const badge = res.ok ? "[OK]  " : "[MISS]";
      process.stdout.write(`${badge} ${id.padEnd(20)} ${res.details}\n`);
    }
    return;
  }

  if (args.command === "sessions") {
    const sessions = await ledger.listSessions({ includeClosed: true });
    if (sessions.length === 0) {
      process.stdout.write("No persisted sessions found.\n");
      return;
    }
    for (const s of sessions) {
      process.stdout.write(
        `${s.sessionId}  [${s.status}]  vendor=${s.vendor}  model=${s.model}  remote=${s.remoteTaskId ?? "-"}  branch=${s.remoteBranch ?? "-"}\n`
      );
    }
    return;
  }

  // Default: serve ACP over stdio
  const vendorId = args.vendor || process.env.CLOUD_ACP_VENDOR || "smart-router";
  const logger = new Logger(`cli:${vendorId}`);
  const vendor = resolveVendor(vendorId, ledger);

  const port = args.webhookPort ?? Number(process.env.CLOUD_ACP_WEBHOOK_PORT || 0);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error("Set --webhook-port or CLOUD_ACP_WEBHOOK_PORT to an integer between 0 and 65535.");
  }
  let webhookServer: LocalWebhookServer | undefined;
  if (port > 0) {
    webhookServer = new LocalWebhookServer(port, process.env.CLOUD_ACP_WEBHOOK_SECRET, {
      listenHost: process.env.CLOUD_ACP_WEBHOOK_HOST,
      publicBaseUrl: process.env.CLOUD_ACP_WEBHOOK_PUBLIC_URL,
    });
    await webhookServer.start();
  }

  const app = createCloudAcpApp({ vendor, ledger, webhookServer, version });

  const output = Writable.toWeb(process.stdout) as WritableStream<Uint8Array>;
  const input = Readable.toWeb(process.stdin) as ReadableStream<Uint8Array>;
  const stream = ndJsonStream(output, input);
  const connection = app.connect(stream);

  logger.info(`Started ACP stdio server for vendor="${vendor.id}" (${vendor.displayName})`);

  const shutdown = async () => {
    logger.info("Shutting down cloud-acp...");
    connection.close();
    if (webhookServer) await webhookServer.stop();
  };

  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());

  await connection.closed;
  if (webhookServer) await webhookServer.stop();
}

main().catch((err) => {
  process.stderr.write(`[cloud-acp fatal] ${err instanceof Error ? err.stack || err.message : String(err)}\n`);
  process.exit(1);
});
