import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import type { OutputExecutionInput } from "../../execution-capabilities/outputs.js";
import { logger } from "../../logger.js";
import {
  beginSlackAgentRun,
  bindSlackAgentClient,
  createSlackAgentExecutor,
  finishSlackAgentRun,
  projectSlackAgentTimeline,
  noteSlackAgentSessionStopped,
  pauseSlackAgentTurn,
  resetSlackAgentSurfaceForTests,
  resumeSlackAgentTurn,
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
    const stopped: Array<{
      threadTs: string;
      executionIds: readonly string[];
    }> = [];
    setSlackAgentSessionStopHandler(async (stop) => {
      stopped.push({
        threadTs: stop.threadTs,
        executionIds: stop.executionIds,
      });
    });
    await noteSlackAgentSessionStopped({
      teamId: "T1",
      channelId: "C1",
      threadTs: "9.9",
    });
    assert.deepEqual(stopped, [{ threadTs: "9.9", executionIds: [] }]);

    const client = surfaceClient().client;
    bindSlackAgentClient(client);
    await runTool(client, "slack.agent.say", { text: "Working." });
    await noteSlackAgentSessionStopped({
      teamId: "T1",
      channelId: "C1",
      threadTs: "1.1",
    });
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

  it("leaves one visible agent card when a run outlasts several rotations", async () => {
    let now = 1_000_000;
    setSlackAgentClockForTests(() => now);
    const { client, calls } = surfaceClient();
    const target = runTarget({ display: "plan", session_title: "Deploy" });
    assert.equal(await beginSlackAgentRun(client, target), "agent");
    await runTool(client, "slack.agent.stage", {
      id: "read",
      title: "Reading",
      status: "in_progress",
    });
    for (let rotation = 0; rotation < 5; rotation += 1) {
      now += 9 * MINUTE;
      await runTool(client, "slack.agent.stage", {
        id: "read",
        title: "Reading",
        status: "in_progress",
      });
    }
    const starts = calls.filter((call) => call.method === "start").length;
    const deleted = calls.filter((call) => call.method === "delete").length;
    assert.equal(starts - deleted, 1);
    await finishSlackAgentRun(client, target, "success");
    const statuses = calls.filter((call) => call.method === "status");
    assert.equal(statuses.at(-1)?.input.status, "suspended");
  });

  it("ends as suspended when the run finishes without slack_finish", async () => {
    const { client, calls } = surfaceClient();
    const target = runTarget({ display: "timeline" });
    assert.equal(await beginSlackAgentRun(client, target), "agent");
    await runTool(client, "slack.agent.stage", {
      id: "read",
      title: "Reading",
      status: "complete",
    });
    await finishSlackAgentRun(client, target, "success");
    assert.equal(lastCall(calls, "stop")?.input.sessionStatus, "suspended");
    assert.equal(lastCall(calls, "status")?.input.status, "suspended");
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

  it("draws the deploy #1018 rows as spinner, queued and done, never as a warning", async () => {
    const { client, calls } = surfaceClient();
    const target = runTarget({
      display: "plan",
      session_title: "Deploy #1018",
    });
    assert.equal(await beginSlackAgentRun(client, target), "agent");
    const stage = (id: string, title: string, status: string) =>
      runTool(client, "slack.agent.stage", { id, title, status });
    await stage("prepare", "Preparando o deploy #1018", "in_progress");
    await stage("BAR", "Compilando o backend BAR", "running");
    await stage("BPX", "Compilando o backend BPX", "compilando");
    await stage("GDV", "Backend GDV: na fila", "queued");
    await stage("KWA", "Backend KWA: na fila", "pending");
    await stage("PDM", "Backend PDM: na fila", "status-que-ninguem-conhece");
    await stage("prepare", "Preparando o deploy #1018", "complete");
    const rows = calls
      .flatMap((call) => call.input.chunks ?? [])
      .filter((chunk) => chunk.type === "task_update");
    assert.deepEqual(
      rows.map((chunk) => [chunk.id, chunk.status]),
      [
        ["prepare", "in_progress"],
        ["BAR", "in_progress"],
        ["BPX", "in_progress"],
        ["GDV", "pending"],
        ["KWA", "pending"],
        ["PDM", "pending"],
        ["prepare", "complete"],
      ],
    );
    assert.equal(
      rows.some((chunk) => chunk.status === "error"),
      false,
    );
  });

  it("only failed or error draws the warning on a stage", async () => {
    const { client, calls } = surfaceClient();
    assert.equal(await beginSlackAgentRun(client, runTarget({ display: "plan" })), "agent");
    await runTool(client, "slack.agent.stage", {
      id: "a",
      title: "Backend A",
      status: "failed",
    });
    await runTool(client, "slack.agent.stage", {
      id: "b",
      title: "Backend B",
      status: "error",
    });
    const rows = calls
      .flatMap((call) => call.input.chunks ?? [])
      .filter((chunk) => chunk.type === "task_update");
    assert.deepEqual(
      rows.map((chunk) => chunk.status),
      ["error", "error"],
    );
  });

  it("closes a card handing the open rows over as done, and the next card reopens them live", async () => {
    let now = 1_000_000;
    setSlackAgentClockForTests(() => now);
    const { client, calls } = surfaceClient();
    assert.equal(await beginSlackAgentRun(client, runTarget({ display: "plan" })), "agent");
    await runTool(client, "slack.agent.stage", {
      id: "BAR",
      title: "Compilando o backend BAR",
      status: "in_progress",
    });
    await runTool(client, "slack.agent.stage", {
      id: "GDV",
      title: "Backend GDV: na fila",
      status: "pending",
    });
    now += 9 * MINUTE;
    await runTool(client, "slack.agent.stage", {
      id: "BAR",
      title: "Compilando o backend BAR",
      status: "in_progress",
    });
    const stop = calls.find((call) => call.method === "stop");
    assert.equal(stop?.input.chunks?.length ?? 0, 0);
    assert.equal(
      calls.some((call) => call.method === "delete"),
      true,
    );
    const reopened = calls.filter((call) => call.method === "start")[1];
    assert.deepEqual(
      (reopened?.input.chunks ?? []).map((chunk) => [chunk.id, chunk.status]),
      [
        ["GDV", "pending"],
        ["BAR", "in_progress"],
      ],
    );
  });

  it("closes the card by its own clock when no run is in flight", async () => {
    vi.useFakeTimers();
    try {
      const { client, calls } = surfaceClient();
      assert.equal(await beginSlackAgentRun(client, runTarget({ display: "plan" })), "agent");
      await runTool(client, "slack.agent.stage", {
        id: "BAR",
        title: "Compilando o backend BAR",
        status: "in_progress",
      });
      await finishSlackAgentRun(client, runTarget({ display: "plan" }), "success");
      const before = calls.filter((call) => call.method === "stop").length;
      await runTool(client, "slack.agent.stage", {
        id: "GDV",
        title: "Backend GDV: na fila",
        status: "pending",
      });
      await vi.advanceTimersByTimeAsync(8 * MINUTE + 1);
      const stops = calls.filter((call) => call.method === "stop");
      assert.equal(stops.length, before + 1);
      assert.equal(stops.at(-1)?.input.sessionStatus, "active");
      assert.equal(
        (stops.at(-1)?.input.chunks ?? []).some((chunk) => chunk.status === "error"),
        false,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("deploy #1019: the card opened after 10 minutes is never empty", async () => {
    let now = 1_000_000;
    setSlackAgentClockForTests(() => now);
    const { client, calls } = surfaceClient();
    assert.equal(
      await beginSlackAgentRun(
        client,
        runTarget({ display: "plan", session_title: "Deploy #1019" }),
      ),
      "agent",
    );
    await runTool(client, "slack.agent.stage", {
      id: "plan",
      title: "Montando o plano",
      status: "complete",
      plan_title: "Deploy #1019",
    });
    now += 10 * MINUTE;
    // Only text arrives: the old card closed with the plan done, nothing else is open.
    await runTool(client, "slack.agent.say", { text: "Ainda compilando." });
    const reopened = calls.filter((call) => call.method === "start")[1];
    const rows = (reopened?.input.chunks ?? []).filter((chunk) => chunk.type === "task_update");
    assert.deepEqual(
      rows.map((chunk) => [chunk.id, chunk.status, chunk.title]),
      [["hub-working", "in_progress", "Trabalhando… · 10 min"]],
    );
  });

  it("redraws the rows that go on, with their real status, on the rotated card", async () => {
    let now = 1_000_000;
    setSlackAgentClockForTests(() => now);
    const { client, calls } = surfaceClient();
    assert.equal(await beginSlackAgentRun(client, runTarget({ display: "plan" })), "agent");
    const stage = (id: string, title: string, status: string) =>
      runTool(client, "slack.agent.stage", { id, title, status });
    await stage("plan", "Montando o plano", "complete");
    await stage("BAR", "Compilando BAR", "in_progress");
    await stage("GDV", "GDV na fila", "pending");
    now += 9 * MINUTE;
    await runTool(client, "slack.agent.say", { text: "Ainda aqui." });
    const reopened = calls.filter((call) => call.method === "start")[1];
    assert.deepEqual(
      (reopened?.input.chunks ?? [])
        .filter((chunk) => chunk.type === "task_update")
        .map((chunk) => [chunk.id, chunk.status]),
      [
        ["BAR", "in_progress"],
        ["GDV", "pending"],
      ],
    );
  });

  it("does not open a card when nothing is open and nothing arrives to show", async () => {
    let now = 1_000_000;
    setSlackAgentClockForTests(() => now);
    const { client, calls } = surfaceClient();
    assert.equal(await beginSlackAgentRun(client, runTarget({ display: "plan" })), "agent");
    await runTool(client, "slack.agent.stage", {
      id: "plan",
      title: "Montando o plano",
      status: "complete",
    });
    now += 10 * MINUTE;
    await runTool(client, "slack.agent.say", { text: "   " });
    assert.equal(calls.filter((call) => call.method === "start").length, 1);
  });

  it("opens no repeated card in 30 minutes when a step is done and nothing is open", async () => {
    let now = 1_000_000;
    setSlackAgentClockForTests(() => now);
    const { client, calls } = surfaceClient();
    assert.equal(await beginSlackAgentRun(client, runTarget({ display: "plan" })), "agent");
    const done = { id: "fix", title: "Correção no programa", status: "complete" };
    await runTool(client, "slack.agent.stage", done);
    // The model keeps sending the same finished row while it works, and each minute the
    // clock passes the eight-minute limit of the card the row is on.
    for (let minute = 1; minute <= 30; minute += 1) {
      now += MINUTE;
      await runTool(client, "slack.agent.stage", done);
    }
    const cards = calls.filter((call) => call.method === "start");
    assert.equal(cards.length, 1);
    const repeats = calls
      .filter((call) => call.method === "start" || call.method === "append")
      .flatMap((call) => call.input.chunks ?? [])
      .filter((chunk) => chunk.type === "task_update" && chunk.id === "fix");
    assert.equal(repeats.length, 1);
  });

  it("does not carry a finished row to the new card, only the rows still open", async () => {
    let now = 1_000_000;
    setSlackAgentClockForTests(() => now);
    const { client, calls } = surfaceClient();
    assert.equal(await beginSlackAgentRun(client, runTarget({ display: "plan" })), "agent");
    const stage = (id: string, title: string, status: string) =>
      runTool(client, "slack.agent.stage", { id, title, status });
    await stage("fix", "Correção no programa", "complete");
    await stage("prod", "Produção", "in_progress");
    now += 9 * MINUTE;
    // The finished row arrives again after the limit: it must not open a card by itself, and
    // it must not ride along on the card the open row needs.
    await stage("fix", "Correção no programa", "complete");
    await stage("prod", "Produção", "in_progress");
    const cards = calls.filter((call) => call.method === "start");
    assert.equal(cards.length, 2);
    assert.deepEqual(
      (cards[1]?.input.chunks ?? [])
        .filter((chunk) => chunk.type === "task_update")
        .map((chunk) => [chunk.id, chunk.status]),
      [["prod", "in_progress"]],
    );
  });

  it("moves the open rows to a new card when Slack already ended the old one", async () => {
    let ended = false;
    const { client, calls } = surfaceClient({
      appendError: () => (ended ? "message_not_in_streaming_state" : undefined),
    });
    assert.equal(await beginSlackAgentRun(client, runTarget({ display: "plan" })), "agent");
    await runTool(client, "slack.agent.stage", {
      id: "BAR",
      title: "Compilando BAR",
      status: "in_progress",
    });
    ended = true;
    await runTool(client, "slack.agent.stage", {
      id: "GDV",
      title: "GDV na fila",
      status: "pending",
    });
    const reopened = calls.filter((call) => call.method === "start")[1];
    assert.deepEqual(
      (reopened?.input.chunks ?? [])
        .filter((chunk) => chunk.type === "task_update")
        .map((chunk) => [chunk.id, chunk.status]),
      [
        ["BAR", "in_progress"],
        ["GDV", "pending"],
      ],
    );
  });

  it("rotates a card with a step still running by its own clock and redraws it at once", async () => {
    vi.useFakeTimers();
    try {
      const { client, calls } = surfaceClient();
      assert.equal(await beginSlackAgentRun(client, runTarget({ display: "plan" })), "agent");
      await runTool(client, "slack.agent.stage", {
        id: "BAR",
        title: "Compilando BAR",
        status: "in_progress",
      });
      await vi.advanceTimersByTimeAsync(8 * MINUTE + 1);
      const starts = calls.filter((call) => call.method === "start");
      assert.equal(starts.length, 2);
      assert.deepEqual(
        (starts[1]?.input.chunks ?? [])
          .filter((chunk) => chunk.type === "task_update")
          .map((chunk) => [chunk.id, chunk.status]),
        [["BAR", "in_progress"]],
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the working status off for rows written after the turn ended, and brings it back on a wake", async () => {
    const { client, calls } = surfaceClient();
    const target = runTarget({ display: "plan" });
    const launch = context({ display: "plan" });
    assert.equal(await beginSlackAgentRun(client, target), "agent");
    await runTool(client, "slack.agent.finish", { session: "active", text: "Não fechou." }, launch);
    await finishSlackAgentRun(client, target, "success");
    const after = calls.length;

    // The deploy follow still writes a running row with no turn working.
    await runTool(
      client,
      "slack.agent.stage",
      { id: "BAR", title: "Compilando BAR", status: "in_progress" },
      launch,
      { executionId: "exec-2" },
    );
    const idle = calls.slice(after);
    assert.equal(
      idle.some((call) => call.method === "status" && call.input.status === "processing"),
      false,
    );
    assert.equal(lastCall(idle, "status")?.input.status, "active");

    // A wake starts a turn again, and the stop button comes back with it.
    assert.equal(await beginSlackAgentRun(client, target), "agent");
    assert.equal(lastCall(calls, "status")?.input.status, "processing");
  });

  it("closes the card of a finished turn once the last row it wrote is done", async () => {
    const { client, calls } = surfaceClient();
    const target = runTarget({ display: "plan" });
    const launch = context({ display: "plan" });
    assert.equal(await beginSlackAgentRun(client, target), "agent");
    await finishSlackAgentRun(client, target, "success");
    await runTool(
      client,
      "slack.agent.stage",
      { id: "BAR", title: "Compilando BAR", status: "in_progress" },
      launch,
      { executionId: "exec-2" },
    );
    assert.equal(calls.filter((call) => call.method === "stop").length, 0);
    await runTool(
      client,
      "slack.agent.stage",
      { id: "BAR", title: "Compilando BAR", status: "complete" },
      launch,
      { executionId: "exec-2" },
    );
    assert.equal(lastCall(calls, "stop")?.input.sessionStatus, "active");
  });

  it("does not copy the Hub's own row onto a new card when a card rotates", async () => {
    vi.useFakeTimers();
    try {
      const { client, calls } = surfaceClient();
      bindSlackAgentClient(client);
      const target = runTarget({ display: "timeline" });
      const launch = context({ display: "timeline" });
      assert.equal(await beginSlackAgentRun(client, target), "agent");
      await projectSlackAgentTimeline({
        executionId: "exec-1",
        outputContext: launch.outputContext,
        triggerContext: launch.triggerContext,
        item: { type: "tool_call", callId: "c1", name: "bash", status: "running" },
      });
      await vi.advanceTimersByTimeAsync(3_000);
      assert.equal(calls.filter((call) => call.method === "start").length, 1);
      // Nothing but the Hub's counter is open: the card closes before Slack's limit, and no
      // second card repeats the same line.
      await vi.advanceTimersByTimeAsync(9 * MINUTE);
      assert.equal(calls.filter((call) => call.method === "stop").length, 1);
      assert.equal(calls.filter((call) => call.method === "start").length, 1);
    } finally {
      vi.useRealTimers();
    }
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

  it("drops the stop button while a finished turn waits for a follow-up, and brings it back on the next turn", async () => {
    vi.useFakeTimers();
    try {
      const { client, calls } = surfaceClient();
      bindSlackAgentClient(client);
      const target = runTarget({ display: "timeline" });
      assert.equal(await beginSlackAgentRun(client, target), "agent");

      // The agent answered and went idle. The run stays open for 45 minutes of follow-up.
      await pauseSlackAgentTurn(target);
      assert.equal(lastCall(calls, "status")?.input.status, "active");
      const paused = calls.filter((call) => call.method === "status").length;
      await vi.advanceTimersByTimeAsync(10 * MINUTE);
      assert.equal(calls.filter((call) => call.method === "status").length, paused);

      // A follow-up in the same run starts another turn.
      await resumeSlackAgentTurn(target);
      assert.equal(lastCall(calls, "status")?.input.status, "processing");
      const resumed = calls.filter((call) => call.method === "status").length;
      await vi.advanceTimersByTimeAsync(MINUTE + 1);
      assert.equal(calls.filter((call) => call.method === "status").length, resumed + 1);

      await finishSlackAgentRun(client, target, "success");
      assert.equal(lastCall(calls, "status")?.input.status, "suspended");
      // A late turn start after the run ended never brings the button back.
      await resumeSlackAgentTurn(target);
      assert.equal(lastCall(calls, "status")?.input.status, "suspended");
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

  describe("automatic progress row", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    /** Starts a fake clock, a bound client and an open run for the test. */
    async function startRun(locale: string | undefined) {
      vi.useFakeTimers();
      let now = 1_000_000;
      setSlackAgentClockForTests(() => now);
      const { client, calls } = surfaceClient();
      bindSlackAgentClient(client);
      const block = { display: "timeline" as const };
      const launch = context(block, "C1", locale);
      const target = { ...runTarget(block), locale };
      assert.equal(await beginSlackAgentRun(client, target), "agent");
      return {
        calls,
        launch,
        client,
        target,
        tick: async (ms: number) => {
          now += ms;
          await vi.advanceTimersByTimeAsync(ms);
        },
        send: async (callId: string, name: string, status: string) => {
          await projectSlackAgentTimeline({
            executionId: "exec-1",
            outputContext: launch.outputContext,
            triggerContext: launch.triggerContext,
            item: {
              type: "tool_call",
              callId,
              name,
              status,
              detail: {
                input: { command: "curl -H 'Authorization: Bearer TOKEN123'" },
              },
            },
          });
          await vi.advanceTimersByTimeAsync(0);
        },
      };
    }

    it("names an action in plain words, with no tool name, argument or detail while it runs", async () => {
      const { calls, send } = await startRun("pt-BR");
      await send("c1", "shell", "running");
      const chunks = rowsOf(sent(calls), "hub:work");
      assert.equal(chunks.length, 1);
      assert.equal(chunks[0]?.title, "Executando comando");
      assert.equal(chunks[0]?.status, "in_progress");
      assert.equal(chunks[0]?.details, undefined);
      assert.equal(JSON.stringify(sent(calls)).includes("TOKEN123"), false);
    });

    it("groups repeats and ends with one exact total, however many updates came before", async () => {
      const { calls, client, launch, send, tick } = await startRun("pt-BR");
      for (const callId of ["c1", "c2", "c3"]) {
        await send(callId, "shell", "running");
        await tick(3_000);
        await send(callId, "shell", "running");
        await tick(1_000);
        await send(callId, "shell", "completed");
      }
      await tick(60_000);
      await runTool(client, "slack.agent.finish", { session: "suspended" }, launch);

      const chunks = sent(calls);
      const last = rowsOf(chunks, "hub:work").at(-1);
      assert.equal(last?.title, "Executando comandos (3)");
      assert.equal(last?.status, "complete");
      assert.equal(appendedDetails(chunks, "hub:work"), "3 ações · 1 min");
    });

    it("shows a total in seconds such as '3 ações · 12 s'", async () => {
      const { calls, client, launch, send, tick } = await startRun("pt-BR");
      await send("c1", "read", "running");
      await tick(4_000);
      await send("c2", "read", "running");
      await tick(4_000);
      await send("c3", "shell", "running");
      await tick(4_000);
      await runTool(client, "slack.agent.finish", { session: "suspended" }, launch);

      assert.equal(appendedDetails(sent(calls), "hub:work"), "3 ações · 12 s");
    });

    it("labels read, search and MCP calls by kind", async () => {
      const { calls, send, tick } = await startRun("pt-BR");
      const titles: (string | undefined)[] = [];
      const expectedTitles = [
        "Lendo arquivo",
        "Procurando no código",
        "Consultando luckymaker-prod",
        "Consultando e7",
        "Consultando some",
        "Trabalhando…",
      ];
      const names = [
        "read",
        "grep",
        "luckymaker-prod_lm_prod_exec",
        "mcp__e7__team_lookup",
        "some_unknown",
        "mystery",
      ];
      for (const [index, name] of names.entries()) {
        const callId = `call-${String(index)}`;
        await send(callId, name, "running");
        await tick(2_000);
        titles.push(lastRow(calls, "hub:work")?.title);
      }
      assert.deepEqual(titles, expectedTitles);
    });

    it("never draws a row for the Hub's own tools", async () => {
      const { calls, send } = await startRun("pt-BR");
      for (const name of [
        "hub_reply",
        "hub_slack_stage",
        "hub_slack_outcome",
        "hub_slack_finish",
        "hub_finish_execution",
        "hub_load_instruction",
        "mcp__hub__react",
      ]) {
        await send(`id-${name}`, name, "running");
        await send(`id-${name}`, name, "completed");
      }
      assert.equal(sent(calls).length, 0);
    });

    it("stops drawing once the model publishes a stage and closes the row as done", async () => {
      const { calls, client, launch, send, tick } = await startRun("pt-BR");
      await send("c1", "shell", "running");
      await tick(5_000);
      await runTool(
        client,
        "slack.agent.stage",
        {
          id: "read",
          title: "Lendo o chamado e o produto",
          status: "in_progress",
        },
        launch,
      );
      await send("c2", "shell", "running");
      await send("c3", "read", "running");

      const chunks = sent(calls);
      const auto = rowsOf(chunks, "hub:work");
      assert.equal(auto.at(-1)?.status, "complete");
      assert.equal(auto.length, 2);
      assert.equal(rowsOf(chunks, "read").length > 0, true);
    });

    it("warns only for a call that reported a failure", async () => {
      const { calls, client, launch, send } = await startRun("pt-BR");
      await send("c1", "shell", "running");
      await send("c1", "shell", "failed");
      await runTool(client, "slack.agent.finish", { session: "suspended" }, launch);
      assert.equal(lastRow(calls, "hub:work")?.status, "error");
    });

    it("leaves the row done when the Hub closes a call that never reported its end", async () => {
      const { calls, client, launch, send, tick } = await startRun("pt-BR");
      await send("c1", "shell", "running");
      await send("c2", "read", "running");
      await tick(10_000);
      await runTool(client, "slack.agent.finish", { session: "suspended" }, launch);
      assert.equal(lastRow(calls, "hub:work")?.status, "complete");
    });

    it("leaves the row done when the run itself fails", async () => {
      const { calls, client, target, send, tick } = await startRun("pt-BR");
      await send("c1", "shell", "running");
      await tick(5_000);
      await finishSlackAgentRun(client, target, "failure");
      assert.equal(lastRow(calls, "hub:work")?.status, "complete");
    });

    it("reproduces the support ticket: only the model's stages, no tool names, no warnings", async () => {
      const { calls, client, launch, send, tick } = await startRun("pt-BR");
      const model = (id: string, title: string, status: string) =>
        runTool(client, "slack.agent.stage", { id, title, status }, launch);
      await send("t0", "hub_slack_finish", "running");
      await send("t0", "hub_slack_finish", "completed");
      await model("ler", "Lendo o chamado e o produto", "in_progress");
      const steps: [string, string][] = [
        ["shell", "t1"],
        ["read", "t2"],
        ["shell", "t3"],
        ["shell", "t4"],
        ["hub_slack_stage", "t5"],
        ["hub_reply", "t6"],
        ["hub_slack_stage", "t7"],
        ["hub_reply", "t8"],
        ["hub_slack_outcome", "t9"],
        ["hub_finish_execution", "t10"],
      ];
      for (const [name, callId] of steps) {
        await send(callId, name, "running");
        await tick(1_000);
        await send(callId, name, "completed");
      }
      await model("ler", "Lendo o chamado e o produto", "complete");
      await runTool(client, "slack.agent.finish", { session: "suspended" }, launch);

      const chunks = sent(calls).filter(isTaskUpdate);
      assert.deepEqual(rowIds(chunks), ["ler"]);
      assert.equal(chunks.some(isWarning), false);
      assert.equal(JSON.stringify(chunks).match(/hub_|shell|"read"/u), null);
    });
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

  it("gives the warning row the reason the run ended (SUP-0053)", async () => {
    const { client, calls } = surfaceClient();
    const block = { display: "timeline" as const };
    const launch = context(block);
    const target = runTarget(block);
    assert.equal(await beginSlackAgentRun(client, target), "agent");
    await runTool(
      client,
      "slack.agent.stage",
      { id: "caso", title: "Montando o caso a partir do chamado", status: "in_progress" },
      launch,
    );

    const reason = "Minha sessão acabou antes de eu conseguir responder.";
    await finishSlackAgentRun(client, target, "failure", reason);

    const marked = calls
      .filter((call) => call.method === "append")
      .flatMap((call) => call.input.chunks ?? [])
      .find((chunk) => chunk.id === "caso");
    assert.equal(marked?.status, "error");
    assert.equal(marked?.details, reason);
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
    await runTool(renamed.client, "slack.agent.title", {
      title: "Pedido de hoje",
    });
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
    await runTool(failed.client, "slack.agent.fail", {
      output: "The calendar was down.",
    });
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
    await noteSlackAgentSessionStopped({
      teamId: "T1",
      channelId: "C1",
      threadTs: "1.1",
    });
    assert.equal(
      stopped.calls.some((call) => call.method === "stop"),
      true,
    );
    await assert.rejects(
      () => runTool(stopped.client, "slack.agent.say", { text: "One more line." }),
      /The person stopped this Slack session/u,
    );
  });

  it("lets the next run of a thread draw its card after the person stopped an earlier run", async () => {
    const { client, calls } = surfaceClient();
    bindSlackAgentClient(client);
    await runTool(client, "slack.agent.stage", {
      id: "read",
      title: "Reading",
      status: "in_progress",
    });
    await noteSlackAgentSessionStopped({ teamId: "T1", channelId: "C1", threadTs: "1.1" });

    // The person writes in the same thread again, which starts a new run there.
    assert.equal(await beginSlackAgentRun(client, runTarget({ display: "plan" })), "agent");
    await runTool(
      client,
      "slack.agent.stage",
      { id: "fix", title: "Fixing", status: "in_progress" },
      context({ display: "plan" }),
      { executionId: "exec-2" },
    );

    assert.equal(calls.filter((call) => call.method === "start").length, 2);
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
    assert.equal(lastCall(idle.calls, "stop")?.input.sessionStatus, "suspended");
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
    await noteSlackAgentSessionStopped({
      teamId: "T1",
      channelId: "C1",
      threadTs: "1.1",
    });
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
      assert.ok(text.length <= 3_000, "every section stays under Slack's limit");
    }
    const joined = sections.map((section) => stringField(section["text"], "text") ?? "").join("\n");
    assert.equal(joined, paragraphs.join("\n"));
  });

  it("keeps a reply's table as a table block when the finish puts the buttons under it", async () => {
    const { client, calls } = surfaceClient();
    const block = { display: "plan" as const, feedback: true };
    const launch = context(block);
    await beginSlackAgentRun(client, runTarget(block));
    const reply = createSlackReplyExecutor({ client });
    await reply({
      agentExecutionId: "exec-1",
      toolType: "slack.reply",
      args: { content: "Resumo:\n\n| Item | Total |\n|---|---|\n| a | 1 |" },
      outputContext: launch.outputContext,
      triggerContext: launch.triggerContext,
    });
    await runTool(
      client,
      "slack.agent.finish",
      { session: "suspended", choices: [{ label: "Confirmar" }] },
      launch,
    );
    assert.deepEqual(blockTypes(lastCall(calls, "update")?.input.blocks), [
      "section",
      "table",
      "actions",
      "context_actions",
    ]);
  });

  it("puts the buttons under the table as code when Slack refuses the table block", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const { client, calls } = surfaceClient({ refuseTableBlocks: true });
    const block = { display: "plan" as const, feedback: true };
    const launch = context(block);
    await beginSlackAgentRun(client, runTarget(block));
    await runTool(
      client,
      "slack.agent.finish",
      {
        session: "suspended",
        text: "Resumo:\n\n| Item | Total |\n|---|---|\n| a | 1 |",
        choices: [{ label: "Confirmar" }],
      },
      launch,
    );
    const posts = calls.filter((call) => call.method === "message");
    assert.deepEqual(
      posts.map((call) => blockTypes(call.input.blocks)),
      [
        ["section", "table", "actions", "context_actions"],
        ["section", "actions", "context_actions"],
      ],
    );
    assert.equal(
      stringField(posts[1]?.input.blocks?.[0]?.["text"], "text"),
      "Resumo:\n\n```\nItem | Total\n-----+------\na    |     1\n```",
    );
    assert.equal(
      warn.mock.calls.filter(
        (call) => call[1] === "Slack refused the table blocks; posting the message as text",
      ).length,
      1,
    );
    warn.mockRestore();
  });

  it("posts its own message when the run never replied", async () => {
    const { client, calls } = surfaceClient();
    const block = { display: "plan" as const, feedback: true };
    const launch = context(block);
    await beginSlackAgentRun(client, runTarget(block));
    await runTool(
      client,
      "slack.agent.finish",
      {
        session: "suspended",
        choices: [{ label: "Confirmar", value: "confirmar" }],
      },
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
    const { client, calls } = surfaceClient({
      updateError: "cant_update_message",
    });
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
        choices: [{ label: "Confirmar", value: "confirmar" }],
      },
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
        items: [
          {
            id: "1",
            text: "Ler o pedido",
            status: "pending",
            completed: false,
          },
        ],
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
        items: [
          {
            id: "1",
            text: "Ler o pedido",
            status: "pending",
            completed: false,
          },
        ],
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
        items: [
          {
            id: "1",
            text: "Ler o pedido",
            status: "pending",
            completed: false,
          },
        ],
      },
    });
    await projectSlackAgentTimeline({
      executionId: "exec-1",
      outputContext: launch.outputContext,
      triggerContext: launch.triggerContext,
      item: {
        type: "assistant_message",
        text: "Vou ler o pedido.",
        messageId: "m1",
      },
    });
    await projectSlackAgentTimeline({
      executionId: "exec-1",
      outputContext: launch.outputContext,
      triggerContext: launch.triggerContext,
      item: {
        type: "assistant_message",
        text: "Agora vou corrigir.",
        messageId: "m2",
      },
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
    const block = {
      display: "plan" as const,
      assistant_text: "final" as const,
    };
    const launch = context(block);
    await beginSlackAgentRun(client, runTarget(block));
    await projectSlackAgentTimeline({
      executionId: "exec-1",
      outputContext: launch.outputContext,
      triggerContext: launch.triggerContext,
      item: {
        type: "todo",
        items: [
          {
            id: "1",
            text: "Ler o pedido",
            status: "pending",
            completed: false,
          },
        ],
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
      item: {
        type: "assistant_message",
        text: "Vou ler o pedido.",
        messageId: "m1",
      },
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
      lastCall(calls, "stop")
        ?.input.chunks?.filter((chunk) => chunk.type === "markdown_text")
        .map((chunk) => chunk.text),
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
        items: [
          {
            id: "1",
            text: "Ler o pedido",
            status: "pending",
            completed: false,
          },
        ],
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
        .flatMap((call) => call.input.chunks ?? [])
        .filter((chunk) => chunk.type === "markdown_text"),
      [],
    );
    await finishSlackAgentRun(rotated.client, runTarget(block), "success");
    const closed = lastCall(rotated.calls, "stop");
    assert.deepEqual(
      closed?.input.chunks
        ?.filter((chunk) => chunk.type === "markdown_text")
        .map((chunk) => chunk.text),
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

/** A chunk as the recording client keeps it. */
type Row = NonNullable<RecordedCall["input"]["chunks"]>[number];

/** Every row chunk the Slack API received, in order. */
function sent(calls: readonly RecordedCall[]): Row[] {
  return calls
    .filter((call) => call.method === "start" || call.method === "append")
    .flatMap((call) => call.input.chunks ?? []);
}

function rowsOf(chunks: readonly Row[], id: string): Row[] {
  return chunks.filter((chunk) => chunk.id === id);
}

function lastRow(calls: readonly RecordedCall[], id: string): Row | undefined {
  return rowsOf(sent(calls), id).at(-1);
}

/** Ids of the distinct rows that were sent, in the order they first appeared. */
function rowIds(chunks: readonly Row[]): (string | undefined)[] {
  return [...new Set(chunks.map(idOf))];
}

function idOf(chunk: Row): string | undefined {
  return chunk.id;
}

function isTaskUpdate(chunk: Row): boolean {
  return chunk.type === "task_update";
}

function isWarning(chunk: Row): boolean {
  return chunk.status === "error";
}

/** What a client that appends `details` on every update of one row would show. */
function appendedDetails(chunks: readonly Row[], id: string): string {
  return rowsOf(chunks, id)
    .map((chunk) => chunk.details ?? "")
    .join("");
}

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
    triggerContext: {
      event: { slack: { trigger_message: { author: { id: "U1" } } } },
    },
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
  method:
    | "status"
    | "rename"
    | "start"
    | "append"
    | "stop"
    | "delete"
    | "prompts"
    | "message"
    | "update";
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
    /** Answers `invalid_blocks` to a post or an update that carries a table block. */
    refuseTableBlocks?: boolean;
    /** Error every append answers with, as when Slack already ended the card. */
    appendError?: () => string | undefined;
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
  const refusesTables = (blocks: readonly Record<string, unknown>[] | undefined): boolean =>
    options.refuseTableBlocks === true && (blocks ?? []).some((block) => block["type"] === "table");
  const client: SlackBotClient = {
    sendMessage: (input) => {
      calls.push({ method: "message", input });
      if (refusesTables(input.blocks)) {
        return Promise.resolve({ ok: false, error: "invalid_blocks" });
      }
      // The reply executor keeps the timestamp to update that message later.
      return Promise.resolve({ ok: true, ts: "1.500" });
    },
    updateMessage: (input) => {
      calls.push({ method: "update", input });
      if (refusesTables(input.blocks)) {
        return Promise.resolve({ ok: false, error: "invalid_blocks" });
      }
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
      return Promise.resolve({
        ...ok(options.startError),
        ts: `1.${String(stream)}`,
      });
    },
    appendAgentStream: (input) => {
      calls.push({ method: "append", input });
      const error = options.appendError?.();
      return Promise.resolve(error === undefined ? { ok: true } : { ok: false, error });
    },
    stopAgentStream: (input) => {
      calls.push({ method: "stop", input });
      return Promise.resolve({ ok: true });
    },
    deleteMessage: (input) => {
      calls.push({ method: "delete", input });
      return Promise.resolve({ ok: true });
    },
    setSuggestedPrompts: (input) => {
      calls.push({ method: "prompts", input });
      return Promise.resolve({ ok: true });
    },
  };
  return { client, calls };
}
