import { createScheduleSource, createScheduleProvider } from "./triggers/schedule/index.js";
import { createExecutionCapabilityServer } from "./execution-capabilities/server.js";
import { OutputExecutorRegistry } from "./execution-capabilities/outputs.js";
import {
  createAttachmentCapabilityRegistry,
  type AttachmentCapabilityRegistry,
  type AttachmentProvider,
  type AttachmentResolver,
} from "./attachments/capabilities.js";
import {
  ProjectConfigurationStore,
  type DaemonAgentConfigurationValidator,
  validateHubBundleForOrganization,
} from "./configuration/store.js";
import type {
  AcceptedTriggerRunRecord,
  Database,
  TriggerRunRecord,
  WorkflowDeadlineRecovery,
} from "./db/types.js";
import { DatabaseUnavailableError } from "./db/errors.js";
import {
  ActiveDaemonRegistry,
  createDaemonUpgradeHandler,
  createDaemonModule,
  enrollDaemon,
  revokeDaemon,
  updateDaemonPermissions,
  type DaemonClock,
  type DaemonConnection,
  type DaemonModule,
} from "./daemons/index.js";
import { createDispatcherWithEngine } from "./dispatcher/index.js";
import type {
  DaemonDispatchLifecycleOptions,
  ExecutionDeadlineClock,
} from "./daemons/lifecycle.js";
import type { TriggerProviderFactory, TriggerProviderResources } from "./providers/registration.js";
import type { TriggerHandler, TriggerProvider, TriggerSource } from "./triggers/index.js";
import { setSlackAgentSessionStopHandler } from "./triggers/slack/agent-surface.js";
import { SLACK_NOTICE_NEW_THREAD_OUTPUT_TYPE } from "./triggers/slack/notice-new-thread.js";
import { slackExecutionTargetsSession } from "./triggers/slack/session-target.js";
import {
  createManualTriggerSource,
  dispatchManualTrigger,
  handleManualTriggerRequest,
} from "./triggers/manual/source.js";
import { createManualRunProvider } from "./triggers/manual/provider.js";
import { createWebhookProvider } from "./triggers/webhook/provider.js";
import { receiveAutomationWebhook } from "./triggers/webhook/receive.js";
import { createTriggerPublicCapability } from "./triggers/public-operations.js";
import { DaemonRegistration } from "./daemons/registration.js";
import {
  abandonElicitation,
  connectElicitationCards,
  handleElicitationRequest,
} from "./mcp/elicitation/index.js";
import { CliAuthorizations } from "./cli-authorizations/index.js";
import type { BrowserOrganizationAccess } from "./auth/browser-organization-access.js";
import { createPublicApi, type PublicApi, type PublicApiComposition } from "./public-api/index.js";
import { createPublicOperations } from "./public-operations/index.js";
import { createRetryRun } from "./public-operations/retry-run.js";
import { createDatabasePublicOperationRepository } from "./public-operations/database-adapter.js";
import type { EntitlementsService } from "./entitlements/service.js";
import type { ExecutionAuthority } from "./execution-authority/index.js";

export interface HubRuntimeOptions {
  database: Database | null;
  /** Required end to end so the executions meter can never be silently skipped. */
  entitlements: EntitlementsService | null;
  providers?: readonly TriggerProvider[];
  providerFactories?: readonly TriggerProviderFactory[];
  executionAuthority?: ExecutionAuthority;
  attachmentResolvers?: Partial<Record<AttachmentProvider, AttachmentResolver>>;
  connectionsForProject?: TriggerProviderResources["connectionsForProject"];
  configurationRevisionId?: string;
  outputRegistry?: OutputExecutorRegistry;
  publicApi: PublicApiComposition;
  completionTokenSecret?: string;
  publicBaseUrl?: string;
  daemonClock?: DaemonClock;
  executionDeadlineClock?: ExecutionDeadlineClock;
  dispatchTimeoutMs?: number;
  browserOrganizationAccess?: BrowserOrganizationAccess;
  daemonConnectionForId?: DaemonDispatchLifecycleOptions["connectionForDaemon"];
}

export interface HubRuntime {
  daemonModule: DaemonModule | null;
  connectionForDaemon(daemonId: string): import("./daemons/index.js").DaemonConnection | undefined;
  /** The daemons' own answer about an agent configuration; null without a database. */
  agentValidator: DaemonAgentConfigurationValidator | null;
  resourceCounts(): {
    executionSubscriptions: number;
  };
  processWorkflowOutbox(): Promise<void>;
  handleUpgrade: ReturnType<typeof createDaemonUpgradeHandler> | null;
  start(sources?: readonly TriggerSource[]): Promise<void>;
  stop(): Promise<void>;
}

export interface HubOperations {
  handleDaemonEnrollment(request: Request): Promise<Response>;
  handleDaemonRevocation(request: Request, daemonId: string): Promise<Response>;
  handleDaemonPermissionUpdate(request: Request, daemonId: string): Promise<Response>;
  handleCliAuthorizationStart(request: Request): Promise<Response>;
  handleCliAuthorizationPoll(request: Request): Promise<Response>;
  handleCliAuthorizationInspect(request: Request): Promise<Response>;
  handleCliAuthorizationDecision(request: Request): Promise<Response>;
  handleOrganizationDaemons(request: Request): Promise<Response>;
  handleOrganizationDaemonRename(request: Request, daemonId: string): Promise<Response>;
  handleOrganizationDaemonRevocation(request: Request, daemonId: string): Promise<Response>;
  handleSessionCapabilities(request: Request, sessionId: string): Promise<Response>;
  handleExecutionCapabilities(request: Request, executionId: string): Promise<Response>;
  handleExecutionOutput(request: Request, executionId: string, type: string): Promise<Response>;
  handleExecutionGitHubToken(request: Request, executionId: string): Promise<Response>;
  handleAttachmentDownload(
    request: Request,
    executionId: string,
    attachmentId: string,
  ): Promise<Response>;
  handleManualTrigger(request: Request, entrypoint: "trigger" | "smoke"): Promise<Response>;
  handleAutomationWebhook(input: {
    secret: string;
    body: unknown;
  }): Promise<
    | { status: "accepted" }
    | { status: "not_found" }
    | { status: "ambiguous" }
    | { status: "unavailable" }
    | { status: "rejected" }
  >;
}

export interface HubApplication {
  hub: HubRuntime;
  operations: HubOperations;
  publicApi: PublicApi;
  configurationForProject(projectId: string): ProjectConfigurationStore;
}

export function createHubRuntime(options: HubRuntimeOptions): HubRuntime {
  return createHubApplication(options).hub;
}

/** Draws MCP confirmations in the conversation that started the run. */
function attachElicitation(database: Database | null, daemons: ActiveDaemonRegistry | null): void {
  connectElicitationCards(database ?? undefined);
  daemons?.onElicitation((daemon, request) =>
    handleElicitationRequest({ ...request, daemonId: daemon.id }),
  );
  daemons?.onElicitationAbandon((requestId, reason) => abandonElicitation(requestId, reason));
}

export function createHubApplication(options: HubRuntimeOptions): HubApplication {
  const daemons =
    options.database === null
      ? null
      : new ActiveDaemonRegistry(options.database, options.daemonClock);
  // MCP confirmations a Hub execution is blocked on are drawn in the
  // conversation that started the run, not on the daemon.
  attachElicitation(options.database, daemons);
  const connectionForDaemon = (daemonId: string) =>
    options.daemonConnectionForId?.(daemonId) ?? daemons?.connection(daemonId);
  const agentValidator = createAgentValidator(daemons, connectionForDaemon);
  const storeForProject = (projectId: string) => {
    if (options.database === null) throw new DatabaseUnavailableError();
    return new ProjectConfigurationStore(options.database, projectId, daemons ?? undefined);
  };
  const manualProvider =
    options.database === null ? undefined : createManualRunProvider(storeForProject);
  const attachments = createAttachmentRegistry(options);
  const configuredProviders =
    options.database === null
      ? []
      : (options.providerFactories ?? []).map((factory) =>
          factory({
            configurationStoreForProject: storeForProject,
            connectionsForProject:
              options.connectionsForProject ??
              (() => () => {
                throw new Error("no connection resolver registered");
              }),
            ...(attachments === undefined ? {} : { attachments }),
          }),
        );
  const providers = [
    createScheduleProvider(),
    manualProvider,
    createWebhookProvider(storeForProject),
    ...configuredProviders,
    ...(options.providers ?? []),
  ].filter((provider): provider is TriggerProvider => provider !== undefined);
  const outputRegistry = options.outputRegistry ?? new OutputExecutorRegistry();
  const daemonModule = createAppDaemonModule(options, daemons, providers, outputRegistry);
  registerSlackSessionStop(daemonModule, options.database);
  const capabilityServer = createAppExecutionCapabilityServer(
    options,
    daemonModule,
    outputRegistry,
    providers,
  );
  const registration =
    options.database === null || daemons === null
      ? null
      : new DaemonRegistration({
          database: options.database,
          activeDaemons: daemons,
          ...(options.browserOrganizationAccess === undefined
            ? {}
            : { access: options.browserOrganizationAccess }),
        });
  const cliAuthorizations =
    options.database === null
      ? null
      : new CliAuthorizations(
          options.database,
          options.browserOrganizationAccess,
          options.publicBaseUrl,
        );

  const scheduleSource = appScheduleSource(options.database);
  const manualSource =
    options.database === null ? undefined : createManualTriggerSource(options.database);
  const durableDispatchHandler =
    options.database === null || daemonModule === null
      ? undefined
      : (intent: Parameters<DaemonModule["lifecycle"]["handoffLaunchMachineIntent"]>[0]) =>
          daemonModule.lifecycle.handoffLaunchMachineIntent(intent);
  // Telegram only: start the typing indicator as soon as a trigger matches,
  // before the agent has produced any output. The output executor refreshes it
  // on every subsequent Telegram output while the agent works.
  const showTyping = async (run: AcceptedTriggerRunRecord) => {
    try {
      await outputRegistry.execute({
        agentExecutionId: "workflow-typing",
        toolType: "telegram.typing",
        args: {},
        outputContext: run.outputContext,
      });
    } catch {
      // Telegram may be unconfigured, or this run may be on another provider.
    }
  };
  const dispatcherOptions = {
    canDispatchToDaemon: (daemonId: string) =>
      (options.daemonConnectionForId?.(daemonId) ?? daemons?.connection(daemonId)) !== undefined,
    database: options.database,
    entitlements: options.entitlements,
    providers,
    ...(options.configurationRevisionId === undefined
      ? {}
      : { configurationRevisionId: options.configurationRevisionId }),
    ...(options.executionDeadlineClock === undefined
      ? {}
      : { now: () => new Date(options.executionDeadlineClock!.now()) }),
    ...(options.outputRegistry === undefined
      ? {}
      : {
          validateLaunchMachineIntent: (
            intent: import("./dispatcher/launch-machine-intent.js").LaunchMachineIntent,
          ) =>
            options.outputRegistry!.validateRequiredOutputs(
              intent.allowOutputs,
              intent.outputContext,
            ),
        }),
    postSlackMessage: async (
      outputContext: unknown,
      content: string,
      noticeOptions?: {
        newThread?: boolean;
        notice?: { triggerRunId: string; stepId: string; oldest: string };
      },
    ) => {
      if (noticeOptions?.newThread === true) {
        const notice = noticeOptions.notice;
        if (notice === undefined) throw new Error("Slack notice identity is missing");
        const ts = await outputRegistry.execute({
          agentExecutionId: "workflow-notice",
          toolType: SLACK_NOTICE_NEW_THREAD_OUTPUT_TYPE,
          args: {
            content,
            trigger_run_id: notice.triggerRunId,
            step_id: notice.stepId,
            oldest: notice.oldest,
          },
          outputContext,
        });
        if (typeof ts !== "string" || ts.length === 0) {
          throw new Error("Slack did not return the new thread message ts");
        }
        return ts;
      }
      await outputRegistry.execute({
        agentExecutionId: "workflow-notice",
        toolType: "slack.reply",
        args: { content },
        outputContext,
      });
      return undefined;
    },
    reactSlackMessage: async (
      outputContext: unknown,
      reaction: { outcome?: string; clear?: true; marks: Readonly<Record<string, string>> },
    ) => {
      await outputRegistry.execute({
        agentExecutionId: "workflow-reaction",
        toolType: "slack.outcome_reaction",
        args: {
          ...(reaction.outcome === undefined ? {} : { outcome: reaction.outcome }),
          ...(reaction.clear === true ? { clear: true } : {}),
          marks: reaction.marks,
        },
        outputContext,
      });
    },
    ...(daemonModule === null
      ? {}
      : {
          onWorkflowDeadlineExceeded: async (recovery: WorkflowDeadlineRecovery) => {
            await daemonModule.lifecycle.recoverWorkflowDeadlineExecutions(recovery.executionIds);
          },
          onWorkflowRunAccepted: async (run: AcceptedTriggerRunRecord) => {
            const notified = await daemonModule.lifecycle.notifyWorkflowRunAccepted(run);
            await showTyping(run);
            return notified;
          },
          onWorkflowRunStarted: async (run: AcceptedTriggerRunRecord) => {
            const notified = await daemonModule.lifecycle.notifyWorkflowRunStarted(run);
            await showTyping(run);
            return notified;
          },
          onWorkflowRunTerminal: (run: TriggerRunRecord) =>
            daemonModule.lifecycle.notifyWorkflowRunTerminal(run),
          interruptActiveConversationExecutions: async (input: {
            organizationId: string;
            projectId: string;
            conversationKey: string;
          }) =>
            daemonModule.lifecycle.interruptActiveConversationExecutions(
              input.projectId,
              input.conversationKey,
              input.organizationId,
            ),
        }),
  };
  const { handler: workflowDispatcher, engine: workflowEngine } = createDispatcherWithEngine({
    ...dispatcherOptions,
    ...(durableDispatchHandler === undefined
      ? {}
      : { dispatchLaunchMachineIntent: durableDispatchHandler }),
  });
  connectDaemonLifecycle(daemons, daemonModule);
  let activeSources: readonly TriggerSource[] = [];

  const hub: HubRuntime = {
    daemonModule,
    connectionForDaemon,
    agentValidator,
    resourceCounts: () => ({
      executionSubscriptions: daemonModule?.lifecycle.activeExecutionObservationCount() ?? 0,
    }),
    processWorkflowOutbox: () => workflowEngine.processAvailable(),
    handleUpgrade:
      options.database === null ? null : createDaemonUpgradeHandler(options.database, daemons!),
    async start(sources = []) {
      await options.executionAuthority?.recover();
      await Promise.all([
        daemonModule?.lifecycle.recoverAgentExecutionDeadlines(),
        daemonModule?.lifecycle.recoverPendingHubActions(),
      ]);
      workflowEngine.start();
      activeSources = [
        ...(manualSource === undefined ? [] : [manualSource]),
        ...(scheduleSource === undefined ? [] : [scheduleSource]),
        ...sources,
      ];
      await Promise.all(activeSources.map(async (source) => source.start(workflowDispatcher)));
    },
    async stop() {
      try {
        await Promise.all(activeSources.map(async (source) => source.stop()));
        activeSources = [];
        await Promise.all([workflowEngine.stop(), daemonModule?.lifecycle.stop(), daemons?.stop()]);
      } finally {
        await options.executionAuthority?.stop();
      }
    },
  };
  const publicOperations = createAppPublicOperations(
    options,
    manualSource,
    storeForProject,
    agentValidator,
    daemons,
    workflowDispatcher,
  );
  const publicApi = createPublicApi(options.publicApi, publicOperations);
  const operations: HubOperations = {
    handleDaemonEnrollment: (request) =>
      options.database === null
        ? databaseUnavailable()
        : enrollDaemon(request, options.database, options.publicBaseUrl, options.daemonClock),
    handleDaemonRevocation: (request, daemonId) =>
      options.database === null || daemons === null
        ? databaseUnavailable()
        : revokeDaemon(request, daemonId, options.database, daemons),
    handleDaemonPermissionUpdate: (request, daemonId) =>
      options.database === null || daemons === null
        ? databaseUnavailable()
        : updateDaemonPermissions(request, daemonId, options.database, daemons),
    handleCliAuthorizationStart: (request) =>
      cliAuthorizations === null ? databaseUnavailable() : cliAuthorizations.start(request),
    handleCliAuthorizationPoll: (request) =>
      cliAuthorizations === null ? databaseUnavailable() : cliAuthorizations.poll(request),
    handleCliAuthorizationInspect: (request) =>
      cliAuthorizations === null ? databaseUnavailable() : cliAuthorizations.inspect(request),
    handleCliAuthorizationDecision: (request) =>
      cliAuthorizations === null ? databaseUnavailable() : cliAuthorizations.decide(request),
    handleOrganizationDaemons: (request) =>
      registration === null ? databaseUnavailable() : registration.list(request),
    handleOrganizationDaemonRename: (request, daemonId) =>
      registration === null ? databaseUnavailable() : registration.rename(request, daemonId),
    handleOrganizationDaemonRevocation: (request, daemonId) =>
      registration === null ? databaseUnavailable() : registration.revoke(request, daemonId),
    handleSessionCapabilities: (request, sessionId) =>
      capabilityServer === null
        ? databaseUnavailable()
        : capabilityServer.handleSession(request, sessionId),
    handleExecutionCapabilities: (request, executionId) =>
      capabilityServer === null
        ? databaseUnavailable()
        : capabilityServer.handle(request, executionId),
    handleExecutionOutput: (request, executionId, type) =>
      capabilityServer === null
        ? databaseUnavailable()
        : capabilityServer.handleOutput(request, executionId, type),
    handleExecutionGitHubToken: (request, executionId) =>
      capabilityServer === null
        ? databaseUnavailable()
        : capabilityServer.handleGitHubToken(request, executionId),
    handleAttachmentDownload: (request, executionId, attachmentId) =>
      attachments === undefined
        ? databaseUnavailable()
        : attachments.handle(request, executionId, attachmentId),
    handleManualTrigger: (request, entrypoint) =>
      manualSource === undefined
        ? databaseUnavailable()
        : handleManualTriggerRequest(request, manualSource, entrypoint),
    handleAutomationWebhook: (input) =>
      options.database === null || manualSource === undefined
        ? Promise.resolve({ status: "unavailable" as const })
        : receiveAutomationWebhook({
            database: options.database,
            dispatch: (trigger) => dispatchManualTrigger(manualSource, trigger),
            secret: input.secret,
            body: input.body,
          }),
  };
  return { hub, operations, publicApi, configurationForProject: storeForProject };
}

/**
 * Every question Hub asks a daemon goes through its connection, so a test that stands in a
 * connection stands in for agent validation too.
 */
function createAgentValidator(
  daemons: ActiveDaemonRegistry | null,
  connectionForDaemon: (daemonId: string) => DaemonConnection | undefined,
): DaemonAgentConfigurationValidator | null {
  if (daemons === null) return null;
  return {
    validateAgentConfiguration: (daemonId, agent) =>
      connectionForDaemon(daemonId)?.validateAgentConfiguration(agent) ??
      Promise.reject(new Error("daemon_not_connected")),
  };
}

function createAppPublicOperations(
  options: HubRuntimeOptions,
  manualSource: ReturnType<typeof createManualTriggerSource> | undefined,
  configurationForProject: (projectId: string) => ProjectConfigurationStore,
  daemonAgentValidator: DaemonAgentConfigurationValidator | null,
  activeDaemons: ActiveDaemonRegistry | null,
  dispatchEvent: TriggerHandler,
) {
  if (options.database === null || manualSource === undefined || daemonAgentValidator === null) {
    return null;
  }
  const database = options.database;
  return createPublicOperations(
    createDatabasePublicOperationRepository(
      database,
      (daemonId) => activeDaemons?.has(daemonId) === true,
    ),
    {
      triggerForOrganization: createTriggerPublicCapability(database, daemonAgentValidator),
      configurationForProject,
      validateBundleForOrganization: (organizationId, files) =>
        validateHubBundleForOrganization(
          database,
          organizationId,
          files,
          daemonAgentValidator ?? undefined,
        ),
      dispatchManualEvent: (input) => dispatchManualTrigger(manualSource, input),
      retryRun: createRetryRun(database, dispatchEvent),
    },
    options.daemonClock,
  );
}

function createAppExecutionCapabilityServer(
  options: HubRuntimeOptions,
  daemonModule: DaemonModule | null,
  outputRegistry: OutputExecutorRegistry,
  providers: readonly TriggerProvider[],
) {
  if (options.database === null || daemonModule === null) {
    return null;
  }
  const authority = options.executionAuthority;
  return createExecutionCapabilityServer({
    ...(options.completionTokenSecret === undefined
      ? {}
      : { completionTokenSecret: options.completionTokenSecret }),
    database: options.database,
    outputs: outputRegistry,
    completeExecution: (input) =>
      daemonModule.lifecycle.completeAgentExecutionFromCallback(input, { deferHubAction: true }),
    checkReplyGuard: async ({ execution }) => {
      for (const provider of providers) {
        const result = await provider.checkReplyGuard?.({ execution });
        if (result?.matched === true) return { matched: true };
      }
      return { matched: false };
    },
    onHardDeadlineCleared: (execution) => daemonModule.lifecycle.noteHardDeadlineCleared(execution),
    ...(authority === undefined
      ? {}
      : { renewGitHubToken: (executionId: string) => authority.renewGitHubToken(executionId) }),
  });
}

function createAttachmentRegistry(
  options: HubRuntimeOptions,
): AttachmentCapabilityRegistry | undefined {
  if (
    options.database === null ||
    options.publicBaseUrl === undefined ||
    options.completionTokenSecret === undefined
  ) {
    return undefined;
  }
  return createAttachmentCapabilityRegistry({
    database: options.database,
    publicBaseUrl: options.publicBaseUrl,
    authoritySecret: options.completionTokenSecret,
    resolvers: options.attachmentResolvers ?? {},
  });
}

function databaseUnavailable(): Promise<Response> {
  return Promise.resolve(Response.json({ error: "database_unavailable" }, { status: 503 }));
}

function registerSlackSessionStop(
  daemonModule: DaemonModule | null,
  database: Database | null,
): void {
  if (daemonModule === null || database === null) return;
  setSlackAgentSessionStopHandler(async (stop) => {
    const pending = await database.findPendingAgentExecutions();
    const ids = [
      ...new Set([
        ...stop.executionIds,
        ...pending
          .filter((execution) => slackExecutionTargetsSession(execution, stop))
          .map((execution) => execution.id),
      ]),
    ];
    await daemonModule.lifecycle.interruptAgentExecutions(ids);
  });
}

function connectDaemonLifecycle(
  daemons: ActiveDaemonRegistry | null,
  daemonModule: DaemonModule | null,
): void {
  daemons?.onConnected((daemon) => daemonModule?.lifecycle.recoverDaemon(daemon));
  daemons?.onRevoked((daemon) =>
    daemonModule?.lifecycle.failPendingExecutionsForDisconnectedMachine(
      daemon.machineId,
      "daemon_revoked",
    ),
  );
}

function createAppDaemonModule(
  options: HubRuntimeOptions,
  daemons: ActiveDaemonRegistry | null,
  providers: readonly TriggerProvider[],
  outputRegistry: OutputExecutorRegistry,
): DaemonModule | null {
  if (options.database === null) {
    return null;
  }

  const usesTestTiming =
    options.executionDeadlineClock !== undefined || options.dispatchTimeoutMs !== undefined;
  return createDaemonModule({
    database: options.database,
    connectionForDaemon: options.daemonConnectionForId ?? ((id) => daemons?.connection(id)),
    executionCapabilities: outputRegistry,
    ...(options.completionTokenSecret === undefined
      ? {}
      : { completionTokenSecret: options.completionTokenSecret }),
    providers,
    ...(options.executionAuthority === undefined
      ? {}
      : { executionAuthority: options.executionAuthority }),
    ...(options.publicBaseUrl === undefined ? {} : { publicBaseUrl: options.publicBaseUrl }),
    ...(usesTestTiming
      ? {
          test: {
            ...(options.executionDeadlineClock === undefined
              ? {}
              : { deadlineClock: options.executionDeadlineClock }),
            ...(options.dispatchTimeoutMs === undefined
              ? {}
              : { dispatchTimeoutMs: options.dispatchTimeoutMs }),
          },
        }
      : {}),
  });
}

function appScheduleSource(database: Database | null): TriggerSource | undefined {
  return database === null ? undefined : createScheduleSource(database.schedules);
}
