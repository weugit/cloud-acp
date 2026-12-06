import type { ModelChoice, TurnContext, TurnResult, VendorAdapter } from "../core/types.js";
import { remoteSubmissionHttpError } from "../core/types.js";
import { hydrateBranchIntoWorktree, inspectGitRepo } from "../core/worktree.js";

/**
 * OpenHands Cloud / Self-hosted Agent Server REST API adapter.
 * Great for routing sandbox-heavy / dirty-environment tasks to OpenHands' free single-user
 * hosted Linux sandbox (BYOK with DeepSeek / OpenRouter keys) without touching your Windows host.
 */
export class OpenHandsCloudAdapter implements VendorAdapter {
  readonly id = "openhands-cloud" as const;
  readonly displayName = "OpenHands Cloud Sandbox";
  readonly version = "0.1.0";
  readonly capabilities = {
    loadSession: true,
    resumeSession: true,
    supportsStreamingThought: true,
    supportsWorktreeHydration: true,
    supportsFollowUp: true,
  };

  private get apiUrl(): string {
    return (process.env.OPENHANDS_API_URL || "https://app.all-hands.dev").replace(/\/+$/, "");
  }

  private get apiKey(): string {
    return (process.env.OPENHANDS_API_KEY || "").trim();
  }

  defaultModel(): string {
    return process.env.OPENHANDS_LLM_MODEL || "deepseek/deepseek-chat";
  }

  async listModels(): Promise<ModelChoice[]> {
    return [
      {
        id: this.defaultModel(),
        name: `OpenHands (${this.defaultModel()})`,
        description: "BYOK model on OpenHands Cloud / Agent Server",
      },
      { id: "deepseek/deepseek-reasoner", name: "DeepSeek Reasoner (OpenHands BYOK)" },
      { id: "openrouter/anthropic/claude-sonnet-4.6", name: "Claude Sonnet 4.6 (OpenRouter BYOK)" },
    ];
  }

  private headers(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.apiKey}`,
      "Content-Type": "application/json",
      "User-Agent": "cloud-acp/0.1.0",
    };
  }

  async healthCheck(): Promise<{ ok: boolean; details: string }> {
    if (!this.apiKey) {
      return {
        ok: false,
        details: "Missing OPENHANDS_API_KEY (create an API key at app.all-hands.dev or your Agent Server).",
      };
    }
    return { ok: true, details: `Configured for ${this.apiUrl} (model: ${this.defaultModel()}).` };
  }

  async runTurn(ctx: TurnContext): Promise<TurnResult> {
    if (!this.apiKey) {
      throw new Error("OPENHANDS_API_KEY is required for openhands-cloud vendor.");
    }

    const gitInfo = await inspectGitRepo(ctx.session.cwd);
    let conversationId = ctx.session.remoteTaskId;

    if (ctx.resumeRemoteTask && !conversationId) throw new Error("OpenHands conversation ID is required to resume.");
    if (!conversationId) {
      await ctx.emit.title(`OpenHands Cloud: ${ctx.promptText.slice(0, 44)}`);
      await ctx.emit.thought(
        `[openhands-cloud] Creating sandbox conversation on ${this.apiUrl}...\n`
      );
      const createBody: Record<string, unknown> = {
        initial_user_msg: ctx.promptText,
        ...(gitInfo.ownerRepo ? { selected_repository: gitInfo.ownerRepo } : {}),
        ...(gitInfo.branch ? { selected_branch: gitInfo.branch } : {}),
      };
      await ctx.beforeRemoteSubmit?.();
      const res = await fetch(`${this.apiUrl}/api/conversations`, {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify(createBody),
        signal: ctx.signal,
      });
      if (!res.ok) {
        throw remoteSubmissionHttpError(res.status, `OpenHands create conversation failed (HTTP ${res.status}): ${await res.text()}`);
      }
      const data = (await res.json()) as Record<string, unknown>;
      conversationId = String(data.conversation_id ?? data.id ?? "");
      if (!conversationId) {
        throw new Error(`OpenHands did not return conversation_id: ${JSON.stringify(data)}`);
      }
      await ctx.updateSession({
        remoteTaskId: conversationId,
        remoteUrl: `${this.apiUrl}/conversations/${conversationId}`,
      });
    } else if (!ctx.resumeRemoteTask) {
      await ctx.emit.thought(
        `[openhands-cloud] Sending follow-up message to conversation ${conversationId}...\n`
      );
      await ctx.beforeRemoteSubmit?.();
      const msgRes = await fetch(
        `${this.apiUrl}/api/conversations/${encodeURIComponent(conversationId)}/message`,
        {
          method: "POST",
          headers: this.headers(),
          body: JSON.stringify({ message: ctx.promptText }),
          signal: ctx.signal,
        }
      );
      if (!msgRes.ok) {
        throw remoteSubmissionHttpError(msgRes.status, `OpenHands follow-up failed (HTTP ${msgRes.status}): ${await msgRes.text()}`);
      }
    }

    const pollIntervalMs = Number(process.env.OPENHANDS_POLL_INTERVAL_MS || 8000);
    const timeoutMs = Number(process.env.OPENHANDS_TIMEOUT_MS || 1800000);
    const deadline = Date.now() + timeoutMs;

    let remoteBranch: string | undefined;
    let lastSummary = "";
    let completed = false;

    while (Date.now() < deadline) {
      if (ctx.signal.aborted) {
        return { stopReason: "cancelled", remoteTaskId: conversationId };
      }
      const stRes = await fetch(
        `${this.apiUrl}/api/conversations/${encodeURIComponent(conversationId)}`,
        { headers: this.headers(), signal: ctx.signal }
      );
      if (stRes.ok) {
        const info = (await stRes.json()) as Record<string, unknown>;
        const status = String(info.status || "").toUpperCase();
        if (typeof info.branch === "string") remoteBranch = info.branch;
        if (typeof info.summary === "string") lastSummary = info.summary;
        if (["STOPPED", "FINISHED", "COMPLETED", "AWAITING_USER_INPUT"].includes(status)) {
          completed = true;
          break;
        }
        if (["ERROR", "FAILED"].includes(status)) {
          throw new Error(`OpenHands conversation ${conversationId} failed: ${JSON.stringify(info)}`);
        }
        await ctx.emit.thought(`[openhands-cloud] Sandbox status: ${status || "RUNNING"}\n`);
      }
      await new Promise((r) => setTimeout(r, pollIntervalMs));
    }

    if (ctx.signal.aborted) return { stopReason: "cancelled", remoteTaskId: conversationId };
    if (!completed) throw new Error(`OpenHands conversation ${conversationId} timed out after ${timeoutMs} ms.`);

    let hydrationNote = "";
    if (remoteBranch && gitInfo.isGitRepo) {
      const h = await hydrateBranchIntoWorktree(ctx.session.cwd, remoteBranch);
      hydrationNote = h.diffStat ? `${h.note}\n\`\`\`\n${h.diffStat}\n\`\`\`` : h.note;
    }

    await ctx.emit.message(
      [
        lastSummary || `OpenHands sandbox conversation \`${conversationId}\` finished.`,
        "",
        `- **OpenHands Conversation**: \`${conversationId}\` (${this.apiUrl}/conversations/${conversationId})`,
        ...(remoteBranch ? [`- **Remote Branch**: \`${remoteBranch}\``] : []),
        ...(hydrationNote ? [`- **Local Worktree Sync**: ${hydrationNote}`] : []),
      ].join("\n")
    );

    return {
      stopReason: "end_turn",
      remoteTaskId: conversationId,
      remoteBranch,
      remoteUrl: `${this.apiUrl}/conversations/${conversationId}`,
    };
  }
}
