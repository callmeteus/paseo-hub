import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, vi } from "vitest";
import {
  compileHubConfig,
  compiledConfigurationHash,
  type CompiledAgent,
  type CompiledHubConfig,
} from "../config/compiler.js";
import { compileHubBundle } from "../config/bundle.js";
import { compileTriggerDocument } from "../triggers/configuration/index.js";
import {
  hashPromptPartialContent,
  type ResolvedPromptPartials,
} from "../config/prompt-partials.js";
import { createMemoryDatabase } from "../db/memory.js";
import type {
  Database,
  DurableProviderEvent,
  ProviderEventReceiptRecord,
  TriggerRunRecord,
} from "../db/types.js";
import type { AcceptedTriggerProviderMatch } from "../triggers/index.js";
import type { LaunchMachineIntent } from "../dispatcher/launch-machine-intent.js";
import { parseInvocation } from "../triggers/invocation.js";
import { slackAgentOutputAvailable } from "../triggers/slack/agent-surface.js";
import { UNLIMITED_TEMPLATE } from "../entitlements/catalog.js";
import { EntitlementsService } from "../entitlements/service.js";
import { createDurableWorkflowHandler } from "./engine.js";
import {
  createSlackNoticeNewThreadExecutor,
  SLACK_NOTICE_NEW_THREAD_OUTPUT_TYPE,
} from "../triggers/slack/notice-new-thread.js";
import type {
  SlackApiResult,
  SlackBotClient,
  SlackMessageMetadata,
} from "../triggers/slack/client.js";
import { currentProjectConfigurationFiles } from "../test-utils/current-project-configuration.js";
import { createGitHubAuth } from "../auth/github.js";
import {
  createGitHubReactionClient,
  createGitHubTriggerProvider,
  type GitHubTriggerContext,
} from "../triggers/github/provider.js";
import { notifyAgentExecutionCompleted } from "../triggers/lifecycle.js";
import { runWithFailureTracking } from "../failures/index.js";
import { createLogger } from "../logger.js";
import { assertOneFailure, FailureLogStream } from "../test-utils/failure-logs.js";

describe("durable multi-step workflow engine", () => {
  it.each(["github", "discord"] as const)(
    "materializes one reusable environment from each %s execution identity before persistence",
    async (providerName) => {
      const rawConfiguration = executionWorktreeConfiguration();
      const compiled = structuredClone(compileHubConfig(rawConfiguration));
      for (const trigger of compiled.triggers) {
        for (const step of trigger.steps) step.continuation = { mode: "conversation" };
      }
      const fixture = await workflowFixture({ compiledConfiguration: compiled });
      const baseProvider = providerMatch(fixture.configuration, fixture.revisionId);
      const provider = {
        ...baseProvider,
        name: providerName,
        async match(event) {
          const [match] = await baseProvider.match(event);
          assert.ok(match);
          return fixture.configuration.triggers.map((trigger) => ({
            ...match,
            triggerName: trigger.name,
            triggerContext: { provider: providerName },
            outputContext: { provider: providerName },
          }));
        },
      } satisfies import("../triggers/index.js").TriggerProvider;
      const intents: LaunchMachineIntent[] = [];
      const { handler, engine } = createDurableWorkflowHandler({
        database: fixture.database,
        entitlements: fixture.entitlements,
        providers: [provider],
        dispatchLaunchMachineIntent: async (intent) => {
          intents.push(intent);
          const execution = await fixture.database.findAgentExecutionByWorkflowStepRunId(
            intent.workflowStepRunId!,
          );
          assert.ok(execution);
          return { execution };
        },
      });

      await handler(fixture.trigger("the triggering body"));
      await engine.processAvailable();

      assert.equal(intents.length, 2);
      const branches = intents.map((intent) => {
        assert.equal(intent.environment.worktree?.mode, "branch-off");
        if (intent.environment.worktree?.mode !== "branch-off") return "";
        assert.equal(JSON.stringify(intent.environment.worktree).includes("${{"), false);
        return intent.environment.worktree.newBranch;
      });
      assert.equal(new Set(branches).size, 2);
      for (const intent of intents) {
        const execution = await fixture.database.findAgentExecutionByWorkflowStepRunId(
          intent.workflowStepRunId!,
        );
        assert.ok(execution);
        assert.equal(intent.background, intent.triggerName === "first");
        assert.deepEqual(intent.continuation?.compatibility, {
          agent: intent.agent,
          target: fixture.configuration.environments[0],
          ...(intent.background ? { background: true } : {}),
          env: {},
          github: null,
          interactiveQuestions: "denied",
        });
        assert.equal(
          intent.title,
          intent.triggerName === "first" ? `Intake · ${execution.id}` : undefined,
        );
        assert.equal(
          execution.launchIntent?.environment.worktree?.mode === "branch-off"
            ? execution.launchIntent.environment.worktree.newBranch
            : undefined,
          `trigger-${execution.id}`,
        );
      }
    },
  );

  it("stores the step's own output context on the execution", async () => {
    // Only an unconditional step opens the Slack session, so a surface step behind a
    // condition is absent from the run. Its block only exists on the step, and the
    // execution is what the capability server reads when the agent calls a surface
    // tool. Storing the run context instead offered the tools and then answered
    // "Tool slack_stage not found".
    const fixture = await workflowFixture({
      compiledConfiguration: surfaceBehindConditionConfiguration(),
    });
    const baseProvider = providerMatch(fixture.configuration, fixture.revisionId);
    const provider = {
      ...baseProvider,
      name: "slack",
      async match(event) {
        const [match] = await baseProvider.match(event);
        assert.ok(match);
        return [
          {
            ...match,
            triggerContext: { provider: "slack" },
            outputContext: {
              provider: "slack",
              organizationId: "org-1",
              teamId: "team-1",
              channelId: "channel-1",
              threadTs: "1700000000.000100",
              messageTs: "1700000000.000100",
            },
          },
        ];
      },
    } satisfies import("../triggers/index.js").TriggerProvider;
    const { handler, engine } = createDurableWorkflowHandler({
      database: fixture.database,
      entitlements: fixture.entitlements,
      providers: [provider],
      dispatchLaunchMachineIntent: async (intent) => {
        const execution = await fixture.database.findAgentExecutionByWorkflowStepRunId(
          intent.workflowStepRunId!,
        );
        assert.ok(execution);
        return { execution };
      },
    });

    await handler(fixture.trigger("go"));
    await engine.processAvailable();
    const run = (
      await fixture.database.findTriggerRunsByProviderEventReceiptId(fixture.providerEventReceiptId)
    )[0]!;
    const [intake] = await fixture.database.listWorkflowStepRunsForTriggerRun(run.id);
    assert.ok(intake);
    const intakeExecution = await fixture.database.findAgentExecutionByWorkflowStepRunId(intake.id);
    assert.ok(intakeExecution);
    await fixture.database.completeWorkflowAgentExecution({
      executionId: intakeExecution.id,
      executionStatus: "succeeded",
      stepStatus: "succeeded",
      result: { status: "succeeded" },
      stepOutput: { kind: "go" },
      completedByAgent: true,
    });
    await engine.processAvailable();

    const steps = await fixture.database.listWorkflowStepRunsForTriggerRun(run.id);
    const surface = steps.find((step) => step.stepId === "surface");
    assert.ok(surface);
    const execution = await fixture.database.findAgentExecutionByWorkflowStepRunId(surface.id);
    assert.ok(execution);
    assert.deepEqual(execution.outputContext, execution.launchIntent?.outputContext);
    assert.equal(slackAgentOutputAvailable(execution.outputContext), true);
  });

  it("posts a notice in a new thread and moves the run's agent there", async () => {
    const fixture = await workflowFixture({
      compiledConfiguration: noticeNewThreadConfiguration({ newThread: true }),
    });
    const posts: Array<{ outputContext: unknown; content: string; newThread?: boolean }> = [];
    const intents: LaunchMachineIntent[] = [];
    const provider = slackProvider(fixture);
    const { handler, engine } = createDurableWorkflowHandler({
      database: fixture.database,
      entitlements: fixture.entitlements,
      providers: [provider],
      postSlackMessage: async (outputContext, content, options) => {
        posts.push({
          outputContext,
          content,
          ...(options?.newThread === undefined ? {} : { newThread: options.newThread }),
        });
        return options?.newThread === true ? "1700000001.000500" : undefined;
      },
      dispatchLaunchMachineIntent: async (intent) => {
        intents.push(intent);
        const execution = await fixture.database.findAgentExecutionByWorkflowStepRunId(
          intent.workflowStepRunId!,
        );
        assert.ok(execution);
        return { execution };
      },
    });

    await handler(fixture.trigger("seven alerts"));
    await engine.processAvailable();

    assert.equal(posts.length, 1);
    assert.equal(posts[0]?.content, "Storm: seven alerts");
    assert.equal(posts[0]?.newThread, true);
    assert.equal(readRecord(posts[0]?.outputContext)["channelId"], "channel-1");
    assert.equal(intents.length, 1);
    assert.equal(readRecord(intents[0]?.outputContext)["threadTs"], "1700000001.000500");
    assert.equal(readRecord(intents[0]?.outputContext)["messageTs"], "1700000001.000500");
    assert.equal(
      readRecord(readRecord(intents[0]?.outputContext)["slackAgent"])["display"],
      "timeline",
    );
    const run = (
      await fixture.database.findTriggerRunsByProviderEventReceiptId(fixture.providerEventReceiptId)
    )[0]!;
    assert.equal(readRecord(run.outputContext)["threadTs"], "1700000001.000500");
    assert.equal(readRecord(run.outputContext)["messageTs"], "1700000001.000500");
    assert.equal(
      run.conversation?.key,
      JSON.stringify(["slack", "team-1", "channel-1", "1700000001.000500"]),
    );
  });

  it("recovers a new-thread notice it posted when the DB move fails and the wakeup retries", async () => {
    const fixture = await workflowFixture({
      compiledConfiguration: noticeNewThreadConfiguration({ newThread: true }),
    });
    const provider = slackProvider(fixture);
    const client = new NoticeHistorySlackClient();
    const executeNotice = createSlackNoticeNewThreadExecutor({ client });
    const posts: string[] = [];
    const intents: LaunchMachineIntent[] = [];
    let now = new Date("2026-08-06T12:00:00.000Z");
    let failMove = true;
    const updateContext = fixture.database.updateTriggerRunOutputContext.bind(fixture.database);
    fixture.database.updateTriggerRunOutputContext = async (
      triggerRunId,
      outputContext,
      conversation,
    ) => {
      if (failMove) {
        failMove = false;
        throw new Error("database write failed");
      }
      return updateContext(triggerRunId, outputContext, conversation);
    };
    const { handler, engine } = createDurableWorkflowHandler({
      database: fixture.database,
      entitlements: fixture.entitlements,
      providers: [provider],
      now: () => now,
      leaseMs: 1_000,
      postSlackMessage: async (outputContext, content, options) => {
        if (options?.newThread !== true || options.notice === undefined) {
          throw new Error("unexpected Slack notice");
        }
        posts.push(content);
        const threadTs = await executeNotice({
          agentExecutionId: "workflow-notice",
          organizationId: "org-1",
          toolType: SLACK_NOTICE_NEW_THREAD_OUTPUT_TYPE,
          args: {
            content,
            trigger_run_id: options.notice.triggerRunId,
            step_id: options.notice.stepId,
            oldest: options.notice.oldest,
          },
          outputContext,
        });
        if (typeof threadTs !== "string") throw new Error("Slack notice did not return its ts");
        return threadTs;
      },
      dispatchLaunchMachineIntent: async (intent) => {
        intents.push(intent);
        const execution = await fixture.database.findAgentExecutionByWorkflowStepRunId(
          intent.workflowStepRunId!,
        );
        assert.ok(execution);
        return { execution };
      },
    });

    await handler(fixture.trigger("seven alerts"));
    await engine.processAvailable();
    const run = (
      await fixture.database.findTriggerRunsByProviderEventReceiptId(fixture.providerEventReceiptId)
    )[0]!;
    assert.equal(run.status, "running");
    assert.equal(client.posted.length, 1);
    assert.deepEqual(client.posted[0]?.input.metadata, {
      event_type: "paseo_notice",
      event_payload: { trigger_run_id: run.id, step_id: "announce" },
    });

    now = new Date(now.getTime() + 1_001);
    await engine.processAvailable();

    assert.equal(posts.length, 2);
    assert.equal(client.posted.length, 1);
    const moved = await fixture.database.findTriggerRunById(run.id);
    assert.equal(readRecord(moved?.outputContext)["threadTs"], "1700000001.000100");
    assert.equal(readRecord(moved?.outputContext)["messageTs"], "1700000001.000100");
    assert.equal(
      moved?.conversation?.key,
      JSON.stringify(["slack", "team-1", "channel-1", "1700000001.000100"]),
    );
    assert.equal(intents.length, 1);
    assert.equal(readRecord(intents[0]?.outputContext)["threadTs"], "1700000001.000100");
  });

  it("keeps a notice without new_thread in the triggering thread", async () => {
    const fixture = await workflowFixture({
      compiledConfiguration: noticeNewThreadConfiguration({ newThread: false }),
    });
    const posts: Array<{ outputContext: unknown; content: string; newThread?: boolean }> = [];
    const intents: LaunchMachineIntent[] = [];
    const provider = slackProvider(fixture);
    const { handler, engine } = createDurableWorkflowHandler({
      database: fixture.database,
      entitlements: fixture.entitlements,
      providers: [provider],
      postSlackMessage: async (outputContext, content, options) => {
        posts.push({
          outputContext,
          content,
          ...(options?.newThread === undefined ? {} : { newThread: options.newThread }),
        });
        return undefined;
      },
      dispatchLaunchMachineIntent: async (intent) => {
        intents.push(intent);
        const execution = await fixture.database.findAgentExecutionByWorkflowStepRunId(
          intent.workflowStepRunId!,
        );
        assert.ok(execution);
        return { execution };
      },
    });

    await handler(fixture.trigger("seven alerts"));
    await engine.processAvailable();

    assert.equal(posts.length, 1);
    assert.equal(posts[0]?.content, "Storm: seven alerts");
    assert.equal(posts[0]?.newThread, undefined);
    assert.equal(readRecord(posts[0]?.outputContext)["threadTs"], "1700000000.000100");
    assert.equal(intents.length, 1);
    assert.equal(readRecord(intents[0]?.outputContext)["threadTs"], "1700000000.000100");
    assert.equal(readRecord(intents[0]?.outputContext)["messageTs"], "1700000000.000200");
    const run = (
      await fixture.database.findTriggerRunsByProviderEventReceiptId(fixture.providerEventReceiptId)
    )[0]!;
    assert.equal(readRecord(run.outputContext)["threadTs"], "1700000000.000100");
    assert.equal(
      run.conversation?.key,
      JSON.stringify(["slack", "team-1", "channel-1", "1700000000.000100"]),
    );
  });

  it("fails a new_thread notice on a non-Slack run with a clear reason", async () => {
    const fixture = await workflowFixture({
      rawConfiguration: {
        environments: [{ name: "runner", kind: "daemon", daemon: "runner", cwd: "/workspace" }],
        triggers: [
          {
            name: "manual-notice",
            on: "manual.run",
            max_runtime: "1h",
            steps: [
              {
                id: "announce",
                notice: { text: "Hello", new_thread: true },
              },
            ],
          },
        ],
      },
    });
    const posts: unknown[] = [];
    const { handler, engine } = createDurableWorkflowHandler({
      database: fixture.database,
      entitlements: fixture.entitlements,
      providers: [providerMatch(fixture.configuration, fixture.revisionId)],
      postSlackMessage: async (outputContext) => {
        posts.push(outputContext);
      },
    });

    await handler(fixture.trigger("hello"));
    await engine.processAvailable();

    assert.equal(posts.length, 0);
    const run = (
      await fixture.database.findTriggerRunsByProviderEventReceiptId(fixture.providerEventReceiptId)
    )[0]!;
    assert.equal(run.status, "failed");
    assert.match(run.failureReason ?? "", /Slack/u);
  });

  it("materializes ambient context only for the step that authors paseo.context", async () => {
    const fixture = await workflowFixture({ rawConfiguration: contextOptInConfiguration() });
    const prompts: string[] = [];
    const materializedExecutionIds: string[] = [];
    const baseProvider = providerMatch(fixture.configuration, fixture.revisionId);
    const provider = {
      ...baseProvider,
      async materializeContext(launch) {
        materializedExecutionIds.push(launch.executionId);
        assert.equal(launch.providerEventReceiptId, fixture.providerEventReceiptId);
        return { manual: { item: { title: "ambient" } } };
      },
    } satisfies import("../triggers/index.js").TriggerProvider;
    const { handler, engine } = createDurableWorkflowHandler({
      database: fixture.database,
      entitlements: fixture.entitlements,
      providers: [provider],
      dispatchLaunchMachineIntent: async (intent) => {
        if (intent.prompt === "Trigger: the triggering body") {
          assert.deepEqual(materializedExecutionIds, []);
        }
        prompts.push(intent.prompt);
        const execution = await fixture.database.findAgentExecutionByWorkflowStepRunId(
          intent.workflowStepRunId!,
        );
        assert.ok(execution);
        return { execution };
      },
    });

    await handler(fixture.trigger("the triggering body"));
    await engine.processAvailable();
    const run = (
      await fixture.database.findTriggerRunsByProviderEventReceiptId(fixture.providerEventReceiptId)
    )[0]!;
    const firstStep = (await fixture.database.listWorkflowStepRunsForTriggerRun(run.id))[0]!;
    const firstExecution = await fixture.database.findAgentExecutionByWorkflowStepRunId(
      firstStep.id,
    );
    assert.ok(firstExecution);
    await fixture.database.completeWorkflowAgentExecution({
      executionId: firstExecution.id,
      executionStatus: "succeeded",
      stepStatus: "succeeded",
      result: { status: "succeeded" },
      stepOutput: null,
      completedByAgent: true,
    });
    await engine.processAvailable();

    assert.deepEqual(prompts, [
      "Trigger: the triggering body",
      'Context: {"manual":{"item":{"title":"ambient"}}}\nTrigger: the triggering body',
    ]);
    assert.equal(materializedExecutionIds.length, 1);
  });

  it("fails an explicit context opt-in when its provider cannot materialize context", async () => {
    const fixture = await workflowFixture({ rawConfiguration: contextOnlyConfiguration() });
    const { handler, engine } = engineFor(fixture, []);

    await handler(fixture.trigger("the triggering body"));
    await engine.processAvailable();
    const run = (
      await fixture.database.findTriggerRunsByProviderEventReceiptId(fixture.providerEventReceiptId)
    )[0]!;

    const steps = await fixture.database.listWorkflowStepRunsForTriggerRun(run.id);
    assert.equal((await fixture.database.findTriggerRunById(run.id))?.status, "failed");
    assert.equal(steps[0]?.status, "failed");
    assert.equal(steps[0]?.failureReason, "trigger_context_materializer_unavailable");
  });

  it("logs the run it fails when its provider cannot materialize context", async () => {
    const canary = "context-body-canary-7c21";
    const stream = new FailureLogStream();
    const fixture = await workflowFixture({ rawConfiguration: contextOnlyConfiguration() });
    const { handler, engine } = createDurableWorkflowHandler({
      database: fixture.database,
      entitlements: fixture.entitlements,
      providers: [providerMatch(fixture.configuration, fixture.revisionId)],
      logger: createLogger(stream),
      dispatchLaunchMachineIntent: async () => {
        throw new Error("a run without context must not dispatch");
      },
    });

    await handler(fixture.trigger(canary));
    await engine.processAvailable();

    const run = (
      await fixture.database.findTriggerRunsByProviderEventReceiptId(fixture.providerEventReceiptId)
    )[0]!;
    const record = assertOneFailure(stream, {
      operation: "workflow.context.materialize",
      component: "workflows",
      level: 40,
      failureKind: "validation",
      canary,
    });
    assert.deepEqual(record["diagnostic"], {
      triggerRunId: run.id,
      stepId: "with-context",
      provider: "manual",
    });
  });

  it("carries provider options and startup timeout into persisted and dispatched launch intent", async () => {
    const rawConfiguration = deadlineConfiguration();
    const options = {
      sandbox_workspace_write: {
        writable_roots: ["/var/cache/npm"],
        network_access: false,
      },
    };
    const triggers = readUnknownArray(rawConfiguration["triggers"]);
    if (triggers === undefined) throw new Error("test trigger unavailable");
    const trigger = triggers[0];
    if (!isRecord(trigger)) throw new Error("test trigger unavailable");
    const steps = readUnknownArray(trigger["steps"]);
    if (steps === undefined) throw new Error("test steps unavailable");
    const authoredStep = steps[0];
    if (!isRecord(authoredStep)) throw new Error("test step unavailable");
    const agent = authoredStep["agent"];
    if (!isRecord(agent)) throw new Error("test agent unavailable");
    Reflect.set(agent, "options", options);
    Reflect.set(authoredStep, "startup_timeout", "3m");
    const fixture = await workflowFixture({ rawConfiguration });
    let dispatched: LaunchMachineIntent | undefined;
    const { handler, engine } = engineFor(fixture, [], async (intent) => {
      dispatched = intent;
    });

    await handler(fixture.trigger("run"));
    await engine.processAvailable();

    assert.deepEqual(dispatched?.agent, { provider: "codex", options });
    assert.equal(dispatched?.startupTimeoutMs, 180_000);
    const run = (
      await fixture.database.findTriggerRunsByProviderEventReceiptId(fixture.providerEventReceiptId)
    )[0]!;
    const persistedStep = (await fixture.database.listWorkflowStepRunsForTriggerRun(run.id))[0]!;
    assert.deepEqual(persistedStep.dispatchIntent?.agent, { provider: "codex", options });
    assert.equal(persistedStep.dispatchIntent?.startupTimeoutMs, 180_000);
  });

  it("logs an initial recovery rejection and retries on the next interval", async () => {
    vi.useFakeTimers();
    const canary = "workflow-recovery-secret-61f4";
    const stream = new FailureLogStream();
    const fixture = await workflowFixture();
    const recovery = vi
      .spyOn(fixture.database, "recoverWorkflowDeadlines")
      .mockRejectedValueOnce(new Error(canary));
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    const { engine } = createDurableWorkflowHandler({
      database: fixture.database,
      entitlements: fixture.entitlements,
      providers: [providerMatch(fixture.configuration, fixture.revisionId)],
      workerIntervalMs: 10,
      logger: createLogger(stream),
      dispatchLaunchMachineIntent: async (intent) => {
        const execution = await fixture.database.findAgentExecutionByWorkflowStepRunId(
          intent.workflowStepRunId!,
        );
        if (execution === undefined) throw new Error("workflow execution was not persisted");
        return { execution };
      },
    });
    try {
      engine.start();
      assert.equal(recovery.mock.calls.length, 1);
      await Promise.resolve();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(10);
      assert.equal(recovery.mock.calls.length, 2);
      assert.deepEqual(unhandled, []);
      assertOneFailure(stream, {
        operation: "workflow.worker.recover",
        component: "workflows",
        canary,
      });
    } finally {
      process.off("unhandledRejection", onUnhandled);
      await engine.stop();
      vi.useRealTimers();
    }
  });

  it.each([
    ["succeeded", "succeeded"],
    ["failed", "failed"],
  ] as const)(
    "notifies the provider once when the whole workflow %s",
    async (stepStatus, expected) => {
      const fixture = await workflowFixture({ rawConfiguration: deadlineConfiguration() });
      const terminalStatuses: string[] = [];
      const { handler, engine } = engineFor(fixture, [], undefined, undefined, async (run) => {
        terminalStatuses.push(run.status);
      });
      await handler(fixture.trigger("run"));
      await engine.processAvailable();
      const run = (
        await fixture.database.findTriggerRunsByProviderEventReceiptId(
          fixture.providerEventReceiptId,
        )
      )[0]!;
      let steps = await fixture.database.listWorkflowStepRunsForTriggerRun(run.id);
      const first = await fixture.database.findAgentExecutionByWorkflowStepRunId(steps[0]!.id);
      assert.ok(first);
      await fixture.database.transitionAgentExecution(first.id, stepStatus, {
        result: { status: stepStatus },
      });
      await engine.processAvailable();
      if (stepStatus === "succeeded") {
        assert.deepEqual(terminalStatuses, []);
        steps = await fixture.database.listWorkflowStepRunsForTriggerRun(run.id);
        const second = await fixture.database.findAgentExecutionByWorkflowStepRunId(steps[1]!.id);
        assert.ok(second);
        await fixture.database.transitionAgentExecution(second.id, "succeeded", {
          result: { status: "succeeded" },
        });
        await engine.processAvailable();
      }
      await engine.processAvailable();
      assert.deepEqual(terminalStatuses, [expected]);
    },
  );

  it.each([
    "missing comment",
    "missing installation",
    "missing reaction",
    "transport",
    "429",
    "500",
    "401",
    "403",
    "cleanup 500",
  ])(
    "settles GitHub terminal reactions across leases and restart: %s",
    async (scenario) => {
      const fixture = await workflowFixture({ rawConfiguration: allSkippedConfiguration() });
      let now = new Date(Date.now() + 60_000);
      let unavailable = true;
      const requests: string[] = [];
      const logs = new FailureLogStream();
      const logger = createLogger(logs);
      const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
      const auth = createGitHubAuth({
        appId: "123",
        privateKey: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
        now: () => now.getTime(),
        fetch: async (input, init) => {
          const path = new URL(input instanceof Request ? input.url : input).pathname;
          const method = init?.method ?? "GET";
          requests.push(`${method} ${path}`);
          const token = path.endsWith("/access_tokens");
          let status = 200;
          if (token) {
            status = scenario === "missing installation" ? 404 : 201;
          } else if (method === "DELETE") {
            status = scenario === "cleanup 500" && unavailable ? 500 : 404;
          } else if (scenario === "missing comment") {
            status = 404;
          } else if (unavailable && scenario === "transport") {
            throw new TypeError("fetch failed");
          } else if (unavailable && ["429", "500", "401", "403"].includes(scenario)) {
            status = Number(scenario);
          } else {
            status = 201;
          }
          let body: unknown = { id: 2 };
          if (status >= 400) body = { message: "unavailable" };
          else if (token)
            body = {
              token: "test-token",
              expires_at: new Date(now.getTime() + 3_600_000).toISOString(),
            };
          return Response.json(body, { status, headers: { "retry-after": "0" } });
        },
      });
      const provider = createGitHubTriggerProvider({
        configurationStoreForProject: () => {
          throw new Error("not used for terminal delivery");
        },
        reactions: createGitHubReactionClient(auth),
      });
      const context: GitHubTriggerContext = {
        provider: "github",
        organizationId: "org-1",
        target: { installationId: 42, repository: "example/project" },
        reactionSubject: { kind: "issue_comment", commentId: 99 },
        event: {
          github: {
            delivery_id: "test",
            pull_request: null,
            event_name: "issue_comment",
            repository: { full_name: "example/project" },
            received_at: now.toISOString(),
            item: null,
          },
        },
      };
      const start = () =>
        createDurableWorkflowHandler({
          database: fixture.database,
          entitlements: fixture.entitlements,
          providers: [providerMatch(fixture.configuration, fixture.revisionId)],
          now: () => now,
          leaseMs: 1_000,
          logger,
          dispatchLaunchMachineIntent: async () => {
            throw new Error("all steps skipped");
          },
          onWorkflowRunAccepted: async () => ({ reactionId: 1 }),
          onWorkflowRunTerminal: (run) =>
            runWithFailureTracking(
              () =>
                notifyAgentExecutionCompleted({
                  provider,
                  triggerContext: context,
                  outputContext: context,
                  result: { status: "succeeded" },
                  reactionState: run.outcome === "accepted" ? run.reactionState : null,
                }),
              logger,
            ),
        });
      let { handler, engine } = start();
      const drain = async () => {
        await engine.processAvailable();
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        await engine.processAvailable();
        await engine.stop();
        ({ engine } = start());
      };
      try {
        await handler(fixture.trigger("run"));
        await drain();
        const [run] = await fixture.database.findTriggerRunsByProviderEventReceiptId(
          fixture.providerEventReceiptId,
        );
        assert.ok(run);
        const retryable = !scenario.startsWith("missing");
        if (retryable) {
          const pending = await fixture.database.findTriggerRunById(run.id);
          assert.ok(pending?.outcome === "accepted");
          assert.equal(pending.terminalNotificationDeliveredAt, null);
          assert.ok(logs.records().length > 0);
          const failedRequests = requests.length;
          await drain();
          assert.equal(requests.length, failedRequests);
          unavailable = false;
          now = new Date(now.getTime() + 1_001);
          await drain();
          assert.ok(requests.length > failedRequests);
        }
        const delivered = await fixture.database.findTriggerRunById(run.id);
        assert.ok(delivered?.outcome === "accepted");
        assert.notEqual(delivered.terminalNotificationDeliveredAt, null);
        assert.deepEqual(
          delivered.reactionState,
          ["missing comment", "missing installation"].includes(scenario) ? null : { reactionId: 2 },
        );
        if (!retryable) assert.deepEqual(logs.records(), []);
        const settledRequests = requests.length;
        await engine.stop();
        ({ engine } = start());
        for (let lease = 0; lease < 4; lease += 1) {
          now = new Date(now.getTime() + 1_001);
          await drain();
        }
        assert.equal(requests.length, settledRequests);
        if (!retryable) assert.deepEqual(logs.records(), []);
      } finally {
        await engine.stop();
      }
    },
    60_000,
  );

  it("retries a failed workflow terminal outbox delivery", async () => {
    const fixture = await workflowFixture({ rawConfiguration: deadlineConfiguration() });
    let now = new Date("2026-08-06T12:00:00.000Z");
    const delivered: string[] = [];
    let failFirst = true;
    const { handler, engine } = createDurableWorkflowHandler({
      database: fixture.database,
      entitlements: fixture.entitlements,
      providers: [providerMatch(fixture.configuration, fixture.revisionId)],
      now: () => now,
      leaseMs: 1_000,
      dispatchLaunchMachineIntent: async (intent) => {
        const execution = await fixture.database.findAgentExecutionByWorkflowStepRunId(
          intent.workflowStepRunId!,
        );
        if (execution === undefined) throw new Error("workflow execution was not persisted");
        return { execution };
      },
      onWorkflowRunTerminal: async (run) => {
        delivered.push(run.id);
        if (failFirst) {
          failFirst = false;
          throw new Error("provider unavailable");
        }
      },
    });
    await handler(fixture.trigger("run"));
    await engine.processAvailable();
    const run = (
      await fixture.database.findTriggerRunsByProviderEventReceiptId(fixture.providerEventReceiptId)
    )[0]!;
    const first = await fixture.database.findAgentExecutionByWorkflowStepRunId(
      (await fixture.database.listWorkflowStepRunsForTriggerRun(run.id))[0]!.id,
    );
    assert.ok(first);
    await fixture.database.completeWorkflowAgentExecution({
      executionId: first.id,
      executionStatus: "succeeded",
      stepStatus: "succeeded",
      result: { status: "succeeded" },
      observedAt: now,
    });
    await fixture.database.wakeWorkflowRun(run.id, now);
    await engine.processAvailable();
    const secondStep = (await fixture.database.listWorkflowStepRunsForTriggerRun(run.id))[1]!;
    const second = await fixture.database.findAgentExecutionByWorkflowStepRunId(secondStep.id);
    assert.ok(second);
    await fixture.database.completeWorkflowAgentExecution({
      executionId: second.id,
      executionStatus: "succeeded",
      stepStatus: "succeeded",
      result: { status: "succeeded" },
      observedAt: now,
    });
    await fixture.database.wakeWorkflowRun(run.id, now);

    await engine.processAvailable();
    assert.deepEqual(delivered, [run.id]);
    const failedDelivery = await fixture.database.findTriggerRunById(run.id);
    assert.equal(
      failedDelivery?.outcome === "accepted"
        ? failedDelivery.terminalNotificationDeliveredAt
        : "missing",
      null,
    );

    now = new Date("2026-08-06T12:00:01.001Z");
    await engine.processAvailable();
    assert.deepEqual(delivered, [run.id, run.id]);
    const completedDelivery = await fixture.database.findTriggerRunById(run.id);
    assert.equal(
      completedDelivery?.outcome === "accepted"
        ? completedDelivery.terminalNotificationDeliveredAt !== null
        : false,
      true,
    );
  });

  it("does not lose a terminal notification requested during an empty recovery pass", async () => {
    const fixture = await workflowFixture({ rawConfiguration: allSkippedConfiguration() });
    let releaseInitialClaim!: () => void;
    const initialClaimRelease = new Promise<void>((resolve) => {
      releaseInitialClaim = resolve;
    });
    let markInitialClaimStarted!: () => void;
    const initialClaimStarted = new Promise<void>((resolve) => {
      markInitialClaimStarted = resolve;
    });
    const controlledDatabase = delayFirstEmptyTerminalClaim(
      fixture.database,
      markInitialClaimStarted,
      initialClaimRelease,
    );
    const delivered: string[] = [];
    const { handler, engine } = engineFor(
      { ...fixture, database: controlledDatabase },
      [],
      undefined,
      undefined,
      async (run) => {
        delivered.push(run.id);
      },
    );

    await handler(fixture.trigger("run"));
    const processing = engine.processAvailable();
    await initialClaimStarted;
    const run = (
      await fixture.database.findTriggerRunsByProviderEventReceiptId(fixture.providerEventReceiptId)
    )[0]!;
    await waitUntil(
      async () => (await fixture.database.findTriggerRunById(run.id))?.status === "succeeded",
    );
    releaseInitialClaim();
    await processing;
    await waitUntil(() => Promise.resolve(delivered.length === 1));

    assert.deepEqual(delivered, [run.id]);
  });

  it("keeps processing ready wakeups while a terminal provider hook is held", async () => {
    const fixture = await workflowFixture({ rawConfiguration: deadlineConfiguration() });
    let releaseTerminalHook: (() => void) | undefined;
    const terminalHookStarted = new Promise<void>((resolve) => {
      releaseTerminalHook = resolve;
    });
    const dispatches: string[] = [];
    const { handler, engine } = engineFor(fixture, dispatches, undefined, undefined, async () => {
      await terminalHookStarted;
    });

    try {
      await handler(fixture.trigger("run"));
      await engine.processAvailable();
      const firstRun = (
        await fixture.database.findTriggerRunsByProviderEventReceiptId(
          fixture.providerEventReceiptId,
        )
      )[0]!;
      const firstSteps = await fixture.database.listWorkflowStepRunsForTriggerRun(firstRun.id);
      const firstExecution = await fixture.database.findAgentExecutionByWorkflowStepRunId(
        firstSteps[0]!.id,
      );
      assert.ok(firstExecution);
      await fixture.database.completeWorkflowAgentExecution({
        executionId: firstExecution.id,
        executionStatus: "failed",
        stepStatus: "failed",
        result: { status: "failed" },
        observedAt: new Date(),
      });
      await fixture.database.wakeWorkflowRun(firstRun.id, new Date());

      const terminalPassCompleted = engine.processAvailable().then(() => true);
      assert.equal(await settlesQuickly(terminalPassCompleted), true);

      const secondReceipt = await fixture.database.persistManualEvent({
        organizationId: "org-1",
        projectId: fixture.projectId,
        deliveryId: randomUUID(),
        source: "manual.run",
        payload: {},
        receivedAt: new Date(),
      });
      if (secondReceipt.status !== "accepted") throw new Error("second receipt was not accepted");
      await handler({
        ...fixture.trigger("run"),
        providerEventReceiptId: secondReceipt.event.providerEventReceiptId,
        deliveryId: secondReceipt.event.deliveryId,
      });
      await engine.processAvailable();

      assert.equal(dispatches.length, 2);
    } finally {
      releaseTerminalHook?.();
      await engine.stop();
    }
  });

  it("clears the wakeup when a launch intent is rejected so the worker does not spin", async () => {
    const fixture = await workflowFixture();
    const dispatches: string[] = [];
    const { handler, engine } = createDurableWorkflowHandler({
      database: fixture.database,
      entitlements: fixture.entitlements,
      providers: [providerMatch(fixture.configuration, fixture.revisionId)],
      validateLaunchMachineIntent: () => {
        throw new Error("required output capability unavailable");
      },
      dispatchLaunchMachineIntent: async (intent) => {
        dispatches.push(dispatchLabel(intent));
        const execution = await fixture.database.findAgentExecutionByWorkflowStepRunId(
          intent.workflowStepRunId!,
        );
        if (execution === undefined) throw new Error("workflow execution was not persisted");
        return { execution };
      },
    });

    try {
      await handler(fixture.trigger("run"));
      await engine.processAvailable();

      const runs = await fixture.database.findTriggerRunsByProviderEventReceiptId(
        fixture.providerEventReceiptId,
      );
      assert.equal(runs.length, 1);
      assert.equal(runs[0]!.status, "failed");
      assert.deepEqual(dispatches, []);
      assert.equal(
        await fixture.database.claimWorkflowWakeup(new Date(), 1_000),
        undefined,
        "a rejected launch must not leave a claimable wakeup behind",
      );
    } finally {
      await engine.stop();
    }
  });

  it("collapses concurrent events into one burst run and suppresses the rest", async () => {
    const now = new Date("2026-12-23T12:00:00.000Z");
    const fixture = await workflowFixture({
      rawConfiguration: burstConfiguration({ threshold: 3, window: "2m", quiet: "10m" }),
    });
    const { handler } = createDurableWorkflowHandler({
      database: fixture.database,
      entitlements: fixture.entitlements,
      providers: [providerMatch(fixture.configuration, fixture.revisionId)],
      now: () => now,
    });
    const events = await manualBurstEvents(fixture, 10);
    await Promise.all(events.map((event) => handler(event)));

    const runs = await fixture.database.listTriggerRunsForProject(fixture.projectId, 50);
    assert.equal(runs.length, 3);
    const normalRuns = runs.filter((run) => run.outcome === "accepted" && run.burst === null);
    const burstRuns = runs.filter((run) => run.outcome === "accepted" && run.burst !== null);
    assert.equal(normalRuns.length, 2);
    assert.equal(burstRuns.length, 1);
    assert.deepEqual(burstRuns[0]?.burst, { events: 3, since: now.toISOString() });

    let suppressedReceipts = 0;
    let liveReceipts = 0;
    for (const event of events) {
      const receipt = await fixture.database.findProviderEventReceiptById(
        event.providerEventReceiptId,
      );
      assert.ok(receipt);
      if (receipt.droppedReason === "burst_suppressed") suppressedReceipts += 1;
      else {
        assert.equal(receipt.droppedReason, null);
        liveReceipts += 1;
      }
    }
    assert.equal(suppressedReceipts, 7);
    assert.equal(liveReceipts, 3);
  });

  it("starts one run per event when the trigger has no burst", async () => {
    const fixture = await workflowFixture({ rawConfiguration: burstConfiguration() });
    const { handler } = createDurableWorkflowHandler({
      database: fixture.database,
      entitlements: fixture.entitlements,
      providers: [providerMatch(fixture.configuration, fixture.revisionId)],
    });
    const events = await manualBurstEvents(fixture, 4);
    await Promise.all(events.map((event) => handler(event)));

    const runs = await fixture.database.listTriggerRunsForProject(fixture.projectId, 50);
    assert.equal(runs.length, 4);
    for (const run of runs) {
      assert.equal(run.outcome, "accepted");
      if (run.outcome === "accepted") assert.equal(run.burst, null);
    }
    for (const event of events) {
      const receipt = await fixture.database.findProviderEventReceiptById(
        event.providerEventReceiptId,
      );
      assert.equal(receipt?.droppedReason, null);
    }
  });

  it("keeps a shared accepted receipt replayable when one project route has no workflow match", async () => {
    const fixture = await workflowFixture({ rawConfiguration: deadlineConfiguration() });
    const secondProject = await fixture.database.createProject({
      organizationId: "org-1",
      name: "Other Workflow",
      slug: randomUUID(),
      createdByUserId: "user-1",
    });
    const secondRevision = await fixture.database.insertProjectConfigurationRevision({
      projectId: secondProject.id,
      sourceKind: "manual",
      sourceEvidence: { kind: "test" },
      normalizedConfiguration: fixture.configuration,
      contentHash: compiledConfigurationHash(fixture.configuration),
      createdByUserId: "user-1",
    });
    await fixture.database.activateProjectConfigurationRevision(
      secondProject.id,
      secondRevision.id,
      [],
    );
    const receipt = await fixture.database.findProviderEventReceiptById(
      fixture.providerEventReceiptId,
    );
    assert.ok(receipt);
    setAcceptedRoutes(fixture.database, {
      ...receipt,
      acceptedRoutes: [
        {
          projectId: fixture.projectId,
          configurationRevisionId: fixture.revisionId,
          connectionId: null,
          resourceId: null,
        },
        {
          projectId: secondProject.id,
          configurationRevisionId: secondRevision.id,
          connectionId: null,
          resourceId: null,
        },
      ],
    });
    const { handler } = createDurableWorkflowHandler({
      database: fixture.database,
      entitlements: fixture.entitlements,
      providers: [
        {
          name: "manual",
          eventNames: ["manual.run"] as const,
          async match(external) {
            if (external.projectId === fixture.projectId) return "no_trigger_for_source";
            throw new Error("enqueue unavailable");
          },
        },
      ],
    });

    await assert.rejects(
      handler({
        ...fixture.trigger("run"),
        projectId: secondProject.id,
        configurationRevisionId: secondRevision.id,
      }),
      /enqueue unavailable/iu,
    );
    assert.deepEqual(await handler(fixture.trigger("run")), {
      providerEventReceiptId: fixture.providerEventReceiptId,
    });
    const replay = await fixture.database.persistManualEvent({
      organizationId: "org-1",
      projectId: fixture.projectId,
      deliveryId: fixture.deliveryId,
      source: "manual.run",
      payload: {},
      receivedAt: new Date(),
    });
    assert.equal(replay.status, "accepted");
    const replayReceipt = await fixture.database.findProviderEventReceiptById(
      fixture.providerEventReceiptId,
    );
    assert.equal(replayReceipt?.droppedReason, "no_trigger_for_source");
  });

  it("launches the exact committed partial content with inline-equivalent interpolation", async () => {
    const content = "Committed partial for ${{ paseo.prompt }} / ${{ paseo.inputs.repo }}";
    const fixture = await workflowFixture({
      rawConfiguration: partialRuntimeConfiguration(),
      resolvedPromptPartials: new Map([
        [
          ".paseo/workflows/partials/instructions.md",
          {
            path: ".paseo/workflows/partials/instructions.md",
            content,
            contentHash: hashPromptPartialContent(content),
          },
        ],
      ]),
    });
    const dispatches: string[] = [];
    const prompts: string[] = [];
    const { handler, engine } = engineFor(fixture, dispatches, async (intent) => {
      prompts.push(intent.prompt);
    });

    await handler(fixture.trigger("repo=hub request"));
    await engine.processAvailable();

    assert.deepEqual(dispatches, ["unknown"]);
    assert.deepEqual(prompts, [
      "Committed partial for repo=hub request / hub\nInline repo=hub request / hub",
    ]);
  });

  it("skips classification for deterministic input and launches only the matching branch", async () => {
    const fixture = await workflowFixture();
    const dispatches: string[] = [];
    const { handler, engine } = engineFor(fixture, dispatches);
    await handler(fixture.trigger("repo=hub work"));
    assert.equal(
      (
        await fixture.database.findTriggerRunsByProviderEventReceiptId(
          fixture.providerEventReceiptId,
        )
      ).length,
      1,
    );
    await engine.processAvailable();

    let run = (
      await fixture.database.findTriggerRunsByProviderEventReceiptId(fixture.providerEventReceiptId)
    )[0];
    assert.ok(run && run.outcome === "accepted");
    let steps = await fixture.database.listWorkflowStepRunsForTriggerRun(run.id);
    assert.deepEqual(
      steps.map((step) => [step.stepId, step.status]),
      [
        ["classify", "skipped"],
        ["work-hub", "running"],
        ["work-paseo", "pending"],
      ],
    );
    assert.deepEqual(dispatches, ["work-hub"]);

    const execution = await fixture.database.findAgentExecutionByWorkflowStepRunId(steps[1]!.id);
    assert.ok(execution);
    await fixture.database.transitionAgentExecution(execution.id, "succeeded", {
      result: { status: "succeeded" },
    });
    await fixture.database.completeWorkflowStep(execution.id, "succeeded", { status: "succeeded" });
    await engine.processAvailable();
    run = await fixture.database.findTriggerRunById(run.id);
    assert.equal(run?.status, "succeeded");
    steps = await fixture.database.listWorkflowStepRunsForTriggerRun(run.id);
    assert.deepEqual(
      steps.map((step) => [step.stepId, step.status]),
      [
        ["classify", "skipped"],
        ["work-hub", "succeeded"],
        ["work-paseo", "skipped"],
      ],
    );
  });

  it("runs classification when input is absent and composes its validated output", async () => {
    const fixture = await workflowFixture();
    const dispatches: string[] = [];
    const { handler, engine } = engineFor(fixture, dispatches);
    await handler(fixture.trigger("investigate"));
    await engine.processAvailable();
    assert.deepEqual(dispatches, ["classify"]);
    const run = (
      await fixture.database.findTriggerRunsByProviderEventReceiptId(fixture.providerEventReceiptId)
    )[0]!;
    assert.equal(run.outcome, "accepted");
    const steps = await fixture.database.listWorkflowStepRunsForTriggerRun(run.id);
    const classifier = await fixture.database.findAgentExecutionByWorkflowStepRunId(steps[0]!.id);
    assert.ok(classifier);

    await fixture.database.completeWorkflowAgentExecution({
      executionId: classifier.id,
      executionStatus: "succeeded",
      stepStatus: "succeeded",
      result: { status: "succeeded", output: { repo: "paseo" } },
      stepOutput: { repo: "paseo" },
      completedByAgent: true,
    });
    await engine.processAvailable();
    assert.deepEqual(dispatches, ["classify", "work-paseo"]);
    assert.equal(
      (await fixture.database.listWorkflowStepRunsForTriggerRun(run.id))[1]!.status,
      "skipped",
    );
  });

  it("materializes finite named environment and agent selections from classifier output", async () => {
    const fixture = await workflowFixture({
      rawConfiguration: namedSelectionConfiguration(),
      namedAgents: {
        codex: {
          provider: "codex",
          model: "gpt-5.5",
          options: {
            sandbox_workspace_write: {
              writable_roots: ["/var/cache/npm"],
              network_access: false,
            },
          },
        },
        claude: { provider: "claude", model: "claude-opus-4-8" },
      },
    });
    const dispatches: LaunchMachineIntent[] = [];
    const { handler, engine } = engineFor(fixture, [], async (intent) => {
      dispatches.push(intent);
    });

    await handler(fixture.trigger("investigate"));
    await engine.processAvailable();
    const run = (
      await fixture.database.findTriggerRunsByProviderEventReceiptId(fixture.providerEventReceiptId)
    )[0]!;
    const classifierStep = (await fixture.database.listWorkflowStepRunsForTriggerRun(run.id))[0]!;
    const classifier = await fixture.database.findAgentExecutionByWorkflowStepRunId(
      classifierStep.id,
    );
    assert.ok(classifier);

    await fixture.database.completeWorkflowAgentExecution({
      executionId: classifier.id,
      executionStatus: "succeeded",
      stepStatus: "succeeded",
      result: {
        status: "succeeded",
        output: { environment: "hub", agent: "codex" },
      },
      stepOutput: { environment: "hub", agent: "codex" },
      completedByAgent: true,
    });
    await engine.processAvailable();

    assert.equal(dispatches[1]?.environmentName, "hub");
    assert.deepEqual(dispatches[1]?.agent, {
      provider: "codex",
      model: "gpt-5.5",
      options: {
        sandbox_workspace_write: {
          writable_roots: ["/var/cache/npm"],
          network_access: false,
        },
      },
    });
  });

  it("activates and executes the migrated current-project classifier-to-worker fixture", async () => {
    const bundle = compileHubBundle(await currentProjectConfigurationFiles());
    const fixture = await workflowFixture({ compiledConfiguration: bundle.configuration });
    const dispatches: LaunchMachineIntent[] = [];
    const { handler, engine } = engineFor(fixture, [], async (intent) => {
      dispatches.push(intent);
    });

    await handler(fixture.trigger("investigate the routing failure"));
    await engine.processAvailable();
    const run = (
      await fixture.database.findTriggerRunsByProviderEventReceiptId(fixture.providerEventReceiptId)
    )[0]!;
    const classifierStep = (await fixture.database.listWorkflowStepRunsForTriggerRun(run.id))[0]!;
    const classifier = await fixture.database.findAgentExecutionByWorkflowStepRunId(
      classifierStep.id,
    );
    assert.ok(classifier);
    assert.equal(dispatches[0]?.environmentName, "hub");
    assert.deepEqual(dispatches[0]?.agent, { provider: "claude", mode: "bypassPermissions" });

    await fixture.database.completeWorkflowAgentExecution({
      executionId: classifier.id,
      executionStatus: "succeeded",
      stepStatus: "succeeded",
      result: {
        status: "succeeded",
        output: { environment: "hub", agent: "codex" },
      },
      stepOutput: { environment: "hub", agent: "codex" },
      completedByAgent: true,
    });
    await engine.processAvailable();

    assert.deepEqual(
      (await fixture.database.listWorkflowStepRunsForTriggerRun(run.id)).map(
        ({ stepId }) => stepId,
      ),
      ["classify", "work"],
    );
    assert.equal(dispatches[1]?.environmentName, "hub");
    assert.equal(dispatches[1]?.prompt, "investigate the routing failure");
    assert.deepEqual(dispatches[1]?.agent, {
      provider: "codex",
      model: "gpt-5.5",
      thinkingOptionId: "xhigh",
      options: {
        sandbox_workspace_write: {
          writable_roots: ["/var/cache/npm"],
          network_access: false,
        },
      },
    });
    assert.deepEqual(dispatches[1]?.allowOutputs, [
      { type: "discord.reply", max: 1, required: true },
    ]);
  });

  it("fails when an unavailable output is evaluated outside a short-circuited branch", async () => {
    const fixture = await workflowFixture({ unavailableValue: true });
    const dispatches: string[] = [];
    const { handler, engine } = engineFor(fixture, dispatches);
    await handler(fixture.trigger("repo=hub work"));
    await engine.processAvailable();
    const run = (
      await fixture.database.findTriggerRunsByProviderEventReceiptId(fixture.providerEventReceiptId)
    )[0]!;
    assert.equal(run.status, "failed");
    assert.match(run.failureReason ?? "", /unavailable|evaluation/iu);
    assert.deepEqual(dispatches, []);
  });

  it("fails prompt interpolation that reads a skipped prior step output without dispatching", async () => {
    const fixture = await workflowFixture({ rawConfiguration: skippedOutputPromptConfiguration() });
    const dispatches: string[] = [];
    const { handler, engine } = engineFor(fixture, dispatches);
    await handler(fixture.trigger("run"));
    await engine.processAvailable();
    await engine.processAvailable();

    const run = (
      await fixture.database.findTriggerRunsByProviderEventReceiptId(fixture.providerEventReceiptId)
    )[0]!;
    const steps = await fixture.database.listWorkflowStepRunsForTriggerRun(run.id);
    assert.equal(run.status, "failed");
    assert.match(run.failureReason ?? "", /steps\.classify\.outputs\.repo|unavailable/iu);
    assert.deepEqual(
      steps.map((step) => [step.stepId, step.status]),
      [
        ["classify", "skipped"],
        ["work", "failed"],
      ],
    );
    assert.deepEqual(dispatches, []);
  });

  it("does not persist or dispatch skipped-step GitHub authority", async () => {
    const fixture = await workflowFixture({ rawConfiguration: skippedAuthorityConfiguration() });
    const intents: LaunchMachineIntent[] = [];
    const { handler, engine } = engineFor(fixture, [], async (intent) => {
      intents.push(intent);
    });

    await handler(fixture.trigger("run"));
    await engine.processAvailable();

    const run = (
      await fixture.database.findTriggerRunsByProviderEventReceiptId(fixture.providerEventReceiptId)
    )[0]!;
    const steps = await fixture.database.listWorkflowStepRunsForTriggerRun(run.id);
    assert.deepEqual(
      steps.map((step) => [step.stepId, step.status]),
      [
        ["classifier", "skipped"],
        ["work", "running"],
      ],
    );
    assert.equal(
      await fixture.database.findAgentExecutionByWorkflowStepRunId(steps[0]!.id),
      undefined,
    );
    assert.equal(intents.length, 1);
    assert.equal(intents[0]?.github, undefined);
    assert.deepEqual(intents[0]?.env, {
      SOME_TOKEN: "${{ paseo.connections.some-connection.token }}",
    });
  });

  it("keeps declared MCP servers as templates and carries earlier env files", async () => {
    const compiled = compileHubConfig(mcpServerConfiguration());
    const trigger = compiled.triggers[0];
    assert.ok(trigger);
    const withContinuation: CompiledHubConfig = {
      environments: compiled.environments,
      triggers: [
        {
          ...trigger,
          steps: trigger.steps.map((step) =>
            step.mcpServers === undefined
              ? step
              : Object.assign({}, step, { continuation: { mode: "conversation" as const } }),
          ),
        },
      ],
    };
    const fixture = await workflowFixture({ compiledConfiguration: withContinuation });
    const intents: LaunchMachineIntent[] = [];
    const { handler, engine } = engineFor(fixture, [], async (intent) => {
      intents.push(intent);
    });

    await handler(fixture.trigger("run"));
    await engine.processAvailable();

    assert.equal(intents.length, 1);
    const intent = intents[0];
    assert.ok(intent);
    assert.deepEqual(intent.mcpServers, {
      tools: {
        url: "https://tools.example/mcp",
        headers: { Authorization: "Bearer ${{ env.TOOL_TOKEN }}" },
        requiredTools: ["alpha"],
      },
      local: {
        command: "node",
        args: ["/opt/tools/index.js"],
        env: { TOOL_TOKEN: "${{ env.TOOL_TOKEN }}" },
        cwd: "/opt/tools",
        requiredTools: ["alpha"],
        elicitation: { approvers: ["U1"] },
      },
    });
    assert.deepEqual(intent.mcpEnvFiles, ["~/.tools.env"]);
    assert.deepEqual(intent.deniedTools, ["gamma", "beta"]);
    const compatibility = intent.continuation?.compatibility;
    assert.ok(compatibility !== null && typeof compatibility === "object");
    const launched = intent.mcpServers;
    assert.ok(launched);
    const declaredLocal = launched["local"];
    assert.ok(declaredLocal && "elicitation" in declaredLocal);
    const { elicitation: _confirmation, ...localWithoutConfirmation } = declaredLocal;
    assert.deepEqual(Reflect.get(compatibility, "mcpServers"), {
      ...launched,
      local: localWithoutConfirmation,
    });
    assert.equal(JSON.stringify(intent).includes("resolved-secret"), false);
  });

  it("persists final values composed from a one-step structured output", async () => {
    const fixture = await workflowFixture({ rawConfiguration: finalValueConfiguration() });
    const dispatches: string[] = [];
    const { handler, engine } = engineFor(fixture, dispatches);
    await handler(fixture.trigger("run"));
    await engine.processAvailable();

    const run = (
      await fixture.database.findTriggerRunsByProviderEventReceiptId(fixture.providerEventReceiptId)
    )[0]!;
    const step = (await fixture.database.listWorkflowStepRunsForTriggerRun(run.id))[0]!;
    const execution = await fixture.database.findAgentExecutionByWorkflowStepRunId(step.id);
    assert.ok(execution);
    await fixture.database.completeWorkflowAgentExecution({
      executionId: execution.id,
      executionStatus: "succeeded",
      stepStatus: "succeeded",
      result: { status: "succeeded", output: { decision: "ship" } },
      stepOutput: { decision: "ship" },
      completedByAgent: true,
    });
    await engine.processAvailable();

    const completed = await fixture.database.findTriggerRunById(run.id);
    assert.equal(completed?.status, "succeeded");
    assert.deepEqual(completed?.values, { final_decision: "ship" });
  });

  it("fails a classifier without launching downstream work", async () => {
    const fixture = await workflowFixture();
    const dispatches: string[] = [];
    const { handler, engine } = engineFor(fixture, dispatches);
    await handler(fixture.trigger("investigate"));
    await engine.processAvailable();
    const run = (
      await fixture.database.findTriggerRunsByProviderEventReceiptId(fixture.providerEventReceiptId)
    )[0]!;
    const steps = await fixture.database.listWorkflowStepRunsForTriggerRun(run.id);
    const classifier = await fixture.database.findAgentExecutionByWorkflowStepRunId(steps[0]!.id);
    assert.ok(classifier);
    await fixture.database.transitionAgentExecution(classifier.id, "failed", {
      result: { reason: "classifier_failed" },
    });
    await fixture.database.completeWorkflowStep(
      classifier.id,
      "failed",
      { reason: "classifier_failed" },
      "classifier_failed",
    );
    await engine.processAvailable();
    assert.equal((await fixture.database.findTriggerRunById(run.id))?.status, "failed");
    assert.deepEqual(dispatches, ["classify"]);
  });

  it("times out a classifier without launching downstream work", async () => {
    const fixture = await workflowFixture();
    const dispatches: string[] = [];
    const { handler, engine } = engineFor(fixture, dispatches);
    await handler(fixture.trigger("investigate"));
    await engine.processAvailable();
    const run = (
      await fixture.database.findTriggerRunsByProviderEventReceiptId(fixture.providerEventReceiptId)
    )[0]!;
    const steps = await fixture.database.listWorkflowStepRunsForTriggerRun(run.id);
    const classifier = await fixture.database.findAgentExecutionByWorkflowStepRunId(steps[0]!.id);
    assert.ok(classifier);
    await fixture.database.transitionAgentExecution(classifier.id, "failed", {
      result: { reason: "timed_out" },
    });
    await fixture.database.completeWorkflowStep(
      classifier.id,
      "timed_out",
      { reason: "timed_out" },
      "timed_out",
    );
    await engine.processAvailable();
    assert.equal((await fixture.database.findTriggerRunById(run.id))?.status, "timed_out");
    assert.deepEqual(dispatches, ["classify"]);
  });

  it("restarts after structured completion and creates exactly one downstream execution", async () => {
    const fixture = await workflowFixture();
    const dispatches: string[] = [];
    const first = engineFor(fixture, dispatches);
    await first.handler(fixture.trigger("investigate"));
    await first.engine.processAvailable();
    const run = (
      await fixture.database.findTriggerRunsByProviderEventReceiptId(fixture.providerEventReceiptId)
    )[0]!;
    const classifierStep = (await fixture.database.listWorkflowStepRunsForTriggerRun(run.id))[0]!;
    const classifier = await fixture.database.findAgentExecutionByWorkflowStepRunId(
      classifierStep.id,
    );
    assert.ok(classifier);
    await fixture.database.completeWorkflowAgentExecution({
      executionId: classifier.id,
      executionStatus: "succeeded",
      stepStatus: "succeeded",
      result: { status: "succeeded", output: { repo: "hub" } },
      stepOutput: { repo: "hub" },
      completedByAgent: true,
    });

    const restarted = engineFor(fixture, dispatches);
    await restarted.engine.processAvailable();
    await fixture.database.wakeWorkflowRun(run.id, new Date());
    await restarted.engine.processAvailable();
    assert.deepEqual(dispatches, ["classify", "work-hub"]);
    assert.equal(
      (await fixture.database.listWorkflowStepRunsForTriggerRun(run.id)).filter(
        (step) => step.agentExecutionId !== null,
      ).length,
      2,
    );
  });

  it.each([
    { terminalStatus: "succeeded" as const, expectedRunStatus: "running" as const },
    { terminalStatus: "failed" as const, expectedRunStatus: "failed" as const },
  ])(
    "reconciles a terminal $terminalStatus execution before evaluating downstream work",
    async ({ terminalStatus, expectedRunStatus }) => {
      const fixture = await workflowFixture({ terminalRecovery: true });
      const dispatches: string[] = [];
      const first = engineFor(fixture, dispatches);
      await first.handler(fixture.trigger("repo=hub work"));
      await first.engine.processAvailable();

      const run = (
        await fixture.database.findTriggerRunsByProviderEventReceiptId(
          fixture.providerEventReceiptId,
        )
      )[0]!;
      const firstStep = (await fixture.database.listWorkflowStepRunsForTriggerRun(run.id))[0]!;
      const firstExecution = await fixture.database.findAgentExecutionByWorkflowStepRunId(
        firstStep.id,
      );
      assert.ok(firstExecution);
      assert.deepEqual(dispatches, ["first"]);

      await fixture.database.transitionAgentExecution(firstExecution.id, terminalStatus, {
        result: { status: terminalStatus },
      });

      const restarted = engineFor(fixture, dispatches, async (intent) => {
        if (intent.prompt !== "Downstream") return;
        assert.equal(
          (await fixture.database.findWorkflowStepRunById(firstStep.id))?.status,
          terminalStatus,
        );
      });
      await restarted.engine.processAvailable();
      await restarted.engine.processAvailable();

      assert.equal((await fixture.database.findTriggerRunById(run.id))?.status, expectedRunStatus);
      assert.equal(
        (await fixture.database.findWorkflowStepRunById(firstStep.id))?.status,
        terminalStatus,
      );
      assert.deepEqual(
        dispatches,
        terminalStatus === "succeeded" ? ["first", "downstream"] : ["first"],
      );
    },
  );

  it.each([
    { executionStatus: "succeeded" as const, stepStatus: "succeeded" as const },
    { executionStatus: "failed" as const, stepStatus: "failed" as const },
    { executionStatus: "failed" as const, stepStatus: "timed_out" as const },
  ])(
    "atomically completes workflow-owned $stepStatus agent executions in memory",
    async ({ executionStatus, stepStatus }) => {
      const fixture = await workflowFixture({ terminalRecovery: true });
      const dispatches: string[] = [];
      const { handler, engine } = engineFor(fixture, dispatches);
      await handler(fixture.trigger("repo=hub work"));
      await engine.processAvailable();
      const run = (
        await fixture.database.findTriggerRunsByProviderEventReceiptId(
          fixture.providerEventReceiptId,
        )
      )[0]!;
      const firstStep = (await fixture.database.listWorkflowStepRunsForTriggerRun(run.id))[0]!;
      const execution = await fixture.database.findAgentExecutionByWorkflowStepRunId(firstStep.id);
      assert.ok(execution);

      const terminal = await fixture.database.completeWorkflowAgentExecution({
        executionId: execution.id,
        executionStatus,
        stepStatus,
        result: { status: executionStatus, reason: stepStatus },
        stepOutput: { status: stepStatus },
      });
      const duplicate = await fixture.database.completeWorkflowAgentExecution({
        executionId: execution.id,
        executionStatus,
        stepStatus,
        result: { status: executionStatus, reason: "duplicate" },
        stepOutput: { status: "duplicate" },
      });

      assert.equal(terminal.transitioned, true);
      assert.equal(duplicate.transitioned, false);
      assert.equal(
        (await fixture.database.findAgentExecutionById(execution.id))?.status,
        executionStatus,
      );
      assert.equal(
        (await fixture.database.findWorkflowStepRunById(firstStep.id))?.status,
        stepStatus,
      );
      assert.equal(
        (await fixture.database.findTriggerRunById(run.id))?.status,
        stepStatus === "succeeded" ? "running" : stepStatus,
      );
      await engine.processAvailable();
      assert.deepEqual(
        dispatches,
        stepStatus === "succeeded" ? ["first", "downstream"] : ["first"],
      );
    },
  );

  it("persists step hard and idle deadlines capped by the whole-run deadline", async () => {
    let now = new Date("2026-08-06T12:00:00.000Z");
    const fixture = await workflowFixture({ rawConfiguration: deadlineConfiguration() });
    const dispatches: string[] = [];
    const { handler, engine } = engineFor(fixture, dispatches, undefined, () => now);

    await handler(fixture.trigger("run"));
    await engine.processAvailable();

    const run = (
      await fixture.database.findTriggerRunsByProviderEventReceiptId(fixture.providerEventReceiptId)
    )[0]!;
    assert.equal(run.outcome, "accepted");
    const step = (await fixture.database.listWorkflowStepRunsForTriggerRun(run.id))[0]!;
    const execution = await fixture.database.findAgentExecutionByWorkflowStepRunId(step.id);
    assert.ok(execution);
    assert.equal(execution.deadlineAt?.toISOString(), "2026-08-06T12:01:00.000Z");
    assert.equal(execution.idleDeadlineAt?.toISOString(), "2026-08-06T12:00:20.000Z");

    assert.equal(run.deadlineAt?.toISOString(), "2026-08-06T12:02:00.000Z");
  });

  it("times out a live step when the whole-run deadline expires", async () => {
    let now = new Date("2026-08-06T12:00:00.000Z");
    const fixture = await workflowFixture({
      rawConfiguration: deadlineConfiguration({ idleTimeout: "1m" }),
    });
    const dispatches: string[] = [];
    const { handler, engine } = engineFor(fixture, dispatches, undefined, () => now);

    await handler(fixture.trigger("run"));
    await engine.processAvailable();
    const run = (
      await fixture.database.findTriggerRunsByProviderEventReceiptId(fixture.providerEventReceiptId)
    )[0]!;
    assert.equal(run.outcome, "accepted");
    const step = (await fixture.database.listWorkflowStepRunsForTriggerRun(run.id))[0]!;
    const execution = await fixture.database.findAgentExecutionByWorkflowStepRunId(step.id);
    assert.ok(execution);

    now = new Date("2026-08-06T12:02:00.000Z");
    await engine.processAvailable();

    assert.equal((await fixture.database.findTriggerRunById(run.id))?.status, "timed_out");
    assert.equal((await fixture.database.findWorkflowStepRunById(step.id))?.status, "timed_out");
    assert.equal((await fixture.database.findAgentExecutionById(execution.id))?.status, "failed");
  });

  it("fails a step at its hard deadline without extending the run", async () => {
    let now = new Date("2026-08-06T12:00:00.000Z");
    const fixture = await workflowFixture({
      rawConfiguration: deadlineConfiguration({ idleTimeout: "1m" }),
    });
    const dispatches: string[] = [];
    const { handler, engine } = engineFor(fixture, dispatches, undefined, () => now);

    await handler(fixture.trigger("run"));
    await engine.processAvailable();
    now = new Date("2026-08-06T12:01:00.000Z");
    await engine.processAvailable();

    const run = (
      await fixture.database.findTriggerRunsByProviderEventReceiptId(fixture.providerEventReceiptId)
    )[0]!;
    assert.equal(run.outcome, "accepted");
    const step = (await fixture.database.listWorkflowStepRunsForTriggerRun(run.id))[0]!;
    assert.equal(run.status, "failed");
    assert.equal(run.deadlineKind, "step_hard");
    assert.equal(step.status, "timed_out");
    assert.equal(step.deadlineKind, "step_hard");
    assert.equal(dispatches.length, 1);
  });

  it("refreshes only the persisted idle deadline for a live workflow step", async () => {
    let now = new Date("2026-08-06T12:00:00.000Z");
    const fixture = await workflowFixture({ rawConfiguration: deadlineConfiguration() });
    const dispatches: string[] = [];
    const { handler, engine } = engineFor(fixture, dispatches, undefined, () => now);

    await handler(fixture.trigger("run"));
    await engine.processAvailable();
    const run = (
      await fixture.database.findTriggerRunsByProviderEventReceiptId(fixture.providerEventReceiptId)
    )[0]!;
    assert.equal(run.outcome, "accepted");
    const step = (await fixture.database.listWorkflowStepRunsForTriggerRun(run.id))[0]!;
    const execution = await fixture.database.findAgentExecutionByWorkflowStepRunId(step.id);
    assert.ok(execution);
    const hardDeadline = execution.deadlineAt;

    now = new Date("2026-08-06T12:00:10.000Z");
    const refreshed = await fixture.database.setAgentExecutionIdleDeadline(
      execution.id,
      new Date("2026-08-06T12:00:30.000Z"),
      now,
      now,
    );
    assert.equal(refreshed.deadlineAt?.getTime(), hardDeadline?.getTime());
    assert.equal(refreshed.idleDeadlineAt?.toISOString(), "2026-08-06T12:00:30.000Z");
    assert.equal(
      (await fixture.database.findWorkflowStepRunById(step.id))?.idleDeadlineAt?.toISOString(),
      "2026-08-06T12:00:30.000Z",
    );
  });

  it("does not dispatch a later step after the whole-run deadline between steps", async () => {
    let now = new Date("2026-08-06T12:00:00.000Z");
    const fixture = await workflowFixture({ rawConfiguration: deadlineConfiguration() });
    const dispatches: string[] = [];
    const { handler, engine } = engineFor(fixture, dispatches, undefined, () => now);

    await handler(fixture.trigger("run"));
    await engine.processAvailable();
    const run = (
      await fixture.database.findTriggerRunsByProviderEventReceiptId(fixture.providerEventReceiptId)
    )[0]!;
    assert.equal(run.outcome, "accepted");
    const first = (await fixture.database.listWorkflowStepRunsForTriggerRun(run.id))[0]!;
    const firstExecution = await fixture.database.findAgentExecutionByWorkflowStepRunId(first.id);
    assert.ok(firstExecution);
    await fixture.database.transitionAgentExecution(firstExecution.id, "succeeded", {
      result: { status: "succeeded" },
    });
    await fixture.database.completeWorkflowStep(firstExecution.id, "succeeded", {
      status: "succeeded",
    });

    now = new Date("2026-08-06T12:02:00.000Z");
    await engine.processAvailable();

    const steps = await fixture.database.listWorkflowStepRunsForTriggerRun(run.id);
    assert.equal(dispatches.length, 1);
    assert.equal((await fixture.database.findTriggerRunById(run.id))?.status, "timed_out");
    assert.equal(steps[1]?.status, "timed_out");
    assert.equal(steps[1]?.deadlineKind, "whole_run");
  });

  it("wins a completion-at-deadline race with the deadline transition", async () => {
    let now = new Date("2026-08-06T12:00:00.000Z");
    const fixture = await workflowFixture({
      rawConfiguration: deadlineConfiguration({ idleTimeout: "1m" }),
    });
    const dispatches: string[] = [];
    const { handler, engine } = engineFor(fixture, dispatches, undefined, () => now);

    await handler(fixture.trigger("run"));
    await engine.processAvailable();
    const run = (
      await fixture.database.findTriggerRunsByProviderEventReceiptId(fixture.providerEventReceiptId)
    )[0]!;
    assert.equal(run.outcome, "accepted");
    const step = (await fixture.database.listWorkflowStepRunsForTriggerRun(run.id))[0]!;
    const execution = await fixture.database.findAgentExecutionByWorkflowStepRunId(step.id);
    assert.ok(execution);
    now = execution.deadlineAt!;

    const completion = await fixture.database.completeWorkflowAgentExecution({
      executionId: execution.id,
      executionStatus: "succeeded",
      stepStatus: "succeeded",
      result: { status: "succeeded" },
      observedAt: now,
    });
    assert.equal(completion.deadlineKind, "step_hard");
    assert.equal(completion.execution.status, "failed");
    assert.equal((await fixture.database.findTriggerRunById(run.id))?.status, "failed");
  });

  it("meters one unit per execution, not once per trigger, across a multi-step workflow", async () => {
    const fixture = await workflowFixture({ rawConfiguration: deadlineConfiguration() });
    const dispatches: string[] = [];
    const { handler, engine } = engineFor(fixture, dispatches);
    await handler(fixture.trigger("run"));
    await engine.processAvailable();
    assert.equal((await fixture.entitlements.usage("org-1", "executions.monthly")).used, 1);

    const run = (
      await fixture.database.findTriggerRunsByProviderEventReceiptId(fixture.providerEventReceiptId)
    )[0]!;
    const first = await fixture.database.findAgentExecutionByWorkflowStepRunId(
      (await fixture.database.listWorkflowStepRunsForTriggerRun(run.id))[0]!.id,
    );
    assert.ok(first);
    await fixture.database.completeWorkflowAgentExecution({
      executionId: first.id,
      executionStatus: "succeeded",
      stepStatus: "succeeded",
      result: { status: "succeeded" },
      observedAt: new Date(),
    });
    await fixture.database.wakeWorkflowRun(run.id, new Date());
    await engine.processAvailable();

    // Two executions were created, so two units were consumed — the old once-per-trigger meter
    // would report 1 here.
    assert.equal((await fixture.entitlements.usage("org-1", "executions.monthly")).used, 2);
    assert.equal(dispatches.length, 2);
  });

  it("denies the second execution once the meter is full and fails that run with the reason", async () => {
    const fixture = await workflowFixture({ rawConfiguration: deadlineConfiguration() });
    await fixture.entitlements.override(
      "org-1",
      { meters: { "executions.monthly": { limit: 1 } } },
      "admin-1",
      "Trial cap",
    );
    const dispatches: string[] = [];
    const { handler, engine } = engineFor(fixture, dispatches);
    await handler(fixture.trigger("run"));
    await engine.processAvailable();

    const run = (
      await fixture.database.findTriggerRunsByProviderEventReceiptId(fixture.providerEventReceiptId)
    )[0]!;
    const first = await fixture.database.findAgentExecutionByWorkflowStepRunId(
      (await fixture.database.listWorkflowStepRunsForTriggerRun(run.id))[0]!.id,
    );
    assert.ok(first);
    await fixture.database.completeWorkflowAgentExecution({
      executionId: first.id,
      executionStatus: "succeeded",
      stepStatus: "succeeded",
      result: { status: "succeeded" },
      observedAt: new Date(),
    });
    await fixture.database.wakeWorkflowRun(run.id, new Date());
    await engine.processAvailable();

    const failed = await fixture.database.findTriggerRunById(run.id);
    assert.equal(failed?.status, "failed");
    assert.match(
      failed?.outcome === "accepted" ? (failed.failureReason ?? "") : "",
      /executions\.monthly/u,
    );
    // Only the first execution was ever created; the denied second one reserved nothing.
    assert.equal(dispatches.length, 1);
    assert.equal((await fixture.entitlements.usage("org-1", "executions.monthly")).used, 1);
  });

  it("denies a second single-execution trigger once the meter is full", async () => {
    const fixture = await workflowFixture();
    await fixture.entitlements.override(
      "org-1",
      { meters: { "executions.monthly": { limit: 1 } } },
      "admin-1",
      "Trial cap",
    );
    const dispatches: string[] = [];
    const { handler, engine } = engineFor(fixture, dispatches);

    await handler(fixture.trigger("repo=hub work"));
    await engine.processAvailable();
    assert.equal((await fixture.entitlements.usage("org-1", "executions.monthly")).used, 1);

    const second = await fixture.database.persistManualEvent({
      organizationId: "org-1",
      projectId: fixture.projectId,
      deliveryId: randomUUID(),
      source: "manual.run",
      payload: {},
      receivedAt: new Date(),
    });
    if (second.status !== "accepted") throw new Error("second receipt was not accepted");
    await handler({
      ...fixture.trigger("repo=hub work"),
      providerEventReceiptId: second.event.providerEventReceiptId,
      deliveryId: second.event.deliveryId,
    });
    await engine.processAvailable();

    const secondRun = (
      await fixture.database.findTriggerRunsByProviderEventReceiptId(
        second.event.providerEventReceiptId,
      )
    )[0];
    assert.equal(secondRun?.status, "failed");
    assert.equal((await fixture.entitlements.usage("org-1", "executions.monthly")).used, 1);
    assert.equal(dispatches.length, 1);
  });

  it("meters nothing when an accepted trigger skips every step", async () => {
    const fixture = await workflowFixture({ rawConfiguration: allSkippedConfiguration() });
    const dispatches: string[] = [];
    const { handler, engine } = engineFor(fixture, dispatches);
    await handler(fixture.trigger("run"));
    await engine.processAvailable();
    await engine.processAvailable();

    const run = (
      await fixture.database.findTriggerRunsByProviderEventReceiptId(fixture.providerEventReceiptId)
    )[0]!;
    assert.equal(run.status, "succeeded");
    assert.deepEqual(dispatches, []);
    assert.equal((await fixture.entitlements.usage("org-1", "executions.monthly")).used, 0);
  });

  it("does not double-consume when an already-running execution is replayed", async () => {
    const fixture = await workflowFixture();
    const dispatches: string[] = [];
    const { handler, engine } = engineFor(fixture, dispatches);
    await handler(fixture.trigger("repo=hub work"));
    await engine.processAvailable();
    assert.equal((await fixture.entitlements.usage("org-1", "executions.monthly")).used, 1);

    const run = (
      await fixture.database.findTriggerRunsByProviderEventReceiptId(fixture.providerEventReceiptId)
    )[0]!;
    await fixture.database.wakeWorkflowRun(run.id, new Date());
    await engine.processAvailable();

    // The step's execution is already live, so re-processing the wakeup creates nothing new.
    assert.equal((await fixture.entitlements.usage("org-1", "executions.monthly")).used, 1);
    assert.equal(dispatches.length, 1);
  });

  it("does not double-consume when dispatch crashes after an execution is reserved", async () => {
    let now = new Date("2026-08-06T12:00:00.000Z");
    const fixture = await workflowFixture({ rawConfiguration: deadlineConfiguration() });
    let crashNextDispatch = true;
    const { handler, engine } = createDurableWorkflowHandler({
      database: fixture.database,
      entitlements: fixture.entitlements,
      providers: [providerMatch(fixture.configuration, fixture.revisionId)],
      now: () => now,
      leaseMs: 1_000,
      dispatchLaunchMachineIntent: async (intent) => {
        if (crashNextDispatch) {
          crashNextDispatch = false;
          throw new Error("dispatch crashed after reservation");
        }
        const execution = await fixture.database.findAgentExecutionByWorkflowStepRunId(
          intent.workflowStepRunId!,
        );
        if (execution === undefined) throw new Error("workflow execution was not persisted");
        return { execution };
      },
    });
    await handler(fixture.trigger("run"));
    await engine.processAvailable();
    // The execution was created and one unit reserved before dispatch threw.
    assert.equal((await fixture.entitlements.usage("org-1", "executions.monthly")).used, 1);

    now = new Date("2026-08-06T12:00:02.000Z");
    await engine.processAvailable();

    // Recovery re-dispatches the already-created execution; it does not reserve a second unit.
    assert.equal((await fixture.entitlements.usage("org-1", "executions.monthly")).used, 1);
  });

  it("does not rematerialize context when recovering a persisted pre-handoff execution", async () => {
    let now = new Date("2026-08-06T12:00:00.000Z");
    const fixture = await workflowFixture({ rawConfiguration: contextOnlyConfiguration() });
    let materializations = 0;
    let crashNextDispatch = true;
    const provider = {
      ...providerMatch(fixture.configuration, fixture.revisionId),
      async materializeContext() {
        materializations += 1;
        return { ambient: "once" };
      },
    } satisfies import("../triggers/index.js").TriggerProvider;
    const { handler, engine } = createDurableWorkflowHandler({
      database: fixture.database,
      entitlements: fixture.entitlements,
      providers: [provider],
      now: () => now,
      leaseMs: 1_000,
      dispatchLaunchMachineIntent: async (intent) => {
        if (crashNextDispatch) {
          crashNextDispatch = false;
          throw new Error("dispatch crashed after reservation");
        }
        const execution = await fixture.database.findAgentExecutionByWorkflowStepRunId(
          intent.workflowStepRunId!,
        );
        if (execution === undefined) throw new Error("workflow execution was not persisted");
        return { execution };
      },
    });
    await handler(fixture.trigger("run"));
    await engine.processAvailable();
    now = new Date("2026-08-06T12:00:02.000Z");
    await engine.processAvailable();

    assert.equal(materializations, 1);
    const run = (
      await fixture.database.findTriggerRunsByProviderEventReceiptId(fixture.providerEventReceiptId)
    )[0]!;
    const steps = await fixture.database.listWorkflowStepRunsForTriggerRun(run.id);
    const execution = await fixture.database.findAgentExecutionByWorkflowStepRunId(steps[0]!.id);
    assert.equal(execution?.launchIntent?.prompt, 'Context: {"ambient":"once"}\nTrigger: run');
  });

  it("holds the run until a wait elapses, then launches the agent", async () => {
    let now = new Date(Date.now() + 60_000);
    const compiled = compileTriggerDocument(`
name: pause-then-reply
enabled: true
on:
  manual.run: {}
run:
  target:
    daemon: office
    cwd: /workspace
  reactions:
    - id: pause
      wait:
        for: 5m
    - id: run
      agent:
        provider: codex
        mode: agent
      prompt: Reply now.
`);
    const fixture = await workflowFixture({
      compiledConfiguration: {
        environments: [compiled.environment],
        triggers: [...compiled.events],
      },
    });
    const intents: LaunchMachineIntent[] = [];
    const { handler, engine } = createDurableWorkflowHandler({
      database: fixture.database,
      entitlements: fixture.entitlements,
      providers: [providerMatch(fixture.configuration, fixture.revisionId)],
      now: () => now,
      dispatchLaunchMachineIntent: async (intent) => {
        intents.push(intent);
        const execution = await fixture.database.findAgentExecutionByWorkflowStepRunId(
          intent.workflowStepRunId!,
        );
        assert.ok(execution);
        return { execution };
      },
    });

    await handler(fixture.trigger("hello"));
    await engine.processAvailable();
    assert.equal(intents.length, 0);
    const waiting = await stepStatuses(fixture);
    assert.equal(waiting.get("pause"), "pending");
    assert.equal(waiting.get("run"), "pending");

    now = new Date(now.getTime() + 5 * 60 * 1000);
    await engine.processAvailable();
    assert.equal(intents.length, 1);
    const finished = await stepStatuses(fixture);
    assert.equal(finished.get("pause"), "succeeded");
    assert.equal(finished.get("run"), "running");
  });

  it("does not launch an agent when the deploy is already assigned", async () => {
    const notices: string[] = [];
    const called: string[] = [];
    const { handler, engine, fixture } = await deployGateHarness({
      notices,
      fetch: async (input, init) => {
        called.push(`${init?.method ?? "GET"} ${requestUrl(input)}`);
        return Response.json({ status: "ASSIGNED", assignedTo: "U9" });
      },
    });

    await handler(fixture.trigger("Deploy Request #848 por <@U094ZL7KXK6>"));
    await engine.processAvailable();

    assert.deepEqual(called, ["GET https://e7bot.even7.dev/admin/api/deploys/848"]);
    assert.equal(notices.length, 1);
    assert.match(notices[0] ?? "", /848/);
    assert.match(notices[0] ?? "", /<@U9>/);
    const statuses = await stepStatuses(fixture);
    assert.equal(statuses.get("gate"), "succeeded");
    assert.equal(statuses.get("claim"), "skipped");
    assert.equal(statuses.get("compile"), "skipped");
    assert.equal(statuses.get("taken"), "succeeded");
  });

  it("assigns a free deploy before launching the compiler", async () => {
    const notices: string[] = [];
    const intents: LaunchMachineIntent[] = [];
    const headers: Array<{ authorization: string; actor: string; url: string }> = [];
    const { handler, engine, fixture } = await deployGateHarness({
      notices,
      intents,
      fetch: async (input, init) => {
        const read = new Headers(init?.headers);
        const url = requestUrl(input);
        headers.push({
          authorization: read.get("authorization") ?? "",
          actor: read.get("x-sanddbox-actor") ?? "",
          url,
        });
        if (url.endsWith("/assign")) return Response.json({ ok: true });
        return Response.json({ status: "AWAITING", assignedTo: null, buildAreas: ["proxy"] });
      },
    });

    await handler(fixture.trigger("Deploy Request #848 por <@U094ZL7KXK6>"));
    await engine.processAvailable();

    assert.deepEqual(
      headers.map((header) => header["url"]),
      [
        "https://e7bot.even7.dev/admin/api/deploys/848",
        "https://e7bot.even7.dev/admin/api/deploys/848/assign",
      ],
    );
    assert.equal(headers[0]?.authorization, "Bearer test-key");
    assert.equal(headers[1]?.actor, "U094ZL7KXK6");
    assert.equal(notices.length, 0);
    assert.equal(intents.length, 1);
    assert.match(intents[0]?.prompt ?? "", /AWAITING/);
    const running = await stepStatuses(fixture);
    assert.equal(running.get("compile"), "running");

    const runs = await fixture.database.findTriggerRunsByProviderEventReceiptId(
      fixture.providerEventReceiptId,
    );
    const run = runs[0];
    assert.ok(run);
    const steps = await fixture.database.listWorkflowStepRunsForTriggerRun(run.id);
    const compile = steps.find((step) => step.stepId === "compile");
    assert.ok(compile);
    const execution = await fixture.database.findAgentExecutionByWorkflowStepRunId(compile.id);
    assert.ok(execution);
    await fixture.database.completeWorkflowAgentExecution({
      executionId: execution.id,
      executionStatus: "succeeded",
      stepStatus: "succeeded",
      result: { status: "succeeded" },
      stepOutput: {},
      completedByAgent: true,
    });
    await engine.processAvailable();

    const finished = await stepStatuses(fixture);
    assert.equal(finished.get("taken"), "skipped");
    assert.equal(finished.get("raced"), "skipped");
  });

  it("takes the false branch of a condition and skips the true branch", async () => {
    const now = new Date(Date.now() + 60_000);
    const compiled = compileTriggerDocument(`
name: branch
enabled: true
on:
  manual.run: {}
run:
  target:
    daemon: office
    cwd: /workspace
  reactions:
    - id: check
      if:
        condition: "\${{ paseo.prompt == 'later' }}"
        then:
          - id: run
            agent:
              provider: codex
              mode: agent
            prompt: Reply now.
        else:
          - id: later
            wait:
              for: 1h
`);
    const fixture = await workflowFixture({
      compiledConfiguration: {
        environments: [compiled.environment],
        triggers: [...compiled.events],
      },
    });
    const intents: LaunchMachineIntent[] = [];
    const { handler, engine } = createDurableWorkflowHandler({
      database: fixture.database,
      entitlements: fixture.entitlements,
      providers: [providerMatch(fixture.configuration, fixture.revisionId)],
      now: () => now,
      dispatchLaunchMachineIntent: async (intent) => {
        intents.push(intent);
        const execution = await fixture.database.findAgentExecutionByWorkflowStepRunId(
          intent.workflowStepRunId!,
        );
        assert.ok(execution);
        return { execution };
      },
    });

    await handler(fixture.trigger("now"));
    await engine.processAvailable();
    assert.equal(intents.length, 0);
    const statuses = await stepStatuses(fixture);
    assert.equal(statuses.get("run"), "skipped");
    assert.equal(statuses.get("later"), "pending");
  });

  it("runs an unpinned automation on the first connected daemon", async () => {
    const fixture = await workflowFixture({
      daemonId: "*",
      rawConfiguration: {
        environments: [{ name: "runner", kind: "daemon", daemon: "*", cwd: "/workspace" }],
        triggers: [
          {
            name: "anywhere",
            on: "manual.run",
            max_runtime: "1h",
            steps: [
              {
                id: "work",
                environment: "runner",
                max_runtime: "10m",
                idle_timeout: "1m",
                agent: { provider: "codex" },
                prompt: [{ text: "Work" }],
              },
            ],
          },
        ],
      },
    });
    await enrollConnectedDaemon(fixture.database, "daemon-zeta", "zeta");
    await enrollConnectedDaemon(fixture.database, "daemon-alpha", "alpha");
    const intents: LaunchMachineIntent[] = [];
    const { handler, engine } = createDurableWorkflowHandler({
      database: fixture.database,
      entitlements: fixture.entitlements,
      providers: [providerMatch(fixture.configuration, fixture.revisionId)],
      canDispatchToDaemon: (id) => id === "daemon-alpha" || id === "daemon-zeta",
      dispatchLaunchMachineIntent: async (intent) => {
        intents.push(intent);
        const execution = await fixture.database.findAgentExecutionByWorkflowStepRunId(
          intent.workflowStepRunId!,
        );
        assert.ok(execution);
        return { execution };
      },
    });

    await handler(fixture.trigger("go"));
    await engine.processAvailable();

    assert.equal(intents.length, 1);
    assert.equal(intents[0]?.environment.daemonId, "daemon-alpha");
    assert.equal(intents[0]?.environment.authoredSlug, "alpha");
  });

  it("interrupts the running execution in the same conversation when a trigger opts in", async () => {
    const fixture = await workflowFixture({ rawConfiguration: interruptConfiguration() });
    const originalProvider = providerMatch(fixture.configuration, fixture.revisionId);
    const provider = {
      ...originalProvider,
      async match(external: Parameters<typeof originalProvider.match>[0]) {
        const matches = await originalProvider.match(external);
        return matches.map((match) =>
          Object.assign({}, match, {
            conversation: { key: "slack-thread-1", label: "Slack thread" },
          }),
        );
      },
    } satisfies import("../triggers/index.js").TriggerProvider;
    const seen: Array<{ organizationId: string; projectId: string; conversationKey: string }> = [];
    const { handler } = createDurableWorkflowHandler({
      database: fixture.database,
      entitlements: fixture.entitlements,
      providers: [provider],
      interruptActiveConversationExecutions: async (input) => {
        seen.push(input);
        return [];
      },
      dispatchLaunchMachineIntent: async () => {
        throw new Error("no agent should start before the running one is interrupted");
      },
    });

    await handler(fixture.trigger("repo=hub work"));

    assert.deepEqual(seen, [
      {
        organizationId: "org-1",
        projectId: fixture.projectId,
        conversationKey: "slack-thread-1",
      },
    ]);
  });

  it("opens a new run that continues a conversation whose run already finished", async () => {
    const fixture = await workflowFixture({ rawConfiguration: interruptConfiguration() });
    const originalProvider = providerMatch(fixture.configuration, fixture.revisionId);
    const provider = {
      ...originalProvider,
      async match(external: Parameters<typeof originalProvider.match>[0]) {
        const matches = await originalProvider.match(external);
        return matches.map((match) =>
          Object.assign({}, match, {
            conversation: { key: "slack-thread-4", label: "Slack thread" },
          }),
        );
      },
    } satisfies import("../triggers/index.js").TriggerProvider;
    const { handler, engine } = createDurableWorkflowHandler({
      database: fixture.database,
      entitlements: fixture.entitlements,
      providers: [provider],
      // The earlier run already finished, so nothing is active in that conversation.
      interruptActiveConversationExecutions: async () => [],
      dispatchLaunchMachineIntent: async (intent) => {
        const execution = await fixture.database.findAgentExecutionByWorkflowStepRunId(
          intent.workflowStepRunId!,
        );
        if (execution === undefined) throw new Error("execution was not persisted");
        return { execution };
      },
    });

    await handler(fixture.trigger("repo=hub first"));
    await engine.processAvailable();
    const second = await fixture.database.persistManualEvent({
      organizationId: "org-1",
      projectId: fixture.projectId,
      deliveryId: randomUUID(),
      source: "manual.run",
      payload: {},
      receivedAt: new Date(),
    });
    if (second.status !== "accepted") throw new Error("second receipt was not accepted");
    await handler({
      ...fixture.trigger("repo=hub second"),
      providerEventReceiptId: second.event.providerEventReceiptId,
      deliveryId: second.event.deliveryId,
    });
    await engine.processAvailable();

    const firstRun = (
      await fixture.database.findTriggerRunsByProviderEventReceiptId(fixture.providerEventReceiptId)
    )[0];
    const secondRun = (
      await fixture.database.findTriggerRunsByProviderEventReceiptId(
        second.event.providerEventReceiptId,
      )
    )[0];
    assert.equal(firstRun?.conversation?.key, "slack-thread-4");
    assert.equal(secondRun?.conversation?.key, "slack-thread-4");
    assert.equal(secondRun?.prompt, "repo=hub second");
  });

  it("stops a conversation from a signal match without starting a run", async () => {
    const fixture = await workflowFixture({ rawConfiguration: interruptConfiguration() });
    const originalProvider = providerMatch(fixture.configuration, fixture.revisionId);
    const provider = {
      ...originalProvider,
      async match(external: Parameters<typeof originalProvider.match>[0]) {
        const matches = await originalProvider.match(external);
        return matches.map((match) =>
          Object.assign({}, match, {
            conversation: { key: "slack-thread-2", label: "Slack thread" },
            interruptOnly: true,
          }),
        );
      },
    } satisfies import("../triggers/index.js").TriggerProvider;
    const seen: string[] = [];
    const { handler } = createDurableWorkflowHandler({
      database: fixture.database,
      entitlements: fixture.entitlements,
      providers: [provider],
      interruptActiveConversationExecutions: async (input) => {
        seen.push(input.conversationKey);
        return ["execution-1"];
      },
      dispatchLaunchMachineIntent: async () => {
        throw new Error("a signal must never start an agent");
      },
    });

    await handler(fixture.trigger("repo=hub work"));

    assert.deepEqual(seen, ["slack-thread-2"]);
    assert.deepEqual(
      await fixture.database.findTriggerRunsByProviderEventReceiptId(
        fixture.providerEventReceiptId,
      ),
      [],
    );
  });
});

interface Fixture {
  database: Database;
  entitlements: EntitlementsService;
  providerEventReceiptId: string;
  deliveryId: string;
  projectId: string;
  revisionId: string;
  configuration: CompiledHubConfig;
  trigger(message: string): DurableProviderEvent;
}

function requestUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

async function deployGateHarness(options: {
  notices: string[];
  intents?: LaunchMachineIntent[];
  fetch: typeof fetch;
}) {
  const home = mkdtempSync(join(tmpdir(), "deploy-env-"));
  writeFileSync(join(home, "api.env"), "TOKEN=test-key\n");
  const compiled = compileTriggerDocument(`
name: deploy-gate
enabled: true
on:
  manual.run: {}
run:
  target:
    daemon: office
    cwd: /workspace
  reactions:
    - id: creds
      env:
        files:
          - ${home}/api.env
    - id: gate
      http:
        method: GET
        url: https://e7bot.even7.dev/admin/api/deploys
        number_from_prompt: true
        headers:
          Authorization: "Bearer \${var:TOKEN}"
    - id: open
      if:
        condition: "\${{ steps.gate.outputs.open == true }}"
        then:
          - id: claim
            http:
              method: POST
              url: https://e7bot.even7.dev/admin/api/deploys
              number_from_prompt: true
              path: assign
              headers:
                Authorization: "Bearer \${var:TOKEN}"
          - id: claimed
            if:
              condition: "\${{ steps.claim.outputs.assigned == true }}"
              then:
                - id: compile
                  agent:
                    provider: codex
                    mode: agent
                  prompt: "Status \${{ steps.gate.outputs.status }}"
              else:
                - id: raced
                  notice:
                    text: "O pedido \${{ steps.gate.outputs.number }} mudou."
        else:
          - id: taken
            notice:
              text: "O pedido \${{ steps.gate.outputs.number }} já está em \`\${{ steps.gate.outputs.status }}\`\${{ steps.gate.outputs.assignee }}."
`);
  const fixture = await workflowFixture({
    compiledConfiguration: {
      environments: [compiled.environment],
      triggers: [...compiled.events],
    },
  });
  const intents = options.intents ?? [];
  const { handler, engine } = createDurableWorkflowHandler({
    database: fixture.database,
    entitlements: fixture.entitlements,
    providers: [providerMatch(fixture.configuration, fixture.revisionId)],
    fetch: options.fetch,
    postSlackMessage: async (_outputContext, content) => {
      options.notices.push(content);
    },
    dispatchLaunchMachineIntent: async (intent) => {
      intents.push(intent);
      const execution = await fixture.database.findAgentExecutionByWorkflowStepRunId(
        intent.workflowStepRunId!,
      );
      assert.ok(execution);
      return { execution };
    },
  });
  return { handler, engine, fixture };
}

async function stepStatuses(fixture: Fixture): Promise<Map<string, string>> {
  const runs = await fixture.database.findTriggerRunsByProviderEventReceiptId(
    fixture.providerEventReceiptId,
  );
  const run = runs[0];
  if (run === undefined) throw new Error("expected a trigger run");
  const steps = await fixture.database.listWorkflowStepRunsForTriggerRun(run.id);
  return new Map(steps.map((step) => [step.stepId, step.status]));
}

async function enrollConnectedDaemon(
  database: Database,
  daemonId: string,
  slug: string,
): Promise<void> {
  await database.issueEnrollmentToken({
    id: `token-${daemonId}`,
    verifier: `verifier-${daemonId}`,
    organizationId: "org-1",
    expiresAt: new Date("2026-08-29T22:00:00.000Z"),
    consumedAt: null,
  });
  await database.enrollDaemon({
    daemonId,
    idempotencyKey: `key-${daemonId}`,
    suggestedSlug: slug,
    tokenVerifier: `verifier-${daemonId}`,
    serverId: `server-${daemonId}`,
    daemonPublicKey: `key-${daemonId}`,
    credentialVerifier: `credential-${daemonId}`,
    permissions: ["hub.execute"],
    now: new Date("2026-08-29T21:00:00.000Z"),
  });
  await database.setDaemonPresence(daemonId, "connected");
}

async function workflowFixture(
  options: {
    unavailableValue?: boolean;
    terminalRecovery?: boolean;
    rawConfiguration?: Record<string, unknown>;
    daemonId?: string;
    compiledConfiguration?: CompiledHubConfig;
    resolvedPromptPartials?: ResolvedPromptPartials;
    namedAgents?: Record<string, CompiledAgent>;
  } = {},
): Promise<Fixture> {
  const database = createMemoryDatabase({ organizationIds: ["org-1"] });
  // A real EntitlementsService over the SAME database the engine uses — not an auto-unlimited
  // proxy over a separate store. Metering the engine performs is therefore observable here, and
  // a per-execution regression actually fails these tests. Stamped unlimited by default; tests
  // that exercise the meter override it down.
  const entitlements = new EntitlementsService(database, { seats: async () => 0 });
  await entitlements.stamp("org-1", UNLIMITED_TEMPLATE, { source: "provisioning", planId: null });
  const project = await database.createProject({
    organizationId: "org-1",
    name: "Workflow",
    slug: randomUUID(),
    createdByUserId: "user-1",
  });
  const raw =
    options.rawConfiguration ??
    (options.terminalRecovery ? terminalRecoveryConfiguration() : baseConfiguration(options));
  const compiled =
    options.compiledConfiguration ??
    compileHubConfig(raw, {
      ...(options.resolvedPromptPartials === undefined
        ? {}
        : { resolvedPromptPartials: options.resolvedPromptPartials }),
      ...(options.namedAgents === undefined ? {} : { namedAgents: options.namedAgents }),
    });
  const configuration: CompiledHubConfig = {
    environments: compiled.environments.map((environment) => {
      if (environment.kind !== "daemon") return environment;
      return {
        name: environment.name,
        kind: "daemon",
        daemon: environment.daemon,
        daemonId: options.daemonId ?? "daemon-1",
        cwd: environment.cwd,
        ...(environment.worktree === undefined ? {} : { worktree: environment.worktree }),
      };
    }),
    triggers: compiled.triggers,
  };
  const revision = await database.insertProjectConfigurationRevision({
    projectId: project.id,
    sourceKind: "manual",
    sourceEvidence: { kind: "test" },
    normalizedConfiguration: configuration,
    contentHash: compiledConfigurationHash(configuration),
    createdByUserId: "user-1",
  });
  await database.activateProjectConfigurationRevision(project.id, revision.id, []);
  const receipt = await database.persistManualEvent({
    organizationId: "org-1",
    projectId: project.id,
    deliveryId: randomUUID(),
    source: "manual.run",
    payload: {},
    receivedAt: new Date(),
  });
  if (receipt.status !== "accepted") throw new Error("workflow receipt was not accepted");
  return {
    database,
    entitlements,
    providerEventReceiptId: receipt.event.providerEventReceiptId,
    deliveryId: receipt.event.deliveryId,
    projectId: project.id,
    revisionId: revision.id,
    configuration,
    trigger(message) {
      return {
        providerEventReceiptId: receipt.event.providerEventReceiptId,
        organizationId: "org-1",
        projectId: project.id,
        configurationRevisionId: revision.id,
        source: "manual.run",
        deliveryId: receipt.event.deliveryId,
        payload: { input: message },
        receivedAt: new Date(),
        connectionId: null,
        resourceId: null,
      };
    },
  };
}

function setAcceptedRoutes(database: Database, receipt: ProviderEventReceiptRecord): void {
  const receipts: unknown = Reflect.get(database, "providerEventReceipts");
  if (!(receipts instanceof Map)) throw new Error("memory receipt store unavailable");
  receipts.set(receipt.id, receipt);
}

function partialRuntimeConfiguration(): Record<string, unknown> {
  return {
    environments: [{ name: "runner", kind: "daemon", daemon: "runner", cwd: "/workspace" }],
    triggers: [
      {
        name: "partial-request",
        on: "manual.run",
        max_runtime: "1h",
        inputs: { repo: { type: "string", choices: ["hub"] } },
        steps: [
          {
            id: "work-hub",
            environment: "runner",
            max_runtime: "10m",
            idle_timeout: "1m",
            agent: { provider: "codex" },
            prompt: [
              { include: "partials/instructions.md" },
              { text: "Inline ${{ paseo.prompt }} / ${{ paseo.inputs.repo }}" },
            ],
          },
        ],
      },
    ],
  };
}

function engineFor(
  fixture: Fixture,
  dispatches: string[],
  beforeDispatch?: (intent: LaunchMachineIntent) => Promise<void>,
  now?: () => Date,
  onWorkflowRunTerminal?: (run: TriggerRunRecord) => Promise<void>,
) {
  return createDurableWorkflowHandler({
    database: fixture.database,
    entitlements: fixture.entitlements,
    providers: [providerMatch(fixture.configuration, fixture.revisionId)],
    ...(now === undefined ? {} : { now }),
    ...(onWorkflowRunTerminal === undefined ? {} : { onWorkflowRunTerminal }),
    dispatchLaunchMachineIntent: async (intent) => {
      await beforeDispatch?.(intent);
      dispatches.push(dispatchLabel(intent));
      const execution = await fixture.database.findAgentExecutionByWorkflowStepRunId(
        intent.workflowStepRunId!,
      );
      if (execution === undefined) throw new Error("workflow execution was not persisted");
      return {
        execution,
      };
    },
  });
}

function burstConfiguration(burst?: {
  threshold: number;
  window: string;
  quiet: string;
}): Record<string, unknown> {
  return {
    environments: [{ name: "runner", kind: "daemon", daemon: "runner", cwd: "/workspace" }],
    triggers: [
      {
        name: "alert-storm",
        on: "manual.run",
        max_runtime: "1h",
        ...(burst === undefined ? {} : { burst }),
        steps: [
          {
            id: "work",
            environment: "runner",
            max_runtime: "10m",
            idle_timeout: "1m",
            agent: { provider: "codex" },
            prompt: [{ text: "Handle ${{ paseo.prompt }}" }],
          },
        ],
      },
    ],
  };
}

async function manualBurstEvents(
  fixture: Fixture,
  count: number,
): Promise<readonly DurableProviderEvent[]> {
  const template = fixture.trigger("event");
  const events: DurableProviderEvent[] = [];
  for (let index = 0; index < count; index += 1) {
    const receipt = await fixture.database.persistManualEvent({
      organizationId: "org-1",
      projectId: fixture.projectId,
      deliveryId: `${fixture.deliveryId}-burst-${String(index)}`,
      source: "manual.run",
      payload: { input: `event ${String(index)}` },
      receivedAt: new Date(),
    });
    if (receipt.status !== "accepted") throw new Error("burst receipt was not accepted");
    events.push({
      ...template,
      providerEventReceiptId: receipt.event.providerEventReceiptId,
      deliveryId: receipt.event.deliveryId,
      payload: { input: `event ${String(index)}` },
    });
  }
  return events;
}

function deadlineConfiguration(options: { idleTimeout?: string } = {}): Record<string, unknown> {
  return {
    environments: [{ name: "runner", kind: "daemon", daemon: "runner", cwd: "/workspace" }],
    triggers: [
      {
        name: "deadline-route",
        on: "manual.run",
        max_runtime: "2m",
        steps: [
          {
            id: "first",
            environment: "runner",
            max_runtime: "1m",
            idle_timeout: options.idleTimeout ?? "20s",
            agent: { provider: "codex" },
            prompt: [{ text: "run" }],
          },
          {
            id: "second",
            environment: "runner",
            max_runtime: "1m",
            idle_timeout: options.idleTimeout ?? "20s",
            agent: { provider: "codex" },
            prompt: [{ text: "run" }],
          },
        ],
      },
    ],
  };
}

function surfaceBehindConditionConfiguration(): CompiledHubConfig {
  const compiled = compileTriggerDocument(
    [
      "name: conditional-surface",
      '"on":',
      "  slack.message:",
      "    connection: slack-1",
      "    filters:",
      "      from_users:",
      '        - "*"',
      "run:",
      "  target:",
      "    daemon: runner",
      "    cwd: /workspace",
      "  reactions:",
      "    - id: intake",
      "      agent:",
      "        provider: codex",
      "      continuation:",
      "        mode: new",
      "      max_runtime: 10m",
      "      idle_timeout: 1m",
      "      output:",
      "        schema:",
      "          type: object",
      "          additionalProperties: false",
      "          required: [kind]",
      "          properties:",
      "            kind:",
      "              type: string",
      "      prompt: |",
      "        intake",
      "    - id: route",
      "      if:",
      "        condition: ${{ steps.intake.outputs.kind == 'go' }}",
      "        then:",
      "          - id: surface",
      "            agent:",
      "              provider: codex",
      "            continuation:",
      "              mode: conversation",
      "            max_runtime: 10m",
      "            idle_timeout: 1m",
      "            slack_agent:",
      "              display: timeline",
      "              session_title: Deploy",
      "              assistant_text: none",
      "            prompt: |",
      "              surface",
      "",
    ].join("\n"),
  );
  return { environments: [compiled.environment], triggers: compiled.events };
}

function noticeNewThreadConfiguration(options: { newThread: boolean }): CompiledHubConfig {
  const compiled = compileTriggerDocument(
    [
      "name: storm-alerts",
      '"on":',
      "  slack.message:",
      "    connection: slack-1",
      "    filters:",
      "      from_users:",
      '        - "*"',
      "run:",
      "  target:",
      "    daemon: runner",
      "    cwd: /workspace",
      "  reactions:",
      "    - id: announce",
      "      notice:",
      '        text: "Storm: ${{ paseo.prompt }}"',
      ...(options.newThread ? ["        new_thread: true"] : []),
      "    - id: investigate",
      "      agent:",
      "        provider: codex",
      "      continuation:",
      "        mode: new",
      "      max_runtime: 10m",
      "      idle_timeout: 1m",
      "      slack_agent:",
      "        display: timeline",
      "      prompt: |",
      "        Investigate the storm.",
      "",
    ].join("\n"),
  );
  return { environments: [compiled.environment], triggers: compiled.events };
}

class NoticeHistorySlackClient implements SlackBotClient {
  posted: Array<{
    input: Parameters<SlackBotClient["sendMessage"]>[0];
    ts: string;
  }> = [];

  sendMessage(input: Parameters<SlackBotClient["sendMessage"]>[0]): Promise<SlackApiResult> {
    const ts = `1700000001.${String(this.posted.length + 100).padStart(6, "0")}`;
    this.posted.push({ input, ts });
    return Promise.resolve({ ok: true, ts });
  }

  findMessageByMetadata(input: {
    organizationId: string;
    teamId: string;
    channelId: string;
    oldest: string;
    metadata: SlackMessageMetadata;
  }): Promise<string | undefined> {
    const found = this.posted.find(({ input: posted }) => {
      const metadata = posted.metadata;
      if (metadata?.event_type !== input.metadata.event_type) return false;
      return Object.entries(input.metadata.event_payload).every(
        ([name, value]) => metadata.event_payload[name] === value,
      );
    });
    return Promise.resolve(found?.ts);
  }

  addReaction(): Promise<void> {
    return Promise.resolve();
  }

  removeReaction(): Promise<void> {
    return Promise.resolve();
  }
}

function slackProvider(fixture: Fixture) {
  const baseProvider = providerMatch(fixture.configuration, fixture.revisionId);
  return {
    ...baseProvider,
    name: "slack",
    async match(event) {
      const [match] = await baseProvider.match(event);
      assert.ok(match);
      return [
        {
          ...match,
          triggerContext: { provider: "slack" },
          outputContext: {
            provider: "slack",
            organizationId: "org-1",
            teamId: "team-1",
            channelId: "channel-1",
            threadTs: "1700000000.000100",
            messageTs: "1700000000.000200",
            slackAgent: { display: "timeline" },
          },
          conversation: {
            key: JSON.stringify(["slack", "team-1", "channel-1", "1700000000.000100"]),
            label: "Slack thread",
          },
        },
      ];
    },
  } satisfies import("../triggers/index.js").TriggerProvider;
}

function readRecord(value: unknown): Record<string, unknown> {
  assert.ok(isRecord(value));
  return value;
}

function contextOptInConfiguration(): Record<string, unknown> {
  return {
    environments: [{ name: "runner", kind: "daemon", daemon: "runner", cwd: "/workspace" }],
    triggers: [
      {
        name: "context-opt-in",
        on: "manual.run",
        max_runtime: "1h",
        steps: [
          {
            id: "without-context",
            environment: "runner",
            max_runtime: "10m",
            idle_timeout: "1m",
            agent: { provider: "codex" },
            prompt: [{ text: "Trigger: ${{ paseo.prompt }}" }],
          },
          {
            id: "with-context",
            environment: "runner",
            max_runtime: "10m",
            idle_timeout: "1m",
            agent: { provider: "codex" },
            prompt: [{ text: "Context: ${{ paseo.context }}\nTrigger: ${{ paseo.prompt }}" }],
          },
        ],
      },
    ],
  };
}

function contextOnlyConfiguration(): Record<string, unknown> {
  const configuration = contextOptInConfiguration();
  const triggers = readUnknownArray(configuration["triggers"]);
  const trigger = triggers?.[0];
  const steps = isRecord(trigger) ? readUnknownArray(trigger["steps"]) : undefined;
  if (trigger === undefined || steps?.[1] === undefined) {
    throw new Error("context opt-in fixture is incomplete");
  }
  return {
    ...configuration,
    triggers: [{ ...trigger, steps: [steps[1]] }],
  };
}

function allSkippedConfiguration(): Record<string, unknown> {
  return {
    environments: [{ name: "runner", kind: "daemon", daemon: "runner", cwd: "/workspace" }],
    triggers: [
      {
        name: "all-skipped",
        on: "manual.run",
        max_runtime: "1h",
        steps: [
          {
            id: "never",
            if: "${{ false }}",
            environment: "runner",
            max_runtime: "10m",
            idle_timeout: "1m",
            agent: { provider: "codex" },
            prompt: [{ text: "Never runs" }],
          },
        ],
      },
    ],
  };
}

function skippedOutputPromptConfiguration(): Record<string, unknown> {
  return {
    environments: [{ name: "runner", kind: "daemon", daemon: "runner", cwd: "/workspace" }],
    triggers: [
      {
        name: "skipped-output-prompt",
        on: "manual.run",
        max_runtime: "1h",
        steps: [
          {
            id: "classify",
            if: "${{ false }}",
            environment: "runner",
            max_runtime: "2m",
            idle_timeout: "30s",
            agent: { provider: "codex" },
            prompt: [{ text: "Classify" }],
            output: {
              schema: {
                type: "object",
                additionalProperties: false,
                required: ["repo"],
                properties: { repo: { enum: ["hub"] } },
              },
            },
          },
          {
            id: "work",
            if: "${{ true }}",
            environment: "runner",
            max_runtime: "10m",
            idle_timeout: "1m",
            agent: { provider: "codex" },
            prompt: [{ text: "Repo ${{ steps.classify.outputs.repo }}" }],
          },
        ],
      },
    ],
  };
}

function namedSelectionConfiguration(): Record<string, unknown> {
  return {
    environments: [
      { name: "paseo", kind: "daemon", daemon: "runner", cwd: "/workspace/paseo" },
      { name: "hub", kind: "daemon", daemon: "runner", cwd: "/workspace/hub" },
    ],
    triggers: [
      {
        name: "named-selection",
        on: "manual.run",
        max_runtime: "1h",
        values: {
          environment: "${{ steps.classifier.outputs.environment }}",
          agent: "${{ steps.classifier.outputs.agent }}",
        },
        steps: [
          {
            id: "classifier",
            environment: "paseo",
            max_runtime: "2m",
            idle_timeout: "30s",
            agent: { provider: "codex" },
            prompt: [{ text: "Classify" }],
            output: {
              schema: {
                type: "object",
                additionalProperties: false,
                required: ["environment", "agent"],
                properties: {
                  environment: { enum: ["paseo", "hub"] },
                  agent: { enum: ["codex", "claude"] },
                },
              },
            },
          },
          {
            id: "worker",
            environment: "${{ values.environment }}",
            max_runtime: "10m",
            idle_timeout: "1m",
            agent: "${{ values.agent }}",
            prompt: [{ text: "Work" }],
          },
        ],
      },
    ],
  };
}

function skippedAuthorityConfiguration(): Record<string, unknown> {
  return {
    environments: [{ name: "runner", kind: "daemon", daemon: "runner", cwd: "/workspace" }],
    triggers: [
      {
        name: "skipped-authority",
        on: "manual.run",
        max_runtime: "1h",
        steps: [
          {
            id: "classifier",
            if: "${{ false }}",
            environment: "runner",
            max_runtime: "10m",
            idle_timeout: "1m",
            agent: { provider: "codex" },
            prompt: [{ text: "Classify" }],
            github: {
              connection: "getpaseo-github",
              repositories: ["getpaseo/paseo"],
              permissions: { contents: "write" },
            },
          },
          {
            id: "work",
            if: "${{ true }}",
            environment: "runner",
            max_runtime: "10m",
            idle_timeout: "1m",
            agent: { provider: "codex" },
            prompt: [{ text: "Work" }],
            env: { SOME_TOKEN: "${{ paseo.connections.some-connection.token }}" },
          },
        ],
      },
    ],
  };
}

function mcpServerConfiguration(): Record<string, unknown> {
  return {
    environments: [{ name: "runner", kind: "daemon", daemon: "runner", cwd: "/workspace" }],
    triggers: [
      {
        name: "tools",
        on: "manual.run",
        max_runtime: "1h",
        denied_tools: ["gamma"],
        steps: [
          {
            id: "secrets",
            env: { files: ["~/.tools.env"] },
          },
          {
            id: "work",
            environment: "runner",
            max_runtime: "10m",
            idle_timeout: "1m",
            agent: { provider: "codex" },
            prompt: [{ text: "Work" }],
            denied_tools: ["beta"],
            mcp_servers: {
              tools: {
                url: "https://tools.example/mcp",
                headers: { Authorization: "Bearer ${{ env.TOOL_TOKEN }}" },
                required_tools: ["alpha"],
              },
              local: {
                command: "node",
                args: ["/opt/tools/index.js"],
                env: { TOOL_TOKEN: "${{ env.TOOL_TOKEN }}" },
                cwd: "/opt/tools",
                required_tools: ["alpha"],
                elicitation: { approvers: ["U1"] },
              },
            },
          },
        ],
      },
    ],
  };
}

function finalValueConfiguration(): Record<string, unknown> {
  return {
    environments: [{ name: "runner", kind: "daemon", daemon: "runner", cwd: "/workspace" }],
    triggers: [
      {
        name: "final-value",
        on: "manual.run",
        max_runtime: "1h",
        values: {
          final_decision: "${{ steps.decide.outputs.decision }}",
        },
        steps: [
          {
            id: "decide",
            environment: "runner",
            max_runtime: "2m",
            idle_timeout: "30s",
            agent: { provider: "codex" },
            prompt: [{ text: "Decide" }],
            output: {
              schema: {
                type: "object",
                additionalProperties: false,
                required: ["decision"],
                properties: { decision: { enum: ["ship"] } },
              },
            },
          },
        ],
      },
    ],
  };
}

function providerMatch(configuration: CompiledHubConfig, revisionId: string) {
  return {
    name: "manual",
    eventNames: ["manual.run"] as const,
    async match(external): Promise<readonly AcceptedTriggerProviderMatch[]> {
      const trigger = configuration.triggers[0]!;
      const input =
        isRecord(external.payload) && typeof external.payload["input"] === "string"
          ? external.payload["input"]
          : "";
      const invocation = parseInvocation(input, trigger.inputs);
      if (invocation.status !== "accepted")
        throw new Error("test invocation unexpectedly rejected");
      return [
        {
          triggerName: trigger.name,
          triggerContext: { provider: "manual" },
          outputContext: { provider: "manual" },
          configurationRevisionId: revisionId,
          hubConfig: configuration,
          conversation: null,
          invocation,
        },
      ];
    },
  } satisfies import("../triggers/index.js").TriggerProvider;
}

function interruptConfiguration(): Record<string, unknown> {
  return {
    environments: [{ name: "runner", kind: "daemon", daemon: "runner", cwd: "/workspace" }],
    triggers: [
      {
        name: "route-request",
        on: "manual.run",
        max_runtime: "1h",
        filters: { interrupt_active_thread_execution: true },
        inputs: { repo: { type: "string", choices: ["hub"] } },
        steps: [
          {
            id: "work-hub",
            environment: "runner",
            max_runtime: "10m",
            idle_timeout: "1m",
            agent: { provider: "codex" },
            prompt: [{ text: "Work hub" }],
          },
        ],
      },
    ],
  };
}

function baseConfiguration(options: { unavailableValue?: boolean }): Record<string, unknown> {
  return {
    environments: [{ name: "runner", kind: "daemon", daemon: "runner", cwd: "/workspace" }],
    triggers: [
      {
        name: "route-request",
        on: "manual.run",
        max_runtime: "1h",
        inputs: { repo: { type: "string", choices: ["paseo", "hub"] } },
        values: {
          repo:
            options.unavailableValue === true
              ? "${{ steps.classify.outputs.repo }}"
              : "${{ paseo.inputs.repo ?? steps.classify.outputs.repo }}",
        },
        steps: [
          {
            id: "classify",
            if: "${{ paseo.inputs.repo == null }}",
            environment: "runner",
            max_runtime: "2m",
            idle_timeout: "30s",
            agent: { provider: "codex" },
            prompt: [{ text: "Classify" }],
            output: {
              schema: {
                type: "object",
                additionalProperties: false,
                required: ["repo"],
                properties: { repo: { enum: ["paseo", "hub"] } },
              },
            },
          },
          {
            id: "work-hub",
            if: "${{ values.repo == 'hub' }}",
            environment: "runner",
            max_runtime: "10m",
            idle_timeout: "1m",
            agent: { provider: "codex" },
            prompt: [{ text: "Work hub" }],
          },
          {
            id: "work-paseo",
            if: "${{ values.repo == 'paseo' }}",
            environment: "runner",
            max_runtime: "10m",
            idle_timeout: "1m",
            agent: { provider: "codex" },
            prompt: [{ text: "Work paseo" }],
          },
        ],
      },
    ],
  };
}

function terminalRecoveryConfiguration(): Record<string, unknown> {
  return {
    environments: [{ name: "runner", kind: "daemon", daemon: "runner", cwd: "/workspace" }],
    triggers: [
      {
        name: "terminal-recovery",
        on: "manual.run",
        max_runtime: "1h",
        inputs: { repo: { type: "string", choices: ["hub"] } },
        steps: [
          {
            id: "first",
            environment: "runner",
            max_runtime: "2m",
            idle_timeout: "30s",
            agent: { provider: "codex" },
            prompt: [{ text: "First" }],
          },
          {
            id: "downstream",
            if: "${{ paseo.inputs.repo == 'hub' }}",
            environment: "runner",
            max_runtime: "2m",
            idle_timeout: "30s",
            agent: { provider: "codex" },
            prompt: [{ text: "Downstream" }],
          },
        ],
      },
    ],
  };
}

function executionWorktreeConfiguration(): Record<string, unknown> {
  const step = (id: string, title?: string) => ({
    id,
    environment: "runner",
    max_runtime: "10m",
    idle_timeout: "1m",
    agent: { provider: "codex" },
    ...(title === undefined ? {} : { title, background: true }),
    prompt: [{ text: "Do the work." }],
  });
  return {
    environments: [
      {
        name: "runner",
        kind: "daemon",
        daemon: "runner",
        cwd: "/workspace",
        worktree: { mode: "branch-off", newBranch: "trigger-${{ paseo.execution.id }}" },
      },
    ],
    triggers: ["first", "second"].map((name) => ({
      name,
      on: "manual.run",
      max_runtime: "1h",
      steps: [
        step(`work-${name}`, name === "first" ? "Intake · ${{ paseo.execution.id }}" : undefined),
      ],
    })),
  };
}

function dispatchLabel(intent: {
  workflowStepRunId?: string;
  triggerName: string;
  prompt: string;
}): string {
  if (intent.workflowStepRunId === undefined) return "missing";
  if (intent.prompt === "First") return "first";
  if (intent.prompt === "Downstream") return "downstream";
  if (intent.triggerName !== "route-request") return "unknown";
  if (intent.prompt.startsWith("Classify")) return "classify";
  return intent.prompt.includes("paseo") ? "work-paseo" : "work-hub";
}

async function settlesQuickly<T>(promise: Promise<T>): Promise<boolean> {
  return Promise.race([
    promise.then(() => true),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 25)),
  ]);
}

async function waitUntil(observation: () => Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (await observation()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  throw new Error("Timed out waiting for workflow state");
}

function delayFirstEmptyTerminalClaim(
  database: Database,
  markStarted: () => void,
  release: Promise<void>,
): Database {
  let firstClaim = true;
  return new Proxy(database, {
    get(target, property) {
      if (property === "claimPendingWorkflowRunTerminalNotification") {
        return async (now: Date, leaseMs: number) => {
          if (firstClaim) {
            firstClaim = false;
            markStarted();
            await release;
            return undefined;
          }
          return target.claimPendingWorkflowRunTerminalNotification(now, leaseMs);
        };
      }
      const value: unknown = Reflect.get(target, property, target);
      return value;
    },
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readUnknownArray(value: unknown): readonly unknown[] | undefined {
  return Array.isArray(value) ? value : undefined;
}
