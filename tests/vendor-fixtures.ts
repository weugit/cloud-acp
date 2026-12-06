import type { SessionRecord, TurnContext, VendorId } from "../src/core/types.js";

export function turnContext(
  vendor: VendorId,
  session: Partial<SessionRecord> = {},
  promptText = "请检查 A & B | C ^ \"D\"\n下一行"
): TurnContext {
  const record: SessionRecord = {
    sessionId: "local-session",
    vendor,
    model: "auto",
    cwd: process.cwd(),
    metadata: {},
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    status: "active",
    ...session,
  };
  return {
    session: record,
    promptText,
    rawBlocks: [],
    signal: new AbortController().signal,
    emit: { title: async () => {}, thought: async () => {}, message: async () => {} },
    updateSession: async (patch) => {
      Object.assign(record, { ...patch, metadata: { ...record.metadata, ...patch.metadata } });
      return record;
    },
  };
}
