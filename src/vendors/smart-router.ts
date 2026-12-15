import { createHash } from "node:crypto";
import { pruneStaleRoutedPending, SessionLedger } from "../core/ledger.js";
import { RemoteSubmissionRejected } from "../core/types.js";
import type {
  ModelChoice,
  SessionRecord,
  TurnContext,
  TurnResult,
  VendorAdapter,
  VendorId,
} from "../core/types.js";

type RemoteFields = Pick<SessionRecord, "remoteTaskId" | "remoteBranch" | "remoteUrl">;
type RoutedTask = RemoteFields & {
  vendor: VendorId;
  metadata: SessionRecord["metadata"];
  updatedAt?: string;
};

function remoteFields(task?: RemoteFields): RemoteFields {
  return {
    remoteTaskId: task?.remoteTaskId,
    remoteBranch: task?.remoteBranch,
    remoteUrl: task?.remoteUrl,
  };
}

/**
 * Virtual Meta-Provider: Quota-Aware & Intent-Aware Multi-Cloud Smart Router.
 *
 * Inspects prompt intent, checks vendor health + local cooldown ledger (from prior 429 /
 * quota-exhausted failures), routes to the best available cloud vendor, and automatically
 * falls back to the next healthy cloud on failure!
 */
export class SmartRouterAdapter implements VendorAdapter {
  readonly id = "smart-router" as const;
  readonly displayName = "Smart Cloud Router (Auto-Fallback)";
  readonly version = "0.1.0";
  readonly capabilities = {
    loadSession: true,
    resumeSession: true,
    supportsStreamingThought: true,
    supportsWorktreeHydration: true,
    supportsFollowUp: true,
  };

  constructor(
    private readonly candidates: Map<VendorId, VendorAdapter>,
    private readonly ledger: SessionLedger
  ) {}

  defaultModel(): string {
    return "auto-intent";
  }

  async listModels(): Promise<ModelChoice[]> {
    return [
      {
        id: "auto-intent",
        name: "Auto (Intent + Quota Aware)",
        description: "Routes UI->Cursor, Review/Backend->Codex, Spec->Kiro, Research->Gemini Web, Sandbox->OpenHands",
      },
      {
        id: "cost-saver",
        name: "Cost Saver (Gemini Web / OpenHands First)",
        description: "Prefers Gemini Web & OpenHands free cloud sandbox before paid cloud quotas",
      },
      {
        id: "coding-max",
        name: "Coding Max (Cursor / Codex / Kiro First)",
        description: "Prefers top coding clouds with automatic fallback on rate limits",
      },
    ];
  }

  async healthCheck(): Promise<{ ok: boolean; details: string }> {
    const checks = await Promise.all([...this.candidates].map(async ([id, adapter]) =>
      (await adapter.healthCheck()).ok ? id : undefined
    ));
    const ready = checks.filter((id) => id !== undefined);
    return ready.length > 0
      ? { ok: true, details: `Smart Router ready with healthy backends: ${ready.join(", ")}` }
      : { ok: false, details: "No healthy underlying cloud vendors configured yet." };
  }

  async runTurn(ctx: TurnContext): Promise<TurnResult> {
    const promptKey = createHash("sha256").update(ctx.promptText).digest("hex");
    const pending = { ...(ctx.session.metadata.routedPending as Record<string, RoutedTask> | undefined) };
    const healedSession: SessionRecord = {
      ...ctx.session,
      metadata: { ...ctx.session.metadata, routedPending: pending },
    };
    if (pruneStaleRoutedPending(healedSession)) {
      await ctx.updateSession({ metadata: { routedPending: { ...pending } } });
    }
    const retry = pending[promptKey];
    const previous = ctx.session.metadata.routedRemote as RoutedTask | undefined;
    if (retry && !retry.remoteTaskId) {
      throw new Error(`Cannot verify the previous submission to ${retry.vendor}: no remote task ID was returned. Check that backend before submitting again.`);
    }
    if (retry && !this.candidates.has(retry.vendor)) {
      throw new Error(`Backend ${retry.vendor} is unavailable for pending task ${retry.remoteTaskId}.`);
    }
    const ordered = retry ? [retry.vendor] : await this.rankCandidates(ctx.promptText, ctx.session.model);
    if (ordered.length === 0) {
      throw new Error(
        "Smart Router found no healthy cloud vendor. Run `cloud-acp doctor` to verify credentials."
      );
    }

    const errors: string[] = [];
    const cooldownMs = Number(process.env.SMART_ROUTER_COOLDOWN_MS || 300000);

    for (const targetId of ordered) {
      if (ctx.signal.aborted) return { stopReason: "cancelled" };
      const adapter = this.candidates.get(targetId);
      if (!adapter) continue;

      await ctx.emit.thought(
        `[smart-router] Routing turn to \`${targetId}\` (strategy: ${ctx.session.model})...\n`
      );

      const binding = retry ?? (previous?.vendor === targetId && adapter.capabilities.supportsFollowUp ? previous : undefined);
      const routedSession: SessionRecord = {
        ...ctx.session,
        ...remoteFields(binding),
        vendor: targetId,
        model: adapter.defaultModel(),
        metadata: { ...binding?.metadata },
      };
      let submitting = Boolean(retry);
      let accepted = Boolean(retry);
      const checkpoint = async (finished: boolean) => {
        const task: RoutedTask = {
          ...remoteFields(routedSession),
          vendor: targetId,
          metadata: routedSession.metadata,
        };
        if (finished) delete pending[promptKey];
        else if (submitting) pending[promptKey] = { ...task, updatedAt: new Date().toISOString() };
        const bind = finished || accepted;
        await ctx.updateSession({
          ...(bind ? remoteFields(task) : {}),
          metadata: {
            ...(bind ? { routedRemote: task, lastRoutedVendor: targetId } : {}),
            routedPending: { ...pending },
          },
        });
      };

      try {
        const result = await adapter.runTurn({
          ...ctx,
          session: routedSession,
          resumeRemoteTask: Boolean(retry),
          beforeRemoteSubmit: async () => {
            submitting = true;
            await checkpoint(false);
          },
          updateSession: async (patch) => {
            Object.assign(routedSession, { ...patch, metadata: { ...routedSession.metadata, ...patch.metadata } });
            if (patch.remoteTaskId) {
              accepted = true;
              submitting = true;
            }
            await checkpoint(false);
            return routedSession;
          },
        });
        routedSession.remoteTaskId = result.remoteTaskId ?? routedSession.remoteTaskId;
        routedSession.remoteBranch = result.remoteBranch ?? routedSession.remoteBranch;
        routedSession.remoteUrl = result.remoteUrl ?? routedSession.remoteUrl;
        if (result.remoteTaskId) {
          accepted = true;
          submitting = true;
        }
        await checkpoint(result.stopReason !== "cancelled");
        return { ...result, ...remoteFields(routedSession) };
      } catch (err) {
        if (accepted || (submitting && !(err instanceof RemoteSubmissionRejected))) throw err;
        if (submitting || Object.hasOwn(pending, promptKey)) {
          delete pending[promptKey];
          submitting = false;
          await checkpoint(false);
        }
        if (ctx.signal.aborted) return { stopReason: "cancelled" };
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(`${targetId}: ${msg}`);
        const isQuota = /429|quota|rate.?limit|limit exceeded|insufficient/i.test(msg);
        if (isQuota) {
          await this.ledger.setVendorCooldown(targetId, Date.now() + cooldownMs, msg);
        }
        await ctx.emit.thought(
          `[smart-router] \`${targetId}\` failed (${isQuota ? "quota/rate-limit -> cooldown set" : "error"}). Trying next fallback...\n`
        );
      }
    }

    throw new Error(`All routed cloud vendors failed:\n- ${errors.join("\n- ")}`);
  }

  private async rankCandidates(promptText: string, mode: string): Promise<VendorId[]> {
    const envOrder = (
      process.env.SMART_ROUTER_FALLBACK_ORDER ||
      "cursor-cloud,codex-cloud,kiro-cloud,antigravity-cloud,gemini-web,openhands-cloud"
    )
      .split(",")
      .map((s) => s.trim() as VendorId)
      .filter((id) => this.candidates.has(id));

    let preferred: VendorId[] = [...envOrder];

    if (mode === "cost-saver") {
      preferred = prioritize(["gemini-web", "openhands-cloud", ...envOrder]);
    } else if (mode === "coding-max") {
      preferred = prioritize(["cursor-cloud", "codex-cloud", "kiro-cloud", "antigravity-cloud", ...envOrder]);
    } else {
      // Intent heuristics for "auto-intent"
      const lower = promptText.toLowerCase();
      if (/调研|research|综述|对比|分析报告|竞品|文档|architecture review|deep dive/i.test(lower)) {
        preferred = prioritize(["gemini-web", "antigravity-cloud", ...envOrder]);
      } else if (/ui|css|页面|前端|浏览器|录屏|screenshot|frontend|browser/i.test(lower)) {
        preferred = prioritize(["cursor-cloud", "antigravity-cloud", ...envOrder]);
      } else if (/review|审查|单测|test|安全|bug|算法|refactor/i.test(lower)) {
        preferred = prioritize(["codex-cloud", "kiro-cloud", ...envOrder]);
      } else if (/spec|需求文档|重构|多模块|设计文档/i.test(lower)) {
        preferred = prioritize(["kiro-cloud", "codex-cloud", ...envOrder]);
      } else if (/docker|容器|沙箱|依赖安装|linux|cve|维护/i.test(lower)) {
        preferred = prioritize(["openhands-cloud", "gemini-web", ...envOrder]);
      }
    }

    const cooldowns = await this.ledger.getVendorCooldowns();
    const now = Date.now();
    const healthy: VendorId[] = [];
    const cooling: VendorId[] = [];

    for (const id of preferred) {
      const adapter = this.candidates.get(id);
      if (!adapter) continue;
      const check = await adapter.healthCheck();
      if (!check.ok) continue;
      const cd = cooldowns[id];
      if (cd && cd.until > now) {
        cooling.push(id);
      } else {
        healthy.push(id);
      }
    }

    return [...healthy, ...cooling];
  }
}

function prioritize(ids: VendorId[]): VendorId[] {
  return Array.from(new Set(ids));
}
