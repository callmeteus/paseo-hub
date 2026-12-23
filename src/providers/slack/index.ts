import type { AuthServer } from "../../auth/server.js";
import {
  CONNECTION_ATTEMPT_LIFETIME_MINUTES,
  CONNECTIONS_RETURN_ROUTE,
  callbackConnectionAccess,
  cancelledConnectionResult,
  connectionAccess,
  connectionActionFailure,
  connectionCallbackFailure,
  beginConnectionState,
  connectionResult,
  manageConnectionAccess,
  requiredConnectionId,
  stateHash,
} from "../../connections/shared.js";
import { DatabaseUnavailableError } from "../../db/errors.js";
import type { BindSlackConnectionInput, Database, SlackConnectionRecord } from "../../db/types.js";
import { reportFailure } from "../../failures/index.js";
import {
  bindSlackAgentClient,
  createSlackAgentExecutor,
  slackAgentOutputAvailable,
  slackAgentTool,
} from "../../triggers/slack/agent-surface.js";
import { SLACK_AGENT_OUTPUT_TYPES } from "../../triggers/slack/agent-block.js";
import { createSlackBotClient, type SlackBotClient } from "../../triggers/slack/client.js";
import { settleSlackPlanDecision } from "../../triggers/slack/interactivity.js";
import { createSlackTriggerProvider } from "../../triggers/slack/provider.js";
import { organizationBillingUrl } from "../../triggers/failure-notice.js";
import { createSlackAttachmentResolver } from "../../triggers/slack/attachments.js";
import {
  createSlackOutcomeReactionExecutor,
  createSlackReactExecutor,
  outcomeReactionOutputTool,
  reactOutputTool,
  SLACK_OUTCOME_REACTION_OUTPUT_TYPE,
} from "../../triggers/slack/react.js";
import { outcomeReactionState } from "../../triggers/slack/outcome.js";
import {
  noticeSlackElicitation,
  settleSlackElicitationCard,
  slackElicitationBlocks,
  slackElicitationPoster,
} from "../../triggers/slack/elicitation.js";
import {
  bindElicitationCards,
  revealElicitationDetails,
  settleElicitationClick,
} from "../../mcp/elicitation/index.js";
import {
  createSlackReadMessagesExecutor,
  readSlackMessagesTool,
  SlackReadMessagesError,
  type SlackMessageReader,
} from "../../triggers/slack/read-messages.js";
import { createSlackReplyExecutor } from "../../triggers/slack/reply.js";
import {
  createSlackPostExecutor,
  SLACK_POST_OUTPUT_TYPE,
  slackPostTool,
} from "../../triggers/slack/post.js";
import {
  createSlackNoticeNewThreadExecutor,
  noticeNewThreadOutputTool,
  SLACK_NOTICE_NEW_THREAD_OUTPUT_TYPE,
} from "../../triggers/slack/notice-new-thread.js";
import { outputContextProvider, replyOutputTool } from "../../execution-capabilities/outputs.js";
import {
  createSlackEventSource,
  type SlackEventSource,
} from "../../triggers/slack/source/index.js";
import type { SlackSocketSourceOptions } from "../../triggers/slack/source/internal/socket.js";
import type {
  ProviderConnectionRegistration,
  ProviderRegistration,
  ProviderRequestRegistration,
} from "../registration.js";
import {
  createSlackConnectionClient,
  hasRequiredSlackScopes,
  hasSlackDispatchScopes,
  type SlackConnectionClient,
  type SlackInstallation,
  SlackBotVerificationError,
} from "./client.js";
import { listSlackMemberChannels } from "./channels.js";
import { readSlackChannelHistory, readSlackThreadReplies } from "./history.js";
import { readSlackBotGrant } from "./installation.js";

/** Output type of the read-only Slack tool. Validated by `OUTPUT_TYPE` in the config compiler. */
export const SLACK_READ_MESSAGES_OUTPUT_TYPE = "slack.read_messages";

/** Every output this provider registers, so the hosted wrapper can derive its list. */
export const SLACK_OUTPUT_TYPES: readonly string[] = [
  "slack.reply",
  "slack.react",
  SLACK_OUTCOME_REACTION_OUTPUT_TYPE,
  SLACK_NOTICE_NEW_THREAD_OUTPUT_TYPE,
  SLACK_READ_MESSAGES_OUTPUT_TYPE,
  SLACK_POST_OUTPUT_TYPE,
  ...SLACK_AGENT_OUTPUT_TYPES,
];

export type SlackRegistrationConfiguration =
  | {
      transport: "socket";
      appId: string;
      appToken: string;
    }
  | {
      transport: "webhook";
      appId: string;
      clientId: string;
      clientSecret: string;
      signingSecret: string;
    };

export interface CreateSlackRegistrationOptions {
  database: Database | null;
  auth: AuthServer | null;
  applicationBaseUrl: string;
  publicBaseUrl?: string;
  configuration?: SlackRegistrationConfiguration | null;
  connectionClient?: SlackConnectionClient;
  botClient?: SlackBotClient;
  fetch?: typeof fetch;
  socket?: Pick<
    SlackSocketSourceOptions,
    "apiUrl" | "random" | "timeoutMs" | "pingIntervalMs" | "pongTimeoutMs"
  >;
  configurationVersion?: number;
  expectedConfigurationVersion?: number;
  activateConfiguration?: boolean;
  onVerifiedInstallation?: (input: {
    configuration: unknown;
    expectedConfigurationVersion: number | undefined;
    callbackOrigin: string;
    userId: string;
    installation: SlackInstallation;
    binding: BindSlackConnectionInput;
  }) => Promise<void>;
}

interface SlackConnectionOptions {
  database: Database;
  auth: AuthServer;
  applicationBaseUrl: string;
  callbackOrigin: string;
  configurationVersion: number;
  configuration: SlackRegistrationConfiguration;
  expectedConfigurationVersion: number | undefined;
  activateConfiguration: boolean;
  onVerifiedInstallation: CreateSlackRegistrationOptions["onVerifiedInstallation"];
  fetch?: typeof fetch;
}

export function createSlackRegistration(
  options: CreateSlackRegistrationOptions,
): ProviderRegistration {
  const configuration = options.configuration ?? null;
  if (configuration === null || options.publicBaseUrl === undefined) {
    return emptySlackRegistration(options);
  }

  const connectionClient =
    configuration.transport === "webhook"
      ? (options.connectionClient ??
        createSlackConnectionClient({
          appId: configuration.appId,
          clientId: configuration.clientId,
          clientSecret: configuration.clientSecret,
          publicBaseUrl: options.publicBaseUrl,
          ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
        }))
      : undefined;
  const database = options.database;
  const accept =
    database === null
      ? () => Promise.reject(new DatabaseUnavailableError())
      : (
          input: Omit<
            Parameters<Database["acceptSlackEvent"]>[0],
            "providerApplicationId" | "providerConfigurationVersion"
          >,
        ) =>
          database.acceptSlackEvent({
            ...input,
            providerApplicationId: configuration.appId,
            providerConfigurationVersion: options.configurationVersion ?? 0,
          });
  const botHolder: { current?: SlackBotClient } = {};
  const events = createSlackEventSource({
    configuration: { provider: "slack", ...configuration },
    accept,
    settlePlanDecision: (input) =>
      botHolder.current === undefined
        ? Promise.resolve()
        : settleSlackPlanDecision(botHolder.current, input),
    localeFor: async (receiptId: string) => {
      if (database === null) return undefined;
      const runs = await database.findTriggerRunsByProviderEventReceiptId(receiptId);
      const context = runs[0]?.outputContext;
      if (typeof context !== "object" || context === null) return undefined;
      if (!("locale" in context)) return undefined;
      const locale: unknown = context.locale;
      return typeof locale === "string" ? locale : undefined;
    },
    revealElicitation: async (input) => {
      const revealed = revealElicitationDetails(input.requestId);
      if (
        revealed === undefined ||
        revealed.target.provider !== "slack" ||
        botHolder.current?.updateMessage === undefined
      )
        return;
      await botHolder.current
        .updateMessage({
          organizationId: revealed.target.organizationId,
          teamId: input.teamId,
          channelId: input.channelId,
          messageTs: input.messageTs,
          text: revealed.text,
          blocks: slackElicitationBlocks(revealed),
        })
        .catch(() => undefined);
    },
    revealFailure: async (input) => {
      if (botHolder.current?.updateMessage === undefined) return;
      // A refused update leaves the card as it was, so the reason has to reach the log.
      const updated = await botHolder.current.updateMessage({
        organizationId: input.organizationId,
        teamId: input.teamId,
        channelId: input.channelId,
        messageTs: input.messageTs,
        text: input.text,
        blocks: input.blocks,
      });
      if (!updated.ok) {
        throw new Error(`Slack refused the failure card update: ${updated.error ?? "unknown"}`);
      }
    },
    settleElicitation: async (input) => {
      const settled = await settleElicitationClick({
        requestId: input.requestId,
        decision: input.decision,
        actor: input.actor,
      });
      if (settled === undefined) return;
      // A click the policy refused leaves the card alone: no line, just the notice.
      if (settled.line.length > 0) {
        await settleSlackElicitationCard(bot, {
          target: settled.target,
          messageTs: settled.messageTs,
          text: settled.text,
          title: settled.title,
          body: settled.body,
          line: settled.line,
        }).catch((error: unknown) => {
          reportFailure(
            error,
            {
              operation: "slack.elicitation.settle",
              component: "triggers",
              provider: "slack",
            },
            { scrubValues: [] },
          );
        });
      }
      if (settled.notice !== undefined) {
        await noticeSlackElicitation(bot, {
          target: settled.target,
          userId: input.actor.id,
          text: settled.notice,
        }).catch((error: unknown) => {
          // Without this notice the button just spins back, which reads as a broken card.
          reportFailure(
            error,
            {
              operation: "slack.elicitation.notice",
              component: "triggers",
              provider: "slack",
            },
            { scrubValues: [] },
          );
        });
      }
    },
    recordFeedback: async (input) => {
      if (database === null) return;
      const connection = await database.findSlackConnection(input.teamId);
      if (connection === undefined) return;
      await database.insertOrganizationResponseFeedback({
        organizationId: connection.organizationId,
        teamId: input.teamId,
        channelId: input.channelId,
        messageTs: input.messageTs,
        rating: input.rating,
      });
    },
    ...slackSocketOptions(options),
  });
  if (database === null) {
    return {
      connection: slackConnectionStatus(true, configuration.transport),
      triggerProviders: [],
      sources: [events],
      outputs: [],
      requests: slackRequests(events),
    };
  }

  const bot =
    options.botClient ??
    createSlackBotClient({
      tokenForWorkspace: async (organizationId, teamId) =>
        (await findSlackBindingForOrganization(database, organizationId, teamId))?.botAccessToken,
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    });
  botHolder.current = bot;
  bindSlackAgentClient(bot);
  bindElicitationCards("slack", slackElicitationPoster(bot));
  const connection =
    options.auth === null
      ? slackConnectionStatus(true, configuration.transport)
      : createSlackConnection(
          {
            database,
            auth: options.auth,
            applicationBaseUrl: options.applicationBaseUrl,
            callbackOrigin: options.publicBaseUrl,
            configurationVersion: options.configurationVersion ?? 0,
            configuration,
            expectedConfigurationVersion: options.expectedConfigurationVersion,
            activateConfiguration: options.activateConfiguration ?? false,
            onVerifiedInstallation: options.onVerifiedInstallation,
            ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
          },
          connectionClient,
          true,
        );

  return {
    configurationSnapshot: {
      version: options.configurationVersion ?? 0,
      callbackOrigin: options.publicBaseUrl,
    },
    connection,
    triggerProviders: [
      ({ configurationStoreForProject, attachments }) =>
        createSlackTriggerProvider({
          configurationStoreForProject,
          billingUrlForOrganization: (organizationId) =>
            organizationBillingUrl(database, options.publicBaseUrl!, organizationId),
          ...(attachments === undefined ? {} : { attachments }),
          botUserIdForWorkspace: async (organizationId, teamId) =>
            (await findSlackBindingForOrganization(database, organizationId, teamId))?.botUserId,
          client: bot,
          ...(database === null
            ? {}
            : {
                findConversationRun: (projectId: string, key: string) =>
                  database.findLatestTriggerRunByConversation(projectId, key),
              }),
        }),
    ],
    sources: [events],
    outputs: [
      {
        type: "slack.reply",
        tool: replyOutputTool,
        available: outputContextProvider("slack"),
        execute: createSlackReplyExecutor({ client: bot }),
      },
      {
        type: "slack.react",
        tool: reactOutputTool,
        available: outputContextProvider("slack"),
        execute: createSlackReactExecutor({ client: bot }),
      },
      {
        // Hub calls this itself for a workflow reaction step. No trigger grants it,
        // so the model never sees the tool.
        type: SLACK_OUTCOME_REACTION_OUTPUT_TYPE,
        tool: outcomeReactionOutputTool,
        available: outputContextProvider("slack"),
        execute: createSlackOutcomeReactionExecutor({ client: bot }),
      },
      {
        // Hub calls this itself for a workflow notice with new_thread. No trigger grants it,
        // so the model never sees the tool.
        type: SLACK_NOTICE_NEW_THREAD_OUTPUT_TYPE,
        tool: noticeNewThreadOutputTool,
        available: outputContextProvider("slack"),
        execute: createSlackNoticeNewThreadExecutor({ client: bot }),
      },
      {
        type: SLACK_READ_MESSAGES_OUTPUT_TYPE,
        tool: readSlackMessagesTool,
        available: outputContextProvider("slack"),
        execute: createSlackReadMessagesExecutor({
          reader: createSlackMessageReader(database, options.fetch),
        }),
      },
      {
        // The trigger fixes the connection and channel, so any trigger source can post.
        type: SLACK_POST_OUTPUT_TYPE,
        tool: slackPostTool,
        execute: createSlackPostExecutor({
          client: bot,
          findConnection: async (organizationId, slug) =>
            (await database.organizationConnectionUsage(organizationId)).slack.find(
              (candidate) => candidate.slug === slug,
            ),
        }),
      },
      ...SLACK_AGENT_OUTPUT_TYPES.map((type) => ({
        type,
        tool: slackAgentTool(type),
        available: slackAgentOutputAvailable,
        execute: createSlackAgentExecutor(bot, type, {
          // The closing reaction reads this from the execution, so one write here is
          // all the outcome needs until the boundary hook runs.
          recordOutcome: async (executionId, outcome) => {
            await database.setAgentExecutionReactionState(
              executionId,
              outcomeReactionState(outcome),
            );
          },
        }),
      })),
    ],
    requests: slackRequests(events),
    attachment: { provider: "slack", resolve: createSlackAttachmentResolver(bot) },
    slackDelivery: { status: () => events.status(), retry: () => events.retry() },
    slackNames: bot,
  };
}

/**
 * Reads Slack with the bot token of the workspace that owns the execution.
 *
 * The token stays on Hub's side: only parsed channels and messages come back.
 *
 * @param database - Slack connection lookup
 * @param fetch - HTTP client. Tests pass a fake; the server uses `fetch`
 * @returns Channel list and history calls
 */
function createSlackMessageReader(
  database: Database,
  request: typeof fetch | undefined,
): SlackMessageReader {
  const calls = request === undefined ? {} : { request };

  async function tokenForWorkspace(organizationId: string, teamId: string): Promise<string> {
    const binding = await database.findSlackConnectionForOrganization(organizationId, teamId);
    if (binding?.organizationId !== organizationId || binding.botAccessToken === undefined) {
      throw new SlackReadMessagesError(
        "Não consegui ler o canal porque o workspace do Slack não está conectado.",
      );
    }
    return binding.botAccessToken;
  }

  return {
    async listChannels({ organizationId, teamId }) {
      return listSlackMemberChannels(
        await tokenForWorkspace(organizationId, teamId),
        calls.request,
      );
    },
    async readHistory({ organizationId, teamId, channelId, limit }) {
      return readSlackChannelHistory(
        await tokenForWorkspace(organizationId, teamId),
        channelId,
        limit,
        calls.request,
      );
    },
    async readThread({ organizationId, teamId, channelId, threadTs, limit }) {
      return readSlackThreadReplies(
        await tokenForWorkspace(organizationId, teamId),
        channelId,
        threadTs,
        limit,
        calls.request,
      );
    },
  };
}

function slackRequests(events: SlackEventSource): ProviderRequestRegistration[] {
  return [
    ...(events.request === undefined ? [] : [{ name: "slack.events", handle: events.request }]),
    ...(events.interactivity === undefined
      ? []
      : [{ name: "slack.interactivity", handle: events.interactivity }]),
  ];
}

function slackSocketOptions(
  options: Pick<CreateSlackRegistrationOptions, "socket">,
): Pick<Parameters<typeof createSlackEventSource>[0], "socket"> {
  return options.socket === undefined ? {} : { socket: options.socket };
}

async function findSlackBindingForOrganization(
  database: Database,
  organizationId: string,
  teamId: string,
): Promise<SlackConnectionRecord | undefined> {
  const binding = await database.findSlackConnectionForOrganization(organizationId, teamId);
  // Listing channels is an editor feature. A workspace can still receive and reply without it.
  return binding?.organizationId === organizationId && hasSlackDispatchScopes(binding.scopes)
    ? binding
    : undefined;
}

function emptySlackRegistration(
  options: Pick<CreateSlackRegistrationOptions, "database" | "auth" | "applicationBaseUrl">,
): ProviderRegistration {
  const connection =
    options.database === null || options.auth === null
      ? slackConnectionStatus(false)
      : createSlackConnection(
          {
            database: options.database,
            auth: options.auth,
            applicationBaseUrl: options.applicationBaseUrl,
            callbackOrigin: options.applicationBaseUrl,
            configurationVersion: 0,
            configuration: {
              transport: "webhook",
              appId: "unconfigured",
              clientId: "unconfigured",
              clientSecret: "unconfigured",
              signingSecret: "unconfigured",
            },
            expectedConfigurationVersion: undefined,
            activateConfiguration: false,
            onVerifiedInstallation: undefined,
          },
          undefined,
          false,
        );
  return {
    connection,
    triggerProviders: [],
    sources: [],
    outputs: [],
    requests: [],
  };
}

function slackConnectionStatus(
  configured: boolean,
  transport?: "socket" | "webhook",
): ProviderConnectionRegistration {
  return {
    name: "slack",
    status: (connections) => slackStatus(configured, transport, connections.slack),
    actions: {},
  };
}

function createSlackConnection(
  options: SlackConnectionOptions,
  client: SlackConnectionClient | undefined,
  configured: boolean,
): ProviderConnectionRegistration {
  const start = async (request: Request): Promise<Response> => {
    const rejected = options.auth.rejectCookieMutation(request);
    if (rejected !== undefined) return rejected;
    try {
      const access = await manageConnectionAccess(options.auth, options.database, request);
      if (!configured || client === undefined) {
        return Response.json({ error: "provider_not_configured" }, { status: 409 });
      }
      const authority = connectionAccess(access);
      const state = beginConnectionState(request, authority.sessionId);
      await options.database.startConnectionAttempt({
        provider: "slack",
        stateVerifier: stateHash(state),
        access: authority,
        lifetimeMinutes: CONNECTION_ATTEMPT_LIFETIME_MINUTES,
        callbackOrigin: options.callbackOrigin,
        configurationVersion: options.configurationVersion,
        providerApplicationId: options.configuration.appId,
        configurationSnapshot: { provider: "slack", ...options.configuration },
        expectedConfigurationVersion: options.expectedConfigurationVersion ?? null,
        activateConfiguration: options.activateConfiguration,
      });
      return Response.json({ url: client.authorizationUrl(state) });
    } catch (error) {
      return connectionActionFailure(error, "slack", "start");
    }
  };

  const disconnect = async (request: Request): Promise<Response> => {
    const rejected = options.auth.rejectCookieMutation(request);
    if (rejected !== undefined) return rejected;
    try {
      const access = await manageConnectionAccess(options.auth, options.database, request);
      const disconnected = await options.database.disconnectConnection(
        "slack",
        requiredConnectionId(request),
        connectionAccess(access),
      );
      if (disconnected.provider === "slack" && disconnected.botAccessToken !== undefined) {
        void client?.revoke(disconnected.botAccessToken).catch((error: unknown) => {
          reportFailure(
            error,
            {
              operation: "connection.disconnect.cleanup",
              component: "connections",
              provider: "slack",
            },
            { kind: "internal" },
          );
        });
      }
      return Response.json({ disconnected: true });
    } catch (error) {
      return connectionActionFailure(error, "slack", "disconnect");
    }
  };

  const reauthorize = async (request: Request): Promise<Response> => {
    const rejected = options.auth.rejectCookieMutation(request);
    if (rejected !== undefined) return rejected;
    if (!configured) {
      return Response.json({ error: "provider_not_configured" }, { status: 409 });
    }
    try {
      const access = await manageConnectionAccess(options.auth, options.database, request);
      const connectionId = requiredConnectionId(request);
      const saved = (
        await options.database.organizationConnectionUsage(access.tenant.organization.id)
      ).slack.find((connection) => connection.id === connectionId);
      if (saved === undefined) {
        return Response.json({ error: "not_found" }, { status: 404 });
      }
      if (options.configuration.transport === "webhook") return start(request);
      const grant = await readSlackBotGrant(
        saved.botAccessToken,
        options.fetch === undefined ? {} : { fetch: options.fetch },
      );
      if (!grant.ok) {
        return Response.json(
          {
            error: grant.reason === "rejected" ? "credentials_rejected" : "connection_unavailable",
          },
          { status: grant.reason === "rejected" ? 409 : 503 },
        );
      }
      if (grant.teamId !== saved.teamId) {
        return Response.json({ error: "workspace_mismatch" }, { status: 409 });
      }
      await options.database.updateSlackConnectionGrant({
        connectionId: saved.id,
        organizationId: saved.organizationId,
        teamName: grant.teamName,
        botUserId: grant.botUserId,
        scopes: grant.scopes,
      });
      return Response.json({
        complete: hasRequiredSlackScopes(grant.scopes),
        teamName: grant.teamName,
      });
    } catch (error) {
      return connectionActionFailure(error, "slack", "reauthorize");
    }
  };

  return {
    name: "slack",
    status: (connections) =>
      slackStatus(configured, options.configuration.transport, connections.slack),
    actions: {
      start,
      disconnect,
      reauthorize,
      callback: (request) => completeAuthorization(options, client, request),
    },
  };
}

async function completeAuthorization(
  options: SlackConnectionOptions,
  client: SlackConnectionClient | undefined,
  request: Request,
): Promise<Response> {
  const url = new URL(request.url);
  const state = url.searchParams.get("state");
  const code = url.searchParams.get("code");
  if (state !== null && code === null && url.searchParams.get("error") === "access_denied") {
    return cancelledConnectionResult({
      auth: options.auth,
      database: options.database,
      request,
      provider: "slack",
      phase: "slack_authorization",
      state,
      applicationBaseUrl: options.applicationBaseUrl,
    });
  }
  if (state === null || code === null || client === undefined) {
    return connectionCallbackFailure({
      request,
      error: new SlackCallbackError(),
      provider: "slack",
      phase: "authorization",
      applicationBaseUrl: options.applicationBaseUrl,
      returnRoute: CONNECTIONS_RETURN_ROUTE,
    });
  }
  let returnRoute: string = CONNECTIONS_RETURN_ROUTE;
  let callbackOrigin = options.applicationBaseUrl;
  try {
    const access = await callbackConnectionAccess(options.auth, request);
    const attempt = await options.database.readConnectionAttempt({
      stateVerifier: stateHash(state),
      phase: "slack_authorization",
      access,
    });
    returnRoute = attempt.returnRoute;
    callbackOrigin = attempt.callbackOrigin;
    const installation = await client.exchangeCode(code);
    await client.verifyInstallation(installation);
    if (!hasRequiredSlackScopes(installation.scopes)) throw new SlackBotVerificationError();
    const binding = slackBinding(state, access, installation);
    if (attempt.activateConfiguration) {
      if (options.onVerifiedInstallation === undefined) {
        throw new Error("Slack installation handler unavailable");
      }
      await options.onVerifiedInstallation({
        configuration: attempt.configurationSnapshot,
        expectedConfigurationVersion: attempt.expectedConfigurationVersion ?? undefined,
        callbackOrigin: attempt.callbackOrigin,
        userId: attempt.userId,
        installation,
        binding,
      });
    } else {
      await options.database.bindSlackConnection(binding);
    }
    return connectionResult(callbackOrigin, attempt.returnRoute, "slack_connected", "slack");
  } catch (error) {
    if (error instanceof SlackBotVerificationError) {
      reportFailure(
        error,
        {
          operation: "connection.callback.bot_verification",
          component: "connections",
          provider: "slack",
        },
        { kind: "permissionMissing" },
      );
      return connectionResult(callbackOrigin, returnRoute, "slack_bot_failed", "slack");
    }
    return connectionCallbackFailure({
      request,
      error,
      provider: "slack",
      phase: "authorization",
      applicationBaseUrl: callbackOrigin,
      returnRoute,
    });
  }
}

class SlackCallbackError extends Error {
  readonly code = "invalidInput";
  constructor() {
    super("invalid Slack callback");
  }
}

function slackBinding(
  state: string,
  access: Awaited<ReturnType<typeof callbackConnectionAccess>>,
  installation: SlackInstallation,
): BindSlackConnectionInput {
  return {
    providerApplicationId: installation.appId,
    stateVerifier: stateHash(state),
    phase: "slack_authorization",
    access,
    ...installation,
  };
}

function slackStatus(
  configured: boolean,
  transport: "socket" | "webhook" | undefined,
  bindings: readonly SlackConnectionRecord[],
) {
  if (!configured || transport === undefined) return { status: "notConfigured" as const };
  if (bindings.length === 0) return { status: "disconnected" as const, transport };
  return bindings.some((binding) => !hasRequiredSlackScopes(binding.scopes))
    ? { status: "requiresReauthorization" as const, transport }
    : { status: "connected" as const, transport };
}
