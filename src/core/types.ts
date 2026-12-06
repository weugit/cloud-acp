export type VendorId =
  | "cursor-cloud"
  | "codex-cloud"
  | "kiro-cloud"
  | "antigravity-cloud"
  | "gemini-web"
  | "openhands-cloud"
  | "grok-bot"
  | "smart-router"
  | "mock";

export interface ModelChoice {
  id: string;
  name: string;
  description?: string;
}

export interface VendorCapabilities {
  loadSession: boolean;
  resumeSession: boolean;
  supportsStreamingThought: boolean;
  supportsWorktreeHydration: boolean;
  supportsFollowUp: boolean;
}

export interface SessionRecord {
  sessionId: string;
  vendor: VendorId;
  cwd: string;
  model: string;
  title?: string;
  remoteTaskId?: string;
  remoteUrl?: string;
  remoteBranch?: string;
  baseCommit?: string;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  status: "active" | "closed";
}

export interface LedgerEvent {
  ts: string;
  sessionId: string;
  type:
    | "session_created"
    | "session_resumed"
    | "turn_started"
    | "thought"
    | "message"
    | "hydration"
    | "turn_finished"
    | "error"
    | "cancelled";
  payload: Record<string, unknown>;
}

export interface TurnEmit {
  thought(text: string): Promise<void>;
  message(text: string): Promise<void>;
  title(title: string): Promise<void>;
}

export interface TurnContext {
  session: SessionRecord;
  promptText: string;
  rawBlocks: unknown[];
  signal: AbortSignal;
  emit: TurnEmit;
  updateSession(patch: Partial<SessionRecord>): Promise<SessionRecord>;
  resumeRemoteTask?: boolean;
  beforeRemoteSubmit?(): Promise<void>;
  webhookBaseUrl?: string;
  waitForWebhook?(
    taskId: string,
    timeoutMs: number,
    signal: AbortSignal
  ): Promise<WebhookCallbackPayload | null>;
}

export class RemoteSubmissionRejected extends Error {}

export function remoteSubmissionHttpError(status: number, message: string): Error {
  const rejected = [400, 401, 403, 404, 405, 422, 429].includes(status);
  return rejected ? new RemoteSubmissionRejected(message) : new Error(message);
}

export interface WebhookCallbackPayload {
  taskId: string;
  status: "completed" | "failed" | "needs_input";
  summary?: string;
  branch?: string;
  prUrl?: string;
  artifacts?: string[];
  raw: Record<string, unknown>;
}

export interface TurnResult {
  stopReason: "end_turn" | "cancelled" | "max_tokens" | "refusal";
  remoteTaskId?: string;
  remoteUrl?: string;
  remoteBranch?: string;
  artifactsSaved?: string[];
  summary?: string;
}

export interface VendorAdapter {
  readonly id: VendorId;
  readonly displayName: string;
  readonly version: string;
  readonly capabilities: VendorCapabilities;

  listModels(): Promise<ModelChoice[]>;
  defaultModel(): string;
  healthCheck(): Promise<{ ok: boolean; details: string }>;
  runTurn(ctx: TurnContext): Promise<TurnResult>;
  closeSession?(session: SessionRecord): Promise<void>;
}
