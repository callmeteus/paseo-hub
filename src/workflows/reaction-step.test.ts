import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, it } from "vitest";
import { createMemoryDatabase } from "../db/memory.js";
import { createUnlimitedEntitlementsService } from "../entitlements/test-utils.js";
import { createActiveProjectConfiguration } from "../test-utils/project-configuration.js";
import { createDurableWorkflowHandler } from "./engine.js";

const MARKS = {
  resolved: "white_check_mark",
  pending: "hourglass_flowing_sand",
  failed: "x",
};

describe("workflow reaction step", () => {
  it("applies the declared outcome without launching an agent", async () => {
    const calls: Array<{
      outputContext: unknown;
      outcome?: string;
      marks: Readonly<Record<string, string>>;
    }> = [];

    const { database, triggerRunId, engine, organizationId } = await createRunWithReactionStep(
      "resolved",
      {
        reactSlackMessage: async (outputContext, reaction) => {
          calls.push({ outputContext, ...reaction });
        },
      },
    );

    await engine.processAvailable();
    await engine.stop();

    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.outcome, "resolved");
    assert.deepEqual(calls[0]?.marks, MARKS);
    assert.deepEqual(calls[0]?.outputContext, {
      provider: "slack",
      organizationId,
      teamId: "T1",
      channelId: "C1",
      threadTs: "1700000000.000001",
      messageTs: "1700000000.000010",
    });

    const steps = await database.listWorkflowStepRunsForTriggerRun(triggerRunId);
    assert.deepEqual(
      steps.map((step) => [step.stepId, step.status]),
      [["mark", "succeeded"]],
    );

    const run = await database.findTriggerRunById(triggerRunId);
    assert.equal(run?.status, "succeeded");

    // No agent execution exists for this run, which is what "no model" means here.
    const step = steps[0];
    assert.ok(step);
    assert.equal(await database.findAgentExecutionByWorkflowStepRunId(step.id), undefined);
  });

  it("hands the executor a clear request and no outcome when the step clears marks", async () => {
    const calls: Array<{ outcome?: string; clear?: true }> = [];
    const { engine } = await createRunWithReactionStep("clear", {
      reactSlackMessage: async (_context, reaction) => {
        calls.push(reaction);
      },
    });

    await engine.processAvailable();
    await engine.stop();

    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.clear, true);
    assert.equal(calls[0]?.outcome, undefined);
  });

  it("fails the step, and not the run, when the reaction cannot be applied", async () => {
    const { database, triggerRunId, engine } = await createRunWithReactionStep("resolved", {
      reactSlackMessage: async () => {
        throw new Error("channel_not_found");
      },
    });

    await engine.processAvailable();
    await engine.stop();

    const steps = await database.listWorkflowStepRunsForTriggerRun(triggerRunId);
    assert.deepEqual(
      steps.map((step) => [step.stepId, step.status]),
      [["mark", "failed"]],
    );

    const run = await database.findTriggerRunById(triggerRunId);
    assert.equal(run?.status, "failed");
  });
});

async function createRunWithReactionStep(
  outcome: "resolved" | "pending" | "clear",
  options: {
    reactSlackMessage: (
      outputContext: unknown,
      reaction: {
        outcome?: "resolved" | "pending" | "needs_human" | "failed";
        clear?: true;
        marks: Readonly<Record<string, string>>;
      },
    ) => Promise<void>;
  },
) {
  const organizationId = `org-reaction-${randomUUID()}`;
  const now = new Date();
  const database = createMemoryDatabase({ organizationIds: [organizationId], now: () => now });
  const { project, revision } = await createActiveProjectConfiguration(
    database,
    {
      environments: [
        {
          name: "runner",
          kind: "daemon",
          daemon: "test",
          cwd: "/workspace",
        },
      ],
      triggers: [
        {
          name: "closed",
          on: "slack.thread_signal",
          max_runtime: "1h",
          filters: {
            channels: ["C1"],
            from_users: ["UCARD"],
            include_bots: true,
            regex: ["(?i)changed the stage to Resolved"],
          },
          steps: [
            {
              id: "mark",
              react:
                outcome === "clear"
                  ? { clear: true, on_outcome: MARKS }
                  : { outcome, on_outcome: MARKS },
            },
          ],
        },
      ],
    },
    { organizationId },
  );
  const outputContext = {
    provider: "slack",
    organizationId,
    teamId: "T1",
    channelId: "C1",
    threadTs: "1700000000.000001",
    messageTs: "1700000000.000010",
  };
  const { run } = await database.createAcceptedTriggerRun({
    organizationId,
    projectId: project.id,
    configurationRevisionId: revision.id,
    providerEventReceiptId: randomUUID(),
    configuredTriggerName: "closed",
    prompt: "Ana changed the stage to Resolved",
    inputs: {},
    triggerContext: { provider: "slack", target: outputContext, event: {} },
    outputContext,
    deadlineAt: new Date("2099-01-01T00:00:00.000Z"),
    stepIds: ["mark"],
    createdAt: now,
  });
  const { engine } = createDurableWorkflowHandler({
    database,
    entitlements: createUnlimitedEntitlementsService(),
    now: () => now,
    leaseMs: 1_000,
    reactSlackMessage: options.reactSlackMessage,
  });
  return { database, triggerRunId: run.id, engine, organizationId };
}
