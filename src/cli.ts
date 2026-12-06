#!/usr/bin/env node
import { Readable, Writable } from "node:stream";
import { ndJsonStream } from "@agentclientprotocol/sdk";
import { createCloudAcpApp } from "./acp/server.js";
import { hydrateEnvFromCredentials } from "./core/credentials.js";
import { SessionLedger } from "./core/ledger.js";
import { Logger } from "./core/logger.js";
import { runCommand } from "./core/subprocess.js";
import { LocalWebhookServer } from "./core/webhook-server.js";
import { runVisualSetupServer } from "./setup/web-ui.js";
import { ALL_VENDOR_IDS, createAllVendors, resolveVendor } from "./vendors/index.js";

const GITHUB_RELEASE_TGZ =
  "https://github.com/weugit/cloud-acp/releases/latest/download/cloud-acp.tgz";

function parseArgs(argv: string[]): {
  command: string;
  vendor?: string;
  webhookPort?: number;
  login: boolean;
  noBrowser: boolean;
  help: boolean;
} {
  let command = "serve";
  let vendor: string | undefined;
  let webhookPort: number | undefined;
  let login = false;
  let noBrowser = false;
  let help = false;

  const positional: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--login" || arg === "login" || arg === "setup") {
      login = true;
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

  return { command, vendor, webhookPort, login, noBrowser, help };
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
      "Zero-download T3 Code install (Settings -> Providers -> Local ACP command):",
      "  Executable: npx",
      `  Arguments:  -y`,
      `              ${GITHUB_RELEASE_TGZ}`,
      "              --vendor",
      "              smart-router",
      "",
    ].join("\n")
  );
}

async function runSelfUpgrade(): Promise<void> {
  process.stdout.write(`正在从 GitHub Releases 拉取最新版 cloud-acp...\n  ${GITHUB_RELEASE_TGZ}\n\n`);
  const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";
  const res = await runCommand(npmBin, ["install", "-g", GITHUB_RELEASE_TGZ], {
    shell: process.platform === "win32",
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

  const app = createCloudAcpApp({ vendor, ledger, webhookServer });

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
