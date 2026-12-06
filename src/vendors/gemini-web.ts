import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import nodemailer from "nodemailer";
import { runCommand } from "../core/subprocess.js";
import type { ModelChoice, TurnContext, TurnResult, VendorAdapter } from "../core/types.js";
import {
  checkRemoteBranchExists,
  hydrateBranchIntoWorktree,
  inspectGitRepo,
} from "../core/worktree.js";

function splitLegacyDispatch(command: string): string[] {
  const args: string[] = [];
  let quote: "'" | '"' | undefined;
  let arg: string | undefined;
  for (let i = 0; i < command.length; i += 1) {
    const char = command[i];
    const next = command[i + 1];
    if (char === "\\" && quote !== "'" && (next === '"' || (!quote && next === "'"))) {
      arg = (arg ?? "") + next;
      i += 1;
    } else if (quote) {
      if (char === quote) quote = undefined;
      else arg = (arg ?? "") + char;
    } else if (char === '"' || char === "'") {
      quote = char;
      arg ??= "";
    } else if (/\s/.test(char)) {
      if (arg !== undefined) args.push(arg);
      arg = undefined;
    } else {
      arg = (arg ?? "") + char;
    }
  }
  if (quote) throw new Error("GEMINI_WEB_DISPATCH_CMD has an unclosed quote.");
  if (arg !== undefined) args.push(arg);
  return args;
}

export function resolveGeminiWebDispatch(env: NodeJS.ProcessEnv = process.env): { program: string; args: string[] } | undefined {
  let program = env.GEMINI_WEB_DISPATCH_PROGRAM?.trim();
  let args: string[] = [];
  const configuredArgs = env.GEMINI_WEB_DISPATCH_ARGS?.trim();
  if (program) {
    if (configuredArgs) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(configuredArgs);
      } catch {
        throw new Error("GEMINI_WEB_DISPATCH_ARGS must be a JSON array of strings.");
      }
      if (!Array.isArray(parsed) || !parsed.every((arg) => typeof arg === "string")) {
        throw new Error("GEMINI_WEB_DISPATCH_ARGS must be a JSON array of strings.");
      }
      args = parsed;
    }
  } else {
    if (configuredArgs) throw new Error("GEMINI_WEB_DISPATCH_ARGS requires GEMINI_WEB_DISPATCH_PROGRAM.");
    const legacy = env.GEMINI_WEB_DISPATCH_CMD?.trim();
    if (!legacy) return undefined;
    [program, ...args] = splitLegacyDispatch(legacy);
  }

  if (!program?.trim() || [program, ...args].some((arg) => arg.includes("\0"))) {
    throw new Error("Gemini Web dispatch requires a nonempty program and arguments without NUL characters.");
  }
  if (process.platform === "win32" && /\.(?:cmd|bat)$/i.test(program)) {
    throw new Error("Gemini Web dispatch requires a Windows executable. For a Node script, configure node.exe as the program and put the script path in the arguments.");
  }
  return { program, args };
}

/**
 * Gemini Web Official-Compliant ACP Adapter (Zero Reverse Engineering / Zero Cookie Scraping!).
 *
 * Architecture:
 * 1. Dispatches a structured trigger email (`[T3-GEMINI-TASK] <taskId>`) to your own Gmail
 *    using SMTP (Gmail App Password) or a custom dispatch program.
 * 2. Your official Gemini Email-Based Scheduled Action wakes up automatically in the cloud,
 *    consuming your generous Gemini Web (Google AI Pro/Ultra) quota + cloud Linux sandbox +
 *    parallel subagents.
 * 3. Inside Gemini Web, the schedule prompt instructs Gemini to:
 *    - Optionally call your connected T3 Code MCP (`t3_thread_read`) to pull thread context;
 *    - Execute deep research / architecture review / code implementation in its cloud VM;
 *    - Deliver results via ANY of 3 zero-friction channels:
 *      (a) Push branch `gemini/<taskId>` (and optional `.cloud-acp/results/<taskId>.md`) to GitHub/CNB;
 *      (b) Send completion signal via T3 Code MCP / local webhook `POST /callback/<taskId>`;
 *      (c) Write a local result file (when synced via drive/file sync).
 * 4. This adapter monitors webhook + git remote branch + local result file simultaneously,
 *    auto-hydrates the resulting branch into your T3 Code local Worktree, and finishes the ACP turn!
 */
export class GeminiWebAdapter implements VendorAdapter {
  readonly id = "gemini-web" as const;
  readonly displayName = "Gemini Web (Email + T3 MCP Bridge)";
  readonly version = "0.1.0";
  readonly capabilities = {
    loadSession: true,
    resumeSession: true,
    supportsStreamingThought: true,
    supportsWorktreeHydration: true,
    supportsFollowUp: false,
  };

  defaultModel(): string {
    return process.env.GEMINI_WEB_DEFAULT_MODEL || "gemini-web-pro";
  }

  async listModels(): Promise<ModelChoice[]> {
    return [
      {
        id: "gemini-web-pro",
        name: "Gemini Web Pro (Tasks + Cloud VM)",
        description: "Official email-triggered Gemini Tasks with cloud Linux sandbox & T3 MCP",
      },
      {
        id: "gemini-web-deep-research",
        name: "Gemini Web Deep Research Mode",
        description: "Hints the Gemini schedule to fan out multi-source deep research subagents",
      },
    ];
  }

  async healthCheck(): Promise<{ ok: boolean; details: string }> {
    try {
      if (resolveGeminiWebDispatch()) return { ok: true, details: "Custom dispatch program configured." };
    } catch (err) {
      return { ok: false, details: err instanceof Error ? err.message : String(err) };
    }
    const user = process.env.GEMINI_WEB_SMTP_USER;
    const pass = process.env.GEMINI_WEB_SMTP_PASS;
    const to = process.env.GEMINI_WEB_TO_EMAIL || user;
    if (!user || !pass || !to) {
      return {
        ok: false,
        details:
          "Configure GEMINI_WEB_SMTP_USER + GEMINI_WEB_SMTP_PASS (Gmail App Password) or GEMINI_WEB_DISPATCH_PROGRAM.",
      };
    }
    return {
      ok: true,
      details: `SMTP trigger ready (${user} -> ${to}, prefix: ${this.subjectPrefix}).`,
    };
  }

  private get subjectPrefix(): string {
    return process.env.GEMINI_WEB_SUBJECT_PREFIX || "[T3-GEMINI-TASK]";
  }

  private get branchPrefix(): string {
    return process.env.GEMINI_WEB_BRANCH_PREFIX || "gemini/";
  }

  async runTurn(ctx: TurnContext): Promise<TurnResult> {
    const taskId = ctx.resumeRemoteTask
      ? ctx.session.remoteTaskId
      : `gw-${crypto.randomUUID().slice(0, 10)}`;
    if (!taskId) throw new Error("Gemini Web task ID is required to resume.");
    const gitInfo = await inspectGitRepo(ctx.session.cwd);
    const expectedBranch = (ctx.resumeRemoteTask ? ctx.session.remoteBranch : undefined) ?? `${this.branchPrefix}${taskId}`;
    const resultRelPath = `.cloud-acp/results/${taskId}.md`;
    const resultAbsPath = path.join(ctx.session.cwd, resultRelPath);
    const t3ThreadId =
      extractDirective(ctx.promptText, "t3_thread_id") ||
      process.env.GEMINI_WEB_DEFAULT_T3_THREAD_ID ||
      "";
    const callbackUrl = ctx.webhookBaseUrl
      ? `${ctx.webhookBaseUrl}/callback/${encodeURIComponent(taskId)}`
      : undefined;

    const subject = `${this.subjectPrefix} ${taskId} ${ctx.promptText.slice(0, 56).replace(/\s+/g, " ")}`;
    const envelope = {
      protocol: "cloud-acp-gemini-web/v1",
      taskId,
      sessionId: ctx.session.sessionId,
      mode: ctx.session.model,
      cwd: ctx.session.cwd,
      repo: gitInfo.ownerRepo ?? null,
      remoteUrl: gitInfo.remoteUrl ?? null,
      baseBranch: gitInfo.branch ?? "main",
      targetBranch: expectedBranch,
      resultFile: resultRelPath,
      t3ThreadId: t3ThreadId || null,
      callbackUrl: callbackUrl ?? null,
      createdAt: new Date().toISOString(),
    };

    const emailBody = [
      "=== CLOUD-ACP TASK ENVELOPE (DO NOT EDIT) ===",
      JSON.stringify(envelope, null, 2),
      "=== END ENVELOPE ===",
      "",
      "=== USER TASK PROMPT ===",
      ctx.promptText,
      "=== END PROMPT ===",
      "",
      "=== EXPECTED DELIVERY ===",
      `1. If t3ThreadId is provided, call T3 Code MCP \`t3_thread_read\` first for full context.`,
      `2. For code or markdown deliverables in this repo, commit and push to branch \`${expectedBranch}\` and write a concise summary in \`${resultRelPath}\`.`,
      `3. Optionally notify T3 Code directly via T3 MCP \`t3_thread_send\` (if t3ThreadId is set) with \`TASK_DONE:${taskId}\`.`,
    ].join("\n");

    if (!ctx.resumeRemoteTask) {
      await ctx.emit.title(`Gemini Web: ${ctx.promptText.slice(0, 48)}`);
      await ctx.emit.thought(`[gemini-web] Dispatching official email trigger \`${subject}\`...\n`);
      const health = await this.healthCheck();
      if (!health.ok) throw new Error(health.details);
      await ctx.updateSession({
        remoteTaskId: taskId,
        remoteBranch: expectedBranch,
        metadata: { lastTaskId: taskId, expectedBranch, resultRelPath },
      });
      await this.dispatchEmail({ subject, body: emailBody, envelope, signal: ctx.signal });
    }

    await ctx.emit.thought(
      [
        `[gemini-web] Waiting for Gemini Web Tasks to complete \`${taskId}\`.`,
        `  - Expected Git branch: \`${expectedBranch}\``,
        `  - Expected result file: \`${resultRelPath}\``,
        ...(callbackUrl ? [`  - Local webhook callback: \`${callbackUrl}\``] : []),
        "",
      ].join("\n")
    );

    const timeoutMs = Number(process.env.GEMINI_WEB_TIMEOUT_MS || 900000);
    const pollIntervalMs = Number(process.env.GEMINI_WEB_POLL_INTERVAL_MS || 15000);
    const deadline = Date.now() + timeoutMs;

    let tick = 0;
    let summaryText = "";
    let finishedBranch: string | undefined;
    let prUrl: string | undefined;
    let detectedBy: "webhook" | "git-branch" | "local-file" | "timeout" = "timeout";

    while (Date.now() < deadline) {
      if (ctx.signal.aborted) {
        return { stopReason: "cancelled", remoteTaskId: taskId };
      }

      // Detector 1: Local result file (e.g., synced or written directly)
      const localResult = await readFileIfExists(resultAbsPath);
      if (localResult !== null) {
        summaryText = localResult;
        detectedBy = "local-file";
        break;
      }

      // Detector 2: Remote Git branch pushed by Gemini's cloud Linux sandbox
      if (gitInfo.isGitRepo && gitInfo.remoteUrl) {
        const branchCheck = await checkRemoteBranchExists(ctx.session.cwd, expectedBranch);
        if (branchCheck.exists) {
          finishedBranch = expectedBranch;
          detectedBy = "git-branch";
          break;
        }
      }

      tick += 1;
      if (tick % 2 === 0) {
        const elapsedSec = Math.round((tick * pollIntervalMs) / 1000);
        await ctx.emit.thought(
          `[gemini-web] Still waiting on Gemini Web task \`${taskId}\` (${elapsedSec}s elapsed)...\n`
        );
      }

      // Detector 3: Webhook wakeup (or sleep for pollIntervalMs)
      if (ctx.waitForWebhook) {
        const wh = await ctx.waitForWebhook(taskId, pollIntervalMs, ctx.signal);
        if (wh) {
          if (wh.status === "failed") {
            throw new Error(wh.summary || `Gemini Web task ${taskId} reported failure via webhook.`);
          }
          summaryText = wh.summary || "";
          finishedBranch = wh.branch || expectedBranch;
          prUrl = wh.prUrl;
          detectedBy = "webhook";
          break;
        }
      } else {
        await sleep(pollIntervalMs, ctx.signal);
      }
    }

    if (ctx.signal.aborted) {
      return { stopReason: "cancelled", remoteTaskId: taskId };
    }

    let hydrationNote = "";
    if (finishedBranch && gitInfo.isGitRepo) {
      await ctx.emit.thought(
        `[gemini-web] Hydrating remote branch \`${finishedBranch}\` into local worktree...\n`
      );
      const h = await hydrateBranchIntoWorktree(ctx.session.cwd, finishedBranch);
      hydrationNote = h.diffStat ? `${h.note}\n\`\`\`\n${h.diffStat}\n\`\`\`` : h.note;

      // Re-check result markdown file after hydrating branch
      if (!summaryText) {
        const hydratedSummary = await readFileIfExists(resultAbsPath);
        if (hydratedSummary) summaryText = hydratedSummary;
      }
    }

    if (detectedBy === "timeout") {
      if (ctx.beforeRemoteSubmit) {
        throw new Error(`Gemini Web task ${taskId} timed out after ${timeoutMs} ms.`);
      }
      await ctx.emit.message(
        [
          `[Gemini Web] Task \`${taskId}\` was dispatched via email (\`${subject}\`) but did not finish within ${Math.round(timeoutMs / 1000)}s.`,
          `- It may still be running in Gemini Web Tasks.`,
          `- When Gemini pushes branch \`${expectedBranch}\`, run \`git fetch origin ${expectedBranch}\` or resume this session.`,
        ].join("\n")
      );
      return { stopReason: "end_turn", remoteTaskId: taskId, remoteBranch: expectedBranch };
    }

    const responseLines = [
      summaryText.trim() || `Gemini Web completed task \`${taskId}\` (detected via ${detectedBy}).`,
      "",
      `- **Gemini Web Task**: \`${taskId}\` (via ${detectedBy})`,
      ...(finishedBranch ? [`- **Remote Branch**: \`${finishedBranch}\``] : []),
      ...(prUrl ? [`- **Pull Request**: ${prUrl}`] : []),
      ...(hydrationNote ? [`- **Local Worktree Sync**: ${hydrationNote}`] : []),
    ];

    await ctx.emit.message(responseLines.join("\n"));
    return {
      stopReason: "end_turn",
      remoteTaskId: taskId,
      remoteBranch: finishedBranch,
      remoteUrl: prUrl,
    };
  }

  private async dispatchEmail(input: {
    subject: string;
    body: string;
    envelope: Record<string, unknown>;
    signal: AbortSignal;
  }): Promise<void> {
    const dispatch = resolveGeminiWebDispatch();
    if (dispatch) {
      const res = await runCommand(dispatch.program, dispatch.args, {
        shell: false,
        stdin: JSON.stringify({ subject: input.subject, body: input.body, envelope: input.envelope }),
        signal: input.signal,
        timeoutMs: 30000,
      });
      if (res.code !== 0) {
        throw new Error(
          `Gemini Web dispatch program failed (exit ${res.code}): ${res.stderr || res.stdout}`
        );
      }
      return;
    }

    const host = process.env.GEMINI_WEB_SMTP_HOST || "smtp.gmail.com";
    const port = Number(process.env.GEMINI_WEB_SMTP_PORT || 465);
    const secure = (process.env.GEMINI_WEB_SMTP_SECURE || "true").toLowerCase() !== "false";
    const user = process.env.GEMINI_WEB_SMTP_USER?.trim();
    const pass = process.env.GEMINI_WEB_SMTP_PASS?.trim();
    const to = process.env.GEMINI_WEB_TO_EMAIL?.trim() || user;

    if (!user || !pass || !to) {
      throw new Error(
        "Gemini Web adapter requires GEMINI_WEB_SMTP_USER + GEMINI_WEB_SMTP_PASS (Gmail App Password) or GEMINI_WEB_DISPATCH_PROGRAM."
      );
    }

    const transporter = nodemailer.createTransport({
      host,
      port,
      secure,
      auth: { user, pass },
    });

    await transporter.sendMail({
      from: user,
      to,
      subject: input.subject,
      text: input.body,
    });
  }
}

function extractDirective(prompt: string, key: string): string | undefined {
  const re = new RegExp(`(?:^|\\s)${key}\\s*[:=]\\s*([a-zA-Z0-9._:-]+)`, "i");
  return prompt.match(re)?.[1];
}

async function readFileIfExists(filePath: string): Promise<string | null> {
  try {
    return await fs.readFile(filePath, "utf8");
  } catch {
    return null;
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
