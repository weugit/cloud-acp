import { isBinaryAvailable, runCommand } from "../core/subprocess.js";
import type { ModelChoice, TurnContext, TurnResult, VendorAdapter } from "../core/types.js";
import { shouldHydrateWorktree } from "../core/worktree.js";

/**
 * OpenAI Codex Cloud ACP adapter wrapping `codex cloud exec / diff / apply`.
 * Docs: https://developers.openai.com/codex/developer-commands
 *
 * Uses your existing ChatGPT / Codex subscription quota with zero extra container fees,
 * and runs `codex cloud apply <taskId>` into the local thread Worktree on completion!
 */
export class CodexCloudAdapter implements VendorAdapter {
  readonly id = "codex-cloud" as const;
  readonly displayName = "OpenAI Codex Cloud";
  readonly version = "0.1.0";
  readonly capabilities = {
    loadSession: true,
    resumeSession: true,
    supportsStreamingThought: true,
    supportsWorktreeHydration: true,
    supportsFollowUp: false,
  };

  private get bin(): string {
    return process.env.CODEX_CLI_BIN || "codex";
  }

  defaultModel(): string {
    return process.env.CODEX_CLOUD_DEFAULT_MODEL || "codex-cloud-default";
  }

  async listModels(): Promise<ModelChoice[]> {
    return [
      {
        id: "codex-cloud-default",
        name: "Codex Cloud (Account Default)",
        description: "Uses your configured Codex Cloud environment & ChatGPT plan",
      },
      { id: "gpt-5.3-codex", name: "GPT-5.3 Codex (Cloud)" },
      { id: "gpt-6-luna", name: "GPT-6 Luna (Cloud)" },
    ];
  }

  async healthCheck(): Promise<{ ok: boolean; details: string }> {
    const ok = await isBinaryAvailable(this.bin);
    return ok
      ? { ok: true, details: `Found \`${this.bin}\` CLI in PATH.` }
      : { ok: false, details: `\`${this.bin}\` not found in PATH. Install OpenAI Codex CLI first.` };
  }

  async runTurn(ctx: TurnContext): Promise<TurnResult> {
    await ctx.emit.title(`Codex Cloud: ${ctx.promptText.slice(0, 48)}`);
    await ctx.emit.thought(
      `[codex-cloud] Submitting remote cloud task via \`${this.bin} cloud exec\`...\n`
    );

    const args = ["cloud", "exec"];
    if (process.env.CODEX_CLOUD_ENV_ID) {
      args.push("--env", process.env.CODEX_CLOUD_ENV_ID);
    }
    if (process.env.CODEX_CLOUD_ATTEMPTS) {
      args.push("--attempts", process.env.CODEX_CLOUD_ATTEMPTS);
    }
    args.push(ctx.promptText);

    const execRes = await runCommand(this.bin, args, {
      cwd: ctx.session.cwd,
      signal: ctx.signal,
      timeoutMs: Number(process.env.CODEX_CLOUD_TIMEOUT_MS || 1800000),
      onStdoutLine: (line) => {
        if (line.trim()) {
          void ctx.emit.thought(`[codex-cloud] ${line}\n`);
        }
      },
      onStderrLine: (line) => {
        if (line.trim()) {
          void ctx.emit.thought(`[codex-cloud] ${line}\n`);
        }
      },
    });

    if (execRes.aborted) {
      return { stopReason: "cancelled" };
    }
    if (execRes.code !== 0) {
      throw new Error(
        `\`${this.bin} cloud exec\` exited with code ${execRes.code}:\n${execRes.stderr || execRes.stdout}`
      );
    }

    const combined = `${execRes.stdout}\n${execRes.stderr}`;
    const taskIdMatch =
      combined.match(/\b(task_[a-zA-Z0-9_-]+)\b/) ??
      combined.match(/Task ID:\s*([a-zA-Z0-9_-]+)/i);
    const taskId = taskIdMatch?.[1];

    let applyNote = "";
    let diffPreview = "";

    if (taskId) {
      await ctx.updateSession({ remoteTaskId: taskId });
      const diffRes = await runCommand(this.bin, ["cloud", "diff", taskId], {
        cwd: ctx.session.cwd,
        signal: ctx.signal,
        timeoutMs: 30000,
      }).catch(() => null);
      if (diffRes?.code === 0 && diffRes.stdout.trim()) {
        diffPreview = diffRes.stdout.trim().slice(0, 4000);
      }

      if (shouldHydrateWorktree()) {
        await ctx.emit.thought(
          `[codex-cloud] Hydrating task ${taskId} into local worktree via \`${this.bin} cloud apply\`...\n`
        );
        const applyRes = await runCommand(this.bin, ["cloud", "apply", taskId], {
          cwd: ctx.session.cwd,
          signal: ctx.signal,
          timeoutMs: 60000,
        }).catch(() => null);
        applyNote =
          applyRes?.code === 0
            ? `Applied Codex Cloud patch (\`${taskId}\`) directly into local worktree.`
            : `Could not auto-apply (\`${applyRes?.stderr?.trim() || "unknown error"}\`). Run \`codex cloud apply ${taskId}\` manually.`;
      }
    }

    const parts = [
      execRes.stdout.trim() || `Codex Cloud task completed.`,
      ...(taskId ? ["", `- **Codex Cloud Task**: \`${taskId}\``] : []),
      ...(applyNote ? [`- **Local Worktree Sync**: ${applyNote}`] : []),
      ...(diffPreview ? ["", "<details><summary>Diff Preview</summary>", "", "```diff", diffPreview, "```", "</details>"] : []),
    ];

    await ctx.emit.message(parts.join("\n"));
    return { stopReason: "end_turn", remoteTaskId: taskId };
  }
}
