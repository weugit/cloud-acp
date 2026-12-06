import { runCommand } from "../core/subprocess.js";
import type { ModelChoice, TurnContext, TurnResult, VendorAdapter } from "../core/types.js";
import { hydrateBranchIntoWorktree, inspectGitRepo } from "../core/worktree.js";
import { runVendorCli } from "../setup/cli-login.js";

/**
 * Google Antigravity Remote Agents ACP adapter.
 * Transport: `agy --remote-agent --project=<project-id> -i <prompt>`
 * Docs: https://antigravity.google/docs/cli/reference/
 */
export class AntigravityCloudAdapter implements VendorAdapter {
  readonly id = "antigravity-cloud" as const;
  readonly displayName = "Google Antigravity Remote Agents";
  readonly version = "0.1.0";
  readonly capabilities = {
    loadSession: true,
    resumeSession: true,
    supportsStreamingThought: true,
    supportsWorktreeHydration: true,
    supportsFollowUp: true,
  };

  constructor(private readonly run: typeof runCommand = (_bin, args, options) =>
    runVendorCli("antigravity-cloud", args, options)) {}

  private get bin(): string {
    return process.env.AGY_CLI_BIN || "agy";
  }

  private get projectId(): string | undefined {
    return process.env.ANTIGRAVITY_PROJECT?.trim() || undefined;
  }

  defaultModel(): string {
    return process.env.ANTIGRAVITY_DEFAULT_MODEL || "gemini-3.5-pro";
  }

  async listModels(): Promise<ModelChoice[]> {
    return [
      { id: "gemini-3.5-pro", name: "Gemini 3.5 Pro (Antigravity Remote)" },
      { id: "gemini-4-argon", name: "Gemini 4 Argon (Antigravity Remote)" },
      { id: "gemini-4-neon", name: "Gemini 4 Neon (Antigravity Remote)" },
      { id: "claude-sonnet-4.6", name: "Claude Sonnet 4.6 (Antigravity Remote)" },
    ];
  }

  async healthCheck(): Promise<{ ok: boolean; details: string }> {
    if (!this.projectId) {
      return { ok: false, details: "ANTIGRAVITY_PROJECT must contain the remote project ID." };
    }
    try {
      const result = await this.run(this.bin, ["usage", "--json"], { timeoutMs: 8000 });
      return result.code === 0 && !result.timedOut
        ? { ok: true, details: "Antigravity responded to the account quota request." }
        : { ok: false, details: "Antigravity quota request failed. Check Google sign-in and network." };
    } catch {
      return { ok: false, details: "Install Antigravity CLI or configure AGY_CLI_BIN." };
    }
  }

  async runTurn(ctx: TurnContext): Promise<TurnResult> {
    if (ctx.resumeRemoteTask) {
      throw new Error(`Open Antigravity conversation ${ctx.session.remoteTaskId} in Antigravity to check its status.`);
    }
    const project = this.projectId;
    if (!project) {
      throw new Error("ANTIGRAVITY_PROJECT must contain the remote project ID.");
    }
    const gitInfo = await inspectGitRepo(ctx.session.cwd);

    await ctx.emit.title(`Antigravity Remote: ${ctx.promptText.slice(0, 44)}`);
    await ctx.emit.thought(
      `[antigravity-cloud] Dispatching remote agent on project "${project}" (model: ${ctx.session.model})...\n`
    );

    const args = ["--remote-agent", `--project=${project}`];
    if (ctx.session.remoteTaskId) {
      args.push("--conversation", ctx.session.remoteTaskId);
    }
    if (ctx.session.model && ctx.session.model !== "auto") {
      args.push("--model", ctx.session.model);
    }
    // agy requires the initial interactive prompt as the value of -i.
    args.push("-i", ctx.promptText);

    let streamedMessage = false;
    let detectedSessionId = ctx.session.remoteTaskId;
    let detectedBranch = ctx.session.remoteBranch;
    const rawFallbackLines: string[] = [];

    await ctx.beforeRemoteSubmit?.();
    const res = await this.run(this.bin, args, {
      cwd: ctx.session.cwd,
      signal: ctx.signal,
      timeoutMs: Number(process.env.ANTIGRAVITY_TIMEOUT_MS || 1800000),
      onStdoutLine: (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        try {
          const ev = JSON.parse(trimmed) as Record<string, unknown>;
          if (typeof ev.session_id === "string") detectedSessionId = ev.session_id;
          if (typeof ev.conversation_id === "string") detectedSessionId = ev.conversation_id;
          if (typeof ev.branch === "string") detectedBranch = ev.branch;

          const type = String(ev.type || "");
          if (type === "thought" || type === "status" || type === "tool_use") {
            const txt = String(ev.text ?? ev.content ?? ev.message ?? JSON.stringify(ev));
            void ctx.emit.thought(`[antigravity-cloud] ${txt}\n`);
          } else if (type === "assistant" || type === "message" || type === "result") {
            const txt = String(ev.text ?? ev.content ?? ev.result ?? "");
            if (txt) {
              streamedMessage = true;
              void ctx.emit.message(txt);
            }
          }
        } catch {
          rawFallbackLines.push(trimmed);
        }
      },
      onStderrLine: (line) => {
        if (line.trim()) void ctx.emit.thought(`[antigravity-cloud] ${line}\n`);
      },
    });

    if (detectedSessionId || detectedBranch) {
      await ctx.updateSession({
        remoteTaskId: detectedSessionId,
        remoteBranch: detectedBranch,
      });
    }

    if (res.aborted) {
      return { stopReason: "cancelled", remoteTaskId: detectedSessionId };
    }
    if (res.timedOut) {
      throw new Error(`Antigravity remote agent timed out on project ${project}.`);
    }
    if (res.code !== 0) {
      throw new Error(
        `\`${this.bin} --remote-agent\` exited with code ${res.code}:\n${res.stderr || res.stdout}`
      );
    }

    let hydrationNote = "";
    if (detectedBranch && gitInfo.isGitRepo) {
      const h = await hydrateBranchIntoWorktree(ctx.session.cwd, detectedBranch);
      hydrationNote = h.diffStat ? `${h.note}\n\`\`\`\n${h.diffStat}\n\`\`\`` : h.note;
    }

    if (!streamedMessage) {
      const fallbackText =
        rawFallbackLines.join("\n").trim() || "Antigravity remote agent run completed.";
      await ctx.emit.message(fallbackText);
    }
    if (hydrationNote || detectedSessionId) {
      const footer = [
        "",
        ...(detectedSessionId ? [`- **Antigravity Remote Session**: \`${detectedSessionId}\``] : []),
        ...(detectedBranch ? [`- **Remote Branch**: \`${detectedBranch}\``] : []),
        ...(hydrationNote ? [`- **Local Worktree Sync**: ${hydrationNote}`] : []),
      ].join("\n");
      await ctx.emit.message(footer);
    }

    return {
      stopReason: "end_turn",
      remoteTaskId: detectedSessionId,
      remoteBranch: detectedBranch,
    };
  }
}
