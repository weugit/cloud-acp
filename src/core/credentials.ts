import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { resolveCloudAcpHome } from "./logger.js";

export type CredentialMap = Record<string, string>;

export const MANAGED_CREDENTIAL_KEYS = [
  "CURSOR_API_KEY",
  "CURSOR_CLOUD_DEFAULT_MODEL",
  "CODEX_CLOUD_ENV_ID",
  "ANTIGRAVITY_PROJECT",
  "GEMINI_WEB_SMTP_USER",
  "GEMINI_WEB_SMTP_PASS",
  "GEMINI_WEB_TO_EMAIL",
  "OPENHANDS_API_KEY",
  "OPENHANDS_LLM_MODEL",
  "GROK_BOT_WEBHOOK_URL",
  "GROK_BOT_WEBHOOK_SECRET",
  "CLOUD_ACP_ALLOWED_MODELS",
  "SMART_ROUTER_FALLBACK_ORDER",
] as const;

const credentialKeys = new Set<string>(MANAGED_CREDENTIAL_KEYS);

export function isManagedCredentialKey(key: string): boolean {
  return credentialKeys.has(key);
}

export function getCredentialsPath(baseDir?: string): string {
  return path.join(baseDir ?? resolveCloudAcpHome(), "credentials.json");
}

export function loadCredentialsSync(baseDir?: string): CredentialMap {
  try {
    const raw = fs.readFileSync(getCredentialsPath(baseDir), "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const out: CredentialMap = {};
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (isManagedCredentialKey(k) && typeof v === "string" && v.trim().length > 0) {
          out[k] = v.trim();
        }
      }
      return out;
    }
  } catch {
    // Missing or unreadable credentials file is normal on first run
  }
  return {};
}

export async function saveCredentials(
  patch: Record<string, string | null | undefined>,
  baseDir?: string
): Promise<CredentialMap> {
  const entries = Object.entries(patch);
  if (entries.some(([key]) => !isManagedCredentialKey(key))) {
    throw new Error("Unsupported credential field.");
  }
  const dir = baseDir ?? resolveCloudAcpHome();
  await fsp.mkdir(dir, { recursive: true });
  const filePath = getCredentialsPath(dir);
  const current = loadCredentialsSync(dir);

  for (const [k, v] of entries) {
    if (v === undefined) continue;
    const trimmed = v?.trim();
    if (trimmed) current[k] = trimmed;
    else delete current[k];
  }

  const tmp = `${filePath}.${process.pid}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(current, null, 2), { encoding: "utf8", mode: 0o600 });
  await fsp.rename(tmp, filePath);
  try {
    await fsp.chmod(filePath, 0o600);
  } catch {
    // chmod may be a no-op on Windows
  }
  for (const [k, v] of entries) {
    if (v === undefined) continue;
    if (current[k] === undefined) delete process.env[k];
    else process.env[k] = current[k];
  }
  return current;
}

/**
 * Loads saved credentials from ~/.cloud-acp/credentials.json into process.env
 * WITHOUT overriding variables explicitly passed by T3 Code / DSH / shell.
 */
export function hydrateEnvFromCredentials(baseDir?: string): void {
  const saved = loadCredentialsSync(baseDir);
  for (const [k, v] of Object.entries(saved)) {
    if (!process.env[k]) {
      process.env[k] = v;
    }
  }
}

export function maskSecret(value: string | undefined): string {
  if (!value) return "";
  if (value.length <= 8) return "••••••••";
  return `${value.slice(0, 4)}••••${value.slice(-4)}`;
}
