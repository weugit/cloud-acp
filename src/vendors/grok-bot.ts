import crypto from "node:crypto";
import type { ModelChoice, TurnContext, TurnResult, VendorAdapter } from "../core/types.js";
import { remoteSubmissionHttpError } from "../core/types.js";
import { hydrateBranchIntoWorktree, inspectGitRepo } from "../core/worktree.js";

/**
 * Grok Bot Webhook ACP Adapter.
 * Triggers a Grok Bot Routine Webhook with HMAC signature + callback URL,
 * seamlessly aligned with `weugit/t3-grokbot-loop` async callback contracts.
 */
export class GrokBotAdapter implements VendorAdapter {
  readonly id = "grok-bot" as const;
  readonly displayName = "Grok Bot (Webhook Routine)";
  readonly version = "0.1.0";
  readonly capabilities = {
    loadSession: true,
    resumeSession: true,
    supportsStreamingThought: true,
    supportsWorktreeHydration: true,
    supportsFollowUp: false,
  };

  private get webhookUrl(): string {
    return (process.env.GROK_BOT_WEBHOOK_URL || "").trim();
  }

  defaultModel(): string {
    return "grok-bot-routine";
  }

  async listModels(): Promise<ModelChoice[]> {
    return [
      {
        id: "grok-bot-routine",
        name: "Grok Bot Routine",
        description: "Async HTTPS Webhook dispatch to your Grok Bot",
      },
    ];
  }

  async healthCheck(): Promise<{ ok: boolean; details: string }> {
    return this.webhookUrl
      ? { ok: true, details: `Grok Bot webhook configured (${this.webhookUrl}).` }
      : { ok: false, details: "Missing GROK_BOT_WEBHOOK_URL environment variable." };
  }

  async runTurn(ctx: TurnContext): Promise<TurnResult> {
    const taskId = ctx.resumeRemoteTask
      ? ctx.session.remoteTaskId
      : `gb-${crypto.randomUUID().slice(0, 10)}`;
    if (!taskId) throw new Error("Grok Bot task ID is required to resume.");
    const gitInfo = await inspectGitRepo(ctx.session.cwd);
    const callbackUrl = ctx.webhookBaseUrl
      ? `${ctx.webhookBaseUrl}/callback/${encodeURIComponent(taskId)}`
      : undefined;

    let immediateText = "";
    if (!ctx.resumeRemoteTask) {
      const body = JSON.stringify({
        taskId,
        sessionId: ctx.session.sessionId,
        prompt: ctx.promptText,
        repo: gitInfo.ownerRepo,
        branch: gitInfo.branch,
        callbackUrl,
      });
      immediateText = await this.dispatch(ctx, taskId, body);
    }

    // If local webhook server is running, wait for Grok Bot's async callback
    if (ctx.waitForWebhook) {
      const timeoutMs = Number(process.env.GROK_BOT_TIMEOUT_MS || 900000);
      await ctx.emit.thought(
        `[grok-bot] Dispatched (${taskId}). Waiting for callback at ${callbackUrl}...\n`
      );
      const cb = await ctx.waitForWebhook(taskId, timeoutMs, ctx.signal);
      if (cb) {
        if (cb.status === "failed") {
          throw new Error(cb.summary || `Grok Bot task ${taskId} failed.`);
        }
        let hydrationNote = "";
        if (cb.branch && gitInfo.isGitRepo) {
          const h = await hydrateBranchIntoWorktree(ctx.session.cwd, cb.branch);
          hydrationNote = h.diffStat ? `${h.note}\n\`\`\`\n${h.diffStat}\n\`\`\`` : h.note;
        }
        await ctx.emit.message(
          [
            cb.summary || `Grok Bot task \`${taskId}\` completed (${cb.status}).`,
            "",
            `- **Grok Bot Task**: \`${taskId}\``,
            ...(cb.branch ? [`- **Branch**: \`${cb.branch}\``] : []),
            ...(cb.prUrl ? [`- **PR**: ${cb.prUrl}`] : []),
            ...(hydrationNote ? [`- **Local Worktree Sync**: ${hydrationNote}`] : []),
          ].join("\n")
        );
        return { stopReason: "end_turn", remoteTaskId: taskId, remoteBranch: cb.branch, remoteUrl: cb.prUrl };
      }
      if (ctx.signal.aborted) return { stopReason: "cancelled", remoteTaskId: taskId };
      if (ctx.beforeRemoteSubmit) throw new Error(`Grok Bot task ${taskId} callback timed out after ${timeoutMs} ms.`);
    }
    if (ctx.resumeRemoteTask) throw new Error(`Enable callbacks to check Grok Bot task ${taskId}.`);

    await ctx.emit.message(
      [
        `Grok Bot webhook accepted task \`${taskId}\`.`,
        ...(immediateText.trim() ? ["", "```json", immediateText.trim().slice(0, 2000), "```"] : []),
      ].join("\n")
    );
    return { stopReason: "end_turn", remoteTaskId: taskId };
  }

  private async dispatch(ctx: TurnContext, taskId: string, body: string): Promise<string> {
    const url = this.webhookUrl;
    if (!url) throw new Error("GROK_BOT_WEBHOOK_URL is not configured.");
    await ctx.emit.title(`Grok Bot: ${ctx.promptText.slice(0, 48)}`);
    await ctx.emit.thought(`[grok-bot] Triggering Grok Bot webhook for task ${taskId}...\n`);
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "User-Agent": "cloud-acp/0.1.0",
    };
    const secret = process.env.GROK_BOT_WEBHOOK_SECRET?.trim();
    if (secret) headers["X-Webhook-Signature"] = crypto.createHmac("sha256", secret).update(body).digest("hex");
    await ctx.beforeRemoteSubmit?.();
    const res = await fetch(url, { method: "POST", headers, body, signal: ctx.signal });
    if (!res.ok) {
      throw remoteSubmissionHttpError(res.status, `Grok Bot webhook failed (HTTP ${res.status}): ${await res.text()}`);
    }
    await ctx.updateSession({ remoteTaskId: taskId });
    return res.text();
  }
}
