import { remoteSubmissionHttpError } from "../core/types.js";
import type {
  ModelChoice,
  SessionRecord,
  TurnContext,
  TurnResult,
  VendorAdapter,
} from "../core/types.js";
import { hydrateBranchIntoWorktree, inspectGitRepo, saveArtifactFile } from "../core/worktree.js";

const DEFAULT_BASE_URL = "https://api.cursor.com";

/**
 * Cursor / Grok Build Cloud Agents REST API v1 adapter.
 * Docs: https://cursor.com/docs/cloud-agent/api/endpoints
 * Auth: HTTP Basic (`-u "$CURSOR_API_KEY:"`).
 *
 * Features:
 * - Dynamic model discovery via GET /v1/models
 * - Launches new cloud agent via POST /v1/agents, or sends follow-up to existing session agent
 * - Streams heartbeat status updates while polling (or wakes immediately on webhook callback)
 * - Hydrates resulting remote branch into the thread's local Git Worktree
 * - Downloads remote artifacts (screenshots/videos) into .t3-artifacts/cursor-cloud/
 * - Optionally archives the cloud agent on session/close to prevent idle credit drain
 */
export class CursorCloudAdapter implements VendorAdapter {
  readonly id = "cursor-cloud" as const;
  readonly displayName = "Cursor Cloud Agents";
  readonly version = "0.1.0";
  readonly capabilities = {
    loadSession: true,
    resumeSession: true,
    supportsStreamingThought: true,
    supportsWorktreeHydration: true,
    supportsFollowUp: true,
  };

  private get apiKey(): string {
    return (process.env.CURSOR_API_KEY || "").trim();
  }

  private get baseUrl(): string {
    return (process.env.CURSOR_CLOUD_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, "");
  }

  private authHeaders(): Record<string, string> {
    const basic = Buffer.from(`${this.apiKey}:`, "utf8").toString("base64");
    return {
      Authorization: `Basic ${basic}`,
      "Content-Type": "application/json",
      "User-Agent": "cloud-acp/0.1.0",
    };
  }

  defaultModel(): string {
    return process.env.CURSOR_CLOUD_DEFAULT_MODEL || "auto";
  }

  async listModels(): Promise<ModelChoice[]> {
    const fallback: ModelChoice[] = [
      { id: "auto", name: "Cursor Cloud Auto", description: "Let Cursor select the best model" },
      { id: "grok-4.7", name: "Grok 4.7 (Cursor Cloud)" },
      { id: "claude-opus-4.6", name: "Claude Opus 4.6 (Cursor Cloud)" },
      { id: "claude-sonnet-4.6", name: "Claude Sonnet 4.6 (Cursor Cloud)" },
    ];
    if (!this.apiKey) return fallback;

    try {
      const res = await fetch(`${this.baseUrl}/v1/models`, {
        headers: this.authHeaders(),
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) return fallback;
      const data = (await res.json()) as { models?: Array<string | { id: string; name?: string }> };
      if (!Array.isArray(data.models) || data.models.length === 0) return fallback;
      const mapped: ModelChoice[] = data.models.map((item) =>
        typeof item === "string"
          ? { id: item, name: item }
          : { id: item.id, name: item.name ?? item.id }
      );
      return [{ id: "auto", name: "Cursor Cloud Auto" }, ...mapped];
    } catch {
      return fallback;
    }
  }

  async healthCheck(): Promise<{ ok: boolean; details: string }> {
    if (!this.apiKey) {
      return { ok: false, details: "Missing CURSOR_API_KEY environment variable." };
    }
    try {
      const res = await fetch(`${this.baseUrl}/v1/models`, {
        headers: this.authHeaders(),
        signal: AbortSignal.timeout(8000),
      });
      return res.ok
        ? { ok: true, details: `Connected to ${this.baseUrl} (HTTP ${res.status}).` }
        : { ok: false, details: `Cursor API returned HTTP ${res.status}.` };
    } catch (err) {
      return { ok: false, details: `Network error reaching ${this.baseUrl}: ${String(err)}` };
    }
  }

  async runTurn(ctx: TurnContext): Promise<TurnResult> {
    if (!this.apiKey) {
      throw new Error(
        "CURSOR_API_KEY is not set. Configure it in T3 Code → Settings → Providers → Cursor Cloud → Environment."
      );
    }

    const gitInfo = await inspectGitRepo(ctx.session.cwd);
    let agentId = ctx.session.remoteTaskId;
    let targetBranch = ctx.session.remoteBranch;
    let agentUrl = ctx.session.remoteUrl;

    if (ctx.resumeRemoteTask && !agentId) throw new Error("Cursor Cloud agent ID is required to resume.");
    if (!agentId) {
      if (!gitInfo.remoteUrl) {
        throw new Error(
          `Cursor Cloud Agents require a Git repository with an origin remote (cwd: ${ctx.session.cwd}).`
        );
      }
      await ctx.emit.title(`Cursor Cloud: ${ctx.promptText.slice(0, 48)}`);
      await ctx.emit.thought(
        `[cursor-cloud] Launching new cloud agent on ${gitInfo.ownerRepo ?? gitInfo.remoteUrl} (ref: ${gitInfo.branch ?? "main"}, model: ${ctx.session.model})...\n`
      );

      const createPayload: Record<string, unknown> = {
        prompt: { text: ctx.promptText },
        source: {
          repository: gitInfo.remoteUrl,
          ref: gitInfo.branch || "main",
        },
        target: {
          autoCreatePr: (process.env.CURSOR_CLOUD_AUTO_PR || "false").toLowerCase() === "true",
        },
      };
      if (ctx.session.model && ctx.session.model !== "auto") {
        createPayload.model = ctx.session.model;
      }
      if (ctx.webhookBaseUrl) {
        createPayload.webhook = {
          url: `${ctx.webhookBaseUrl}/callback/${encodeURIComponent(ctx.session.sessionId)}`,
          ...(process.env.CLOUD_ACP_WEBHOOK_SECRET
            ? { secret: process.env.CLOUD_ACP_WEBHOOK_SECRET }
            : {}),
        };
      }

      await ctx.beforeRemoteSubmit?.();
      const res = await fetch(`${this.baseUrl}/v1/agents`, {
        method: "POST",
        headers: this.authHeaders(),
        body: JSON.stringify(createPayload),
        signal: ctx.signal,
      });
      if (!res.ok) {
        const body = await res.text();
        throw remoteSubmissionHttpError(res.status, `Cursor Cloud POST /v1/agents failed (HTTP ${res.status}): ${body}`);
      }
      const created = (await res.json()) as Record<string, unknown>;
      agentId = String(created.id ?? created.agentId ?? "");
      if (!agentId) {
        throw new Error(`Cursor Cloud API did not return an agent id: ${JSON.stringify(created)}`);
      }
      const targetObj = (created.target as Record<string, unknown> | undefined) ?? {};
      targetBranch = typeof targetObj.branchName === "string" ? targetObj.branchName : undefined;
      agentUrl = typeof targetObj.url === "string" ? targetObj.url : `${this.baseUrl}/agents/${agentId}`;

      await ctx.updateSession({
        remoteTaskId: agentId,
        remoteBranch: targetBranch,
        remoteUrl: agentUrl,
      });
      await ctx.emit.thought(`[cursor-cloud] Created agent ${agentId} (${agentUrl}). Waiting for completion...\n`);
    } else if (!ctx.resumeRemoteTask) {
      await ctx.emit.thought(`[cursor-cloud] Sending follow-up prompt to existing agent ${agentId}...\n`);
      await ctx.beforeRemoteSubmit?.();
      const followRes = await fetch(`${this.baseUrl}/v1/agents/${encodeURIComponent(agentId)}/followup`, {
        method: "POST",
        headers: this.authHeaders(),
        body: JSON.stringify({ prompt: { text: ctx.promptText } }),
        signal: ctx.signal,
      });
      if (!followRes.ok) {
        const body = await followRes.text();
        throw remoteSubmissionHttpError(followRes.status, `Cursor Cloud follow-up failed (HTTP ${followRes.status}): ${body}`);
      }
    }

    // Poll (with optional webhook acceleration) until terminal status
    const pollIntervalMs = Number(process.env.CURSOR_CLOUD_POLL_INTERVAL_MS || 8000);
    const timeoutMs = Number(process.env.CURSOR_CLOUD_TIMEOUT_MS || 1800000);
    const deadline = Date.now() + timeoutMs;

    let finalState: Record<string, unknown> = {};
    let tick = 0;
    let completed = false;

    while (Date.now() < deadline) {
      if (ctx.signal.aborted) {
        return { stopReason: "cancelled", remoteTaskId: agentId };
      }

      const statusRes = await fetch(`${this.baseUrl}/v1/agents/${encodeURIComponent(agentId)}`, {
        headers: this.authHeaders(),
        signal: ctx.signal,
      });
      if (!statusRes.ok) {
        const errText = await statusRes.text();
        throw new Error(`Cursor Cloud poll failed (HTTP ${statusRes.status}): ${errText}`);
      }
      finalState = (await statusRes.json()) as Record<string, unknown>;
      const status = String(finalState.status || "").toUpperCase();
      const targetObj = (finalState.target as Record<string, unknown> | undefined) ?? {};
      if (typeof targetObj.branchName === "string") targetBranch = targetObj.branchName;
      if (typeof targetObj.url === "string") agentUrl = targetObj.url;

      if (["FINISHED", "COMPLETED", "IDLE", "AWAITING_FOLLOWUP"].includes(status)) {
        completed = true;
        break;
      }
      if (["FAILED", "ERROR", "CANCELLED", "EXPIRED"].includes(status)) {
        throw new Error(`Cursor Cloud agent ${agentId} ended with status ${status}: ${JSON.stringify(finalState)}`);
      }

      tick += 1;
      if (tick === 1 || tick % 3 === 0) {
        await ctx.emit.thought(`[cursor-cloud] Status: ${status || "RUNNING"} (agent ${agentId})\n`);
      }

      if (ctx.waitForWebhook) {
        const wh = await ctx.waitForWebhook(ctx.session.sessionId, pollIntervalMs, ctx.signal);
        if (wh) {
          await ctx.emit.thought(`[cursor-cloud] Woken early via webhook (${wh.status}).\n`);
          continue;
        }
      } else {
        await sleep(pollIntervalMs, ctx.signal);
      }
    }

    if (ctx.signal.aborted) return { stopReason: "cancelled", remoteTaskId: agentId };
    if (!completed) throw new Error(`Cursor Cloud agent ${agentId} timed out after ${timeoutMs} ms.`);

    // Fetch conversation summary & artifacts best-effort
    const conversationText = await this.fetchConversationSummary(agentId, ctx.signal);
    const savedArtifacts = await this.downloadArtifactsBestEffort(ctx.session.cwd, agentId, ctx.signal);

    let hydrationNote = "";
    if (targetBranch && gitInfo.isGitRepo) {
      await ctx.emit.thought(`[cursor-cloud] Hydrating remote branch ${targetBranch} into local worktree...\n`);
      const h = await hydrateBranchIntoWorktree(ctx.session.cwd, targetBranch);
      hydrationNote = h.diffStat ? `${h.note}\n\`\`\`\n${h.diffStat}\n\`\`\`` : h.note;
    }

    const summaryLines = [
      conversationText || String(finalState.summary || `Cursor Cloud agent \`${agentId}\` finished.`),
      "",
      "---",
      `- **Cursor Cloud Agent**: \`${agentId}\`${agentUrl ? ` (${agentUrl})` : ""}`,
      ...(targetBranch ? [`- **Remote Branch**: \`${targetBranch}\``] : []),
      ...(hydrationNote ? [`- **Local Worktree Sync**: ${hydrationNote}`] : []),
      ...(savedArtifacts.length > 0
        ? [`- **Downloaded Artifacts**: ${savedArtifacts.map((p) => `\`${p}\``).join(", ")}`]
        : []),
    ];

    await ctx.emit.message(summaryLines.join("\n"));
    return {
      stopReason: "end_turn",
      remoteTaskId: agentId,
      remoteBranch: targetBranch,
      remoteUrl: agentUrl,
      artifactsSaved: savedArtifacts,
    };
  }

  async closeSession(session: SessionRecord): Promise<void> {
    if (
      !this.apiKey ||
      !session.remoteTaskId ||
      (process.env.CURSOR_CLOUD_ARCHIVE_ON_CLOSE || "true").toLowerCase() !== "true"
    ) {
      return;
    }
    await fetch(
      `${this.baseUrl}/v1/agents/${encodeURIComponent(session.remoteTaskId)}/archive`,
      {
        method: "POST",
        headers: this.authHeaders(),
        signal: AbortSignal.timeout(8000),
      }
    ).catch(() => null);
  }

  private async fetchConversationSummary(agentId: string, signal: AbortSignal): Promise<string> {
    try {
      const res = await fetch(
        `${this.baseUrl}/v1/agents/${encodeURIComponent(agentId)}/conversation`,
        { headers: this.authHeaders(), signal }
      );
      if (!res.ok) return "";
      const data = (await res.json()) as {
        messages?: Array<{ type?: string; role?: string; text?: string; content?: string }>;
      };
      const assistantMsgs = (data.messages ?? []).filter(
        (m) => m.type === "assistant_message" || m.role === "assistant"
      );
      const last = assistantMsgs[assistantMsgs.length - 1];
      return last?.text || last?.content || "";
    } catch {
      return "";
    }
  }

  private async downloadArtifactsBestEffort(
    cwd: string,
    agentId: string,
    signal: AbortSignal
  ): Promise<string[]> {
    const saved: string[] = [];
    try {
      const res = await fetch(
        `${this.baseUrl}/v1/agents/${encodeURIComponent(agentId)}/artifacts`,
        { headers: this.authHeaders(), signal }
      );
      if (!res.ok) return saved;
      const data = (await res.json()) as {
        artifacts?: Array<{ id?: string; name?: string; url?: string; downloadUrl?: string }>;
      };
      for (const art of (data.artifacts ?? []).slice(0, 5)) {
        const dlUrl = art.downloadUrl || art.url;
        if (!dlUrl) continue;
        const fileRes = await fetch(dlUrl, { signal });
        if (!fileRes.ok) continue;
        const buf = Buffer.from(await fileRes.arrayBuffer());
        const fileName = art.name || `${art.id || "artifact"}.bin`;
        const fullPath = await saveArtifactFile(cwd, this.id, agentId, fileName, buf);
        saved.push(fullPath);
      }
    } catch {
      // Artifact endpoint is optional
    }
    return saved;
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const t = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
