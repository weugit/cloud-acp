import crypto from "node:crypto";
import {
  agent,
  PROTOCOL_VERSION,
  RequestError,
  type AgentApp,
  type ContentBlock,
  type SessionConfigOption,
} from "@agentclientprotocol/sdk";
import { saveCredentials } from "../core/credentials.js";
import { SessionLedger } from "../core/ledger.js";
import { Logger } from "../core/logger.js";
import type { ModelChoice, SessionRecord, VendorAdapter } from "../core/types.js";
import { LocalWebhookServer } from "../core/webhook-server.js";
import { inspectGitRepo } from "../core/worktree.js";
import { isCliLoginVendor } from "../setup/cli-login.js";

export interface AcpServerOptions {
  vendor: VendorAdapter;
  version?: string;
  ledger?: SessionLedger;
  webhookServer?: LocalWebhookServer;
  allowedModels?: string[];
}

export function extractPromptText(blocks: ContentBlock[]): string {
  const parts: string[] = [];
  for (const block of blocks) {
    if (block.type === "text") {
      parts.push(block.text);
    } else if (block.type === "resource_link") {
      parts.push(`[Resource Link: ${block.name ?? block.uri} (${block.uri})]`);
    } else if (block.type === "resource") {
      const r = block.resource;
      if ("text" in r && typeof r.text === "string") {
        parts.push(`[Embedded Resource: ${r.uri}]\n${r.text}`);
      } else {
        parts.push(`[Embedded Binary Resource: ${r.uri}]`);
      }
    } else if (block.type === "image") {
      parts.push(`[Image attachment (${block.mimeType})]`);
    } else if (block.type === "audio") {
      parts.push(`[Audio attachment (${block.mimeType})]`);
    }
  }
  return parts.join("\n\n").trim();
}

function parseAllowedModels(override?: string[]): Set<string> | null {
  const list =
    override ??
    (process.env.CLOUD_ACP_ALLOWED_MODELS || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  return list.length > 0 ? new Set(list) : null;
}

function buildConfigOptions(models: ModelChoice[], currentModel: string): SessionConfigOption[] {
  const effectiveModels = models.some((m) => m.id === currentModel)
    ? models
    : [{ id: currentModel, name: currentModel }, ...models];

  return [
    {
      id: "model",
      name: "Model",
      description: "Target model used by the cloud vendor",
      category: "model",
      type: "select",
      currentValue: currentModel,
      options: effectiveModels.map((m) => ({
        value: m.id,
        name: m.name,
        description: m.description ?? null,
      })),
    },
  ];
}

/**
 * Creates a fully compliant ACP v1 AgentApp powered by the official @agentclientprotocol/sdk.
 * - Pure stdout protocol transport (zero stray logs).
 * - Exposes terminal/browser sign-in for OAuth-enabled backends and Smart Router.
 * - Prevents T3 Windows async delegate_task hang (Issue #39823) by strictly awaiting every
 *   session/update notification before resolving session/prompt.
 * - Enforces optional CLOUD_ACP_ALLOWED_MODELS guardrail (mitigating T3 Issue #29470).
 * - Persists session mappings + append-only event ledger to disk (~/.cloud-acp/).
 */
export function createCloudAcpApp(options: AcpServerOptions): AgentApp {
  const { vendor } = options;
  const ledger = options.ledger ?? new SessionLedger();
  const logger = new Logger(`acp:${vendor.id}`);
  const allowedModels = parseAllowedModels(options.allowedModels);
  const activeTurns = new Map<string, AbortController>();
  const supportsLogin = isCliLoginVendor(vendor.id) || vendor.id === "smart-router";
  const authMethodId = `cloud-acp-login-${vendor.id}`;

  async function checkReady() {
    const health = await vendor.healthCheck();
    if (!health.ok) {
      const action = supportsLogin ? "Open Sign in to check authorization and prerequisites." :
        "Configure this backend using the provider environment.";
      throw RequestError.authRequired(`${vendor.displayName}: ${action}`);
    }
  }

  let cachedModels: ModelChoice[] | null = null;
  const getModels = async (): Promise<ModelChoice[]> => {
    if (!cachedModels) {
      const raw = await vendor.listModels();
      cachedModels = allowedModels
        ? raw.filter((m) => allowedModels.has(m.id))
        : raw;
      if (cachedModels.length === 0) {
        cachedModels = raw;
      }
    }
    return cachedModels;
  };

  const validateModel = (modelId: string): void => {
    if (allowedModels && !allowedModels.has(modelId)) {
      throw RequestError.invalidParams(
        `Model "${modelId}" is blocked by CLOUD_ACP_ALLOWED_MODELS guardrail.`
      );
    }
  };

  const app = agent();

  app.onRequest("initialize", async ({ params }) => {
    logger.info("ACP initialize", {
      client: params.clientInfo?.name,
      clientVersion: params.clientInfo?.version,
      protocolVersion: params.protocolVersion,
    });
    return {
      protocolVersion: Math.min(params.protocolVersion, PROTOCOL_VERSION),
      agentInfo: {
        name: `cloud-acp-${vendor.id}`,
        title: vendor.displayName,
        version: options.version ?? vendor.version,
      },
      authMethods: supportsLogin ? [
        {
          type: "terminal",
          id: authMethodId,
          name: `Sign in to ${vendor.displayName} (Browser)`,
          description:
            "Opens Cloud ACP Login Center and returns when the selected backend is ready.",
          args: ["--login"],
        },
      ] : [],
      agentCapabilities: {
        loadSession: vendor.capabilities.loadSession,
        auth: {
          logout: {},
        },
        promptCapabilities: {
          embeddedContext: true,
          image: false,
          audio: false,
        },
        sessionCapabilities: {
          list: {},
          delete: {},
          resume: vendor.capabilities.resumeSession ? {} : undefined,
        },
      },
    };
  });

  app.onRequest("authenticate", async ({ params }) => {
    if (!supportsLogin || params.methodId !== authMethodId) {
      throw RequestError.invalidParams("Unknown Cloud ACP sign-in method.");
    }
    await checkReady();
    return {};
  });

  app.onRequest("logout", async () => {
    if (vendor.id === "cursor-cloud") {
      await saveCredentials({ CURSOR_API_KEY: null });
    } else if (vendor.id === "gemini-web") {
      await saveCredentials({ GEMINI_WEB_SMTP_PASS: null });
    } else if (vendor.id === "openhands-cloud") {
      await saveCredentials({ OPENHANDS_API_KEY: null });
    } else if (vendor.id === "grok-bot") {
      await saveCredentials({ GROK_BOT_WEBHOOK_URL: null, GROK_BOT_WEBHOOK_SECRET: null });
    }
    return {};
  });

  app.onRequest("session/new", async ({ params }) => {
    if (supportsLogin) await checkReady();
    const models = await getModels();
    const chosenModel = models[0]?.id ?? vendor.defaultModel();
    validateModel(chosenModel);

    const gitInfo = await inspectGitRepo(params.cwd);
    const now = new Date().toISOString();
    const sessionId = `${vendor.id}-${crypto.randomUUID().slice(0, 12)}`;

    const record: SessionRecord = {
      sessionId,
      vendor: vendor.id,
      cwd: params.cwd,
      model: chosenModel,
      baseCommit: gitInfo.headCommit,
      metadata: {
        repo: gitInfo.ownerRepo,
        branch: gitInfo.branch,
        host: gitInfo.host,
      },
      createdAt: now,
      updatedAt: now,
      status: "active",
    };

    await ledger.saveSession(record);
    await ledger.appendEvent({
      ts: now,
      sessionId,
      type: "session_created",
      payload: { cwd: params.cwd, model: chosenModel, repo: gitInfo.ownerRepo },
    });

    logger.info("Created session", { sessionId, cwd: params.cwd, model: chosenModel });
    return {
      sessionId,
      configOptions: buildConfigOptions(models, chosenModel),
    };
  });

  app.onRequest("session/list", async ({ params }) => {
    const sessions = await ledger.listSessions({
      vendor: vendor.id,
      cwd: params.cwd ?? undefined,
    });
    return {
      sessions: sessions.map((s) => ({
        sessionId: s.sessionId,
        cwd: s.cwd,
        title: s.title ?? `${vendor.displayName} (${s.remoteTaskId ?? s.sessionId})`,
        updatedAt: s.updatedAt,
      })),
    };
  });

  app.onRequest("session/load", async ({ params, client }) => {
    const record = await ledger.getSession(params.sessionId);
    if (!record || record.vendor !== vendor.id) {
      throw RequestError.resourceNotFound(params.sessionId);
    }

    const events = await ledger.readEvents(record.sessionId);
    for (const ev of events) {
      if (ev.type === "turn_started" && typeof ev.payload.prompt === "string") {
        await client.notify("session/update", {
          sessionId: record.sessionId,
          update: {
            sessionUpdate: "user_message_chunk",
            content: { type: "text", text: ev.payload.prompt },
          },
        });
      } else if (ev.type === "message" && typeof ev.payload.text === "string") {
        await client.notify("session/update", {
          sessionId: record.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: ev.payload.text },
          },
        });
      }
    }

    const models = await getModels();
    return {
      configOptions: buildConfigOptions(models, record.model),
    };
  });

  app.onRequest("session/resume", async ({ params }) => {
    const record = await ledger.getSession(params.sessionId);
    if (!record || record.vendor !== vendor.id) {
      throw RequestError.resourceNotFound(params.sessionId);
    }
    record.status = "active";
    record.updatedAt = new Date().toISOString();
    await ledger.saveSession(record);
    await ledger.appendEvent({
      ts: record.updatedAt,
      sessionId: record.sessionId,
      type: "session_resumed",
      payload: { remoteTaskId: record.remoteTaskId },
    });

    const models = await getModels();
    return {
      configOptions: buildConfigOptions(models, record.model),
    };
  });

  app.onRequest("session/close", async ({ params }) => {
    const record = await ledger.getSession(params.sessionId);
    if (!record) return {};
    activeTurns.get(record.sessionId)?.abort();
    activeTurns.delete(record.sessionId);

    if (vendor.closeSession) {
      await vendor.closeSession(record).catch((err) => {
        logger.warn("Vendor closeSession failed", { error: String(err) });
      });
    }
    record.status = "closed";
    record.updatedAt = new Date().toISOString();
    await ledger.saveSession(record);
    return {};
  });

  app.onRequest("session/delete", async ({ params }) => {
    activeTurns.get(params.sessionId)?.abort();
    activeTurns.delete(params.sessionId);
    await ledger.deleteSession(params.sessionId);
    return {};
  });

  app.onRequest("session/set_config_option", async ({ params }) => {
    const record = await ledger.getSession(params.sessionId);
    if (!record || record.vendor !== vendor.id) {
      throw RequestError.resourceNotFound(params.sessionId);
    }

    if (params.configId === "model" && typeof params.value === "string") {
      validateModel(params.value);
      record.model = params.value;
      record.updatedAt = new Date().toISOString();
      await ledger.saveSession(record);
      logger.info("Updated session model", { sessionId: record.sessionId, model: record.model });
    }

    const models = await getModels();
    return {
      configOptions: buildConfigOptions(models, record.model),
    };
  });

  app.onNotification("session/cancel", ({ params }) => {
    const ctrl = activeTurns.get(params.sessionId);
    if (ctrl) {
      logger.info("Cancelling active turn", { sessionId: params.sessionId });
      ctrl.abort();
    }
  });

  app.onRequest("session/prompt", async ({ params, client, signal }) => {
    const record = await ledger.getSession(params.sessionId);
    if (!record || record.vendor !== vendor.id) {
      throw RequestError.resourceNotFound(params.sessionId);
    }
    if (activeTurns.has(record.sessionId)) {
      throw RequestError.invalidParams("A turn is already running in this session.");
    }

    const promptText = extractPromptText(params.prompt);
    const turnController = new AbortController();
    const onParentAbort = () => turnController.abort();
    if (signal.aborted) onParentAbort();
    signal.addEventListener("abort", onParentAbort, { once: true });
    activeTurns.set(record.sessionId, turnController);

    const turnMessageId = `msg-${crypto.randomUUID().slice(0, 12)}`;
    const thoughtMessageId = `thought-${crypto.randomUUID().slice(0, 12)}`;
    let emittedAnyMessage = false;

    let currentSession = record;

    const emit = {
      thought: async (text: string) => {
        if (!text) return;
        await ledger.appendEvent({
          ts: new Date().toISOString(),
          sessionId: currentSession.sessionId,
          type: "thought",
          payload: { text },
        });
        await client.notify("session/update", {
          sessionId: currentSession.sessionId,
          update: {
            sessionUpdate: "agent_thought_chunk",
            messageId: thoughtMessageId,
            content: { type: "text", text },
          },
        });
      },
      message: async (text: string) => {
        if (!text) return;
        emittedAnyMessage = true;
        await ledger.appendEvent({
          ts: new Date().toISOString(),
          sessionId: currentSession.sessionId,
          type: "message",
          payload: { text },
        });
        await client.notify("session/update", {
          sessionId: currentSession.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: turnMessageId,
            content: { type: "text", text },
          },
        });
      },
      title: async (title: string) => {
        currentSession.title = title.slice(0, 120);
        currentSession.updatedAt = new Date().toISOString();
        await ledger.saveSession(currentSession);
        await client.notify("session/update", {
          sessionId: currentSession.sessionId,
          update: {
            sessionUpdate: "session_info_update",
            title: currentSession.title,
            updatedAt: currentSession.updatedAt,
          },
        });
      },
    };

    try {
      await ledger.appendEvent({
        ts: new Date().toISOString(),
        sessionId: record.sessionId,
        type: "turn_started",
        payload: { prompt: promptText, model: record.model },
      });
      const result = await vendor.runTurn({
        session: currentSession,
        promptText,
        rawBlocks: params.prompt,
        signal: turnController.signal,
        emit,
        updateSession: async (patch) => {
          currentSession = {
            ...currentSession,
            ...patch,
            metadata: {
              ...currentSession.metadata,
              ...(patch.metadata ?? {}),
            },
            updatedAt: new Date().toISOString(),
          };
          await ledger.saveSession(currentSession);
          return currentSession;
        },
        webhookBaseUrl: options.webhookServer?.baseUrl,
        waitForWebhook: options.webhookServer
          ? (taskId, timeoutMs, waitSig) =>
              options.webhookServer!.waitForTask(taskId, timeoutMs, waitSig)
          : undefined,
      });

      if (result.remoteTaskId || result.remoteBranch || result.remoteUrl) {
        currentSession = {
          ...currentSession,
          remoteTaskId: result.remoteTaskId ?? currentSession.remoteTaskId,
          remoteBranch: result.remoteBranch ?? currentSession.remoteBranch,
          remoteUrl: result.remoteUrl ?? currentSession.remoteUrl,
          updatedAt: new Date().toISOString(),
        };
        await ledger.saveSession(currentSession);
      }

      if (!emittedAnyMessage && result.summary) {
        await emit.message(result.summary);
      } else if (!emittedAnyMessage && result.stopReason !== "cancelled") {
        await emit.message(`[${vendor.displayName}] Turn completed.`);
      }

      await ledger.appendEvent({
        ts: new Date().toISOString(),
        sessionId: currentSession.sessionId,
        type: result.stopReason === "cancelled" ? "cancelled" : "turn_finished",
        payload: {
          stopReason: result.stopReason,
          remoteTaskId: currentSession.remoteTaskId,
          remoteBranch: currentSession.remoteBranch,
        },
      });

      return { stopReason: result.stopReason };
    } catch (err) {
      if (turnController.signal.aborted) {
        await ledger.appendEvent({
          ts: new Date().toISOString(),
          sessionId: currentSession.sessionId,
          type: "cancelled",
          payload: { reason: "aborted" },
        });
        return { stopReason: "cancelled" as const };
      }

      const msg = err instanceof Error ? err.message : String(err);
      logger.error("Vendor turn failed", { sessionId: currentSession.sessionId, error: msg });
      await ledger.appendEvent({
        ts: new Date().toISOString(),
        sessionId: currentSession.sessionId,
        type: "error",
        payload: { error: msg },
      });

      await emit.message(`[${vendor.displayName} Error]\n${msg}`);
      return { stopReason: "end_turn" as const };
    } finally {
      if (activeTurns.get(record.sessionId) === turnController) activeTurns.delete(record.sessionId);
      signal.removeEventListener("abort", onParentAbort);
    }
  });

  return app;
}
