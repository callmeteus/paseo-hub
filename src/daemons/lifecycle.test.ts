import type { LaunchMachineIntent } from "../dispatcher/launch-machine-intent.js";
import { promptDeliveredToAgent } from "./unattended-execution.js";
import { DaemonResponseLostError } from "./protocol.js";
import type { AgentConnection } from "./agents/index.js";
import assert from "node:assert/strict";
import { describe, it, vi } from "vitest";
import { createMemoryDatabase } from "../db/memory.js";
import type { DaemonEvent, DaemonConnection } from "./protocol.js";
import {
  createDaemonDispatchLifecycle,
  DaemonDispatchFailure,
  executionWorkspaceTitle,
  type DaemonDispatchLifecycle,
} from "./lifecycle.js";
import { createDurableWorkflowHandler } from "../workflows/engine.js";
import type { TriggerProvider } from "../triggers/index.js";
import { createUnlimitedEntitlementsService } from "../entitlements/test-utils.js";
import type { DaemonRecord } from "../db/types.js";
import { createLogger, serializeError } from "../logger.js";
import { MAX_EXPLICIT_AGENT_TITLE_CHARS } from "@getpaseo/protocol/agent-title-limits";
import { assertOneFailure, FailureLogStream } from "../test-utils/failure-logs.js";
import {
  beginSlackAgentRun,
  bindSlackAgentClient,
  resetSlackAgentSurfaceForTests,
  slackAgentRunTargetFromContexts,
} from "../triggers/slack/agent-surface.js";
import type { SlackBotClient } from "../triggers/slack/client.js";

const DAEMON_ID = "daemon-ack-test";
const AGENT_ID = "agent-ack-test";
const EXECUTION_ID = "00000000-0000-4000-8000-000000000001";
const ACKNOWLEDGED_AT = new Date("2026-01-01T00:00:01.000Z");

describe("execution workspace title", () => {
  const executionId = "e6a296d1-1f0c-4c4e-9b2a-000000000000";

  it("defaults to the trigger name and the execution prefix", () => {
    assert.equal(
      executionWorkspaceTitle({ triggerName: "paseo-pr-triage" }, executionId),
      "Hub · paseo-pr-triage · e6a296d1",
    );
  });

  it("prefers an authored title, trimmed and clamped to the daemon limit", () => {
    assert.equal(
      executionWorkspaceTitle(
        { triggerName: "intake", title: "  Intake · e6a296d1  " },
        executionId,
      ),
      "Intake · e6a296d1",
    );
    assert.equal(
      executionWorkspaceTitle(
        {
          triggerName: "intake",
          title: `${"x".repeat(MAX_EXPLICIT_AGENT_TITLE_CHARS)} tail`,
        },
        executionId,
      ),
      "x".repeat(MAX_EXPLICIT_AGENT_TITLE_CHARS),
    );
    assert.equal(
      executionWorkspaceTitle({ triggerName: "intake", title: "   " }, executionId),
      "Hub · intake · e6a296d1",
    );
  });
});

describe("durable Hub action acknowledgement state", () => {
  it("keeps the classified dispatch code in redacted error logs", () => {
    const diagnostic = serializeError(
      new DaemonDispatchFailure("github_authority_unavailable", {
        cause: Object.assign(new Error("credential detail must not be logged"), {
          code: "github_authority_unavailable",
        }),
      }),
    );

    assert.equal(diagnostic["code"], "github_authority_unavailable");
    const cause = diagnostic["cause"];
    assert.ok(typeof cause === "object" && cause !== null);
    assert.equal(Reflect.get(cause, "code"), "github_authority_unavailable");
    assert.equal(JSON.stringify(diagnostic).includes("credential detail"), false);
  });

  it.each(["spawning", "running"] as const)(
    "recovers %s delivery and observation when reconnects overlap after creation",
    async (status) => {
      const database = createMemoryDatabase();
      const daemon = daemonRecord();
      const intent: LaunchMachineIntent = {
        kind: "launch_machine",
        organizationId: "org-reconnect",
        projectId: "project-reconnect",
        triggerRunId: "run-reconnect",
        triggerName: "reconnect",
        environmentName: "runner",
        environment: {
          kind: "daemon",
          daemonId: daemon.id,
          authoredSlug: daemon.slug,
          cwd: "/repo",
        },
        agent: { provider: "codex" },
        prompt: "Full prompt ".repeat(100),
        allowOutputs: [],
        autoArchive: false,
        background: false,
        triggerContext: {},
        outputContext: {},
        configurationRevisionId: "revision-reconnect",
        hubConfig: {},
      };
      await database.insertAgentExecution({
        id: EXECUTION_ID,
        organizationId: intent.organizationId,
        projectId: intent.projectId,
        machineId: null,
        daemonId: daemon.id,
        triggerContext: {},
        outputContext: {},
        configurationRevisionId: intent.configurationRevisionId,
        launchIntent: intent,
      });
      if (status === "running") await database.transitionAgentExecution(EXECUTION_ID, "running");
      let started!: () => void;
      const sending = new Promise<void>((resolve) => {
        started = resolve;
      });
      let loseResponse!: (error: Error) => void;
      const response = new Promise<void>((_resolve, reject) => {
        loseResponse = reject;
      });
      const deliveries = new Map<string, string>();
      let creates = 0;
      let currentSends = 0;
      let subscriptions = 0;
      const agent = {
        id: AGENT_ID,
        workspaceId: "workspace-reconnect",
        status: "idle" as const,
      };
      const agents: AgentConnection = {
        create: async () => {
          creates++;
          return agent;
        },
        get: async () => agent,
        restore: async () => true,
        control: async () => {},
        watch: async () => {
          subscriptions++;
          return () => {
            subscriptions--;
          };
        },
        send: async (_agentId, messageId, text) => {
          deliveries.set(messageId, text);
          started();
          await response;
        },
      };
      let connection: DaemonConnection = {
        agents,
        getProviderSnapshot: async () => {
          throw new Error("Provider catalog is not used");
        },
        refreshProviderSnapshot: async () => {},
        validateAgentConfiguration: async () => ({ valid: true }),
      };
      const lifecycle = createDaemonDispatchLifecycle({
        database,
        connectionForDaemon: () => connection,
        publicBaseUrl: "https://hub.test",
        completionTokenSecret: "test-secret",
      });
      try {
        const original = lifecycle.recoverDaemon(daemon);
        await sending;
        connection = {
          ...connection,
          agents: {
            ...agents,
            send: async (_agentId, messageId, text) => {
              currentSends++;
              assert.equal(deliveries.get(messageId), text);
              deliveries.set(messageId, text);
            },
          },
        };
        const replacement = lifecycle.recoverDaemon(daemon);
        loseResponse(new DaemonResponseLostError());
        await Promise.all([original, replacement]);
        assert.equal(currentSends, 1);
        assert.equal(creates, 1);
        assert.deepEqual(
          [...deliveries],
          [[EXECUTION_ID, promptDeliveredToAgent({ prompt: intent.prompt, provider: "codex" })]],
        );
        assert.equal((await database.findAgentExecutionById(EXECUTION_ID))?.status, "running");
        assert.equal(lifecycle.activeExecutionObservationCount(), 1);
        assert.equal(subscriptions, 1);
      } finally {
        await lifecycle.stop();
      }
      assert.equal(subscriptions, 0);
    },
  );

  it("logs a daemon execution recovery failure exactly once", async () => {
    const canary = "daemon-lifecycle-secret-4c09";
    const database = createMemoryDatabase();
    const daemon = daemonRecord();
    const executionId = "00000000-0000-4000-8000-0000000000f1";
    await database.insertAgentExecution({
      id: executionId,
      organizationId: "organization-lifecycle-log",
      projectId: "project-lifecycle-log",
      machineId: null,
      daemonId: daemon.id,
      triggerContext: {},
      outputContext: {},
      configurationRevisionId: "revision-lifecycle-log",
    });
    vi.spyOn(database, "findAgentExecutionById").mockRejectedValueOnce(new Error(canary));
    const stream = new FailureLogStream();
    const lifecycle = createDaemonDispatchLifecycle({
      database,
      connectionForDaemon: () => new AcknowledgementConnection(),
      publicBaseUrl: "http://hub.test",
      test: { logger: createLogger(stream) },
    });

    await lifecycle.recoverDaemon(daemon);

    assertOneFailure(stream, {
      operation: "daemon.execution.recover",
      component: "daemons",
      canary,
    });
    await lifecycle.stop();
  });

  it("owns a rejected daemon event without leaking it to the process", async () => {
    const fixture = await acknowledgementFixture();
    await fixture.lifecycle.recoverPendingHubActions(DAEMON_ID);
    vi.spyOn(fixture.database, "recordAgentExecutionHubAcknowledgement").mockRejectedValueOnce(
      new Error("database event write failed"),
    );

    try {
      await fixture.connection.emitObserved(turnCompleted());
      await new Promise<void>((resolve) => setImmediate(resolve));
    } finally {
      await fixture.lifecycle.stop();
    }
  });

  it("defers workflow-owned terminal provider failure notification to the outbox", async () => {
    const database = createMemoryDatabase();
    let failureHooks = 0;
    const provider: TriggerProvider = {
      name: "test",
      eventNames: ["manual.test"],
      match: () => Promise.resolve([]),
      onAgentExecutionFailed: async () => {
        failureHooks += 1;
      },
    };
    const lifecycle = createDaemonDispatchLifecycle({
      database,
      connectionForDaemon: () => undefined,
      providers: [provider],
    });
    const run = (
      await database.createAcceptedTriggerRun({
        organizationId: "org-workflow-terminal",
        projectId: "project-workflow-terminal",
        configurationRevisionId: "revision-workflow-terminal",
        providerEventReceiptId: "receipt-workflow-terminal",
        configuredTriggerName: "terminal",
        prompt: "raw",
        inputs: {},
        triggerContext: { provider: "test" },
        outputContext: { provider: "test" },
        deadlineAt: new Date("2099-01-01T00:00:00.000Z"),
        stepIds: ["step"],
      })
    ).run;
    const step = (await database.listWorkflowStepRunsForTriggerRun(run.id))[0]!;
    const execution = await database.insertAgentExecution({
      id: "00000000-0000-4000-8000-0000000000dd",
      organizationId: run.organizationId,
      projectId: run.projectId,
      machineId: null,
      daemonId: DAEMON_ID,
      triggerContext: run.triggerContext,
      outputContext: run.outputContext,
      configurationRevisionId: run.configurationRevisionId,
      workflowStepRunId: step.id,
      deadlineAt: new Date("2000-01-01T00:00:00.000Z"),
      idleDeadlineAt: new Date("2000-01-01T00:00:00.000Z"),
    });
    await database.linkWorkflowStepRunExecution(step.id, execution.id);

    await lifecycle.recoverAgentExecutionDeadlines();

    assert.equal(failureHooks, 0);
    const pendingDelivery = await database.findTriggerRunById(run.id);
    assert.equal(pendingDelivery?.status, "failed");
    assert.equal(pendingDelivery?.outcome, "accepted");
    assert.equal(
      pendingDelivery?.outcome === "accepted"
        ? pendingDelivery.terminalNotificationDeliveredAt
        : null,
      null,
    );

    const engine = createDurableWorkflowHandler({
      database,
      entitlements: createUnlimitedEntitlementsService(),
      providers: [],
      onWorkflowRunTerminal: (terminalRun) => lifecycle.notifyWorkflowRunTerminal(terminalRun),
    }).engine;
    await engine.processAvailable();

    const delivered = await database.findTriggerRunById(run.id);
    assert.equal(failureHooks, 1);
    assert.equal(
      delivered?.outcome === "accepted"
        ? delivered.terminalNotificationDeliveredAt !== null
        : false,
      true,
    );
    await lifecycle.stop();
  });

  it("ignores unrelated failed or canceled tools when finish_execution completes", async () => {
    const fixture = await acknowledgementFixture();
    await fixture.lifecycle.recoverPendingHubActions(DAEMON_ID);

    await fixture.connection.emit(toolCall("shell-call", "shell", "failed"));
    await fixture.connection.emit(toolCall("other-call", "other", "canceled"));
    await fixture.connection.emit(
      toolCall("finish-call", "mcp__hub__finish_execution", "completed"),
    );
    await fixture.connection.emit(
      toolCall("finish-call-retry", "hub.finish_execution", "canceled"),
    );
    await fixture.connection.emit(turnCompleted());
    await fixture.connection.emit(agentIdle());

    const execution = await fixture.database.findAgentExecutionById(EXECUTION_ID);
    assert.equal(execution?.hubActionAcknowledgements.finishExecutionCall?.callId, "finish-call");
    assert.equal(execution?.hubActionAcknowledgements.finishExecutionCall?.status, "completed");
    assert.deepEqual(fixture.connection.actions, ["archive"]);
    assert.notEqual(execution?.hubActionReadyAt, null);
    assert.notEqual(execution?.hubActionCompletedAt, null);
    await fixture.lifecycle.stop();
  });

  it.each(["running", "canceled"] as const)(
    "does not archive while finish_execution is %s",
    async (status) => {
      const fixture = await acknowledgementFixture();
      await fixture.lifecycle.recoverPendingHubActions(DAEMON_ID);

      await fixture.connection.emit(toolCall("finish-call", "hub.finish_execution", status));
      await fixture.connection.emit(turnCompleted());
      await fixture.connection.emit(agentIdle());

      const execution = await fixture.database.findAgentExecutionById(EXECUTION_ID);
      assert.deepEqual(fixture.connection.actions, []);
      assert.equal(execution?.hubActionReadyAt, null);
      assert.equal(execution?.hubActionCompletedAt, null);
      await fixture.lifecycle.stop();
    },
  );

  it("resumes durable partial signals across restart and archives exactly once", async () => {
    const fixture = await acknowledgementFixture();
    await fixture.lifecycle.recoverPendingHubActions(DAEMON_ID);
    await fixture.connection.emit(toolCall("finish-call", "hub.finish_execution", "completed"));
    await fixture.lifecycle.stop();

    fixture.lifecycle = createLifecycle(fixture.database, fixture.connection);
    await fixture.lifecycle.recoverPendingHubActions(DAEMON_ID);
    assert.equal(
      (await fixture.database.findAgentExecutionById(EXECUTION_ID))?.hubActionReadyAt,
      null,
    );
    await fixture.connection.emit(turnCompleted());
    await fixture.lifecycle.stop();

    fixture.lifecycle = createLifecycle(fixture.database, fixture.connection);
    await fixture.lifecycle.recoverPendingHubActions(DAEMON_ID);
    assert.notEqual(
      (await fixture.database.findAgentExecutionById(EXECUTION_ID))?.hubActionAcknowledgements
        .terminalAt,
      null,
    );
    await fixture.connection.emit(agentIdle());

    fixture.lifecycle = createLifecycle(fixture.database, fixture.connection);
    await fixture.lifecycle.recoverPendingHubActions(DAEMON_ID);
    const execution = await fixture.database.findAgentExecutionById(EXECUTION_ID);
    assert.deepEqual(fixture.connection.actions, ["archive"]);
    assert.notEqual(execution?.hubActionReadyAt, null);
    assert.notEqual(execution?.hubActionCompletedAt, null);
    await fixture.lifecycle.stop();
  });

  it("interrupts a live execution when Slack stops the session", async () => {
    const database = createMemoryDatabase();
    const executionId = "00000000-0000-4000-8000-0000000000f2";
    const reasons: string[] = [];
    const provider: TriggerProvider = {
      name: "slack",
      eventNames: ["slack.mention"],
      match: () => Promise.resolve([]),
      onAgentExecutionFailed: async (_triggerContext, _outputContext, reason) => {
        reasons.push(reason);
      },
    };
    await database.insertAgentExecution({
      id: executionId,
      organizationId: "org-stop",
      projectId: "project-stop",
      machineId: null,
      daemonId: DAEMON_ID,
      triggerContext: { provider: "slack" },
      outputContext: { provider: "slack" },
      configurationRevisionId: "revision-stop",
    });
    await database.saveAgentSession({
      id: "session-stop",
      organizationId: "org-stop",
      projectId: "project-stop",
      continuationKey: null,
      daemonId: DAEMON_ID,
      agentId: AGENT_ID,
      workspaceId: "workspace",
      compatibility: "test",
      capabilityTokenHash: "test",
      tools: [],
      creationOptions: {
        provider: "codex",
        cwd: "/workspace",
        env: {},
        toolPolicy: { preapproved: [] },
      },
    });
    await database.attachExecutionToSession(executionId, "session-stop");
    await database.attachAgentToExecution(executionId, DAEMON_ID, AGENT_ID);
    const connection = new AcknowledgementConnection();
    const lifecycle = createDaemonDispatchLifecycle({
      database,
      publicBaseUrl: "http://hub.test",
      completionTokenSecret: "test-secret",
      providers: [provider],
      connectionForDaemon: (daemonId) => (daemonId === DAEMON_ID ? connection : undefined),
    });

    await lifecycle.interruptAgentExecutions([executionId, "missing"]);

    const execution = await database.findAgentExecutionById(executionId);
    assert.equal(execution?.status, "failed");
    assert.deepEqual(execution?.result, { status: "failed", reason: "stopped_by_user" });
    assert.deepEqual(connection.actions, ["interrupt"]);
    assert.deepEqual(reasons, ["stopped_by_user"]);
    await lifecycle.stop();
  });

  it("scopes an interruption to the one conversation that matched", async () => {
    const database = createMemoryDatabase();
    const inThread = "00000000-0000-4000-8000-0000000000f3";
    const otherThread = "00000000-0000-4000-8000-0000000000f4";
    const inThreadKey = '["slack","team","channel","111"]';
    const reasons: string[] = [];
    const provider: TriggerProvider = {
      name: "slack",
      eventNames: ["slack.message"],
      match: () => Promise.resolve([]),
      onAgentExecutionFailed: async (_context, _output, reason) => {
        reasons.push(reason);
      },
    };
    const session = (id: string, continuationKey: string) => ({
      id,
      organizationId: "org-stop",
      projectId: "project-stop",
      continuationKey,
      daemonId: DAEMON_ID,
      agentId: AGENT_ID,
      workspaceId: "workspace",
      compatibility: "test",
      capabilityTokenHash: "test",
      tools: [],
      creationOptions: {
        provider: "codex" as const,
        cwd: "/workspace",
        env: {},
        toolPolicy: { preapproved: [] },
      },
    });
    await database.saveAgentSession(session("session-thread", inThreadKey));
    await database.saveAgentSession(session("session-other", '["slack","team","channel","222"]'));
    for (const id of [inThread, otherThread]) {
      await database.insertAgentExecution({
        id,
        organizationId: "org-stop",
        projectId: "project-stop",
        machineId: null,
        daemonId: DAEMON_ID,
        triggerContext: { provider: "slack" },
        outputContext: { provider: "slack" },
        configurationRevisionId: "revision-stop",
      });
      await database.attachAgentToExecution(id, DAEMON_ID, AGENT_ID);
    }
    await database.attachExecutionToSession(inThread, "session-thread");
    await database.attachExecutionToSession(otherThread, "session-other");
    const connection = new AcknowledgementConnection();
    const lifecycle = createDaemonDispatchLifecycle({
      database,
      publicBaseUrl: "http://hub.test",
      completionTokenSecret: "test-secret",
      providers: [provider],
      connectionForDaemon: (daemonId) => (daemonId === DAEMON_ID ? connection : undefined),
    });

    const stopped = await lifecycle.interruptActiveConversationExecutions(
      "project-stop",
      inThreadKey,
    );

    assert.deepEqual(stopped, [inThread]);
    assert.equal((await database.findAgentExecutionById(inThread))?.status, "failed");
    assert.notEqual((await database.findAgentExecutionById(otherThread))?.status, "failed");
    assert.deepEqual(reasons, ["stopped_by_user"]);
    await lifecycle.stop();
  });

  it("stops a run of another project in the organization that has no session key", async () => {
    // The alert run uses `continuation: new` and runs in its own runtime project. The
    // ack trigger that asks for the stop runs in another one.
    const database = createMemoryDatabase();
    const inThreadKey = '["slack","team","channel","333"]';
    const provider: TriggerProvider = {
      name: "slack",
      eventNames: ["slack.message"],
      match: () => Promise.resolve([]),
    };
    const startRun = async (executionId: string, key: string, organizationId = "org-stop") => {
      const run = (
        await database.createAcceptedTriggerRun({
          organizationId,
          projectId: "project-diagnosis",
          configurationRevisionId: "revision-stop",
          providerEventReceiptId: `receipt-${executionId}`,
          configuredTriggerName: "diagnostico",
          conversation: { key, label: "Slack thread" },
          prompt: "alerta",
          inputs: {},
          triggerContext: { provider: "slack" },
          outputContext: { provider: "slack" },
          deadlineAt: new Date("2099-01-01T00:00:00.000Z"),
          stepIds: ["step"],
        })
      ).run;
      const step = (await database.listWorkflowStepRunsForTriggerRun(run.id))[0]!;
      await database.insertAgentExecution({
        id: executionId,
        organizationId: run.organizationId,
        projectId: run.projectId,
        machineId: null,
        daemonId: DAEMON_ID,
        triggerContext: run.triggerContext,
        outputContext: run.outputContext,
        configurationRevisionId: run.configurationRevisionId,
        workflowStepRunId: step.id,
      });
      await database.linkWorkflowStepRunExecution(step.id, executionId);
      await database.attachAgentToExecution(executionId, DAEMON_ID, AGENT_ID);
    };
    const inThread = "00000000-0000-4000-8000-0000000000f5";
    const otherThread = "00000000-0000-4000-8000-0000000000f6";
    const otherOrganization = "00000000-0000-4000-8000-0000000000f7";
    await startRun(inThread, inThreadKey);
    await startRun(otherThread, '["slack","team","channel","444"]');
    await startRun(otherOrganization, inThreadKey, "org-other");
    const connection = new AcknowledgementConnection();
    const lifecycle = createDaemonDispatchLifecycle({
      database,
      publicBaseUrl: "http://hub.test",
      completionTokenSecret: "test-secret",
      providers: [provider],
      connectionForDaemon: (daemonId) => (daemonId === DAEMON_ID ? connection : undefined),
    });

    const stopped = await lifecycle.interruptActiveConversationExecutions(
      "project-ack",
      inThreadKey,
      "org-stop",
    );

    assert.deepEqual(stopped, [inThread]);
    assert.equal((await database.findAgentExecutionById(inThread))?.status, "failed");
    assert.notEqual((await database.findAgentExecutionById(otherThread))?.status, "failed");
    assert.notEqual((await database.findAgentExecutionById(otherOrganization))?.status, "failed");
    assert.deepEqual((await database.findAgentExecutionById(inThread))?.result, {
      status: "failed",
      reason: "stopped_by_user",
    });
    await lifecycle.stop();
  });
});

function silentRetryIntent(): LaunchMachineIntent {
  return {
    kind: "launch_machine",
    organizationId: "org-stop",
    projectId: "project-stop",
    triggerRunId: "run-stop",
    triggerName: "resume",
    environmentName: "runner",
    environment: {
      kind: "daemon",
      daemonId: DAEMON_ID,
      authoredSlug: "daemon-ack",
      cwd: "/repo",
    },
    agent: { provider: "codex" },
    prompt: "classifique o cartão",
    allowOutputs: [],
    autoArchive: false,
    background: false,
    triggerContext: { provider: "slack" },
    outputContext: { provider: "slack" },
    configurationRevisionId: "revision-stop",
    hubConfig: {},
  };
}

describe("Slack stop button between turns", () => {
  it("takes the stop button off when the agent finishes a turn of a run held for a follow-up", async () => {
    resetSlackAgentSurfaceForTests();
    const database = createMemoryDatabase();
    const executionId = "00000000-0000-4000-8000-0000000000f6";
    const place = { teamId: "T1", channelId: "C096V21TE0K", threadTs: "1798092117.331049" };
    await database.insertAgentExecution({
      id: executionId,
      organizationId: "org-turn",
      projectId: "project-turn",
      machineId: null,
      daemonId: DAEMON_ID,
      triggerContext: {
        provider: "slack",
        event: { slack: { trigger_message: { author: { id: "U1" } } } },
        target: { provider: "slack", organizationId: "org-turn", ...place },
      },
      outputContext: {
        provider: "slack",
        organizationId: "org-turn",
        ...place,
        messageTs: place.threadTs,
        slackAgent: { display: "timeline", session_title: "Monitoramento" },
      },
      configurationRevisionId: "revision-turn",
    });
    await database.attachAgentToExecution(executionId, DAEMON_ID, AGENT_ID);
    await database.transitionAgentExecution(executionId, "running");
    const statuses: string[] = [];
    const client: SlackBotClient = {
      sendMessage: () => Promise.resolve({ ok: true, ts: "1.5" }),
      addReaction: () => Promise.resolve(),
      removeReaction: () => Promise.resolve(),
      setAgentSessionStatus: (input) => {
        statuses.push(input.status);
        return Promise.resolve({ ok: true });
      },
      renameAgentSession: () => Promise.resolve({ ok: true }),
      startAgentStream: () => Promise.resolve({ ok: true, ts: "1.2" }),
      appendAgentStream: () => Promise.resolve({ ok: true }),
      stopAgentStream: () => Promise.resolve({ ok: true }),
      setSuggestedPrompts: () => Promise.resolve({ ok: true }),
    };
    bindSlackAgentClient(client);
    const execution = await database.findAgentExecutionById(executionId);
    const target = execution === undefined ? undefined : slackAgentRunTargetFromContexts(execution);
    if (target === undefined) throw new Error("expected a Slack agent target");
    assert.equal(await beginSlackAgentRun(client, target), "agent");
    assert.deepEqual(statuses, ["processing"]);
    const lifecycle = createDaemonDispatchLifecycle({
      database,
      publicBaseUrl: "http://hub.test",
      completionTokenSecret: "test-secret",
      connectionForDaemon: () => undefined,
    });

    // The agent answered with hub_reply and never called finish: the run waits 45 minutes.
    await lifecycle.handleAgentStreamEvent(
      executionId,
      { type: "turn_completed", provider: "opencode" },
      new Date("2026-12-24T06:15:14Z"),
    );
    assert.equal((await database.findAgentExecutionById(executionId))?.status, "running");
    assert.equal(statuses.at(-1), "active");

    // A follow-up in the same run starts another turn, and the button comes back.
    await lifecycle.handleAgentStreamEvent(
      executionId,
      { type: "turn_started", provider: "opencode" },
      new Date("2026-12-24T06:20:00Z"),
    );
    assert.equal(statuses.at(-1), "processing");
    await lifecycle.stop();
    resetSlackAgentSurfaceForTests();
  });
});

describe("silent first response", () => {
  const executionId = "00000000-0000-4000-8000-0000000000f5";
  const error =
    "No model response within 45s on the selected model. OpenCode was still waiting, so the turn was stopped.";

  async function openExecution(): Promise<{
    database: ReturnType<typeof createMemoryDatabase>;
    connection: AcknowledgementConnection;
    lifecycle: DaemonDispatchLifecycle;
    reasons: string[];
  }> {
    const database = createMemoryDatabase();
    const reasons: string[] = [];
    const provider: TriggerProvider = {
      name: "slack",
      eventNames: ["slack.mention"],
      match: () => Promise.resolve([]),
      onAgentExecutionFailed: async (_triggerContext, _outputContext, reason) => {
        reasons.push(reason);
      },
    };
    await database.insertAgentExecution({
      id: executionId,
      organizationId: "org-stop",
      projectId: "project-stop",
      machineId: null,
      daemonId: DAEMON_ID,
      triggerContext: { provider: "slack" },
      outputContext: { provider: "slack" },
      configurationRevisionId: "revision-stop",
      launchIntent: silentRetryIntent(),
    });
    await database.attachAgentToExecution(executionId, DAEMON_ID, AGENT_ID);
    const connection = new AcknowledgementConnection();
    const lifecycle = createDaemonDispatchLifecycle({
      database,
      publicBaseUrl: "http://hub.test",
      completionTokenSecret: "test-secret",
      providers: [provider],
      connectionForDaemon: (daemonId) => (daemonId === DAEMON_ID ? connection : undefined),
    });
    return { database, connection, lifecycle, reasons };
  }

  it("posts the daemon error when the turn fails for good", async () => {
    const { database, connection, lifecycle, reasons } = await openExecution();
    await lifecycle.handleAgentStreamEvent(
      executionId,
      {
        type: "turn_retrying",
        provider: "opencode",
        attempt: 2,
        maxAttempts: 3,
        delayMs: 1000,
      },
      new Date("2026-12-08T12:10:00Z"),
    );
    assert.equal((await database.findAgentExecutionById(executionId))?.status, "spawning");
    assert.deepEqual(reasons, []);

    await lifecycle.handleAgentStreamEvent(
      executionId,
      {
        type: "turn_failed",
        provider: "opencode",
        error,
        code: "first_response_timeout",
        retryOwned: true,
        attempts: 3,
      },
      new Date("2026-12-08T12:11:00Z"),
    );
    assert.equal((await database.findAgentExecutionById(executionId))?.status, "failed");
    assert.deepEqual(reasons, [error]);
    assert.deepEqual(connection.sent, []);
    await lifecycle.stop();
  });

  it("submits the stored prompt once when an old daemon did not retry", async () => {
    const { database, connection, lifecycle, reasons } = await openExecution();
    const missed = {
      type: "turn_failed" as const,
      provider: "opencode",
      error,
      code: "first_response_timeout",
    };
    await lifecycle.handleAgentStreamEvent(executionId, missed, new Date("2026-12-08T12:10:54Z"));
    assert.notEqual((await database.findAgentExecutionById(executionId))?.status, "failed");
    assert.deepEqual(connection.sent, ["classifique o cartão"]);
    assert.deepEqual(reasons, []);

    await lifecycle.handleAgentStreamEvent(executionId, missed, new Date("2026-12-08T12:12:00Z"));
    assert.equal((await database.findAgentExecutionById(executionId))?.status, "failed");
    assert.deepEqual(reasons, [error]);
    assert.deepEqual(connection.sent, ["classifique o cartão"]);
    await lifecycle.stop();
  });

  it("leaves any other failed turn running", async () => {
    const { database, connection, lifecycle, reasons } = await openExecution();
    await lifecycle.handleAgentStreamEvent(
      executionId,
      { type: "turn_failed", provider: "opencode", error: "turn failed" },
      new Date("2026-12-08T12:10:54Z"),
    );
    assert.notEqual((await database.findAgentExecutionById(executionId))?.status, "failed");
    assert.deepEqual(reasons, []);
    assert.deepEqual(connection.sent, []);
    await lifecycle.stop();
  });
});

async function acknowledgementFixture() {
  const database = createMemoryDatabase({ now: () => new Date("2026-01-01T00:00:00.000Z") });
  await database.insertAgentExecution({
    id: EXECUTION_ID,
    organizationId: "org-ack-test",
    projectId: "project-ack-test",
    machineId: null,
    daemonId: DAEMON_ID,
    triggerContext: {},
    outputContext: {},
    configurationRevisionId: "revision-ack-test",
  });
  await database.saveAgentSession({
    id: "session",
    organizationId: "org-ack-test",
    projectId: "project-ack-test",
    continuationKey: null,
    daemonId: DAEMON_ID,
    agentId: AGENT_ID,
    workspaceId: "workspace",
    compatibility: "test",
    capabilityTokenHash: "test",
    tools: [],
    creationOptions: {
      provider: "codex",
      cwd: "/workspace",
      env: {},
      toolPolicy: { preapproved: [] },
    },
  });
  await database.attachExecutionToSession(EXECUTION_ID, "session");
  await database.attachAgentToExecution(EXECUTION_ID, DAEMON_ID, AGENT_ID);
  await database.transitionAgentExecution(EXECUTION_ID, "succeeded", {
    completedByAgent: true,
    hubAction: "archive",
  });
  const connection = new AcknowledgementConnection();
  return {
    database,
    connection,
    lifecycle: createLifecycle(database, connection),
  };
}

function createLifecycle(
  database: Awaited<ReturnType<typeof createMemoryDatabase>>,
  connection: AcknowledgementConnection,
): DaemonDispatchLifecycle {
  return createDaemonDispatchLifecycle({
    database,
    publicBaseUrl: "http://hub.test",
    completionTokenSecret: "test-secret",
    connectionForDaemon: (daemonId) => (daemonId === DAEMON_ID ? connection : undefined),
  });
}

class AcknowledgementConnection implements DaemonConnection {
  readonly agents: AgentConnection = {
    create: async () => {
      throw new Error("not used");
    },
    get: async () => {
      throw new Error("not used");
    },
    send: async (_agentId, _messageId, text) => {
      this.sent.push(text);
    },
    restore: async () => {
      throw new Error("not used");
    },
    control: async (_agentId, _workspaceId, action) => {
      this.actions.push(action);
    },
    watch: async (_agentId, listener) =>
      this.on((event) => {
        if (event.type === "agent_stream") listener(event);
        else
          listener({
            type: "agent_update",
            agent: {
              id: event.agentId,
              workspaceId: "workspace",
              status: event.agent.status,
            },
            timestamp: event.timestamp,
          });
      }),
  };
  readonly actions: Array<"interrupt" | "archive"> = [];
  readonly sent: string[] = [];
  private readonly handlers = new Set<(event: DaemonEvent) => void | Promise<void>>();

  on(handler: (event: DaemonEvent) => void | Promise<void>): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  async emit(event: DaemonEvent): Promise<void> {
    for (const handler of this.handlers) await handler(event);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }

  async emitObserved(event: DaemonEvent): Promise<void> {
    for (const handler of this.handlers) {
      await Promise.resolve(handler(event)).catch(() => undefined);
    }
  }

  async createAgent(): Promise<never> {
    throw new Error("not used");
  }

  async getProviderSnapshot(): Promise<never> {
    throw new Error("not used");
  }

  async refreshProviderSnapshot(): Promise<never> {
    throw new Error("not used");
  }

  async validateAgentConfiguration(): Promise<never> {
    throw new Error("not used");
  }
}

function toolCall(
  callId: string,
  name: string,
  status: "running" | "completed" | "failed" | "canceled",
): DaemonEvent {
  return {
    type: "agent_stream",
    executionId: EXECUTION_ID,
    agentId: AGENT_ID,
    timestamp: ACKNOWLEDGED_AT.toISOString(),
    event: {
      type: "timeline",
      provider: "test",
      item: { type: "tool_call", callId, name, status },
    },
  } as DaemonEvent;
}

function daemonRecord(): DaemonRecord {
  const now = new Date("2026-01-01T00:00:00.000Z");
  return {
    id: DAEMON_ID,
    slug: "daemon-lifecycle",
    machineId: "machine-lifecycle",
    serverId: "server-lifecycle",
    daemonPublicKey: "public-key",
    credentialVerifier: "verifier",
    permissions: ["hub.execute"],
    registeredByApiKeyId: null,
    registeredByCliCredentialId: null,
    status: "active",
    presence: "connected",
    connectedAt: now,
    disconnectedAt: null,
    lastSeenAt: now,
    createdAt: now,
  };
}

function turnCompleted(): DaemonEvent {
  return {
    type: "agent_stream",
    executionId: EXECUTION_ID,
    agentId: AGENT_ID,
    timestamp: ACKNOWLEDGED_AT.toISOString(),
    event: { type: "turn_completed", provider: "test" },
  };
}

function agentIdle(): DaemonEvent {
  return {
    type: "agent_update",
    executionId: EXECUTION_ID,
    agentId: AGENT_ID,
    timestamp: ACKNOWLEDGED_AT.toISOString(),
    agent: { id: AGENT_ID, status: "idle" },
  };
}
