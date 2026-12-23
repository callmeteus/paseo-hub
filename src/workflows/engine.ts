import {
  AnyDaemonUnavailable,
  launchDaemonTarget,
  pickDispatchDaemon,
} from "../triggers/configuration/any-daemon.js";
import { outputContextForSlackAgentStep } from "../triggers/slack/agent-block.js";
import type { SlackAgentOutcome } from "../triggers/slack/agent-block.js";
import { slackNoticeOldestTs } from "../triggers/slack/notice-new-thread.js";
import { slackReactGrant } from "../triggers/slack/react.js";
import { continuationKey, type Conversation } from "../triggers/continuation.js";
import { DatabaseUnavailableError } from "../db/errors.js";
import { earlierDeadline, hardDeadlinePassed } from "../db/hard-deadline.js";
import type {
  AgentExecutionRecord,
  Database,
  DurableProviderEvent,
  MeterReservation,
  MeterReservationDenied,
  AcceptedTriggerRunRecord,
  TriggerRunRecord,
  WorkflowWakeupRecord,
  WorkflowDeadlineRecovery,
} from "../db/types.js";
import type { AgentExecutionStatus } from "../db/schema.js";
import {
  isCompiledStaticStep,
  isCompiledWaitStep,
  parseCompiledHubConfig,
  type CompiledAgentSelection,
  type CompiledStep,
  type JsonPrimitive,
  type JsonValue,
} from "../config/compiler.js";
import type { RuntimeWarning } from "../config/runtime-warning.js";
import { triggerDocumentName, type CompiledProjectConfiguration } from "../configuration/store.js";
import { logger as defaultLogger } from "../logger.js";
import { type FailureKind, reportFailure } from "../failures/index.js";
import { mcpServersForContinuation } from "../mcp/schema.js";
import { durableExecutionId } from "../daemons/lifecycle.js";
import { EntitlementDenied } from "../entitlements/catalog.js";
import { encodeEntitlementDenialFailureReason } from "../entitlements/denial.js";
import type { EntitlementsService } from "../entitlements/service.js";
import {
  buildLaunchMachineIntent,
  type LaunchMachineIntent,
} from "../dispatcher/launch-machine-intent.js";
import type {
  TriggerDispatchOutcome,
  TriggerEventName,
  TriggerHandler,
  TriggerProvider,
  TriggerProviderMatch,
  AcceptedTriggerProviderMatch,
} from "../triggers/index.js";
import type { ProviderEventDropReasonCode } from "../triggers/drop-reason.js";
import { logProviderEventRouting } from "../triggers/audit.js";
import { BurstGate, type TriggerRunBurst } from "./burst-gate.js";
import {
  asTriggerContextValue,
  continuationAgentIdentity,
  isAcceptedTriggerProviderMatch,
} from "../triggers/index.js";
import {
  ExpressionEvaluationError,
  evaluateExpression,
  expressionPathsInTemplate,
  renderExecutionTemplate,
  renderExpressionTemplate,
  type ExpressionContext,
} from "./expression.js";
import type { WorktreeTarget } from "../config/index.js";
import {
  composeLaunchPrompt,
  PromptInstructionError,
  type PromptInstructionReader,
} from "./prompt-instructions.js";
import type { Logger } from "pino";
import { callDeployHttp, interpolateEnv, loadEnvFiles } from "./static-request.js";

const DEFAULT_WAKEUP_LEASE_MS = 30_000;
const DEFAULT_WORKER_INTERVAL_MS = 250;

type AcceptedWorkflowRun = Extract<
  Awaited<ReturnType<Database["findTriggerRunById"]>>,
  { outcome: "accepted" }
>;
type WorkflowStepRun = Awaited<ReturnType<Database["listWorkflowStepRunsForTriggerRun"]>>[number];
interface PreparedWorkflowWakeup {
  run: AcceptedWorkflowRun;
  configuration: CompiledProjectConfiguration;
  /** The trigger's name as its author wrote it, which is what the user sees for this run. */
  triggerName: string;
  trigger: CompiledProjectConfiguration["triggers"][number];
  steps: WorkflowStepRun[];
  next: WorkflowStepRun;
  step: CompiledProjectConfiguration["triggers"][number]["steps"][number];
  context: ExpressionContext;
  recoverPreHandoffDispatch: boolean;
}

export interface DurableWorkflowEngineOptions {
  database: Database | null;
  /** Required end to end so the executions meter can never be silently skipped. */
  entitlements: EntitlementsService | null;
  providers?: readonly TriggerProvider[];
  dispatchLaunchMachineIntent?: (intent: LaunchMachineIntent) => Promise<unknown>;
  canDispatchToDaemon?: (daemonId: string) => boolean;
  validateLaunchMachineIntent?: (intent: LaunchMachineIntent) => void;
  configurationRevisionId?: string;
  leaseMs?: number;
  workerIntervalMs?: number;
  now?: () => Date;
  onWorkflowDeadlineExceeded?: (recovery: WorkflowDeadlineRecovery) => Promise<void>;
  onWorkflowRunAccepted?: (run: AcceptedTriggerRunRecord) => Promise<JsonValue | null | void>;
  onWorkflowRunStarted?: (run: AcceptedTriggerRunRecord) => Promise<JsonValue | null | void>;
  onWorkflowRunTerminal?: (run: TriggerRunRecord) => Promise<JsonValue | null | void>;
  /**
   * Posts a Slack reply without launching an agent.
   *
   * With `newThread: true` it posts a new top-level message in the context channel
   * and returns its timestamp, so the run can move into that thread.
   */
  postSlackMessage?: (
    outputContext: unknown,
    content: string,
    options?: {
      newThread?: boolean;
      /** Identifies a new-thread notice so a retried wakeup finds its earlier post. */
      notice?: { triggerRunId: string; stepId: string; oldest: string };
    },
  ) => Promise<string | void>;
  /**
   * Applies one outcome reaction without launching an agent.
   *
   * The engine never decides which emoji an outcome means; the trigger declares
   * the marks and this function lands them on the message that owns the run.
   */
  reactSlackMessage?: (
    outputContext: unknown,
    reaction: {
      outcome?: SlackAgentOutcome;
      clear?: true;
      marks: Readonly<Record<string, string>>;
    },
  ) => Promise<void>;
  /**
   * Stops runs still working in the conversation a matching event belongs to.
   * Returns the execution ids that were actually stopped.
   */
  interruptActiveConversationExecutions?: (input: {
    organizationId: string;
    projectId: string;
    conversationKey: string;
  }) => Promise<readonly string[]>;
  /** Reads a prompt include. The default reads a file inside the automation directory. */
  readPromptInstruction?: PromptInstructionReader;
  fetch?: typeof fetch;
  logger?: Pick<Logger, "warn" | "error">;
}

export class DurableWorkflowEngine {
  private readonly logger: Pick<Logger, "warn" | "error">;
  private readonly leaseMs: number;
  private readonly workerIntervalMs: number;
  private readonly now: () => Date;
  private readonly burstGate: BurstGate;
  private workerTimer: NodeJS.Timeout | undefined;
  private processing: Promise<void> | undefined;
  private terminalNotificationProcessing: Promise<void> | undefined;
  private terminalNotificationRecoveryRequested = false;
  private stopped = false;

  constructor(private readonly options: DurableWorkflowEngineOptions) {
    this.logger = options.logger ?? defaultLogger;
    this.leaseMs = options.leaseMs ?? DEFAULT_WAKEUP_LEASE_MS;
    this.workerIntervalMs = options.workerIntervalMs ?? DEFAULT_WORKER_INTERVAL_MS;
    this.now = options.now ?? (() => new Date());
    this.burstGate = new BurstGate(this.now);
  }

  start(): void {
    this.stopped = false;
    if (this.workerTimer !== undefined) return;
    this.workerTimer = setInterval(() => this.startProcessing(), this.workerIntervalMs);
    this.workerTimer.unref();
    this.startProcessing();
  }

  private startProcessing(): void {
    void this.processAvailable().catch((error: unknown) => {
      this.report(error, "workflow.worker.recover");
    });
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.workerTimer !== undefined) clearInterval(this.workerTimer);
    this.workerTimer = undefined;
    await this.processing;
    await this.terminalNotificationProcessing;
  }

  async enqueue(trigger: DurableProviderEvent): Promise<TriggerDispatchOutcome> {
    if (this.options.database === null) throw new DatabaseUnavailableError();
    const { matches, dropReason, providerAnswers } = await collectProviderMatches(
      this.options.providers ?? [],
      trigger,
    );
    if (matches.length === 0) {
      await this.options.database.markProviderEventDropped(
        trigger.providerEventReceiptId,
        dropReason,
      );
      logProviderEventRouting({
        source: trigger.source,
        deliveryId: trigger.deliveryId,
        receiptId: trigger.providerEventReceiptId,
        projectId: trigger.projectId,
        triggerNames: [],
        acceptedCount: 0,
        rejectedCount: 0,
        suppressedTriggerNames: [],
        suppressedCount: 0,
        dropReason,
        providerAnswers,
      });
      return { providerEventReceiptId: trigger.providerEventReceiptId };
    }
    // A signal only stops a conversation. It never starts an agent or a new case.
    const interruptMatches = matches.filter((match) => match.interruptOnly === true);
    if (interruptMatches.length > 0) {
      const keys = new Set<string>();
      for (const match of interruptMatches) {
        if (match.conversation !== null && match.conversation !== undefined)
          keys.add(match.conversation.key);
      }
      for (const conversationKey of keys) {
        await this.options.interruptActiveConversationExecutions?.({
          organizationId: trigger.organizationId,
          projectId: trigger.projectId,
          conversationKey,
        });
      }
    }
    const runnableMatches = matches.filter((match) => match.interruptOnly !== true);
    const createdAt = this.now();
    const suppressedTriggerNames: string[] = [];
    await Promise.all(
      runnableMatches.map(async (match) => {
        const configurationRevisionId =
          match.configurationRevisionId ?? this.options.configurationRevisionId;
        if (configurationRevisionId === undefined)
          throw new Error("workflow_configuration_revision_required");
        if (match.invocation.status === "rejected") {
          await this.options.database!.createRejectedTriggerRun({
            organizationId: trigger.organizationId,
            projectId: trigger.projectId,
            configurationRevisionId,
            providerEventReceiptId: trigger.providerEventReceiptId,
            configuredTriggerName: match.triggerName,
            prompt: match.invocation.prompt,
            inputs: match.invocation.inputs,
            triggerContext: match.triggerContext,
            outputContext: match.outputContext,
            rejection: match.invocation.rejection,
            createdAt,
          });
          return;
        }
        if (!isAcceptedTriggerProviderMatch(match))
          throw new Error("accepted workflow match required");
        const acceptedMatch: AcceptedTriggerProviderMatch = match;
        const configuration = asProjectConfiguration(
          parseCompiledHubConfig(acceptedMatch.hubConfig),
        );
        const compiledTrigger = configuration.triggers.find(
          (candidate) => candidate.name === acceptedMatch.triggerName,
        );
        if (compiledTrigger === undefined)
          throw new Error(`compiled trigger not found: ${acceptedMatch.triggerName}`);
        let burst: TriggerRunBurst | null = null;
        if (compiledTrigger.burst !== undefined) {
          const decision = this.burstGate.decide(
            JSON.stringify([trigger.organizationId, acceptedMatch.triggerName]),
            compiledTrigger.burst,
          );
          if (decision.kind === "suppressed") {
            suppressedTriggerNames.push(acceptedMatch.triggerName);
            return;
          }
          if (decision.kind === "start") burst = decision.burst;
        }
        if (
          compiledTrigger.filters?.interrupt_active_thread_execution === true &&
          acceptedMatch.conversation !== null &&
          acceptedMatch.conversation !== undefined &&
          this.options.interruptActiveConversationExecutions !== undefined
        ) {
          const interrupted = await this.options.interruptActiveConversationExecutions({
            organizationId: trigger.organizationId,
            projectId: trigger.projectId,
            conversationKey: acceptedMatch.conversation.key,
          });
          // A stopped conversation must not race a second agent in the same thread.
          if (interrupted.length > 0) return;
        }
        const runDeadline = new Date(createdAt.getTime() + compiledTrigger.maxRuntimeMs);
        // Accepting a trigger reserves nothing: a trigger can skip every step, and multi-step
        // workflows create several executions. Metering happens per execution, at creation time
        // (see processWakeup), so the meter is genuinely per-execution and atomic with the work.
        const created = await this.options.database!.createAcceptedTriggerRun({
          organizationId: trigger.organizationId,
          projectId: trigger.projectId,
          configurationRevisionId,
          providerEventReceiptId: trigger.providerEventReceiptId,
          configuredTriggerName: acceptedMatch.triggerName,
          prompt: acceptedMatch.invocation.prompt,
          inputs: acceptedMatch.invocation.inputs,
          triggerContext: acceptedMatch.triggerContext,
          outputContext: acceptedMatch.outputContext,
          burst,
          conversation: acceptedMatch.conversation,
          deadlineAt: runDeadline,
          stepIds: compiledTrigger.steps.map((step) => step.id),
          createdAt,
        });
        if (created.created) await this.deliverWorkflowRunAccepted(created.run);
      }),
    );
    const suppressedCount = suppressedTriggerNames.length;
    const allSuppressed = runnableMatches.length > 0 && suppressedCount === runnableMatches.length;
    if (allSuppressed) {
      await this.options.database.markProviderEventDropped(
        trigger.providerEventReceiptId,
        "burst_suppressed",
      );
    }
    logProviderEventRouting({
      source: trigger.source,
      deliveryId: trigger.deliveryId,
      receiptId: trigger.providerEventReceiptId,
      projectId: trigger.projectId,
      triggerNames: runnableMatches.map((match) => match.triggerName),
      acceptedCount: runnableMatches.filter(isAcceptedTriggerProviderMatch).length,
      rejectedCount: runnableMatches.filter((match) => match.invocation.status === "rejected")
        .length,
      suppressedTriggerNames,
      suppressedCount,
      ...(allSuppressed ? { dropReason: "burst_suppressed" } : {}),
    });
    return { providerEventReceiptId: trigger.providerEventReceiptId };
  }

  async processAvailable(): Promise<void> {
    if (this.options.database === null || this.stopped) return;
    if (this.processing !== undefined) return this.processing;
    this.processing = this.processAvailableImpl().finally(() => {
      this.processing = undefined;
    });
    return this.processing;
  }

  private async processAvailableImpl(): Promise<void> {
    const database = this.options.database;
    if (database === null) return;
    await this.recoverWorkflowDeadlines(this.now());
    this.kickTerminalNotificationRecovery();
    await database.recoverWorkflowWakeups(this.now());
    const visited: string[] = [];
    while (!this.stopped) {
      const wakeup = await database.claimWorkflowWakeup(this.now(), this.leaseMs, visited);
      if (wakeup === undefined) return;
      try {
        if ((await this.processWakeup(wakeup)) === "deferred") visited.push(wakeup.triggerRunId);
      } catch (error) {
        this.report(error, "workflow.wakeup.process", { triggerRunId: wakeup.triggerRunId });
      }
    }
  }

  private async processWakeup(wakeup: WorkflowWakeupRecord): Promise<"deferred" | void> {
    const database = this.options.database;
    if (database === null) return;
    const prepared = await this.prepareWorkflowWakeup(wakeup);
    if (prepared === undefined) return;
    const {
      run,
      configuration,
      triggerName,
      trigger,
      steps,
      next,
      step,
      context,
      recoverPreHandoffDispatch,
    } = prepared;
    let shouldRun = true;
    try {
      shouldRun =
        step.condition === undefined || truthy(evaluateExpression(step.condition, context));
    } catch (error) {
      const reason =
        error instanceof Error ? error.message : "workflow_condition_evaluation_failed";
      this.report(error, "workflow.condition.evaluate", { triggerRunId: run.id, stepId: step.id });
      const failed = await database.failWorkflowRun(run.id, "failed", reason, step.id);
      if (failed?.transitioned === true) await this.notifyWorkflowRunTerminal(failed.run);
      return;
    }
    try {
      const composedValues = composeValuesIfAvailable(trigger.values, context);
      if (composedValues !== undefined) {
        await database.updateTriggerRunValues(run.id, composedValues);
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : "workflow_value_evaluation_failed";
      this.report(error, "workflow.values.evaluate", { triggerRunId: run.id, stepId: step.id });
      const failed = await database.failWorkflowRun(run.id, "failed", reason, step.id);
      if (failed?.transitioned === true) await this.notifyWorkflowRunTerminal(failed.run);
      return;
    }
    if (
      await this.pauseOrSkipStep(
        database,
        run,
        step,
        context,
        next.startedAt,
        shouldRun,
        trigger.steps,
        steps,
      )
    ) {
      return;
    }
    return await this.dispatchPreparedWakeup(database, wakeup, {
      run,
      configuration,
      triggerName,
      trigger,
      steps,
      next,
      step,
      context,
      recoverPreHandoffDispatch,
    });
  }

  private async dispatchPreparedWakeup(
    database: Database,
    wakeup: WorkflowWakeupRecord,
    prepared: PreparedWorkflowWakeup,
  ): Promise<"deferred" | void> {
    const { run, configuration, triggerName, trigger, steps, next, step, context } = prepared;
    const startedAt = this.now();
    const { deadlineAt, idleDeadlineAt } = stepDeadlines(run.deadlineAt, step, startedAt);
    const preparedIntent = await this.buildMaterializedStepIntentOrFail(
      configuration,
      triggerName,
      trigger,
      step,
      run,
      context,
      next.id,
      deadlineAt,
      envFilesBefore(trigger.steps, steps, step.id),
    );
    if (preparedIntent === undefined) {
      // The run was failed while building the intent. Clearing the wakeup here
      // keeps the worker from claiming the same run forever when no execution
      // can be created; leaving it in place turns one failure into a hot loop.
      await database.deleteWorkflowWakeup(run.id);
      return;
    }
    if (preparedIntent === "deferred") {
      await this.releaseUnavailableWakeup(wakeup);
      return "deferred";
    }
    const { executionId, intent } = preparedIntent;
    if (await this.deferUnavailableDispatch(intent, wakeup)) return "deferred";
    if (await this.failInvalidLaunchIntent(database, run, step, intent)) {
      await database.deleteWorkflowWakeup(run.id);
      return;
    }
    const reservation = await this.reserveExecution(run.organizationId);
    const created = await database.createWorkflowStepExecution({
      triggerRunId: run.id,
      stepId: step.id,
      ordinal: next.ordinal,
      executionId,
      execution: {
        id: executionId,
        organizationId: run.organizationId,
        projectId: run.projectId,
        machineId: null,
        daemonId: null,
        triggerContext: run.triggerContext,
        // The step's own context, not the run's. A step behind a condition is absent
        // from the run, so the run cannot carry its `slack_agent` block; the launch
        // intent already has it (`outputContextForSlackAgentStep`). Storing the run
        // context here made the surface tools be offered to the session and then
        // answer "Tool slack_stage not found" on every call, because the capability
        // server materializes outputs from this record.
        outputContext: intent.outputContext,
        configurationRevisionId: run.configurationRevisionId,
        deadlineAt,
        idleDeadlineAt,
        startedAt,
        workflowStepRunId: next.id,
        launchIntent: intent,
      },
      reservation,
    });
    if (await this.failDeniedReservation(database, run, step, created.reservationDenied)) return;
    if (created.execution === undefined) {
      await database.deleteWorkflowWakeup(run.id);
      return;
    }
    await this.linkWorkflowStepAndNotifyStart(
      database,
      run.id,
      steps,
      next.id,
      created.execution.id,
      intent,
    );
    if (!created.created) {
      await this.handleExistingWorkflowExecution(
        created.execution,
        next.id,
        prepared.recoverPreHandoffDispatch,
      );
      await database.deleteWorkflowWakeup(run.id);
      return;
    }
    await this.dispatchWorkflowExecution(intent, created.execution.id, next.id);
    await database.deleteWorkflowWakeup(run.id);
  }

  /**
   * Skips a false condition, parks a wait, or runs an HTTP call or notice.
   * Either way the agent is not launched.
   *
   * @param database - Workflow store
   * @param run - Run that owns the step
   * @param step - Step being woken
   * @param context - Expression context, including earlier step outputs
   * @param startedAt - When the wait first started, if it already had
   * @param shouldRun - Whether the step condition passed
   * @param triggerSteps - Compiled steps, so an HTTP call can see earlier env files
   * @param stepRuns - Status of each step in this run
   * @returns True when the step was skipped or Hub handled it
   */
  private async pauseOrSkipStep(
    database: Database,
    run: AcceptedWorkflowRun,
    step: CompiledStep,
    context: ExpressionContext,
    startedAt: Date | null,
    shouldRun: boolean,
    triggerSteps: readonly CompiledStep[],
    stepRuns: readonly WorkflowStepRun[],
  ): Promise<boolean> {
    if (!shouldRun) {
      await database.markWorkflowStepSkipped(run.id, step.id, "condition_false");
      return true;
    }
    if (isCompiledWaitStep(step)) {
      await this.processWaitStep(run.id, step, startedAt);
      return true;
    }
    if (step.envFiles !== undefined) {
      await this.processEnvStep(database, run, step);
      return true;
    }
    if (step.http !== undefined) {
      await this.processHttpStep(database, run, step, triggerSteps, stepRuns);
      return true;
    }
    if (step.notice !== undefined) {
      await this.processNoticeStep(database, run, step, context);
      return true;
    }
    if (step.react !== undefined) {
      await this.processReactionStep(database, run, step);
      return true;
    }
    return false;
  }

  private async processEnvStep(
    database: Database,
    run: AcceptedWorkflowRun,
    step: CompiledStep,
  ): Promise<void> {
    await database.succeedWorkflowStep(run.id, step.id, { loaded: true }, this.now());
  }

  private async processHttpStep(
    database: Database,
    run: AcceptedWorkflowRun,
    step: CompiledStep,
    triggerSteps: readonly CompiledStep[],
    stepRuns: readonly WorkflowStepRun[],
  ): Promise<void> {
    const request = step.http;
    if (request === undefined) return;
    try {
      const files = envFilesBefore(triggerSteps, stepRuns, step.id);
      const env = loadEnvFiles(files, process.env["HOME"] ?? "");
      const headers: Record<string, string> = {};
      const secrets: string[] = [];
      for (const [name, template] of Object.entries(request.headers)) {
        const rendered = interpolateEnv(template, env);
        headers[name] = rendered.text;
        secrets.push(...rendered.secrets);
      }
      const result = await callDeployHttp({
        step: request,
        prompt: run.prompt,
        triggerContext: run.triggerContext,
        headers,
        secrets,
        fetch: this.options.fetch ?? globalThis.fetch,
      });
      if (!result.ok) {
        await this.failStaticStep(database, run, step.id, result.reason);
        return;
      }
      await database.succeedWorkflowStep(run.id, step.id, result.output, this.now());
    } catch (error) {
      const reason = error instanceof Error ? error.message : "deploy request failed";
      await this.failStaticStep(database, run, step.id, reason);
    }
  }

  private async processNoticeStep(
    database: Database,
    run: AcceptedWorkflowRun,
    step: CompiledStep,
    context: ExpressionContext,
  ): Promise<void> {
    const notice = step.notice;
    if (notice === undefined) return;
    const post = this.options.postSlackMessage;
    if (post === undefined) {
      await this.failStaticStep(database, run, step.id, "slack notice is unavailable");
      return;
    }
    let retryAfterPost = false;
    try {
      const content = renderExpressionTemplate(notice.text, context);
      if (notice.newThread === true) {
        const target = slackNoticeTarget(run.outputContext);
        if (target === undefined) {
          await this.failStaticStep(
            database,
            run,
            step.id,
            "notice new_thread requires a Slack run",
          );
          return;
        }
        const threadTs = await post(run.outputContext, content, {
          newThread: true,
          notice: {
            triggerRunId: run.id,
            stepId: step.id,
            oldest: slackNoticeOldestTs(run.createdAt),
          },
        });
        if (typeof threadTs !== "string" || threadTs.length === 0) {
          throw new Error("Slack did not return the new thread message ts");
        }
        const movedContext = { ...target.context, threadTs, messageTs: threadTs };
        const movedConversation = moveSlackConversation(
          run.conversation,
          target.teamId,
          target.channelId,
          threadTs,
        );
        // Persistence failures after Slack accepted the post stay retryable: the wakeup's
        // lease expires and the next attempt recovers this post by its metadata.
        retryAfterPost = true;
        await database.updateTriggerRunOutputContext(run.id, movedContext, movedConversation);
      } else {
        await post(run.outputContext, content);
      }
      await database.succeedWorkflowStep(run.id, step.id, { sent: true }, this.now());
      retryAfterPost = false;
    } catch (error) {
      if (retryAfterPost) throw error;
      const reason = error instanceof Error ? error.message : "slack notice failed";
      await this.failStaticStep(database, run, step.id, reason);
    }
  }

  /**
   * Applies the reaction this step declared, without an agent and without a message.
   *
   * @param database - Workflow store
   * @param run - Run that owns the step
   * @param step - Reaction step
   * @returns Nothing.
   */
  private async processReactionStep(
    database: Database,
    run: AcceptedWorkflowRun,
    step: CompiledStep,
  ): Promise<void> {
    const reaction = step.react;
    if (reaction === undefined) return;
    const apply = this.options.reactSlackMessage;
    if (apply === undefined) {
      await this.failStaticStep(database, run, step.id, "slack reaction is unavailable");
      return;
    }
    try {
      await apply(run.outputContext, {
        ...(reaction.outcome === undefined ? {} : { outcome: reaction.outcome }),
        ...(reaction.clear === true ? { clear: true as const } : {}),
        marks: reaction.onOutcome,
      });
      await database.succeedWorkflowStep(run.id, step.id, { reacted: true }, this.now());
    } catch (error) {
      const reason = error instanceof Error ? error.message : "slack reaction failed";
      await this.failStaticStep(database, run, step.id, reason);
    }
  }

  private async failStaticStep(
    database: Database,
    run: AcceptedWorkflowRun,
    stepId: string,
    reason: string,
  ): Promise<void> {
    this.report(new Error(reason), "workflow.static.fail", {
      triggerRunId: run.id,
      stepId,
      reason,
    });
    const failed = await database.failWorkflowRun(run.id, "failed", reason, stepId);
    if (failed?.transitioned === true) await this.notifyWorkflowRunTerminal(failed.run);
  }

  private async processWaitStep(
    triggerRunId: string,
    step: CompiledStep,
    startedAt: Date | null,
  ): Promise<void> {
    const database = this.options.database;
    if (database === null) return;
    const waitMs = step.waitMs;
    if (waitMs === undefined) return;
    const started = startedAt ?? this.now();
    const resumeAt = new Date(started.getTime() + waitMs);
    // The wakeup stays in the future until the wait elapses, then the step succeeds
    // and the next reaction is claimed on the following pass.
    if (this.now().getTime() < resumeAt.getTime()) {
      await database.beginWorkflowWait(triggerRunId, step.id, started, resumeAt);
      return;
    }
    await database.succeedWorkflowStep(triggerRunId, step.id, { waitedMs: waitMs }, this.now());
  }

  private async dispatchWorkflowExecution(
    intent: LaunchMachineIntent,
    expectedExecutionId: string,
    stepRunId: string,
  ): Promise<void> {
    const result = await this.dispatch(intent);
    const execution = await this.executionFromResult(result, intent, stepRunId);
    if (execution.id !== expectedExecutionId) {
      throw new Error(`durable dispatch returned a different execution: ${execution.id}`);
    }
    await this.finishPersistedExecution(execution);
  }

  private async deferUnavailableDispatch(
    intent: LaunchMachineIntent,
    wakeup: WorkflowWakeupRecord,
  ): Promise<boolean> {
    if (this.options.canDispatchToDaemon?.(intent.environment.daemonId) !== false) return false;
    await this.releaseUnavailableWakeup(wakeup);
    return true;
  }

  private async pickAnyDaemon(
    organizationId: string,
  ): Promise<{ id: string; slug: string } | undefined> {
    const database = this.options.database;
    if (database === null) return undefined;
    return pickDispatchDaemon(
      await database.listDaemonsForOrganization(organizationId),
      this.options.canDispatchToDaemon,
    );
  }

  private async intentOrDefer(
    configuration: CompiledProjectConfiguration,
    triggerName: string,
    trigger: CompiledProjectConfiguration["triggers"][number],
    step: CompiledProjectConfiguration["triggers"][number]["steps"][number],
    run: AcceptedWorkflowRun,
    context: ExpressionContext,
    stepRunId: string,
    deadlineAt: Date,
    executionId: string,
    priorEnvFiles: readonly string[],
  ): Promise<LaunchMachineIntent | "deferred" | undefined> {
    try {
      return await this.buildStepIntentOrFail(
        configuration,
        triggerName,
        trigger,
        step,
        run,
        context,
        stepRunId,
        deadlineAt,
        executionId,
        priorEnvFiles,
      );
    } catch (error) {
      if (error instanceof AnyDaemonUnavailable) return "deferred";
      throw error;
    }
  }

  private async releaseUnavailableWakeup(wakeup: WorkflowWakeupRecord): Promise<void> {
    await this.options.database!.releaseWorkflowWakeup(
      wakeup.triggerRunId,
      this.now(),
      wakeup.leaseExpiresAt!,
    );
  }

  private async linkWorkflowStepAndNotifyStart(
    database: Database,
    triggerRunId: string,
    steps: readonly WorkflowStepRun[],
    stepRunId: string,
    executionId: string,
    intent: LaunchMachineIntent,
  ): Promise<void> {
    await database.linkWorkflowStepRunExecution(stepRunId, executionId, intent);
    if (steps.some((candidate) => candidate.startedAt !== null)) return;
    const started = await database.findTriggerRunById(triggerRunId);
    if (started?.outcome === "accepted") await this.deliverWorkflowRunStarted(started);
  }

  /**
   * Fail the run when execution creation was denied by the meter. The denial is the same typed
   * `EntitlementDenied` every other boundary produces, so a metered failure stays distinct from
   * a crash on the run's failure reason. Returns true when it handled a denial.
   */
  private async failDeniedReservation(
    database: Database,
    run: AcceptedWorkflowRun,
    step: CompiledProjectConfiguration["triggers"][number]["steps"][number],
    denied: MeterReservationDenied | undefined,
  ): Promise<boolean> {
    if (denied === undefined) return false;
    const error = new EntitlementDenied(
      "executions.monthly",
      "meter",
      denied.limit,
      denied.current,
    );
    // Store the machine-parseable denial, not the human message: the run UI decodes this back
    // into a typed payload rather than pattern-matching a sentence. See src/entitlements/denial.ts.
    const failureReason = encodeEntitlementDenialFailureReason(error.payload());
    const failed = await database.failWorkflowRun(run.id, "failed", failureReason, step.id);
    if (failed?.transitioned === true) await this.notifyWorkflowRunTerminal(failed.run);
    await database.deleteWorkflowWakeup(run.id);
    return true;
  }

  /**
   * The meter reservation to attach to the next execution creation. Entitlements is required
   * whenever a database is wired, so a null here is a composition bug, not a skipped meter.
   */
  private async reserveExecution(organizationId: string): Promise<MeterReservation> {
    const entitlements = this.options.entitlements;
    if (entitlements === null) {
      throw new Error("durable workflow engine requires entitlements when a database is wired");
    }
    return entitlements.meterReservation(organizationId, "executions.monthly");
  }

  private async handleExistingWorkflowExecution(
    execution: AgentExecutionRecord,
    stepRunId: string,
    recoverPreHandoffDispatch: boolean,
  ): Promise<void> {
    if (!recoverPreHandoffDispatch || !isRecoverablePreHandoffExecution(execution)) {
      await this.finishPersistedExecution(execution);
      return;
    }
    const persistedIntent = execution.launchIntent;
    if (persistedIntent === null) {
      throw new Error(`workflow execution missing persisted launch intent: ${execution.id}`);
    }
    await this.dispatchWorkflowExecution(persistedIntent, execution.id, stepRunId);
  }

  private async prepareWorkflowWakeup(
    wakeup: WorkflowWakeupRecord,
  ): Promise<PreparedWorkflowWakeup | undefined> {
    const database = this.options.database;
    if (database === null) return undefined;
    const triggerRunId = wakeup.triggerRunId;
    const run = await database.findTriggerRunById(triggerRunId);
    if (run === undefined || run.status !== "running" || run.outcome !== "accepted") {
      await database.deleteWorkflowWakeup(triggerRunId);
      return undefined;
    }
    if (hardDeadlinePassed(run.deadlineAt, this.now())) {
      await this.recoverWorkflowDeadlines(this.now());
      await database.deleteWorkflowWakeup(triggerRunId);
      return undefined;
    }
    const { configuration, triggerName } = await this.configurationForRun(run);
    const trigger = configuration.triggers.find(
      (candidate) => candidate.name === run.configuredTriggerName,
    );
    if (trigger === undefined)
      throw new Error(`workflow trigger not found: ${run.configuredTriggerName}`);
    let steps = await database.listWorkflowStepRunsForTriggerRun(run.id);
    if (steps.length !== trigger.steps.length)
      throw new Error(`workflow steps missing for ${run.id}`);

    const recoveredTerminalRun = await this.reconcileTerminalStepExecutions(steps);
    if (recoveredTerminalRun !== undefined) {
      await this.notifyWorkflowRunTerminal(recoveredTerminalRun);
    }
    const reconciledRun = await database.findTriggerRunById(run.id);
    if (reconciledRun === undefined || reconciledRun.status !== "running") {
      await database.deleteWorkflowWakeup(run.id);
      return undefined;
    }
    steps = await database.listWorkflowStepRunsForTriggerRun(run.id);
    if (await this.failTerminalWorkflowStep(run.id, steps)) return undefined;
    const liveExecution = await this.findLiveExecution(steps);
    if (liveExecution !== undefined) {
      await database.deleteWorkflowWakeup(run.id);
      return undefined;
    }
    const recoverPreHandoffDispatch = wakeup.leasedBeforeClaim;
    const next =
      (recoverPreHandoffDispatch ? await this.findRecoverablePreHandoffStep(steps) : undefined) ??
      steps.find((candidate) => candidate.status === "pending");
    if (next === undefined) {
      await this.finishWorkflowRunIfComplete(reconciledRun, steps, trigger);
      return undefined;
    }
    const step = trigger.steps[next.ordinal];
    if (step === undefined) throw new Error(`compiled step missing for ${next.stepId}`);
    return {
      run: reconciledRun,
      configuration,
      triggerName,
      trigger,
      steps,
      next,
      step,
      context: workflowContext(reconciledRun, steps, trigger.values),
      recoverPreHandoffDispatch,
    };
  }

  private async buildStepIntentOrFail(
    configuration: CompiledProjectConfiguration,
    triggerName: string,
    trigger: CompiledProjectConfiguration["triggers"][number],
    step: CompiledProjectConfiguration["triggers"][number]["steps"][number],
    run: AcceptedWorkflowRun,
    context: ExpressionContext,
    stepRunId: string,
    deadlineAt: Date,
    executionId: string,
    priorEnvFiles: readonly string[],
  ): Promise<LaunchMachineIntent | undefined> {
    const database = this.options.database;
    if (database === null) return undefined;
    try {
      return await buildStepIntent(
        configuration,
        triggerName,
        trigger,
        step,
        run,
        context,
        stepRunId,
        deadlineAt,
        executionId,
        this.options.readPromptInstruction,
        () => this.pickAnyDaemon(run.organizationId),
        priorEnvFiles,
      );
    } catch (error) {
      if (
        !(error instanceof ExpressionEvaluationError) &&
        !(error instanceof PromptInstructionError)
      ) {
        throw error;
      }
      this.report(error, "workflow.launch-expression.evaluate", {
        triggerRunId: run.id,
        stepId: step.id,
      });
      const failed = await database.failWorkflowRun(run.id, "failed", error.message, step.id);
      if (failed?.transitioned === true) await this.notifyWorkflowRunTerminal(failed.run);
      return undefined;
    }
  }

  private async materializeStepContextOrFail(
    run: AcceptedWorkflowRun,
    step: CompiledProjectConfiguration["triggers"][number]["steps"][number],
    executionId: string,
  ): Promise<JsonValue | undefined> {
    if (!stepUsesTriggerContext(step)) return null;
    const provider = providerForTriggerContext(this.options.providers ?? [], run.triggerContext);
    if (provider?.materializeContext === undefined) {
      // The trigger asked for paseo.context from a source that cannot supply it. Say so in the
      // log: the run fails before any execution exists, so nothing else records why.
      this.report(
        new Error("the trigger source cannot materialize paseo.context"),
        "workflow.context.materialize",
        {
          triggerRunId: run.id,
          stepId: step.id,
          provider: triggerContextProviderName(run.triggerContext),
        },
        "validation",
      );
      const failed = await this.options.database!.failWorkflowRun(
        run.id,
        "failed",
        "trigger_context_materializer_unavailable",
        step.id,
      );
      if (failed?.transitioned === true) await this.notifyWorkflowRunTerminal(failed.run);
      return undefined;
    }
    try {
      return asTriggerContextValue(
        await provider.materializeContext({
          executionId,
          organizationId: run.organizationId,
          projectId: run.projectId,
          providerEventReceiptId: run.providerEventReceiptId,
          triggerContext: run.triggerContext,
        }),
      );
    } catch (error) {
      const reason = error instanceof Error ? error.message : "trigger_context_unavailable";
      this.report(error, "workflow.context.materialize", {
        triggerRunId: run.id,
        stepId: step.id,
        executionId,
      });
      const failed = await this.options.database!.failWorkflowRun(
        run.id,
        "failed",
        reason,
        step.id,
      );
      if (failed?.transitioned === true) await this.notifyWorkflowRunTerminal(failed.run);
      return undefined;
    }
  }

  private async buildMaterializedStepIntentOrFail(
    configuration: CompiledProjectConfiguration,
    triggerName: string,
    trigger: CompiledProjectConfiguration["triggers"][number],
    step: CompiledProjectConfiguration["triggers"][number]["steps"][number],
    run: AcceptedWorkflowRun,
    context: ExpressionContext,
    stepRunId: string,
    deadlineAt: Date,
    priorEnvFiles: readonly string[],
  ): Promise<{ executionId: string; intent: LaunchMachineIntent } | "deferred" | undefined> {
    const existing = await this.options.database?.findAgentExecutionByWorkflowStepRunId(stepRunId);
    if (existing?.launchIntent !== null && existing?.launchIntent !== undefined) {
      return { executionId: existing.id, intent: existing.launchIntent };
    }
    const executionId = durableExecutionId({
      triggerRunId: run.id,
      configurationRevisionId: run.configurationRevisionId,
      triggerName,
      workflowStepRunId: stepRunId,
    });
    const materializedContext = await this.materializeStepContextOrFail(run, step, executionId);
    if (materializedContext === undefined) return undefined;
    const intent = await this.intentOrDefer(
      configuration,
      triggerName,
      trigger,
      step,
      run,
      { ...context, context: materializedContext },
      stepRunId,
      deadlineAt,
      executionId,
      priorEnvFiles,
    );
    if (intent === undefined) return undefined;
    if (intent === "deferred") return "deferred";
    if (durableExecutionId(intent) !== executionId) {
      throw new Error("workflow execution identity changed during context materialization");
    }
    return { executionId, intent };
  }

  private async failInvalidLaunchIntent(
    database: Database,
    run: AcceptedWorkflowRun,
    step: CompiledProjectConfiguration["triggers"][number]["steps"][number],
    intent: LaunchMachineIntent,
  ): Promise<boolean> {
    try {
      this.options.validateLaunchMachineIntent?.(intent);
      return false;
    } catch (error) {
      const reason =
        error instanceof Error ? error.message : "required output capability unavailable";
      this.report(error, "workflow.launch-intent.validate", {
        triggerRunId: run.id,
        stepId: step.id,
      });
      const failed = await database.failWorkflowRun(run.id, "failed", reason, step.id);
      if (failed?.transitioned === true) await this.notifyWorkflowRunTerminal(failed.run);
      return true;
    }
  }

  private async finishWorkflowRunIfComplete(
    run: AcceptedWorkflowRun,
    steps: readonly WorkflowStepRun[],
    trigger: CompiledProjectConfiguration["triggers"][number],
  ): Promise<void> {
    const database = this.options.database;
    if (database === null) return;
    try {
      await database.updateTriggerRunValues(
        run.id,
        composeValues(trigger.values, workflowContext(run, steps, trigger.values)),
      );
    } catch (error) {
      const reason = error instanceof Error ? error.message : "workflow_value_evaluation_failed";
      this.report(error, "workflow.final-values.evaluate", { triggerRunId: run.id });
      const failed = await database.failWorkflowRun(run.id, "failed", reason);
      if (failed?.transitioned === true) await this.notifyWorkflowRunTerminal(failed.run);
      return;
    }
    const succeeded = await database.succeedTriggerRun(run.id);
    if (succeeded?.transitioned === true) await this.notifyWorkflowRunTerminal(succeeded.run);
  }

  private async recoverWorkflowDeadlines(now: Date): Promise<void> {
    const database = this.options.database;
    if (database === null) return;
    for (const recovery of await database.recoverWorkflowDeadlines(now)) {
      if (this.options.onWorkflowDeadlineExceeded !== undefined) {
        await this.options.onWorkflowDeadlineExceeded(recovery);
      }
      const run = await database.findTriggerRunById(recovery.triggerRunId);
      if (run?.outcome === "accepted" && run.status !== "running") {
        await this.notifyWorkflowRunTerminal(run);
      }
    }
  }

  private notifyWorkflowRunTerminal(run: TriggerRunRecord): Promise<void> {
    if (run.outcome !== "accepted" || run.status === "running") return Promise.resolve();
    this.kickTerminalNotificationRecovery();
    return Promise.resolve();
  }

  private async deliverWorkflowRunAccepted(run: AcceptedTriggerRunRecord): Promise<void> {
    const callback = this.options.onWorkflowRunAccepted;
    if (callback === undefined || this.options.database === null) return;
    try {
      const result = await callback(run);
      await this.options.database.setWorkflowRunReactionState(
        run.id,
        result === undefined ? run.reactionState : result,
      );
    } catch (error: unknown) {
      this.report(error, "workflow.reaction.accepted", { triggerRunId: run.id });
    }
  }

  private async deliverWorkflowRunStarted(run: AcceptedTriggerRunRecord): Promise<void> {
    const callback = this.options.onWorkflowRunStarted;
    if (callback === undefined || this.options.database === null) return;
    try {
      const result = await callback(run);
      await this.options.database.setWorkflowRunReactionState(
        run.id,
        result === undefined ? run.reactionState : result,
      );
    } catch (error: unknown) {
      this.report(error, "workflow.reaction.started", { triggerRunId: run.id });
    }
  }

  private kickTerminalNotificationRecovery(): void {
    if (this.options.database === null || this.stopped) return;
    this.terminalNotificationRecoveryRequested = true;
    if (this.terminalNotificationProcessing !== undefined) return;
    this.terminalNotificationProcessing = this.recoverRequestedWorkflowRunTerminalNotifications()
      .catch((error: unknown) => {
        this.report(error, "workflow.notification.terminal.recover");
      })
      .finally(() => {
        this.terminalNotificationProcessing = undefined;
        if (this.terminalNotificationRecoveryRequested) {
          this.kickTerminalNotificationRecovery();
        }
      });
  }

  private async recoverRequestedWorkflowRunTerminalNotifications(): Promise<void> {
    do {
      this.terminalNotificationRecoveryRequested = false;
      await this.recoverPendingWorkflowRunTerminalNotifications();
    } while (this.terminalNotificationRecoveryRequested && !this.stopped);
  }

  private async recoverPendingWorkflowRunTerminalNotifications(): Promise<void> {
    const database = this.options.database;
    if (database === null) return;
    while (!this.stopped) {
      const run = await database.claimPendingWorkflowRunTerminalNotification(
        this.now(),
        this.leaseMs,
      );
      if (run === undefined) return;
      try {
        const reactionState = await this.options.onWorkflowRunTerminal?.(run);
        const deliveredReactionState =
          reactionState === undefined ? terminalReactionState(run) : reactionState;
        await database.markWorkflowRunTerminalNotificationDelivered(
          run.id,
          this.now(),
          deliveredReactionState,
        );
      } catch (error) {
        this.report(error, "workflow.notification.terminal.deliver", { triggerRunId: run.id });
      }
    }
  }

  private async finishPersistedExecution(
    execution: Pick<AgentExecutionRecord, "id" | "status" | "result">,
  ): Promise<void> {
    if (execution.status !== "succeeded" && execution.status !== "failed") return;
    const database = this.options.database;
    if (database === null) return;
    await database.completeWorkflowStep(
      execution.id,
      execution.status,
      execution.result,
      execution.status === "failed" ? readFailureReason(execution.result) : undefined,
    );
  }

  private report(
    error: unknown,
    operation: string,
    diagnostic?: Record<string, unknown>,
    kind?: FailureKind,
  ): void {
    reportFailure(
      error,
      { operation, component: "workflows" },
      {
        logger: this.logger,
        ...(diagnostic === undefined ? {} : { diagnostic }),
        ...(kind === undefined ? {} : { kind }),
      },
    );
  }

  private async findLiveExecution(
    steps: readonly { status: string; agentExecutionId: string | null }[],
  ): Promise<AgentExecutionRecord | undefined> {
    const database = this.options.database;
    if (database === null) return undefined;
    for (const step of steps) {
      if (step.status !== "running" || step.agentExecutionId === null) continue;
      const execution = await database.findAgentExecutionById(step.agentExecutionId);
      if (
        execution !== undefined &&
        (execution.status === "spawning" || execution.status === "running")
      ) {
        if (isRecoverablePreHandoffExecution(execution)) continue;
        return execution;
      }
    }
    return undefined;
  }

  private async findRecoverablePreHandoffStep(
    steps: readonly WorkflowStepRun[],
  ): Promise<WorkflowStepRun | undefined> {
    const database = this.options.database;
    if (database === null) return undefined;
    for (const step of steps) {
      if (step.status !== "running" || step.agentExecutionId === null) continue;
      const execution = await database.findAgentExecutionById(step.agentExecutionId);
      if (execution !== undefined && isRecoverablePreHandoffExecution(execution)) return step;
    }
    return undefined;
  }

  private async reconcileTerminalStepExecutions(
    steps: readonly { status: string; agentExecutionId: string | null }[],
  ): Promise<TriggerRunRecord | undefined> {
    const database = this.options.database;
    if (database === null) return undefined;
    for (const step of steps) {
      if (step.status !== "running" || step.agentExecutionId === null) continue;
      const execution = await database.findAgentExecutionById(step.agentExecutionId);
      if (
        execution === undefined ||
        (execution.status !== "succeeded" && execution.status !== "failed")
      ) {
        continue;
      }
      const completed = await database.completeWorkflowStep(
        execution.id,
        execution.status === "succeeded" ? "succeeded" : "failed",
        execution.result,
        readFailureReason(execution.result),
      );
      if (completed !== undefined && completed.run.status !== "running") return completed.run;
    }
    return undefined;
  }

  private async failTerminalWorkflowStep(
    triggerRunId: string,
    steps: readonly WorkflowStepRun[],
  ): Promise<boolean> {
    const database = this.options.database;
    if (database === null) return false;
    const terminalFailure = steps.find(
      (candidate) => candidate.status === "failed" || candidate.status === "timed_out",
    );
    if (terminalFailure === undefined) return false;
    const status = terminalFailure.status === "timed_out" ? "timed_out" : "failed";
    this.report(new Error("workflow_terminal_failure"), "workflow.terminal_failure", {
      triggerRunId,
      stepId: terminalFailure.stepId,
      failureReason: terminalFailure.failureReason,
    });
    const failed = await database.failWorkflowRun(
      triggerRunId,
      status,
      terminalFailure.failureReason ?? `workflow_step_${status}`,
      terminalFailure.stepId,
    );
    if (failed?.transitioned === true) await this.notifyWorkflowRunTerminal(failed.run);
    return true;
  }

  private async configurationForRun(
    run: AcceptedWorkflowRun,
  ): Promise<{ configuration: CompiledProjectConfiguration; triggerName: string }> {
    const database = this.options.database;
    if (database === null) throw new DatabaseUnavailableError();
    const revision = await database.findProjectConfigurationRevision(
      run.projectId,
      run.configurationRevisionId,
    );
    if (revision === undefined)
      throw new Error(`workflow configuration revision not found: ${run.configurationRevisionId}`);
    return {
      configuration: asProjectConfiguration(
        parseCompiledHubConfig(revision.normalizedConfiguration),
      ),
      triggerName: triggerDocumentName(revision) ?? run.configuredTriggerName,
    };
  }

  private async dispatch(intent: LaunchMachineIntent): Promise<unknown> {
    if (this.options.dispatchLaunchMachineIntent !== undefined)
      return this.options.dispatchLaunchMachineIntent(intent);
    throw new Error("no durable workflow dispatch handler registered");
  }

  private async executionFromResult(
    result: unknown,
    intent: LaunchMachineIntent,
    stepRunId: string,
  ): Promise<Pick<AgentExecutionRecord, "id" | "status" | "result">> {
    const candidate = readDispatchExecution(result);
    if (candidate !== undefined) return candidate;
    const database = this.options.database;
    const existing =
      database === null
        ? undefined
        : await database.findAgentExecutionByWorkflowStepRunId(stepRunId);
    if (existing !== undefined) return existing;
    throw new Error(`durable dispatch returned no execution: ${durableExecutionId(intent)}`);
  }
}

function deniedToolsInput(
  trigger: { deniedTools?: readonly string[] | undefined },
  step: { deniedTools?: readonly string[] | undefined },
): {
  deniedTools?: readonly string[];
} {
  const names = [...new Set([...(trigger.deniedTools ?? []), ...(step.deniedTools ?? [])])];
  return names.length === 0 ? {} : { deniedTools: names };
}

function unattendedLaunchInput(
  step: Pick<CompiledStep, "allowQuestions" | "runtimeWarning">,
  locale: string | undefined,
): { allowQuestions?: true; runtimeWarning?: RuntimeWarning; locale?: string } {
  return {
    ...(step.allowQuestions === true ? { allowQuestions: true } : {}),
    ...(step.runtimeWarning === undefined ? {} : { runtimeWarning: step.runtimeWarning }),
    ...(locale === undefined ? {} : { locale }),
  };
}

function interactiveQuestionPolicy(
  step: Pick<CompiledStep, "allowQuestions">,
): "allowed" | "denied" {
  return step.allowQuestions === true ? "allowed" : "denied";
}

function replyGuardInput(trigger: { replyGuard?: { matchesRegex: string } | undefined }): {
  replyGuard?: { matchesRegex: string };
} {
  return trigger.replyGuard === undefined ? {} : { replyGuard: trigger.replyGuard };
}

async function buildStepIntent(
  configuration: CompiledProjectConfiguration,
  triggerName: string,
  trigger: CompiledProjectConfiguration["triggers"][number],
  step: CompiledProjectConfiguration["triggers"][number]["steps"][number],
  run: Extract<Awaited<ReturnType<Database["findTriggerRunById"]>>, { outcome: "accepted" }>,
  context: ExpressionContext,
  stepRunId: string,
  deadlineAt: Date,
  executionId: string,
  readPromptInstruction: PromptInstructionReader | undefined,
  pickAnyDaemon: (() => Promise<{ id: string; slug: string } | undefined>) | undefined,
  priorEnvFiles: readonly string[] = [],
): Promise<LaunchMachineIntent> {
  if (isCompiledStaticStep(step)) {
    throw new Error(`step ${step.id} does not launch an agent`);
  }
  const environmentName = authorityString(
    renderExpressionTemplate(step.environment, context),
    "environment",
  );
  const environment = configuration.environments.find(
    (candidate) => candidate.name === environmentName,
  );
  if (
    environment === undefined ||
    environment.kind !== "daemon" ||
    environment.daemonId === undefined
  ) {
    throw new Error(`workflow environment ${environmentName} is unavailable`);
  }
  const target = await launchDaemonTarget(environment, pickAnyDaemon);
  const agent = materializeAgent(step.agent, context);
  const composed = await composeLaunchPrompt({
    blocks: step.prompt,
    cwd: environment.cwd,
    context,
    ...(readPromptInstruction === undefined ? {} : { read: readPromptInstruction }),
  });
  return {
    ...buildLaunchMachineIntent({
      organizationId: run.organizationId,
      projectId: run.projectId,
      triggerRunId: run.id,
      triggerName,
      environmentName,
      environment: {
        kind: "daemon",
        daemonId: target.daemonId,
        authoredSlug: target.authoredSlug,
        cwd: environment.cwd,
        ...(environment.worktree === undefined
          ? {}
          : { worktree: materializeExecutionWorktree(environment.worktree, executionId) }),
      },
      ...(step.env === undefined ? {} : { env: step.env }),
      ...(step.github === undefined ? {} : { github: step.github }),
      ...(step.title === undefined
        ? {}
        : { title: renderExecutionTemplate(step.title, executionId) }),
      prompt: composed.prompt,
      ...(composed.instructions.length === 0 ? {} : { instructions: composed.instructions }),
      agent,
      allowOutputs: slackReactGrant(step.allowOutputs, run.outputContext),
      ...deniedToolsInput(trigger, step),
      ...replyGuardInput(trigger),
      ...unattendedLaunchInput(step, trigger.locale),
      timeoutMs: step.maxRuntimeMs,
      idleTimeoutMs: step.idleTimeoutMs,
      ...(step.startupTimeoutMs === undefined ? {} : { startupTimeoutMs: step.startupTimeoutMs }),
      autoArchive: step.autoArchive,
      background: step.background,
      triggerContext: run.triggerContext,
      outputContext: outputContextForSlackAgentStep(run.outputContext, step.slackAgent),
      ...(trigger.guardrails === undefined ? {} : { guardrails: trigger.guardrails }),
      configurationRevisionId: run.configurationRevisionId,
      hubConfig: configuration,
    }),
    ...launchValueField(context),
    ...continuationLaunch(step, agent, environment, run, context),
    ...declaredServerLaunch(step, priorEnvFiles),
    workflowStepRunId: stepRunId,
    ...(step.output === undefined ? {} : { outputSchema: step.output.schema }),
    deadlineAt,
  };
}

function continuationLaunch(
  step: CompiledStep,
  agent: ReturnType<typeof materializeAgent>,
  environment: CompiledProjectConfiguration["environments"][number],
  run: Extract<Awaited<ReturnType<Database["findTriggerRunById"]>>, { outcome: "accepted" }>,
  context: ExpressionContext,
): { continuation: NonNullable<LaunchMachineIntent["continuation"]> } | Record<string, never> {
  if (step.continuation === undefined) return {};
  const policy = step.continuation;
  return {
    continuation: {
      key: continuationKey(policy, run.conversation, (value) =>
        renderExpressionTemplate(value, context),
      ),
      ...(!("restoreArchived" in policy) || policy.restoreArchived === undefined
        ? {}
        : { restoreArchived: policy.restoreArchived }),
      compatibility: {
        // Model, thinking, and Fast are chosen per run. They stay off the
        // fingerprint so an existing thread is not abandoned when they change.
        agent: continuationAgentIdentity(agent),
        target: environment,
        // Preserve existing visible-session fingerprints when using the default.
        ...(step.background ? { background: true } : {}),
        env: step.env ?? {},
        github: step.github ?? null,
        interactiveQuestions: interactiveQuestionPolicy(step),
        ...(step.mcpServers === undefined
          ? {}
          : { mcpServers: mcpServersForContinuation(step.mcpServers) }),
      },
    },
  };
}

function declaredServerLaunch(
  step: CompiledStep,
  priorEnvFiles: readonly string[],
):
  | { mcpServers: NonNullable<CompiledStep["mcpServers"]>; mcpEnvFiles?: string[] }
  | Record<string, never> {
  if (step.mcpServers === undefined) return {};
  return {
    mcpServers: step.mcpServers,
    ...(priorEnvFiles.length === 0 ? {} : { mcpEnvFiles: [...priorEnvFiles] }),
  };
}

/**
 * Dotenv files from env steps that already succeeded before this step.
 *
 * The file list lives on the compiled step. The secret values are read again
 * when the request or the MCP session is created, so they are not stored on the run.
 *
 * @param triggerSteps - Compiled steps in order
 * @param stepRuns - Status of each step in this run
 * @param stepId - Step that needs the files
 * @returns Paths, in the order the workflow named them
 */
function envFilesBefore(
  triggerSteps: readonly CompiledStep[],
  stepRuns: readonly { stepId: string; status: string }[],
  stepId: string,
): string[] {
  const succeeded = new Set(
    stepRuns.filter((step) => step.status === "succeeded").map((step) => step.stepId),
  );
  const files: string[] = [];
  for (const step of triggerSteps) {
    if (step.id === stepId) break;
    if (step.envFiles === undefined || !succeeded.has(step.id)) continue;
    files.push(...step.envFiles);
  }
  return files;
}

function materializeAgent(selection: CompiledAgentSelection, context: ExpressionContext) {
  const agent =
    "selector" in selection
      ? selection.choices[
          authorityString(renderExpressionTemplate(selection.selector, context), "agent")
        ]
      : selection;
  if (agent === undefined) throw new Error("workflow named agent is unavailable");
  return {
    ...agent,
    ...(agent.options === undefined ? {} : { options: structuredClone(agent.options) }),
  };
}

function workflowContext(
  run: Extract<Awaited<ReturnType<Database["findTriggerRunById"]>>, { outcome: "accepted" }>,
  steps: readonly { stepId: string; status: string; output: unknown }[],
  values: Readonly<Record<string, import("./expression.js").Expression>>,
): ExpressionContext {
  return {
    prompt: run.prompt,
    context: null,
    inputs: inputContext(run.inputs),
    steps: Object.fromEntries(
      steps.map((step) => [step.stepId, { status: step.status, output: step.output }]),
    ),
    values,
    burst: run.burst,
  };
}

/**
 * Slack context a new-thread notice can post in and move the run to.
 *
 * @param outputContext - Output context stored on the run
 * @returns The context record plus its team and channel, or undefined for a non-Slack run
 */
function slackNoticeTarget(outputContext: unknown):
  | {
      context: Record<string, unknown>;
      teamId: string;
      channelId: string;
    }
  | undefined {
  if (!isRecord(outputContext)) return undefined;
  if (outputContext["provider"] !== "slack") return undefined;
  const organizationId = outputContext["organizationId"];
  const teamId = outputContext["teamId"];
  const channelId = outputContext["channelId"];
  if (
    typeof organizationId !== "string" ||
    organizationId.length === 0 ||
    typeof teamId !== "string" ||
    teamId.length === 0 ||
    typeof channelId !== "string" ||
    channelId.length === 0
  ) {
    return undefined;
  }
  return { context: outputContext, teamId, channelId };
}

/**
 * Moves a Slack thread conversation to the new thread root.
 *
 * Reaction conversations and direct messages keep theirs. Any other conversation
 * shape is left alone.
 *
 * @param conversation - Conversation stored on the run
 * @param teamId - Slack team of the run
 * @param channelId - Slack channel of the run
 * @param threadTs - Root timestamp of the new thread
 * @returns The moved conversation, or the original when it does not move
 */
function moveSlackConversation(
  conversation: Conversation | null,
  teamId: string,
  channelId: string,
  threadTs: string,
): Conversation | null {
  if (conversation === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(conversation.key);
  } catch {
    return conversation;
  }
  if (!Array.isArray(parsed) || parsed.length !== 4) return conversation;
  const provider: unknown = parsed[0];
  const team: unknown = parsed[1];
  const channel: unknown = parsed[2];
  const scope: unknown = parsed[3];
  if (provider !== "slack" || team !== teamId || channel !== channelId) return conversation;
  // A direct message keys by channel, so every message stays in the same conversation.
  if (scope === channelId) return conversation;
  return { ...conversation, key: JSON.stringify(["slack", teamId, channelId, threadTs]) };
}

function stepUsesTriggerContext(
  step: CompiledProjectConfiguration["triggers"][number]["steps"][number],
): boolean {
  if (isCompiledStaticStep(step)) return false;
  return step.prompt.some((block) => {
    if (block.kind === "include" || block.kind === "load") return false;
    const source = block.kind === "text" ? block.value : block.content;
    return expressionPathsInTemplate(source).some(
      (path) => path.namespace === "paseo" && path.path === "context",
    );
  });
}

function triggerContextProviderName(triggerContext: unknown): string | null {
  if (typeof triggerContext !== "object" || triggerContext === null) return null;
  if (!("provider" in triggerContext) || typeof triggerContext.provider !== "string") return null;
  return triggerContext.provider;
}

function providerForTriggerContext(
  providers: readonly TriggerProvider[],
  triggerContext: unknown,
): TriggerProvider | undefined {
  if (typeof triggerContext !== "object" || triggerContext === null) return undefined;
  if (!("provider" in triggerContext) || typeof triggerContext.provider !== "string") {
    return undefined;
  }
  return providers.find((provider) => provider.name === triggerContext.provider);
}

function launchValueField(
  context: ExpressionContext,
): { values: Readonly<Record<string, JsonValue>> } | Record<string, never> {
  const values: Record<string, JsonValue> = {};
  for (const [name, expression] of Object.entries(context.values)) {
    try {
      values[name] = evaluateExpression(expression, context);
    } catch (error) {
      if (error instanceof ExpressionEvaluationError) continue;
      throw error;
    }
  }
  return Object.keys(values).length === 0 ? {} : { values };
}

function composeValues(
  values: Readonly<Record<string, import("./expression.js").Expression>>,
  context: ExpressionContext,
): Readonly<Record<string, JsonValue>> {
  return Object.fromEntries(
    Object.entries(values).map(([name, expression]) => [
      name,
      evaluateExpression(expression, context),
    ]),
  );
}

function composeValuesIfAvailable(
  values: Readonly<Record<string, import("./expression.js").Expression>>,
  context: ExpressionContext,
): Readonly<Record<string, JsonValue>> | undefined {
  try {
    return composeValues(values, context);
  } catch (error) {
    if (error instanceof ExpressionEvaluationError) return undefined;
    throw error;
  }
}

function isRecoverablePreHandoffExecution(execution: AgentExecutionRecord): boolean {
  return (
    execution.status === "spawning" &&
    execution.launchIntent !== null &&
    execution.machineId === null &&
    execution.daemonId === null &&
    execution.daemonAgentId === null
  );
}

function authorityString(value: string, field: string): string {
  if (value.length === 0) throw new Error(`${field} resolved to an empty authority`);
  return value;
}

function materializeExecutionWorktree(worktree: WorktreeTarget, executionId: string) {
  if (worktree.mode !== "branch-off") return worktree;
  return { ...worktree, newBranch: renderExecutionTemplate(worktree.newBranch, executionId) };
}

function inputContext(value: unknown): Readonly<Record<string, JsonPrimitive>> {
  if (!isRecord(value)) return {};
  const inputs: Record<string, JsonPrimitive> = {};
  for (const [name, input] of Object.entries(value)) {
    if (
      input === null ||
      typeof input === "string" ||
      typeof input === "boolean" ||
      (typeof input === "number" && Number.isFinite(input))
    ) {
      inputs[name] = input;
    }
  }
  return inputs;
}

function asProjectConfiguration(
  configuration: Awaited<ReturnType<typeof parseCompiledHubConfig>>,
): CompiledProjectConfiguration {
  const environments: CompiledProjectConfiguration["environments"] = configuration.environments.map(
    (environment) => {
      if (environment.kind !== "daemon") return environment;
      if (environment.daemonId === undefined)
        throw new Error(`daemon environment ${environment.name} is not activated`);
      return {
        name: environment.name,
        kind: "daemon",
        daemon: environment.daemon,
        daemonId: environment.daemonId,
        cwd: environment.cwd,
        ...(environment.worktree === undefined ? {} : { worktree: environment.worktree }),
      };
    },
  );
  return { environments, triggers: configuration.triggers };
}

function truthy(value: unknown): boolean {
  return value !== false && value !== null && value !== undefined && value !== 0 && value !== "";
}

function terminalReactionState(run: TriggerRunRecord): JsonValue | null {
  if (run.outcome === "accepted") return run.reactionState;
  return null;
}

async function collectProviderMatches(
  providers: readonly TriggerProvider[],
  trigger: DurableProviderEvent,
): Promise<{
  matches: readonly TriggerProviderMatch[];
  dropReason: ProviderEventDropReasonCode;
  /** What each provider that names this source answered, for the drop log. */
  providerAnswers: readonly string[];
}> {
  if (!isTriggerEventName(trigger.source))
    return { matches: [], dropReason: "no_trigger_for_source", providerAnswers: [] };
  const matchingProviders = providers.filter((provider) =>
    provider.eventNames.some((name) => name === trigger.source),
  );
  const results = await Promise.all(matchingProviders.map((provider) => provider.match(trigger)));
  const matches = results.flatMap((result) => (typeof result === "string" ? [] : result));
  const reasons = results.filter(
    (result): result is ProviderEventDropReasonCode => typeof result === "string",
  );
  return {
    matches,
    dropReason:
      reasons.find((reason) => reason === "configuration_unavailable") ??
      reasons.find((reason) => reason === "trigger_filters_rejected") ??
      "no_trigger_for_source",
    providerAnswers: matchingProviders.map((provider, index) => {
      const result = results[index];
      return `${provider.name}:${typeof result === "string" ? result : `matches=${result?.length ?? 0}`}`;
    }),
  };
}

function readDispatchExecution(
  result: unknown,
): Pick<AgentExecutionRecord, "id" | "status" | "result"> | undefined {
  if (!isRecord(result)) return undefined;
  const direct = readExecutionCandidate(result["execution"]);
  if (direct !== undefined) return direct;
  const executions = result["executions"];
  if (!Array.isArray(executions)) return undefined;
  return readExecutionCandidate(executions[0]);
}

function readExecutionCandidate(
  value: unknown,
): Pick<AgentExecutionRecord, "id" | "status" | "result"> | undefined {
  if (!isRecord(value) || typeof value["id"] !== "string") return undefined;
  return { id: value["id"], status: readExecutionStatus(value["status"]), result: value["result"] };
}

function stepDeadlines(
  runDeadline: Date | null,
  step: { maxRuntimeMs: number; idleTimeoutMs: number },
  startedAt: Date,
): { deadlineAt: Date; idleDeadlineAt: Date } {
  const deadlineAt = earlierDeadline(
    new Date(startedAt.getTime() + step.maxRuntimeMs),
    runDeadline,
  );
  return {
    deadlineAt,
    idleDeadlineAt: new Date(
      Math.min(
        runDeadline?.getTime() ?? Number.POSITIVE_INFINITY,
        deadlineAt.getTime(),
        startedAt.getTime() + step.idleTimeoutMs,
      ),
    ),
  };
}

function readExecutionStatus(value: unknown): AgentExecutionStatus {
  return value === "running" || value === "succeeded" || value === "failed" ? value : "spawning";
}

function readFailureReason(result: unknown): string | undefined {
  return isRecord(result) && typeof result["reason"] === "string" ? result["reason"] : undefined;
}

function isTriggerEventName(value: string): value is TriggerEventName {
  return /^[^.]+\.[^.]+$/u.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function createDurableWorkflowHandler(options: DurableWorkflowEngineOptions): {
  handler: TriggerHandler;
  engine: DurableWorkflowEngine;
} {
  const engine = new DurableWorkflowEngine(options);
  return { handler: (trigger) => engine.enqueue(trigger), engine };
}
