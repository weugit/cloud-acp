import { setTimeout as sleep } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import { runCommand } from "../core/subprocess.js";
import type { ModelChoice, TurnContext, TurnResult, VendorAdapter } from "../core/types.js";
import { shouldHydrateWorktree } from "../core/worktree.js";
import { runVendorCli } from "../setup/cli-login.js";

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

  constructor(private readonly run: typeof runCommand = (_bin, args, options) =>
    runVendorCli("codex-cloud", args, options)) {}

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
    const envId = process.env.CODEX_CLOUD_ENV_ID?.trim();
    if (!envId) {
      return { ok: false, details: "Set CODEX_CLOUD_ENV_ID to provide the required --env value." };
    }
    try {
      const result = await this.run(this.bin, ["cloud", "list", "--env", envId, "--limit", "1", "--json"],
        { timeoutMs: 8000 });
      return result.code === 0 && !result.timedOut
        ? { ok: true, details: "Codex Cloud responded to the task-list request." }
        : { ok: false, details: "Codex Cloud request failed. Check sign-in, network and CODEX_CLOUD_ENV_ID." };
    } catch {
      return { ok: false, details: "Install Codex CLI or configure CODEX_CLI_BIN." };
    }
  }

  private async submit(ctx: TurnContext, timeoutMs: number): Promise<string | undefined> {
    const envId = process.env.CODEX_CLOUD_ENV_ID?.trim();
    if (!envId) {
      throw new Error("Set CODEX_CLOUD_ENV_ID to provide the required --env value.");
    }
    await ctx.emit.title(`Codex Cloud: ${ctx.promptText.slice(0, 48)}`);
    await ctx.emit.thought(
      `[codex-cloud] Submitting remote cloud task via \`${this.bin} cloud exec\`...\n`
    );

    const args = ["cloud", "exec", "--env", envId];
    if (process.env.CODEX_CLOUD_ATTEMPTS) {
      args.push("--attempts", process.env.CODEX_CLOUD_ATTEMPTS);
    }
    args.push("-");

    await ctx.beforeRemoteSubmit?.();
    const execRes = await this.run(this.bin, args, {
      cwd: ctx.session.cwd,
      signal: ctx.signal,
      stdin: ctx.promptText,
      timeoutMs,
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

    const combined = `${execRes.stdout}\n${execRes.stderr}`;
    const taskIdMatch =
      combined.match(/\/codex\/tasks\/([a-zA-Z0-9_-]+)/) ??
      combined.match(/^Task ID:\s*([a-zA-Z0-9_-]+)/im) ??
      combined.match(/^\s*(task_[a-zA-Z0-9_-]+)\s*$/m);
    const taskId = taskIdMatch?.[1];
    if (taskId) await ctx.updateSession({ remoteTaskId: taskId });
    if (execRes.aborted) return taskId;
    if (execRes.timedOut) throw new Error(`Codex Cloud submission timed out after ${timeoutMs} ms.`);
    if (execRes.code !== 0) {
      throw new Error(
        `\`${this.bin} cloud exec\` exited with code ${execRes.code}:\n${execRes.stderr || execRes.stdout}`
      );
    }
    if (!taskId) throw new Error("Codex Cloud did not return a task ID after submission.");
    return taskId;
  }

  async runTurn(ctx: TurnContext): Promise<TurnResult> {
    const timeoutMs = positiveDuration(process.env.CODEX_CLOUD_TIMEOUT_MS, 1800000);
    const taskId = ctx.resumeRemoteTask ? ctx.session.remoteTaskId : await this.submit(ctx, timeoutMs);
    if (ctx.signal.aborted) return { stopReason: "cancelled", remoteTaskId: taskId };
    if (!taskId) throw new Error("Codex Cloud task ID is required to resume.");
    const status = await this.waitForCompletion(ctx, taskId, timeoutMs);
    if (!status || ctx.signal.aborted) return { stopReason: "cancelled", remoteTaskId: taskId };

    let applyNote = "";
    let diffPreview = "";

    const diffRes = await this.run(this.bin, ["cloud", "diff", taskId], {
      cwd: ctx.session.cwd,
      signal: ctx.signal,
      timeoutMs: 30000,
    });
    if (diffRes.aborted || ctx.signal.aborted) return { stopReason: "cancelled", remoteTaskId: taskId };
    if (diffRes.timedOut) throw new Error(`Codex Cloud diff for ${taskId} timed out.`);
    if (diffRes.code === 0) {
      diffPreview = diffRes.stdout.trim().slice(0, 4000);
    } else {
      applyNote = `Could not retrieve the diff for \`${taskId}\`: ${diffRes.stderr.trim() || diffRes.stdout.trim() || `exit code ${diffRes.code}`}.`;
    }

    if (diffRes.code === 0 && shouldHydrateWorktree() && status !== "APPLIED") {
      await ctx.emit.thought(
        `[codex-cloud] Hydrating task ${taskId} into local worktree via \`${this.bin} cloud apply\`...\n`
      );
      const applyRes = await this.run(this.bin, ["cloud", "apply", taskId], {
        cwd: ctx.session.cwd,
        signal: ctx.signal,
        timeoutMs: 60000,
      });
      if (applyRes.aborted || ctx.signal.aborted) return { stopReason: "cancelled", remoteTaskId: taskId };
      if (applyRes.timedOut) throw new Error(`Codex Cloud apply for ${taskId} timed out.`);
      applyNote =
        applyRes.code === 0
          ? `Applied Codex Cloud patch (\`${taskId}\`) directly into local worktree.`
          : `Could not auto-apply (\`${applyRes.stderr.trim() || applyRes.stdout.trim() || `exit code ${applyRes.code}`}\`). Run \`codex cloud apply ${taskId}\` manually.`;
    }

    const parts = [
      "Codex Cloud task completed.",
      "",
      `- **Codex Cloud Task**: \`${taskId}\``,
      ...(applyNote ? [`- **Local Worktree Sync**: ${applyNote}`] : []),
      ...(diffPreview ? ["", "<details><summary>Diff Preview</summary>", "", "```diff", diffPreview, "```", "</details>"] : []),
    ];

    await ctx.emit.message(parts.join("\n"));
    return { stopReason: "end_turn", remoteTaskId: taskId };
  }

  private async waitForCompletion(ctx: TurnContext, taskId: string, timeoutMs: number): Promise<string | undefined> {
    const pollIntervalMs = positiveDuration(process.env.CODEX_CLOUD_POLL_INTERVAL_MS, 5000);
    const deadline = Date.now() + timeoutMs;
    while (!ctx.signal.aborted && Date.now() < deadline) {
      const result = await this.run(this.bin, ["cloud", "status", taskId], {
        cwd: ctx.session.cwd,
        signal: ctx.signal,
        timeoutMs: Math.max(1, Math.min(30000, deadline - Date.now())),
      });
      if (result.aborted || ctx.signal.aborted) return;
      if (result.timedOut) break;
      const output = stripVTControlCharacters(result.stdout).trim();
      const status = (output.match(/^\[([\w-]+)\]/) ?? output.match(/^Status:\s*([\w-]+)/im))?.[1].toUpperCase();
      // Codex reports PENDING, APPLIED and ERROR with exit code 1.
      if (status && ["READY", "COMPLETED", "SUCCEEDED", "APPLIED"].includes(status)) return status;
      if (status && ["ERROR", "FAILED", "CANCELLED", "CANCELED", "EXPIRED"].includes(status)) {
        throw new Error(`Codex Cloud task ${taskId} ended with status ${status}: ${output}`);
      }
      if (!status || !["PENDING", "RUNNING", "QUEUED", "IN_PROGRESS"].includes(status)) {
        throw new Error(`Could not read Codex Cloud status for ${taskId} (exit code ${result.code}): ${result.stderr.trim() || output}`);
      }
      const remaining = deadline - Date.now();
      if (remaining > 0) {
        await sleep(Math.min(remaining, pollIntervalMs), undefined, { signal: ctx.signal }).catch((err) => {
          if (!ctx.signal.aborted) throw err;
        });
      }
    }
    if (!ctx.signal.aborted) throw new Error(`Codex Cloud task ${taskId} timed out after ${timeoutMs} ms.`);
  }
}
function positiveDuration(value: string | undefined, fallback: number): number {
  const ms = Number(value);
  return Number.isFinite(ms) && ms >= 1 ? ms : fallback;
}
