/**
 * T3 Code Durable Workflow: Multi-Cloud Research -> Parallel Build/Review -> Mobile Approval
 *
 * Place at: C:\Users\wz\.t3\workflows\multicloud-pipeline.ts
 * Enable:   Settings -> Labs -> Workflows
 *
 * Strictly follows T3 Code Effect v4 workflow rules:
 * - Zero `import` from `effect` or `T3` (injected as globals)
 * - Zero synchronous Node calls (avoids Windows Issue #46408 event loop stall)
 * - Replace instanceId values below with the actual IDs from `t3_thread_configure` / Settings
 */

const { workflow, agent, ask, title, stop } = T3;

const InputSchema = Schema.Struct({
  project: Schema.String,
  task: Schema.String,
  geminiInstanceId: Schema.String,
  cursorInstanceId: Schema.String,
  codexInstanceId: Schema.String,
});

const ResearchOutput = Schema.Struct({
  planSummary: Schema.String,
  filesToTouch: Schema.Array(Schema.String),
  risks: Schema.Array(Schema.String),
});

const ReviewOutput = Schema.Struct({
  approved: Schema.Boolean,
  p0Issues: Schema.Array(Schema.String),
  summary: Schema.String,
});

workflow(
  "multicloud-pipeline",
  {
    version: 1,
    payload: InputSchema,
  },
  Effect.fn(function* (input) {
    yield* title(`Multi-Cloud: ${input.task.slice(0, 60)}`);

    // Stage 1: Use Gemini Web (Email + T3 MCP) for deep research & architecture spec
    const research = yield* agent("research", {
      project: input.project,
      model: { instanceId: input.geminiInstanceId, model: "gemini-web-deep-research" },
      workspace: { type: "worktree", baseRef: "origin/main", startFromOrigin: true },
      timeout: "30 minutes",
      brief: [
        `Perform a thorough architecture & risk analysis for this task (do NOT modify production code yet):`,
        input.task,
      ].join("\n\n"),
      returns: ResearchOutput,
    });

    // Stage 2: Parallel execution — Cursor Cloud builds, Codex Cloud prepares strict test/review checklist
    const [impl, reviewPrep] = yield* Effect.all(
      [
        agent.try("cursor-build", {
          project: input.project,
          model: { instanceId: input.cursorInstanceId, model: "auto" },
          workspace: { type: "worktree", baseRef: "origin/main", startFromOrigin: true },
          timeout: "45 minutes",
          brief: [
            `Implement the following task according to this approved plan:`,
            input.task,
            `Plan: ${research.value.planSummary}`,
            `Files: ${research.value.filesToTouch.join(", ")}`,
          ].join("\n\n"),
        }),
        agent.try("codex-audit", {
          project: input.project,
          model: { instanceId: input.codexInstanceId, model: "codex-cloud-default" },
          workspace: { type: "worktree", baseRef: "origin/main", startFromOrigin: true },
          timeout: "30 minutes",
          brief: [
            `Audit edge cases, security risks, and propose a strict verification checklist for:`,
            input.task,
            `Known risks: ${research.value.risks.join("; ")}`,
          ].join("\n\n"),
          returns: ReviewOutput,
        }),
      ],
      { concurrency: 2 }
    );

    // Fallback to Codex Cloud if Cursor Cloud failed or hit quota
    if (impl.outcome === "failed") {
      const fallback = yield* agent.try("codex-fallback-build", {
        project: input.project,
        model: { instanceId: input.codexInstanceId, model: "codex-cloud-default" },
        workspace: { type: "worktree", baseRef: "origin/main", startFromOrigin: true },
        timeout: "45 minutes",
        brief: `Cursor Cloud failed (${impl.reason}). Please implement:\n\n${input.task}\n\nPlan:\n${research.value.planSummary}`,
      });
      if (fallback.outcome === "failed") {
        return yield* stop(`Both Cursor Cloud and Codex Cloud failed: ${fallback.reason}`);
      }
    }

    // Stage 3: Push multiple-choice approval card to your phone / desktop T3 Code
    const decision = yield* ask("human-review", {
      title: "Multi-cloud build & audit ready. Next action?",
      choices: ["open-pr", "revise-in-thread", "discard"],
      data: {
        plan: research.value.planSummary,
        audit: reviewPrep.outcome === "done" ? reviewPrep.value : { note: reviewPrep.reason },
      },
      timeout: "3 days",
    });

    if (Option.isNone(decision) || decision.value.choice === "discard") {
      return yield* stop("User discarded or approval timed out.");
    }

    return {
      choice: decision.value.choice,
      plan: research.value.planSummary,
    };
  })
);
