import type { ModelChoice, TurnContext, TurnResult, VendorAdapter } from "../core/types.js";
import { hydrateBranchIntoWorktree, inspectGitRepo } from "../core/worktree.js";
import { runVendorCli } from "../setup/cli-login.js";

/**
 * AWS Kiro Cloud Sessions ACP adapter wrapping `kiro-cli chat --v3 --no-interactive --cloud`.
 * Docs: https://kiro.dev/docs/cli/headless/
 *       https://kiro.dev/docs/cli/chat/session-management/
 *
 * Persists Kiro's `sess_<id>` in the local SessionLedger so follow-up turns resume
 * the exact same cloud session via `--resume-id`.
 */
export class KiroCloudAdapter implements VendorAdapter {
  readonly id = "kiro-cloud" as const;
  readonly displayName = "AWS Kiro Cloud Sessions";
  readonly version = "0.1.0";
  readonly capabilities = {
    loadSession: true,
    resumeSession: true,
    supportsStreamingThought: true,
    supportsWorktreeHydration: true,
    supportsFollowUp: true,
  };

  private get bin(): string {
    return process.env.KIRO_CLI_BIN || "kiro-cli";
  }

  defaultModel(): string {
    return process.env.KIRO_CLOUD_DEFAULT_MODEL || "auto";
  }

  async listModels(): Promise<ModelChoice[]> {
    return [
      { id: "auto", name: "Kiro Cloud Auto", description: "Default Kiro Cloud routing" },
      { id: "claude-opus-4.6", name: "Claude Opus 4.6 (Kiro Cloud)" },
      { id: "claude-sonnet-4.6", name: "Claude Sonnet 4.6 (Kiro Cloud)" },
    ];
  }

  async healthCheck(): Promise<{ ok: boolean; details: string }> {
    try {
      const result = await runVendorCli("kiro-cloud", ["whoami", "--format", "json"], { timeoutMs: 8000 });
      const ready = result.code === 0 && !result.timedOut && !/not logged in|not authenticated/i.test(result.stdout);
      return ready
        ? { ok: true, details: "Kiro CLI reports an active login session." }
        : { ok: false, details: "Kiro CLI has no active login session." };
    } catch {
      return { ok: false, details: "Install Kiro CLI or configure KIRO_CLI_BIN." };
    }
  }

  async runTurn(ctx: TurnContext): Promise<TurnResult> {
    if (ctx.resumeRemoteTask) {
      throw new Error(`Check Kiro Cloud session ${ctx.session.remoteTaskId} in Kiro. The CLI requires a new message to run a headless turn.`);
    }
    const gitInfo = await inspectGitRepo(ctx.session.cwd);
    const args = ["chat", "--v3", "--no-interactive", "--cloud"];

    if (ctx.session.remoteTaskId) {
      args.push("--resume-id", ctx.session.remoteTaskId);
      await ctx.emit.thought(
        `[kiro-cloud] Resuming cloud session ${ctx.session.remoteTaskId}...\n`
      );
    } else {
      await ctx.emit.title(`Kiro Cloud: ${ctx.promptText.slice(0, 48)}`);
      if (gitInfo.ownerRepo) {
        args.push("--repo", gitInfo.ownerRepo);
      }
      await ctx.emit.thought(
        `[kiro-cloud] Launching new Kiro Cloud session${gitInfo.ownerRepo ? ` on ${gitInfo.ownerRepo}` : ""}...\n`
      );
    }

    if (ctx.session.model && ctx.session.model !== "auto") {
      args.push("--model", ctx.session.model);
    }
    await ctx.beforeRemoteSubmit?.();
    const res = await runVendorCli("kiro-cloud", args, {
      cwd: ctx.session.cwd,
      stdin: ctx.promptText,
      signal: ctx.signal,
      timeoutMs: Number(process.env.KIRO_CLOUD_TIMEOUT_MS || 1800000),
      onStderrLine: (line) => {
        if (line.trim()) void ctx.emit.thought(`[kiro-cloud] ${line}\n`);
      },
    });

    const combined = `${res.stdout}\n${res.stderr}`;
    const sessMatch = combined.match(/\b(sess_[a-zA-Z0-9_-]+)\b/);
    const remoteTaskId = sessMatch?.[1] ?? ctx.session.remoteTaskId;

    const branchMatch = combined.match(/\b(kiro\/[a-zA-Z0-9._/-]+)\b/);
    const remoteBranch = branchMatch?.[1] ?? ctx.session.remoteBranch;

    if (remoteTaskId || remoteBranch) {
      await ctx.updateSession({ remoteTaskId, remoteBranch });
    }

    if (res.aborted) return { stopReason: "cancelled", remoteTaskId };
    if (res.timedOut) throw new Error(`Kiro Cloud session ${remoteTaskId ?? ""} timed out.`);
    if (res.code !== 0) {
      throw new Error(
        `\`${this.bin}\` exited with code ${res.code}:\n${res.stderr || res.stdout}`
      );
    }

    let hydrationNote = "";
    if (remoteBranch && gitInfo.isGitRepo) {
      const h = await hydrateBranchIntoWorktree(ctx.session.cwd, remoteBranch);
      hydrationNote = h.diffStat ? `${h.note}\n\`\`\`\n${h.diffStat}\n\`\`\`` : h.note;
    }

    const out = [
      res.stdout.trim() || "Kiro Cloud session completed.",
      ...(remoteTaskId ? ["", `- **Kiro Cloud Session**: \`${remoteTaskId}\``] : []),
      ...(remoteBranch ? [`- **Remote Branch**: \`${remoteBranch}\``] : []),
      ...(hydrationNote ? [`- **Local Worktree Sync**: ${hydrationNote}`] : []),
    ];

    await ctx.emit.message(out.join("\n"));
    return { stopReason: "end_turn", remoteTaskId, remoteBranch };
  }
}
