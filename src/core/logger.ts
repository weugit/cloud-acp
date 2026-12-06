import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type LogLevel = "debug" | "info" | "warn" | "error";

const LEVELS: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export function resolveCloudAcpHome(): string {
  const raw = process.env.CLOUD_ACP_HOME || "~/.cloud-acp";
  if (raw.startsWith("~/") || raw === "~") {
    return path.join(os.homedir(), raw.slice(1));
  }
  return path.resolve(raw);
}

/**
 * Strictly stderr + file logger.
 * CRITICAL FOR ACP: NEVER write a single byte of diagnostic output to stdout,
 * because stdout carries newline-delimited JSON-RPC frames.
 */
export class Logger {
  private readonly minLevel: number;
  private readonly logFile: string | null;

  constructor(private readonly scope: string) {
    const envLevel = (process.env.CLOUD_ACP_LOG_LEVEL || "info").toLowerCase() as LogLevel;
    this.minLevel = LEVELS[envLevel] ?? LEVELS.info;

    try {
      const logDir = path.join(resolveCloudAcpHome(), "logs");
      fs.mkdirSync(logDir, { recursive: true });
      this.logFile = path.join(logDir, "cloud-acp.log");
    } catch {
      this.logFile = null;
    }
  }

  private write(level: LogLevel, msg: string, data?: unknown): void {
    if (LEVELS[level] < this.minLevel) return;
    const ts = new Date().toISOString();
    const extra = data !== undefined ? ` ${safeJson(data)}` : "";
    const line = `[${ts}] [${level.toUpperCase()}] [${this.scope}] ${msg}${extra}\n`;

    // Strictly stderr — never process.stdout!
    process.stderr.write(line);

    if (this.logFile) {
      try {
        fs.appendFileSync(this.logFile, line, "utf8");
      } catch {
        // Ignore file log errors so ACP transport is never disrupted
      }
    }
  }

  debug(msg: string, data?: unknown): void {
    this.write("debug", msg, data);
  }
  info(msg: string, data?: unknown): void {
    this.write("info", msg, data);
  }
  warn(msg: string, data?: unknown): void {
    this.write("warn", msg, data);
  }
  error(msg: string, data?: unknown): void {
    this.write("error", msg, data);
  }
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
