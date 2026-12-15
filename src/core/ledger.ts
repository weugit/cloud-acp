import fs from "node:fs/promises";
import path from "node:path";
import { resolveCloudAcpHome } from "./logger.js";
import type { LedgerEvent, SessionRecord, VendorId } from "./types.js";

export const DEFAULT_STALE_PENDING_MS = 10 * 60 * 1000;

export function resolveStalePendingMs(): number {
  const raw = process.env.SMART_ROUTER_STALE_PENDING_MS;
  if (raw !== undefined && raw.trim() !== "") {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return DEFAULT_STALE_PENDING_MS;
}

/**
 * Self-heals dangling smart-router pending submissions that have no confirmed
 * remoteTaskId and are older than maxAgeMs. Entries with a remoteTaskId are
 * never pruned so accepted remote tasks can still be resumed without duplication.
 */
export function pruneStaleRoutedPending(
  record: SessionRecord,
  nowMs = Date.now(),
  maxAgeMs = resolveStalePendingMs()
): boolean {
  const rawPending = record.metadata?.routedPending;
  if (!rawPending || typeof rawPending !== "object" || Array.isArray(rawPending)) {
    return false;
  }
  const pending = rawPending as Record<string, unknown>;
  const fallbackTs = Date.parse(record.updatedAt);
  let changed = false;

  for (const [key, value] of Object.entries(pending)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const entry = value as Record<string, unknown>;
    if (typeof entry.remoteTaskId === "string" && entry.remoteTaskId.trim() !== "") {
      continue;
    }
    const entryTs = typeof entry.updatedAt === "string" ? Date.parse(entry.updatedAt) : fallbackTs;
    if (Number.isFinite(entryTs) && nowMs - entryTs > maxAgeMs) {
      delete pending[key];
      changed = true;
    }
  }
  return changed;
}

/**
 * OpenHands-inspired persistent session store + append-only event ledger.
 * Zero native bindings (works out of the box on Windows x64, macOS, and Linux).
 * Guarantees session continuity across T3 restarts and one-shot DSH subagent runs.
 */
export class SessionLedger {
  private readonly baseDir: string;
  private readonly sessionsDir: string;
  private readonly eventsDir: string;
  private readonly quotaFile: string;

  constructor(baseDir?: string) {
    this.baseDir = baseDir ?? resolveCloudAcpHome();
    this.sessionsDir = path.join(this.baseDir, "sessions");
    this.eventsDir = path.join(this.baseDir, "events");
    this.quotaFile = path.join(this.baseDir, "vendor-cooldowns.json");
  }

  private async ensureDirs(): Promise<void> {
    await fs.mkdir(this.sessionsDir, { recursive: true });
    await fs.mkdir(this.eventsDir, { recursive: true });
  }

  private sessionPath(sessionId: string): string {
    const safeId = sessionId.replace(/[^a-zA-Z0-9._-]/g, "_");
    return path.join(this.sessionsDir, `${safeId}.json`);
  }

  private eventPath(sessionId: string): string {
    const safeId = sessionId.replace(/[^a-zA-Z0-9._-]/g, "_");
    return path.join(this.eventsDir, `${safeId}.jsonl`);
  }

  async saveSession(record: SessionRecord): Promise<void> {
    await this.ensureDirs();
    const target = this.sessionPath(record.sessionId);
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(record, null, 2), "utf8");
    await fs.rename(tmp, target);
  }

  async getSession(sessionId: string): Promise<SessionRecord | null> {
    try {
      const raw = await fs.readFile(this.sessionPath(sessionId), "utf8");
      const record = JSON.parse(raw) as SessionRecord;
      if (pruneStaleRoutedPending(record)) {
        await this.saveSession(record).catch(() => {});
      }
      return record;
    } catch {
      return null;
    }
  }

  async deleteSession(sessionId: string): Promise<boolean> {
    try {
      await fs.unlink(this.sessionPath(sessionId));
      return true;
    } catch {
      return false;
    }
  }

  async listSessions(filter?: {
    vendor?: VendorId;
    cwd?: string;
    includeClosed?: boolean;
  }): Promise<SessionRecord[]> {
    await this.ensureDirs();
    const files = await fs.readdir(this.sessionsDir);
    const records: SessionRecord[] = [];
    for (const file of files) {
      if (!file.endsWith(".json")) continue;
      try {
        const raw = await fs.readFile(path.join(this.sessionsDir, file), "utf8");
        const rec = JSON.parse(raw) as SessionRecord;
        if (!filter?.includeClosed && rec.status === "closed") continue;
        if (filter?.vendor && rec.vendor !== filter.vendor) continue;
        if (filter?.cwd && path.resolve(rec.cwd) !== path.resolve(filter.cwd)) continue;
        records.push(rec);
      } catch {
        // skip corrupted entries
      }
    }
    records.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return records;
  }

  async appendEvent(event: LedgerEvent): Promise<void> {
    await this.ensureDirs();
    await fs.appendFile(this.eventPath(event.sessionId), `${JSON.stringify(event)}\n`, "utf8");
  }

  async readEvents(sessionId: string): Promise<LedgerEvent[]> {
    try {
      const raw = await fs.readFile(this.eventPath(sessionId), "utf8");
      return raw
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => JSON.parse(line) as LedgerEvent);
    } catch {
      return [];
    }
  }

  async setVendorCooldown(vendor: VendorId, untilEpochMs: number, reason: string): Promise<void> {
    await this.ensureDirs();
    const current = await this.getVendorCooldowns();
    current[vendor] = { until: untilEpochMs, reason, updatedAt: new Date().toISOString() };
    const tmp = `${this.quotaFile}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(current, null, 2), "utf8");
    await fs.rename(tmp, this.quotaFile);
  }

  async getVendorCooldowns(): Promise<
    Record<string, { until: number; reason: string; updatedAt: string }>
  > {
    try {
      const raw = await fs.readFile(this.quotaFile, "utf8");
      return JSON.parse(raw) as Record<string, { until: number; reason: string; updatedAt: string }>;
    } catch {
      return {};
    }
  }
}
