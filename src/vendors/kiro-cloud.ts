import { runCommand } from "../core/subprocess.js";
import {
  RemoteSubmissionRejected,
  type ModelChoice,
  type SessionRecord,
  type TurnContext,
  type TurnResult,
  type VendorAdapter,
} from "../core/types.js";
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

  constructor(
    private readonly run: typeof runCommand = (_bin, args, options) =>
      runVendorCli("kiro-cloud", args, options)
  ) {}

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
      const result = await this.run(this.bin, ["whoami", "--format", "json"], { timeoutMs: 8000 });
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

    let observedSessionId: string | undefined;
    let observedBranch: string | undefined;
    let lastPersistedSessionId: string | undefined;
    let lastPersistedBranch: string | undefined;
    let persistError: unknown;
    let persist = Promise.resolve();

    const schedulePersist = (patch: Partial<SessionRecord>) => {
      persist = persist
        .then(() => ctx.updateSession(patch))
        .then(
          () => undefined,
          (err) => {
            persistError ??= err;
          }
        );
    };

    const observeLine = (line: string) => {
      if (!line.trim()) return;
      if (!/^\s*error:/i.test(line)) {
        const sessMatch = line.match(/\b(sess_[a-zA-Z0-9_-]+)\b/);
        if (sessMatch?.[1]) observedSessionId = sessMatch[1];
      }
      const branchMatch = line.match(/\b(kiro\/[a-zA-Z0-9._/-]+)\b/);
      if (branchMatch?.[1]) observedBranch = branchMatch[1];

      if (
        observedSessionId &&
        (observedSessionId !== lastPersistedSessionId || observedBranch !== lastPersistedBranch)
      ) {
        lastPersistedSessionId = observedSessionId;
        lastPersistedBranch = observedBranch;
        schedulePersist({
          remoteTaskId: observedSessionId,
          remoteBranch: observedBranch ?? ctx.session.remoteBranch,
        });
      }
    };

    let res;
    try {
      res = await this.run(this.bin, args, {
        cwd: ctx.session.cwd,
        stdin: ctx.promptText,
        signal: ctx.signal,
        timeoutMs: Number(process.env.KIRO_CLOUD_TIMEOUT_MS || 1800000),
        onStdoutLine: (line) => {
          observeLine(line);
        },
        onStderrLine: (line) => {
          observeLine(line);
          if (line.trim()) void ctx.emit.thought(`[kiro-cloud] ${line}\n`);
        },
      });
      for (const line of `${res.stdout}\n${res.stderr}`.split(/\r?\n/)) {
        observeLine(line);
      }
    } finally {
      await persist;
    }
    if (persistError) throw persistError;

    if (res.aborted) return { stopReason: "cancelled", remoteTaskId: observedSessionId };
    if (res.timedOut) throw new Error(`Kiro Cloud session ${observedSessionId ?? ""} timed out.`);
    if (res.code !== 0) {
      const msg = `\`${this.bin}\` exited with code ${res.code}:\n${res.stderr || res.stdout}`;
      if (!observedSessionId) throw new RemoteSubmissionRejected(msg);
      throw new Error(msg);
    }

    const remoteTaskId = observedSessionId ?? ctx.session.remoteTaskId;
    const remoteBranch = observedBranch ?? ctx.session.remoteBranch;
    if (observedBranch && observedBranch !== lastPersistedBranch) {
      await ctx.updateSession({ remoteTaskId, remoteBranch });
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
