import type { ModelChoice, TurnContext, TurnResult, VendorAdapter } from "../core/types.js";

/**
 * Zero-credential built-in mock cloud vendor for instant local testing in
 * T3 Code, DeepSeek Harness, Orca, OpenHands, and automated CI tests.
 */
export class MockCloudAdapter implements VendorAdapter {
  readonly id = "mock" as const;
  readonly displayName = "Mock Cloud (Test)";
  readonly version = "0.1.0";
  readonly capabilities = {
    loadSession: true,
    resumeSession: true,
    supportsStreamingThought: true,
    supportsWorktreeHydration: false,
    supportsFollowUp: true,
  };

  async listModels(): Promise<ModelChoice[]> {
    return [
      { id: "mock-cloud-fast", name: "Mock Cloud Fast", description: "Instant simulated cloud turn" },
      { id: "mock-cloud-pro", name: "Mock Cloud Pro", description: "Simulated multi-step reasoning" },
    ];
  }

  defaultModel(): string {
    return "mock-cloud-fast";
  }

  async healthCheck(): Promise<{ ok: boolean; details: string }> {
    return { ok: true, details: "Built-in mock vendor is always ready." };
  }

  async runTurn(ctx: TurnContext): Promise<TurnResult> {
    const turnCount = Number(ctx.session.metadata.mockTurns ?? 0) + 1;
    await ctx.updateSession({
      remoteTaskId: ctx.session.remoteTaskId ?? `mock_task_${ctx.session.sessionId}`,
      metadata: { mockTurns: turnCount },
    });

    await ctx.emit.title(`Mock Cloud: ${ctx.promptText.slice(0, 48)}`);
    await ctx.emit.thought(
      `[mock-cloud] Dispatching turn #${turnCount} on model ${ctx.session.model} for cwd=${ctx.session.cwd}\n`
    );

    if (ctx.signal.aborted) {
      return { stopReason: "cancelled" };
    }

    await ctx.emit.message(
      [
        `[Mock Cloud Response — Turn #${turnCount}]`,
        `- Model: \`${ctx.session.model}\``,
        `- Session: \`${ctx.session.sessionId}\``,
        `- Remote Task: \`${ctx.session.remoteTaskId ?? `mock_task_${ctx.session.sessionId}`}\``,
        `- Received prompt: ${ctx.promptText}`,
      ].join("\n")
    );

    return {
      stopReason: "end_turn",
      remoteTaskId: `mock_task_${ctx.session.sessionId}`,
    };
  }
}
