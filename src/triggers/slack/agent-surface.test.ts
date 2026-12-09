import assert from "node:assert/strict";
import { beforeEach, describe, it, vi } from "vitest";
import type { OutputExecutionInput } from "../../execution-capabilities/outputs.js";
import {
  beginSlackAgentRun,
  bindSlackAgentClient,
  createSlackAgentExecutor,
  finishSlackAgentRun,
  projectSlackAgentTimeline,
  noteSlackAgentSessionStopped,
  resetSlackAgentSurfaceForTests,
  setSlackAgentClockForTests,
  setSlackAgentSessionStopHandler,
  SlackAgentSurfaceError,
  slackAgentOutputAvailable,
  type SlackAgentRunTarget,
} from "./agent-surface.js";
import { outputContextForSlackAgentStep, type SlackAgentOutcome } from "./agent-block.js";
import type { SlackApiResult, SlackBotClient } from "./client.js";
import { blocksAfterChoice, slackChoiceArrival, slackChoiceFromAction } from "./feedback.js";
import { createSlackReplyExecutor } from "./reply.js";

const MINUTE = 60 * 1000;

describe("Slack agent surface", () => {
  beforeEach(() => {
    resetSlackAgentSurfaceForTests();
  });

  it("asks the app to cancel the run when the person stops, even with no open stream", async () => {
    const stopped: Array<{ threadTs: string; executionIds: readonly string[] }> = [];
    setSlackAgentSessionStopHandler(async (stop) => {
      stopped.push({ threadTs: stop.threadTs, executionIds: stop.executionIds });
    });
    await noteSlackAgentSessionStopped({ teamId: "T1", channelId: "C1", threadTs: "9.9" });
    assert.deepEqual(stopped, [{ threadTs: "9.9", executionIds: [] }]);

    const client = surfaceClient().client;
    bindSlackAgentClient(client);
    await runTool(client, "slack.agent.say", { text: "Working." });
    await noteSlackAgentSessionStopped({ teamId: "T1", channelId: "C1", threadTs: "1.1" });
    assert.deepEqual(stopped[1], { threadTs: "1.1", executionIds: ["exec-1"] });
  });

  it("hides the tools until the launch carries a Slack agent block", () => {
    assert.equal(
      slackAgentOutputAvailable({
        provider: "slack",
        organizationId: "org-1",
        teamId: "T1",
        channelId: "C1",
        threadTs: "1.1",
      }),
      false,
    );
    assert.equal(slackAgentOutputAvailable(context({ display: "plan" }).outputContext), true);
    const run = {
      provider: "slack",
      organizationId: "org-1",
      slackAgent: { display: "plan" as const },
    };
    assert.deepEqual(outputContextForSlackAgentStep(run, undefined), {
      provider: "slack",
      organizationId: "org-1",
    });
    assert.deepEqual(outputContextForSlackAgentStep(run, { display: "timeline" }), {
      ...run,
      slackAgent: { display: "timeline" },
    });
  });

  it("rotates the stream at 8 minutes and renews processing after 50", async () => {
    let now = 1_000_000;
    setSlackAgentClockForTests(() => now);
    const { client, calls } = surfaceClient();
    const target = runTarget({ display: "plan", session_title: "Pedido" });
    assert.equal(await beginSlackAgentRun(client, target), "agent");
    await runTool(client, "slack.agent.stage", {
      id: "read",
      title: "Reading",
      status: "in_progress",
    });
    now += 9 * MINUTE;
    await runTool(client, "slack.agent.stage", {
      id: "read",
      title: "Reading",
      status: "complete",
    });
    const rotated = calls.filter((call) => call.method === "stop" || call.method === "start");
    assert.equal(rotated[0]?.method, "start");
    assert.equal(rotated[1]?.method, "stop");
    assert.equal(rotated[1]?.input.sessionStatus, "processing");
    assert.equal(rotated[2]?.method, "start");

    now += 50 * MINUTE + 1;
    const before = calls.filter((call) => call.method === "status").length;
    await runTool(client, "slack.agent.say", { text: "Still going." });
    const statuses = calls.filter((call) => call.method === "status");
    assert.equal(statuses.length, before + 1);
    assert.equal(statuses.at(-1)?.input.status, "processing");
    assert.equal(statuses.at(-1)?.input.title, undefined);
  });

  it("turns the status on and keeps the plan when a click resumes the run", async () => {
    let now = 1_000_000;
    setSlackAgentClockForTests(() => now);
    const { client, calls } = surfaceClient();
    const target = runTarget({ display: "timeline" });
    const launch = context({ display: "timeline" });
    assert.equal(await beginSlackAgentRun(client, target), "agent");
    await runTool(
      client,
      "slack.agent.stage",
      { id: "read", title: "Lendo o repositório", status: "complete" },
      launch,
    );
    await runTool(
      client,
      "slack.agent.finish",
      { session: "suspended", text: "Confirma o domínio?" },
      launch,
    );
    await finishSlackAgentRun(client, target, "success");

    const closed = calls.length;
    now += 3 * MINUTE;
    assert.equal(await beginSlackAgentRun(client, target), "agent");
    await runTool(
      client,
      "slack.agent.stage",
      { id: "apply", title: "Publicando o portal", status: "in_progress" },
      launch,
      { executionId: "exec-2" },
    );

    const resumed = calls.slice(closed);
    assert.equal(resumed.find((call) => call.method === "status")?.input.status, "processing");
    const reopened = resumed.find((call) => call.method === "start");
    assert.deepEqual(
      (reopened?.input.chunks ?? []).map((chunk) => chunk.id ?? chunk.type),
      ["read", "apply"],
    );
    assert.equal(reopened?.input.chunks?.[0]?.status, "complete");
    assert.equal(reopened?.input.chunks?.[1]?.status, "in_progress");
  });

  it("renews the status on its own while the run works", async () => {
    vi.useFakeTimers();
    try {
      const { client, calls } = surfaceClient();
      const target = runTarget({ display: "timeline" });
      assert.equal(await beginSlackAgentRun(client, target), "agent");
      const opening = calls.filter((call) => call.method === "status").length;

      await vi.advanceTimersByTimeAsync(MINUTE + 1);

      const statuses = calls.filter((call) => call.method === "status");
      assert.equal(statuses.length, opening + 1);
      assert.equal(statuses.at(-1)?.input.status, "processing");
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops the status and the renewal at the end and on failure", async () => {
    vi.useFakeTimers();
    try {
      const { client, calls } = surfaceClient();
      const target = runTarget({ display: "timeline" });
      assert.equal(await beginSlackAgentRun(client, target), "agent");
      await finishSlackAgentRun(client, target, "failure");
      assert.equal(lastCall(calls, "status")?.input.status, "active");
      const failed = calls.filter((call) => call.method === "status").length;
      await vi.advanceTimersByTimeAsync(6 * MINUTE);
      assert.equal(calls.filter((call) => call.method === "status").length, failed);

      assert.equal(await beginSlackAgentRun(client, target), "agent");
      await runTool(
        client,
        "slack.agent.finish",
        { session: "suspended" },
        context({ display: "timeline" }),
      );
      await finishSlackAgentRun(client, target, "success");
      assert.equal(lastCall(calls, "status")?.input.status, "suspended");
      const finished = calls.filter((call) => call.method === "status").length;
      await vi.advanceTimersByTimeAsync(6 * MINUTE);
      assert.equal(calls.filter((call) => call.method === "status").length, finished);
    } finally {
      vi.useRealTimers();
    }
  });

  it("draws a tool call from the stream and moves the same row when it ends", async () => {
    vi.useFakeTimers();
    try {
      let now = 1_000_000;
      setSlackAgentClockForTests(() => now);
      const { client, calls } = surfaceClient();
      bindSlackAgentClient(client);
      const block = { display: "timeline" as const };
      const launch = context(block);
      assert.equal(await beginSlackAgentRun(client, runTarget(block)), "agent");

      await projectSlackAgentTimeline({
        executionId: "exec-1",
        outputContext: launch.outputContext,
        triggerContext: launch.triggerContext,
        item: { type: "tool_call", callId: "call-1", name: "shell", status: "running" },
      });
      await vi.advanceTimersByTimeAsync(0);

      const opened = calls.find((call) => call.method === "start");
      const row = (opened?.input.chunks ?? []).find((chunk) => chunk.id?.startsWith("hub:"));
      assert.equal(row?.title, "shell");
      assert.equal(row?.status, "in_progress");
      assert.equal(row?.details, "1 second");

      now += 5_000;
      await projectSlackAgentTimeline({
        executionId: "exec-1",
        outputContext: launch.outputContext,
        triggerContext: launch.triggerContext,
        item: { type: "tool_call", callId: "call-1", name: "shell", status: "completed" },
      });
      await vi.advanceTimersByTimeAsync(5_000);

      const appended = calls
        .filter((call) => call.method === "append")
        .flatMap((call) => call.input.chunks ?? [])
        .filter((chunk) => chunk.id === row?.id);
      assert.equal(appended.length, 1);
      assert.equal(appended[0]?.status, "complete");
      assert.equal(appended[0]?.details, "5 seconds");
    } finally {
      vi.useRealTimers();
    }
  });

  it("turns a long tool call into a waiting row in the trigger's locale", async () => {
    vi.useFakeTimers();
    try {
      let now = 1_000_000;
      setSlackAgentClockForTests(() => now);
      const { client, calls } = surfaceClient();
      bindSlackAgentClient(client);
      const block = { display: "timeline" as const };
      const launch = context(block, "C1", "pt-BR");
      const target = { ...runTarget(block), locale: "pt-BR" };
      assert.equal(await beginSlackAgentRun(client, target), "agent");

      await projectSlackAgentTimeline({
        executionId: "exec-1",
        outputContext: launch.outputContext,
        triggerContext: launch.triggerContext,
        item: { type: "tool_call", callId: "call-1", name: "lm_prod_exec", status: "running" },
      });
      await vi.advanceTimersByTimeAsync(0);

      now += 61_000;
      await vi.advanceTimersByTimeAsync(MINUTE);
      await vi.advanceTimersByTimeAsync(2_000);

      const details = calls
        .filter((call) => call.method === "append")
        .flatMap((call) => call.input.chunks ?? [])
        .map((chunk) => chunk.details)
        .filter((detail) => detail?.startsWith("Aguardando"));
      assert.deepEqual(details, ["Aguardando · 1 minuto"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends one append for a burst of tool calls", async () => {
    vi.useFakeTimers();
    try {
      let now = 1_000_000;
      setSlackAgentClockForTests(() => now);
      const { client, calls } = surfaceClient();
      bindSlackAgentClient(client);
      const block = { display: "timeline" as const };
      const launch = context(block);
      assert.equal(await beginSlackAgentRun(client, runTarget(block)), "agent");

      for (const callId of ["call-1", "call-2", "call-3"]) {
        await projectSlackAgentTimeline({
          executionId: "exec-1",
          outputContext: launch.outputContext,
          triggerContext: launch.triggerContext,
          item: { type: "tool_call", callId, name: "read", status: "running" },
        });
      }
      await vi.advanceTimersByTimeAsync(0);

      const sends = calls.filter((call) => call.method === "start" || call.method === "append");
      assert.equal(sends.length, 1);
      assert.equal(sends[0]?.input.chunks?.length, 3);
      assert.deepEqual(
        sends[0]?.input.chunks?.map((chunk) => chunk.id),
        ["hub:0", "hub:1", "hub:2"],
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("puts no argument of the call on the card and leaves the model's rows alone", async () => {
    vi.useFakeTimers();
    try {
      let now = 1_000_000;
      setSlackAgentClockForTests(() => now);
      const { client, calls } = surfaceClient();
      bindSlackAgentClient(client);
      const block = { display: "timeline" as const };
      const launch = context(block);
      assert.equal(await beginSlackAgentRun(client, runTarget(block)), "agent");
      await runTool(
        client,
        "slack.agent.stage",
        { id: "read", title: "Lendo o repositório", status: "in_progress" },
        launch,
      );

      await projectSlackAgentTimeline({
        executionId: "exec-1",
        outputContext: launch.outputContext,
        triggerContext: launch.triggerContext,
        item: {
          type: "tool_call",
          callId: "call-1",
          name: "shell",
          status: "running",
          detail: { input: { command: "curl -H 'Authorization: Bearer TOKEN123'" } },
        },
      });
      await vi.advanceTimersByTimeAsync(0);

      const chunks = calls
        .filter((call) => call.method === "start" || call.method === "append")
        .flatMap((call) => call.input.chunks ?? []);
      assert.equal(
        chunks.some((chunk) => JSON.stringify(chunk).includes("TOKEN123")),
        false,
      );
      const staged = chunks.find((chunk) => chunk.id === "read");
      assert.equal(staged?.title, "Lendo o repositório");
      assert.equal(staged?.status, "in_progress");
      assert.equal(
        chunks.some((chunk) => chunk.id === "hub:0" && chunk.title === "shell"),
        true,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves the last step done when the card closes", async () => {
    vi.useFakeTimers();
    try {
      let now = 1_000_000;
      setSlackAgentClockForTests(() => now);
      const { client, calls } = surfaceClient();
      bindSlackAgentClient(client);
      const block = { display: "timeline" as const };
      const launch = context(block);
      const target = runTarget(block);
      assert.equal(await beginSlackAgentRun(client, target), "agent");
      await projectSlackAgentTimeline({
        executionId: "exec-1",
        outputContext: launch.outputContext,
        triggerContext: launch.triggerContext,
        item: { type: "tool_call", callId: "call-1", name: "shell", status: "running" },
      });
      await vi.advanceTimersByTimeAsync(0);

      now += 10_000;
      await runTool(client, "slack.agent.finish", { session: "suspended" }, launch);

      const row = calls
        .filter((call) => call.method === "start" || call.method === "append")
        .flatMap((call) => call.input.chunks ?? [])
        .toReversed()
        .find((chunk) => chunk.id === "hub:0");
      assert.equal(row?.status, "complete");
    } finally {
      vi.useRealTimers();
    }
  });

  it("reopens a step the Hub closed as failed as pending, keeping the model's own error", async () => {
    const { client, calls } = surfaceClient();
    const block = { display: "timeline" as const };
    const launch = context(block);
    const target = runTarget(block);
    assert.equal(await beginSlackAgentRun(client, target), "agent");
    await runTool(
      client,
      "slack.agent.stage",
      { id: "build", title: "Compilando o backend", status: "in_progress" },
      launch,
    );
    await runTool(
      client,
      "slack.agent.tool",
      { id: "send", title: "Enviando o backend", status: "error" },
      launch,
    );
    await finishSlackAgentRun(client, target, "failure");

    const closed = calls.length;
    assert.equal(await beginSlackAgentRun(client, target), "agent");
    await runTool(
      client,
      "slack.agent.stage",
      { id: "next", title: "Tentando de novo", status: "in_progress" },
      launch,
      { executionId: "exec-2" },
    );

    const reopened = calls
      .slice(closed)
      .filter((call) => call.method === "start" || call.method === "append")
      .flatMap((call) => call.input.chunks ?? []);
    assert.equal(reopened.find((chunk) => chunk.id === "build")?.status, "pending");
    assert.equal(reopened.find((chunk) => chunk.id === "send")?.status, "error");
  });

  it("closes the card from the beat before Slack's ten-minute limit", async () => {
    vi.useFakeTimers();
    try {
      let now = 1_000_000;
      setSlackAgentClockForTests(() => now);
      const { client, calls } = surfaceClient();
      bindSlackAgentClient(client);
      const block = { display: "timeline" as const };
      const launch = context(block);
      assert.equal(await beginSlackAgentRun(client, runTarget(block)), "agent");
      await runTool(
        client,
        "slack.agent.stage",
        { id: "build", title: "Compilando o backend", status: "in_progress" },
        launch,
      );

      now += 8 * MINUTE + 1_000;
      await vi.advanceTimersByTimeAsync(8 * MINUTE);

      const stopped = calls.filter((call) => call.method === "stop");
      assert.equal(stopped.length, 1);
      assert.equal(stopped[0]?.input.sessionStatus, "processing");
      const failed = calls
        .filter((call) => call.method === "start" || call.method === "append")
        .flatMap((call) => call.input.chunks ?? [])
        .some((chunk) => chunk.status === "error");
      assert.equal(failed, false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends the channel recipient and omits it for a direct message", async () => {
    const channel = surfaceClient();
    await runTool(
      channel.client,
      "slack.agent.stage",
      { id: "read", title: "Reading", status: "pending" },
      context({ display: "timeline" }, "C1"),
    );
    const started = channel.calls.find((call) => call.method === "start");
    assert.equal(started?.input.recipientUserId, "U1");
    assert.equal(started?.input.recipientTeamId, "T1");
    assert.equal(started?.input.taskDisplayMode, "timeline");
    const chunks = started?.input.chunks ?? [];
    assert.equal(
      chunks.some((chunk) => chunk.type === "plan_update"),
      false,
    );
    assert.equal(
      chunks.some((chunk) => chunk.type === "task_update" && chunk.status === "pending"),
      true,
    );

    resetSlackAgentSurfaceForTests();
    const direct = surfaceClient();
    await runTool(
      direct.client,
      "slack.agent.stage",
      { id: "read", title: "Reading", status: "in_progress" },
      context({ display: "plan", plan_title: "A tratar" }, "D1"),
    );
    const directStart = direct.calls.find((call) => call.method === "start");
    assert.equal(directStart?.input.recipientUserId, undefined);
    assert.equal(directStart?.input.recipientTeamId, undefined);
    assert.equal(directStart?.input.taskDisplayMode, "plan");
    assert.equal(
      directStart?.input.chunks?.some(
        (chunk) => chunk.type === "plan_update" && chunk.title === "A tratar",
      ),
      true,
    );
  });

  it("returns a short error for a missing scope and retries a missing session rename", async () => {
    const missing = surfaceClient({ startError: "missing_scope" });
    await assert.rejects(
      () =>
        runTool(missing.client, "slack.agent.tool", {
          id: "calendar",
          title: "Checking the calendar",
          status: "in_progress",
        }),
      (error: unknown) => {
        assert.ok(error instanceof SlackAgentSurfaceError);
        assert.match(error.message, /missing_scope/u);
        return true;
      },
    );

    resetSlackAgentSurfaceForTests();
    const renamed = surfaceClient({ renameError: "session_not_found" });
    await runTool(renamed.client, "slack.agent.title", { title: "Pedido de hoje" });
    assert.deepEqual(
      renamed.calls.map((call) => call.method),
      ["rename", "status", "rename"],
    );
  });

  it("marks the open task as failed and tells the model when the person stopped", async () => {
    const failed = surfaceClient();
    await runTool(failed.client, "slack.agent.stage", {
      id: "read",
      title: "Reading",
      status: "in_progress",
    });
    await runTool(failed.client, "slack.agent.fail", { output: "The calendar was down." });
    const appended = failed.calls.filter((call) => call.method === "append");
    const task = appended.at(-1)?.input.chunks?.find((chunk) => chunk.type === "task_update");
    assert.equal(task?.type === "task_update" ? task.status : undefined, "error");
    assert.equal(lastCall(failed.calls, "stop")?.input.sessionStatus, "active");

    resetSlackAgentSurfaceForTests();
    const stopped = surfaceClient();
    bindSlackAgentClient(stopped.client);
    await runTool(stopped.client, "slack.agent.stage", {
      id: "read",
      title: "Reading",
      status: "in_progress",
    });
    await noteSlackAgentSessionStopped({ teamId: "T1", channelId: "C1", threadTs: "1.1" });
    assert.equal(
      stopped.calls.some((call) => call.method === "stop"),
      true,
    );
    await assert.rejects(
      () => runTool(stopped.client, "slack.agent.say", { text: "One more line." }),
      /The person stopped this Slack session/u,
    );
  });

  it("falls back when the session cannot be created", async () => {
    const { client } = surfaceClient({ statusError: "missing_scope" });
    const target = runTarget({ display: "plan" });
    assert.equal(await beginSlackAgentRun(client, target), "fallback");
    await assert.rejects(
      () => runTool(client, "slack.agent.say", { text: "Hello." }, context({ display: "plan" })),
      /Slack agent surface is not available/u,
    );
    await finishSlackAgentRun(client, target, "success");
    await assert.rejects(() => finishSlackAgentRun(client, target, "failure"));
  });

  it("records the declared outcome even when the card fell back to the plain status", async () => {
    const { client } = surfaceClient({ statusError: "missing_scope" });
    const block = { display: "plan" as const };
    assert.equal(await beginSlackAgentRun(client, runTarget(block)), "fallback");
    const recorded: Array<{ executionId: string; outcome: string }> = [];
    await runTool(client, "slack.agent.outcome", { outcome: "pending" }, context(block), {
      recordOutcome: (executionId, outcome) => {
        recorded.push({ executionId, outcome });
        return Promise.resolve();
      },
    });

    assert.deepEqual(recorded, [{ executionId: "exec-1", outcome: "pending" }]);
  });

  it("refuses an outcome outside the four the contract allows", async () => {
    const { client } = surfaceClient();
    await assert.rejects(
      () =>
        runTool(client, "slack.agent.outcome", { outcome: "quase" }, context({ display: "plan" })),
      /invalid|outcome/iu,
    );
  });

  it("puts the agent's choices on the card only when the agent sends them", async () => {
    const choices = [{ label: "Ship it", value: "ship", style: "primary" }, { label: "Revise" }];
    const finished = surfaceClient();
    const block = { display: "plan" as const, feedback: true };
    const target = runTarget(block);
    await beginSlackAgentRun(finished.client, target);
    await runTool(finished.client, "slack.agent.say", { text: "Plan." }, context(block));
    await runTool(
      finished.client,
      "slack.agent.finish",
      { session: "suspended", choices },
      context(block),
    );
    assert.deepEqual(feedbackActionIds(lastCall(finished.calls, "stop")), [
      "paseo_choice_0",
      "paseo_choice_1",
    ]);
    assert.deepEqual(feedbackValues(lastCall(finished.calls, "stop")), ["ship", "Revise"]);

    resetSlackAgentSurfaceForTests();
    const plain = surfaceClient();
    await beginSlackAgentRun(plain.client, target);
    await runTool(plain.client, "slack.agent.say", { text: "Plan." }, context(block));
    await runTool(plain.client, "slack.agent.finish", { session: "suspended" }, context(block));
    assert.equal(lastCall(plain.calls, "stop")?.input.blocks?.[0]?.["block_id"], "paseo_feedback");

    resetSlackAgentSurfaceForTests();
    const closed = surfaceClient();
    await beginSlackAgentRun(closed.client, target);
    await runTool(closed.client, "slack.agent.say", { text: "Plan." }, context(block));
    await assert.rejects(
      () =>
        runTool(
          closed.client,
          "slack.agent.finish",
          { session: "closed", choices },
          context(block),
        ),
      /active or suspended/u,
    );

    resetSlackAgentSurfaceForTests();
    let now = 1_000_000;
    setSlackAgentClockForTests(() => now);
    const rotated = surfaceClient();
    await beginSlackAgentRun(rotated.client, target);
    await runTool(
      rotated.client,
      "slack.agent.stage",
      { id: "read", title: "Reading", status: "in_progress" },
      context(block),
    );
    now += 9 * MINUTE;
    await runTool(
      rotated.client,
      "slack.agent.stage",
      { id: "read", title: "Reading", status: "complete" },
      context(block),
    );
    const rotation = rotated.calls.find(
      (call) => call.method === "stop" && call.input.sessionStatus === "processing",
    );
    assert.equal(rotation?.input.blocks, undefined);

    resetSlackAgentSurfaceForTests();
    const failed = surfaceClient();
    await beginSlackAgentRun(failed.client, target);
    await runTool(
      failed.client,
      "slack.agent.stage",
      { id: "read", title: "Reading", status: "in_progress" },
      context(block),
    );
    await runTool(
      failed.client,
      "slack.agent.fail",
      { output: "The calendar was down." },
      context(block),
    );
    assert.equal(lastCall(failed.calls, "stop")?.input.sessionStatus, "active");
    assert.equal(lastCall(failed.calls, "stop")?.input.blocks?.[0]?.["block_id"], "paseo_feedback");

    resetSlackAgentSurfaceForTests();
    const idle = surfaceClient();
    await beginSlackAgentRun(idle.client, target);
    await runTool(idle.client, "slack.agent.say", { text: "Plan." }, context(block));
    await finishSlackAgentRun(idle.client, target, "success");
    assert.equal(lastCall(idle.calls, "stop")?.input.sessionStatus, "active");
    assert.equal(lastCall(idle.calls, "stop")?.input.blocks?.[0]?.["block_id"], "paseo_feedback");

    resetSlackAgentSurfaceForTests();
    const asked = surfaceClient();
    await beginSlackAgentRun(asked.client, target);
    await runTool(
      asked.client,
      "slack.agent.finish",
      { session: "active", choices },
      context(block),
    );
    assert.deepEqual(feedbackActionIds(lastCall(asked.calls, "message")), [
      "paseo_choice_0",
      "paseo_choice_1",
    ]);

    resetSlackAgentSurfaceForTests();
    const refused = surfaceClient();
    await beginSlackAgentRun(refused.client, runTarget({ display: "plan" }));
    await assert.rejects(
      () =>
        runTool(
          refused.client,
          "slack.agent.finish",
          { session: "suspended", choices },
          context({ display: "plan" }),
        ),
      /feedback turned off/u,
    );

    resetSlackAgentSurfaceForTests();
    const stopped = surfaceClient();
    bindSlackAgentClient(stopped.client);
    await beginSlackAgentRun(stopped.client, target);
    await runTool(stopped.client, "slack.agent.say", { text: "Plan." }, context(block));
    await noteSlackAgentSessionStopped({ teamId: "T1", channelId: "C1", threadTs: "1.1" });
    assert.equal(lastCall(stopped.calls, "stop")?.input.sessionStatus, "active");
    assert.equal(lastCall(stopped.calls, "stop")?.input.blocks, undefined);
  });

  it("puts the choices on the reply the run already posted", async () => {
    const { client, calls } = surfaceClient();
    const block = { display: "plan" as const, feedback: true };
    const launch = context(block);
    await beginSlackAgentRun(client, runTarget(block));
    const reply = createSlackReplyExecutor({ client });
    await reply({
      agentExecutionId: "exec-1",
      toolType: "slack.reply",
      args: { content: "O portal fica em afiliados.goldavirada.com.br." },
      outputContext: launch.outputContext,
      triggerContext: launch.triggerContext,
    });
    await runTool(
      client,
      "slack.agent.finish",
      {
        session: "suspended",
        choices: [
          { label: "Confirmar", value: "confirmar", style: "primary" },
          { label: "Cancelar", value: "cancelar" },
        ],
      },
      launch,
    );

    // One message: the buttons went onto the reply instead of a message of their own.
    assert.equal(calls.filter((call) => call.method === "message").length, 1);
    const update = lastCall(calls, "update");
    assert.equal(update?.input.messageTs, "1.500");
    assert.equal(update?.input.text, "O portal fica em afiliados.goldavirada.com.br.");
    assert.deepEqual(blockTypes(update?.input.blocks), ["section", "actions", "context_actions"]);
    assert.equal(
      stringField(update?.input.blocks?.[0], "type"),
      "section",
      "the reply text stays above the buttons",
    );
    assert.deepEqual(choiceActionIds(update), ["paseo_choice_0", "paseo_choice_1"]);
    assert.deepEqual(choiceValues(update), ["confirmar", "cancelar"]);

    // A click on that message still reaches the agent, and the text stays above the line.
    const action = choiceElements(update)[0];
    const label = isRecord(action?.["text"]) ? stringField(action["text"], "text") : undefined;
    const choice = slackChoiceFromAction({
      action_id: stringField(action, "action_id") ?? "",
      value: stringField(action, "value"),
      text: { text: label },
    });
    assert.deepEqual(choice, { label: "Confirmar", value: "confirmar" });
    assert.equal(
      slackChoiceArrival(choice ?? { label: "", value: "" }),
      'The person chose "Confirmar" (confirmar).',
    );
    const after = blocksAfterChoice(update?.input.blocks ?? [], "Confirmar", "<@U1>", "pt-BR");
    assert.deepEqual(blockTypes(after), ["section", "context", "context_actions"]);
    assert.equal(stringField(after?.[0], "type"), "section");
  });

  it("keeps a long reply in sections Slack accepts", async () => {
    const { client, calls } = surfaceClient();
    const block = { display: "plan" as const, feedback: true };
    const launch = context(block);
    await beginSlackAgentRun(client, runTarget(block));
    const reply = createSlackReplyExecutor({ client });
    const paragraphs = Array.from({ length: 80 }, (_, index) => {
      return `Parágrafo ${String(index)} com o plano do portal de revendedores.`;
    });
    await reply({
      agentExecutionId: "exec-1",
      toolType: "slack.reply",
      args: { content: paragraphs.join("\n") },
      outputContext: launch.outputContext,
      triggerContext: launch.triggerContext,
    });
    await runTool(
      client,
      "slack.agent.finish",
      { session: "suspended", choices: [{ label: "Confirmar" }] },
      launch,
    );
    const sections = (lastCall(calls, "update")?.input.blocks ?? []).filter((candidate) => {
      return stringField(candidate, "type") === "section";
    });
    assert.ok(sections.length > 1, "a reply past 3000 characters continues in another section");
    for (const section of sections) {
      const text = stringField(section["text"], "text") ?? "";
      assert.ok(text.length <= 2_900, "every section stays under Slack's limit");
    }
    const joined = sections.map((section) => stringField(section["text"], "text") ?? "").join("\n");
    assert.equal(joined, paragraphs.join("\n"));
  });

  it("posts its own message when the run never replied", async () => {
    const { client, calls } = surfaceClient();
    const block = { display: "plan" as const, feedback: true };
    const launch = context(block);
    await beginSlackAgentRun(client, runTarget(block));
    await runTool(
      client,
      "slack.agent.finish",
      { session: "suspended", choices: [{ label: "Confirmar", value: "confirmar" }] },
      launch,
    );
    assert.equal(lastCall(calls, "update"), undefined);
    const posted = lastCall(calls, "message");
    assert.deepEqual(blockTypes(posted?.input.blocks), ["actions", "context_actions"]);
    assert.deepEqual(choiceActionIds(posted), ["paseo_choice_0"]);
  });

  it("shows the text a finish carries above its own buttons", async () => {
    const { client, calls } = surfaceClient();
    const block = { display: "plan" as const, feedback: true };
    const launch = context(block);
    await beginSlackAgentRun(client, runTarget(block));
    await runTool(
      client,
      "slack.agent.finish",
      {
        session: "suspended",
        text: "O portal fica em afiliados.goldavirada.com.br. Se não for, me marque e diga qual é o domínio correto.",
        choices: [{ label: "Confirmar", value: "confirmar" }],
      },
      launch,
    );
    const posted = lastCall(calls, "message");
    assert.deepEqual(blockTypes(posted?.input.blocks), ["section", "actions", "context_actions"]);
    assert.equal(
      stringField(posted?.input.blocks?.[0]?.["text"], "text"),
      "O portal fica em afiliados.goldavirada.com.br. Se não for, me marque e diga qual é o domínio correto.",
    );
  });

  it("posts its own message when Slack refuses to edit the reply", async () => {
    const { client, calls } = surfaceClient({ updateError: "cant_update_message" });
    const block = { display: "plan" as const, feedback: true };
    const launch = context(block);
    await beginSlackAgentRun(client, runTarget(block));
    const reply = createSlackReplyExecutor({ client });
    await reply({
      agentExecutionId: "exec-1",
      toolType: "slack.reply",
      args: { content: "O portal fica em afiliados.goldavirada.com.br." },
      outputContext: launch.outputContext,
      triggerContext: launch.triggerContext,
    });
    await runTool(
      client,
      "slack.agent.finish",
      { session: "suspended", choices: [{ label: "Confirmar", value: "confirmar" }] },
      launch,
    );
    assert.deepEqual(choiceActionIds(lastCall(calls, "message")), ["paseo_choice_0"]);
  });

  it("mirrors a todo and an assistant delta, and leaves an explicit stage alone", async () => {
    const { client, calls } = surfaceClient();
    bindSlackAgentClient(client);
    const block = { display: "plan" as const, plan_title: "Pedido" };
    const launch = context(block);
    await beginSlackAgentRun(client, runTarget(block));
    await projectSlackAgentTimeline({
      executionId: "exec-1",
      outputContext: launch.outputContext,
      triggerContext: launch.triggerContext,
      item: {
        type: "todo",
        items: [{ id: "1", text: "Ler o pedido", status: "pending", completed: false }],
      },
    });
    const opened = calls.find((call) => call.method === "start");
    assert.equal(opened?.input.taskDisplayMode, "plan");
    assert.equal(
      opened?.input.chunks?.some((chunk) => chunk.id === "1"),
      true,
    );

    await projectSlackAgentTimeline({
      executionId: "exec-1",
      outputContext: launch.outputContext,
      triggerContext: launch.triggerContext,
      item: { type: "assistant_message", text: "Olá", messageId: "m1" },
    });
    await projectSlackAgentTimeline({
      executionId: "exec-1",
      outputContext: launch.outputContext,
      triggerContext: launch.triggerContext,
      item: { type: "assistant_message", text: "Olá, mundo", messageId: "m1" },
    });
    const appended = calls.filter((call) => call.method === "append");
    assert.deepEqual(
      appended.flatMap((call) => call.input.chunks ?? []).map((chunk) => chunk.text),
      ["Olá", ", mundo"],
    );

    await runTool(
      client,
      "slack.agent.stage",
      { id: "1", title: "Lendo agora", status: "in_progress" },
      launch,
    );
    const before = calls.length;
    await projectSlackAgentTimeline({
      executionId: "exec-1",
      outputContext: launch.outputContext,
      triggerContext: launch.triggerContext,
      item: {
        type: "todo",
        items: [{ id: "1", text: "Ler o pedido", status: "pending", completed: false }],
      },
    });
    assert.equal(calls.length, before);
  });

  it("drops assistant text in none mode and keeps the todo row", async () => {
    const { client, calls } = surfaceClient();
    bindSlackAgentClient(client);
    const block = { display: "plan" as const, assistant_text: "none" as const };
    const launch = context(block);
    await beginSlackAgentRun(client, runTarget(block));
    await projectSlackAgentTimeline({
      executionId: "exec-1",
      outputContext: launch.outputContext,
      triggerContext: launch.triggerContext,
      item: {
        type: "todo",
        items: [{ id: "1", text: "Ler o pedido", status: "pending", completed: false }],
      },
    });
    await projectSlackAgentTimeline({
      executionId: "exec-1",
      outputContext: launch.outputContext,
      triggerContext: launch.triggerContext,
      item: { type: "assistant_message", text: "Vou ler o pedido.", messageId: "m1" },
    });
    await projectSlackAgentTimeline({
      executionId: "exec-1",
      outputContext: launch.outputContext,
      triggerContext: launch.triggerContext,
      item: { type: "assistant_message", text: "Agora vou corrigir.", messageId: "m2" },
    });
    await runTool(client, "slack.agent.finish", { session: "active" }, launch);
    const texts = calls
      .flatMap((call) => call.input.chunks ?? [])
      .flatMap((chunk) =>
        chunk.type === "markdown_text" && typeof chunk.text === "string" ? [chunk.text] : [],
      );
    assert.deepEqual(texts, []);
    const opened = calls.find((call) => call.method === "start");
    assert.equal(
      opened?.input.chunks?.some((chunk) => chunk.id === "1"),
      true,
    );
  });

  it("sends only the last assistant message in final mode", async () => {
    const { client, calls } = surfaceClient();
    bindSlackAgentClient(client);
    const block = { display: "plan" as const, assistant_text: "final" as const };
    const launch = context(block);
    await beginSlackAgentRun(client, runTarget(block));
    await projectSlackAgentTimeline({
      executionId: "exec-1",
      outputContext: launch.outputContext,
      triggerContext: launch.triggerContext,
      item: {
        type: "todo",
        items: [{ id: "1", text: "Ler o pedido", status: "pending", completed: false }],
      },
    });
    await projectSlackAgentTimeline({
      executionId: "exec-1",
      outputContext: launch.outputContext,
      triggerContext: launch.triggerContext,
      item: { type: "assistant_message", text: "Vou ler", messageId: "m1" },
    });
    await projectSlackAgentTimeline({
      executionId: "exec-1",
      outputContext: launch.outputContext,
      triggerContext: launch.triggerContext,
      item: { type: "assistant_message", text: "Vou ler o pedido.", messageId: "m1" },
    });
    await projectSlackAgentTimeline({
      executionId: "exec-1",
      outputContext: launch.outputContext,
      triggerContext: launch.triggerContext,
      item: { type: "assistant_message", text: "Pronto.", messageId: "m2" },
    });
    await runTool(client, "slack.agent.finish", { session: "active" }, launch);
    const appended = calls
      .filter((call) => call.method === "start" || call.method === "append")
      .flatMap((call) => call.input.chunks ?? []);
    assert.deepEqual(
      appended.filter((chunk) => chunk.type === "markdown_text").map((chunk) => chunk.text),
      [],
    );
    assert.deepEqual(
      lastCall(calls, "stop")?.input.chunks?.map((chunk) => chunk.text),
      ["Pronto."],
    );

    // A rotated stream keeps the text until the run closes it.
    resetSlackAgentSurfaceForTests();
    let now = 1_000_000;
    setSlackAgentClockForTests(() => now);
    const rotated = surfaceClient();
    bindSlackAgentClient(rotated.client);
    await beginSlackAgentRun(rotated.client, runTarget(block));
    await projectSlackAgentTimeline({
      executionId: "exec-1",
      outputContext: launch.outputContext,
      triggerContext: launch.triggerContext,
      item: {
        type: "todo",
        items: [{ id: "1", text: "Ler o pedido", status: "pending", completed: false }],
      },
    });
    await projectSlackAgentTimeline({
      executionId: "exec-1",
      outputContext: launch.outputContext,
      triggerContext: launch.triggerContext,
      item: { type: "assistant_message", text: "Pronto.", messageId: "m2" },
    });
    now += 9 * MINUTE;
    await runTool(rotated.client, "slack.agent.say", { text: "Ainda aqui." }, launch);
    assert.deepEqual(
      rotated.calls
        .filter((call) => call.method === "stop" && call.input.sessionStatus === "processing")
        .flatMap((call) => call.input.chunks ?? []),
      [],
    );
    await finishSlackAgentRun(rotated.client, runTarget(block), "success");
    const closed = lastCall(rotated.calls, "stop");
    assert.deepEqual(
      closed?.input.chunks?.map((chunk) => chunk.text),
      ["Pronto."],
    );
  });

  it("separates two assistant messages with a blank line when unset or all", async () => {
    for (const block of [
      { display: "timeline" as const },
      { display: "timeline" as const, assistant_text: "all" as const },
    ]) {
      resetSlackAgentSurfaceForTests();
      const { client, calls } = surfaceClient();
      bindSlackAgentClient(client);
      const launch = context(block);
      await projectSlackAgentTimeline({
        executionId: "exec-1",
        outputContext: launch.outputContext,
        triggerContext: launch.triggerContext,
        item: { type: "assistant_message", text: "Primeiro.", messageId: "m1" },
      });
      await projectSlackAgentTimeline({
        executionId: "exec-1",
        outputContext: launch.outputContext,
        triggerContext: launch.triggerContext,
        item: { type: "assistant_message", text: "Segundo.", messageId: "m2" },
      });
      assert.deepEqual(
        calls
          .filter((call) => call.method === "start" || call.method === "append")
          .flatMap((call) => call.input.chunks ?? [])
          .filter((chunk) => chunk.type === "markdown_text")
          .map((chunk) => chunk.text),
        ["Primeiro.", "\n\nSegundo."],
      );
    }
  });
});

function runTarget(block: SlackAgentRunTarget["block"]): SlackAgentRunTarget {
  return {
    organizationId: "org-1",
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    authorId: "U1",
    block,
  };
}

function context(
  block: SlackAgentRunTarget["block"],
  channelId = "C1",
  locale?: string,
): Pick<OutputExecutionInput, "outputContext" | "triggerContext"> {
  return {
    outputContext: {
      provider: "slack",
      organizationId: "org-1",
      teamId: "T1",
      channelId,
      threadTs: "1.1",
      ...(locale === undefined ? {} : { locale }),
      slackAgent: block,
    },
    triggerContext: { event: { slack: { trigger_message: { author: { id: "U1" } } } } },
  };
}

async function runTool(
  client: SlackBotClient,
  type:
    | "slack.agent.stage"
    | "slack.agent.tool"
    | "slack.agent.say"
    | "slack.agent.finish"
    | "slack.agent.fail"
    | "slack.agent.outcome"
    | "slack.agent.title"
    | "slack.agent.prompts",
  args: Record<string, unknown>,
  launch: Pick<OutputExecutionInput, "outputContext" | "triggerContext"> = context({
    display: "plan",
  }),
  options: {
    recordOutcome?: (executionId: string, outcome: SlackAgentOutcome) => Promise<void>;
    executionId?: string;
  } = {},
): Promise<void> {
  await createSlackAgentExecutor(client, type, {
    recordOutcome: options.recordOutcome ?? (() => Promise.resolve()),
  })({
    agentExecutionId: options.executionId ?? "exec-1",
    toolType: type,
    args,
    outputContext: launch.outputContext,
    triggerContext: launch.triggerContext,
  });
}

function lastCall(
  calls: readonly RecordedCall[],
  method: RecordedCall["method"],
): RecordedCall | undefined {
  for (let index = calls.length - 1; index >= 0; index -= 1) {
    const call = calls[index];
    if (call?.method === method) return call;
  }
  return undefined;
}

interface RecordedCall {
  method: "status" | "rename" | "start" | "append" | "stop" | "prompts" | "message" | "update";
  input: {
    status?: string;
    title?: string;
    sessionStatus?: string;
    blocks?: readonly Record<string, unknown>[];
    taskDisplayMode?: string;
    recipientUserId?: string;
    recipientTeamId?: string;
    messageTs?: string;
    content?: string;
    text?: string;
    chunks?: Array<{
      type: string;
      title?: string;
      status?: string;
      id?: string;
      text?: string;
      details?: string;
    }>;
  };
}

function feedbackActionIds(call: RecordedCall | undefined): string[] {
  return feedbackFields(call, "action_id");
}

function blockTypes(blocks: readonly Record<string, unknown>[] | undefined): string[] {
  return (blocks ?? []).map((block) => stringField(block, "type") ?? "");
}

/** The buttons of one message, found by the block the Hub gives the choices. */
function choiceElements(call: RecordedCall | undefined): Array<Record<string, unknown>> {
  const block = (call?.input.blocks ?? []).find((candidate) => {
    return stringField(candidate, "block_id") === "paseo_choices";
  });
  const elements = isRecord(block) ? block["elements"] : undefined;
  return isList(elements) ? elements.filter(isRecord) : [];
}

function choiceActionIds(call: RecordedCall | undefined): string[] {
  return choiceElements(call).map((element) => stringField(element, "action_id") ?? "");
}

function choiceValues(call: RecordedCall | undefined): string[] {
  return choiceElements(call).map((element) => stringField(element, "value") ?? "");
}
function feedbackValues(call: RecordedCall | undefined): string[] {
  return feedbackFields(call, "value");
}

function feedbackFields(call: RecordedCall | undefined, key: string): string[] {
  const block = call?.input.blocks?.[0];
  const elements = isRecord(block) ? block["elements"] : undefined;
  if (!isList(elements)) return [];
  const fields: string[] = [];
  for (const element of elements) {
    const field = stringField(element, key);
    if (field !== undefined) fields.push(field);
  }
  return fields;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isList(value: unknown): value is readonly unknown[] {
  return Array.isArray(value);
}

function stringField(value: unknown, key: string): string | undefined {
  if (!isRecord(value)) return undefined;
  const candidate = value[key];
  return typeof candidate === "string" ? candidate : undefined;
}

function surfaceClient(
  options: {
    statusError?: string;
    startError?: string;
    renameError?: string;
    updateError?: string;
  } = {},
): { client: SlackBotClient; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  let stream = 0;
  let renamed = false;
  const ok = (error: string | undefined, once = false): SlackApiResult => {
    if (error === undefined) return { ok: true, ts: `1.${String(stream)}` };
    if (once && renamed) return { ok: true };
    return { ok: false, error };
  };
  const client: SlackBotClient = {
    sendMessage: (input) => {
      calls.push({ method: "message", input });
      // The reply executor keeps the timestamp to update that message later.
      return Promise.resolve({ ok: true, ts: "1.500" });
    },
    updateMessage: (input) => {
      calls.push({ method: "update", input });
      return Promise.resolve(ok(options.updateError));
    },
    addReaction: () => Promise.resolve(),
    removeReaction: () => Promise.resolve(),
    setAgentSessionStatus: (input) => {
      calls.push({ method: "status", input });
      return Promise.resolve(ok(options.statusError));
    },
    renameAgentSession: (input) => {
      calls.push({ method: "rename", input });
      const result = ok(renamed ? undefined : options.renameError);
      renamed = true;
      return Promise.resolve(result);
    },
    startAgentStream: (input) => {
      stream += 1;
      calls.push({ method: "start", input });
      return Promise.resolve({ ...ok(options.startError), ts: `1.${String(stream)}` });
    },
    appendAgentStream: (input) => {
      calls.push({ method: "append", input });
      return Promise.resolve({ ok: true });
    },
    stopAgentStream: (input) => {
      calls.push({ method: "stop", input });
      return Promise.resolve({ ok: true });
    },
    setSuggestedPrompts: (input) => {
      calls.push({ method: "prompts", input });
      return Promise.resolve({ ok: true });
    },
  };
  return { client, calls };
}
