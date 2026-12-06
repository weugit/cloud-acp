import { SessionLedger } from "../core/ledger.js";
import type { VendorAdapter, VendorId } from "../core/types.js";
import { AntigravityCloudAdapter } from "./antigravity-cloud.js";
import { CodexCloudAdapter } from "./codex-cloud.js";
import { CursorCloudAdapter } from "./cursor-cloud.js";
import { GeminiWebAdapter } from "./gemini-web.js";
import { GrokBotAdapter } from "./grok-bot.js";
import { KiroCloudAdapter } from "./kiro-cloud.js";
import { MockCloudAdapter } from "./mock.js";
import { OpenHandsCloudAdapter } from "./openhands-cloud.js";
import { SmartRouterAdapter } from "./smart-router.js";

export const ALL_VENDOR_IDS: VendorId[] = [
  "cursor-cloud",
  "codex-cloud",
  "kiro-cloud",
  "antigravity-cloud",
  "gemini-web",
  "openhands-cloud",
  "grok-bot",
  "smart-router",
  "mock",
];

export function createAllVendors(ledger: SessionLedger): Map<VendorId, VendorAdapter> {
  const base = new Map<VendorId, VendorAdapter>([
    ["cursor-cloud", new CursorCloudAdapter()],
    ["codex-cloud", new CodexCloudAdapter()],
    ["kiro-cloud", new KiroCloudAdapter()],
    ["antigravity-cloud", new AntigravityCloudAdapter()],
    ["gemini-web", new GeminiWebAdapter()],
    ["openhands-cloud", new OpenHandsCloudAdapter()],
    ["grok-bot", new GrokBotAdapter()],
    ["mock", new MockCloudAdapter()],
  ]);

  const routerCandidates = new Map<VendorId, VendorAdapter>();
  for (const [id, adapter] of base.entries()) {
    if (id !== "mock") routerCandidates.set(id, adapter);
  }
  base.set("smart-router", new SmartRouterAdapter(routerCandidates, ledger));
  return base;
}

export function resolveVendor(id: string, ledger: SessionLedger): VendorAdapter {
  const vendors = createAllVendors(ledger);
  const found = vendors.get(id as VendorId);
  if (!found) {
    throw new Error(
      `Unknown vendor "${id}". Supported vendors: ${ALL_VENDOR_IDS.join(", ")}`
    );
  }
  return found;
}
