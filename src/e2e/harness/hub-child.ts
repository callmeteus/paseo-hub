import { randomUUID } from "node:crypto";
import { createExecutionAuthority } from "../../execution-authority/index.js";
import { z } from "zod";
import { appendFile, writeFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { createHubApplication } from "../../app.js";
import { createPostgresTestRuntime } from "../../db/test-utils/runtime.js";
import { dump } from "js-yaml";
import {
  OutputExecutorRegistry,
  outputContextProvider,
  replyOutputTool,
} from "../../execution-capabilities/outputs.js";
import { createFetchServer } from "../../http/node-server.js";
import { loadBuiltStartServer } from "../../server/build.js";
import { createAuthServer } from "../../auth/server.js";
import { DaemonTriggerAuthenticator } from "../../auth/daemon-credentials.js";
import { PublicOrDaemonAuthenticator } from "../../auth/public-credentials.js";
import { composeEntitlements } from "../../auth/entitlements.js";
import { readInstanceAuthPolicy } from "../../auth/instance-policy.js";
import { OrganizationResources } from "../../organizations/resources.js";
import { parseProjectConfiguration, ProjectConfigurationStore } from "../../configuration/store.js";
import { hashTemplate, UNLIMITED_TEMPLATE } from "../../entitlements/catalog.js";
import { configurationBundleFixture } from "../../test-utils/configuration-bundle.js";
import { agentFailureNotice, missingBillingUrl } from "../../triggers/failure-notice.js";
import type { SlackBotClient } from "../../triggers/slack/client.js";
import { createSlackInteractivitySource } from "../../triggers/slack/interactivity.js";
import {
  noticeSlackElicitation,
  settleSlackElicitationCard,
  slackElicitationPoster,
} from "../../triggers/slack/elicitation.js";
import { bindElicitationCards, settleElicitationClick } from "../../mcp/elicitation/index.js";
import {
  SLACK_E2E_APP_ID,
  SLACK_E2E_CARD_TS,
  SLACK_E2E_CHANNEL_ID,
  SLACK_E2E_SIGNING_SECRET,
  SLACK_E2E_TEAM_ID,
} from "./slack-fixture.js";

const E2E_PROJECT_ID = "00000000-0000-4000-8000-000000000001";

/**
 * The Slack surface the child mounts. The bot client records every card instead
 * of calling Slack, and the interactivity source is the real intake, so a click
 * travels the same path a person's click does.
 */
function fakeSlackClient(outputFile: string): SlackBotClient {
  let sequence = 1;
  const record = (value: Record<string, unknown>): Promise<void> =>
    appendFile(outputFile, `${JSON.stringify(value)}\n`);
  const client = {
    async sendMessage(input: {
      organizationId: string;
      teamId: string;
      channelId: string;
      threadTs: string;
      content: string;
      blocks?: readonly Record<string, unknown>[];
    }) {
      const ts = `1700000000.0009${String(sequence++).padStart(2, "0")}`;
      await record({
        type: "slack_message",
        ts,
        teamId: input.teamId,
        channelId: input.channelId,
        threadTs: input.threadTs,
        text: input.content,
        blocks: input.blocks ?? [],
      });
      return { ok: true, ts, channel: input.channelId };
    },
    async updateMessage(input: {
      organizationId: string;
      teamId: string;
      channelId: string;
      messageTs: string;
      text: string;
      blocks: readonly Record<string, unknown>[];
    }) {
      await record({
        type: "slack_update",
        messageTs: input.messageTs,
        channelId: input.channelId,
        text: input.text,
        blocks: input.blocks,
      });
      return { ok: true };
    },
    async postEphemeral(input: {
      organizationId: string;
      teamId: string;
      channelId: string;
      userId: string;
      content: string;
    }) {
      await record({
        type: "slack_ephemeral",
        channelId: input.channelId,
        userId: input.userId,
        text: input.content,
      });
    },
    addReaction: async () => undefined,
    removeReaction: async () => undefined,
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return client as unknown as SlackBotClient;
}

async function main(): Promise<void> {
  const databaseUrl = requiredEnvironment("DATABASE_URL");
  const port = Number(requiredEnvironment("PORT"));
  const outputFile = requiredEnvironment("HUB_E2E_OUTPUT_FILE");
  const { database, runtime, locks } = await createPostgresTestRuntime(databaseUrl);
  const organizationId = "hub-e2e";
  await runtime.query(
    `insert into organization (id, name, slug) values ($1, $2, $3) on conflict (id) do nothing`,
    [organizationId, "Hub E2E", organizationId],
  );
  await runtime.query(
    `insert into organization_entitlements
       (organization_id, granted, overrides, plan_id, plan_version, stamped_at, updated_at)
     values ($1, $2::jsonb, '{}'::jsonb, null, $3, now(), now())
     on conflict (organization_id) do nothing`,
    [organizationId, JSON.stringify(UNLIMITED_TEMPLATE), hashTemplate(UNLIMITED_TEMPLATE)],
  );
  await runtime.query(
    `insert into "user" (id, name, email, email_verified)
     values ('hub-e2e', 'Hub E2E', 'hub-e2e@paseo.test', true)
     on conflict (id) do nothing`,
  );
  await runtime.query(
    `insert into member (id, organization_id, user_id, role)
     values ('hub-e2e-owner', $1, 'hub-e2e', 'owner')
     on conflict (id) do nothing`,
    [organizationId],
  );
  await runtime.query(
    `insert into projects (id, organization_id, name, slug, created_by_user_id)
     values ($1, $2, $3, $4, 'hub-e2e') on conflict (id) do nothing`,
    [E2E_PROJECT_ID, organizationId, "Default", "default"],
  );
  const configuration = new ProjectConfigurationStore(database, E2E_PROJECT_ID);
  const outputs = new OutputExecutorRegistry();
  outputs.register({
    type: "discord.reply",
    tool: replyOutputTool,
    available: outputContextProvider("discord"),
    execute: async (output) => {
      await appendFile(outputFile, `${JSON.stringify(output)}\n`);
    },
  });
  const entitlements = composeEntitlements(database, runtime);
  const auth = createAuthServer({
    database: runtime,
    locks,
    entitlements: entitlements.service,
    baseURL: requiredEnvironment("PASEO_HUB_APP_URL"),
    secret: requiredEnvironment("PASEO_HUB_AUTH_SECRET"),
    policy: readInstanceAuthPolicy(process.env),
  });
  await auth.initialize?.();
  const createdApiKey = await auth.apiKeys?.create(
    organizationId,
    "hub-e2e",
    "hub e2e automation",
    [
      "projects:read",
      "configuration:validate",
      "configuration:install",
      "runs:dispatch",
      "daemons:enroll",
    ],
  );
  if (createdApiKey === undefined) throw new Error("API key service unavailable");
  await writeFile(requiredEnvironment("HUB_E2E_MACHINE_KEY_FILE"), createdApiKey.secret, "utf8");
  const seededDaemonId = "00000000-0000-4000-8000-0000000000dd";
  let daemon = await database.findDaemonById(seededDaemonId);
  if (daemon === undefined) {
    await database.issueEnrollmentToken({
      id: "00000000-0000-4000-8000-0000000000ee",
      verifier: "hub-e2e-seed-daemon-token",
      organizationId,
      issuedByApiKeyId: createdApiKey.summary.id,
      expiresAt: new Date(Date.now() + 60 * 60_000),
      consumedAt: null,
    });
    const enrollment = await database.enrollDaemon({
      tokenVerifier: "hub-e2e-seed-daemon-token",
      daemonId: seededDaemonId,
      idempotencyKey: "hub-e2e-seed-daemon-idempotency",
      serverId: "hub-e2e-seed-server",
      daemonPublicKey: "hub-e2e-seed-public-key",
      credentialVerifier: "hub-e2e-seed-credential-verifier",
      permissions: ["hub.execute"],
      now: new Date(),
    });
    daemon = enrollment?.status === "slug_conflict" ? undefined : enrollment;
  }
  if (daemon === undefined) throw new Error("Hub E2E seed daemon enrollment failed");
  const config = await configuration.insertManualBundleRevision({
    files: configurationBundleFixture(
      dump({
        environments: [
          { name: "hub-e2e", kind: "daemon", daemon: daemon.slug, cwd: process.cwd() },
        ],
        triggers: [
          {
            name: "e2e-discord",
            on: "e2e.discord",
            max_runtime: "2h",
            filters: { from_users: ["phase-five-operator"] },
            steps: [
              {
                id: "e2e-step",
                environment: "hub-e2e",
                max_runtime: "1h",
                idle_timeout: "5m",
                agent: { provider: "hub-e2e" },
                prompt: [{ text: "Deploy mcp-capability for phase-five-operator" }],
              },
            ],
          },
        ],
      }),
    ),
    userId: "hub-e2e",
    sourceEvidence: { kind: "harness-seed", userId: "hub-e2e" },
  });
  await configuration.activate(config.id);
  const slackBot = fakeSlackClient(outputFile);
  bindElicitationCards("slack", slackElicitationPoster(slackBot));
  const slackInteractivity = createSlackInteractivitySource({
    appId: SLACK_E2E_APP_ID,
    signingSecret: SLACK_E2E_SIGNING_SECRET,
    accept: () => Promise.reject(new Error("an elicitation click is not a provider event")),
    settleElicitation: async (input) => {
      const settled = await settleElicitationClick({
        requestId: input.requestId,
        decision: input.decision,
        actor: input.actor,
      });
      if (settled === undefined) return;
      // A click the policy refused leaves the card alone: no line, just the notice.
      if (settled.line.length > 0) {
        await settleSlackElicitationCard(slackBot, {
          target: settled.target,
          messageTs: settled.messageTs,
          text: settled.text,
          title: settled.title,
          body: settled.body,
          line: settled.line,
        });
      }
      if (settled.notice !== undefined) {
        await noticeSlackElicitation(slackBot, {
          target: settled.target,
          userId: input.actor.id,
          text: settled.notice,
        });
      }
    },
  });
  const resources = new OrganizationResources(database);
  const executionAuthority = createExecutionAuthority({
    database,
    connectionsForProject: () => async () => {
      throw new Error("Unexpected E2E connection value");
    },
    isExecutionActive: async (id) => {
      const execution = await database.findAgentExecutionById(id);
      return execution?.status === "running" || execution?.status === "spawning";
    },
    githubAuthority: {
      mint: async () => {
        const token = randomUUID();
        await appendFile(
          `${outputFile}.authority`,
          `${JSON.stringify({ action: "mint", token })}\n`,
        );
        return { token, expiresAt: Date.now() + 3600_000, botUserId: 123, botLogin: "paseo[bot]" };
      },
      revoke: async (token) => {
        await appendFile(
          `${outputFile}.authority`,
          `${JSON.stringify({ action: "revoke", token })}\n`,
        );
      },
    },
  });
  const application = createHubApplication({
    database,
    executionAuthority,
    entitlements: entitlements.service,
    publicApi:
      auth.publicCredentials === undefined
        ? { status: "unavailable" }
        : {
            status: "enabled",
            authenticator: new PublicOrDaemonAuthenticator(
              auth.publicCredentials,
              new DaemonTriggerAuthenticator(database),
            ),
          },
    outputRegistry: outputs,
    providers: [
      {
        name: "slack",
        eventNames: ["e2e.slack"],
        async match(trigger) {
          const activeConfiguration = await database.findActiveProjectConfiguration(E2E_PROJECT_ID);
          const compiledConfiguration =
            activeConfiguration === undefined
              ? undefined
              : parseProjectConfiguration(activeConfiguration);
          const dispatchDaemon = (
            await database.listDaemonsForOrganization(trigger.organizationId)
          )[0];
          if (
            dispatchDaemon === undefined ||
            activeConfiguration === undefined ||
            compiledConfiguration === undefined
          )
            return [];
          return [
            {
              triggerName: "e2e-slack",
              triggerContext: {
                provider: "slack",
                slack: {
                  trigger_message: {
                    teamId: SLACK_E2E_TEAM_ID,
                    channelId: SLACK_E2E_CHANNEL_ID,
                    messageTs: SLACK_E2E_CARD_TS,
                    thread: null,
                    author: { id: "phase-five-operator" },
                  },
                },
                locale: "pt-BR",
              },
              outputContext: {
                provider: "slack",
                organizationId,
                teamId: SLACK_E2E_TEAM_ID,
                channelId: SLACK_E2E_CHANNEL_ID,
                threadTs: SLACK_E2E_CARD_TS,
                messageTs: SLACK_E2E_CARD_TS,
                locale: "pt-BR",
              },
              configurationRevisionId: activeConfiguration.id,
              projectId: E2E_PROJECT_ID,
              hubConfig: compiledConfiguration,
              conversation: { key: "e2e:slack-elicitation", label: "Slack thread" },
              invocation: {
                status: "accepted",
                prompt: "Deploy mcp-elicitation for phase-five-operator",
                inputs: {},
              },
            },
          ];
        },
      },
      {
        name: "discord",
        eventNames: ["e2e.discord"],
        async match(trigger) {
          const payload = z.object({ conversation: z.string().optional() }).parse(trigger.payload);
          const activeConfiguration = await database.findActiveProjectConfiguration(E2E_PROJECT_ID);
          const compiledConfiguration =
            activeConfiguration === undefined
              ? undefined
              : parseProjectConfiguration(activeConfiguration);
          const dispatchDaemon = (
            await database.listDaemonsForOrganization(trigger.organizationId)
          )[0];
          if (
            dispatchDaemon === undefined ||
            activeConfiguration === undefined ||
            compiledConfiguration === undefined
          )
            return [];
          return [
            {
              triggerName: "e2e-discord",
              triggerContext: { provider: "discord", deliveryId: trigger.deliveryId },
              outputContext: {
                provider: "discord",
                guildId: "guild-original",
                channelId: "channel-original",
                threadId: payload.conversation ?? "thread-original",
                messageId:
                  payload.conversation === undefined ? "message-original" : trigger.deliveryId,
              },
              configurationRevisionId: activeConfiguration.id,
              projectId: E2E_PROJECT_ID,
              hubConfig: compiledConfiguration,
              conversation:
                payload.conversation === undefined
                  ? null
                  : { key: `e2e:${payload.conversation}`, label: payload.conversation },
              invocation: {
                status: "accepted",
                prompt: "Deploy mcp-capability for phase-five-operator",
                inputs: {},
              },
            },
          ];
        },
        // There is no Discord bot in this process, so the notice the real
        // provider would post in the thread is recorded for the suite instead.
        async onAgentExecutionFailed(triggerContext, _outputContext, reason) {
          const deliveryId = z
            .object({ deliveryId: z.string().optional() })
            .parse(triggerContext).deliveryId;
          const text = await agentFailureNotice(reason, organizationId, missingBillingUrl, {
            locale: undefined,
          }).catch(() => reason);
          await appendFile(
            outputFile,
            `${JSON.stringify({ type: "conversation_notice", deliveryId, text })}\n`,
          );
          return null;
        },
      },
    ],
    publicBaseUrl: requiredEnvironment("PASEO_HUB_APP_URL"),
    completionTokenSecret: requiredEnvironment("PASEO_HUB_AUTH_SECRET"),
    browserOrganizationAccess: auth,
  });
  const hub = application.hub;
  await hub.start();
  const start = await loadBuiltStartServer();
  await start.startApplication(() => ({
    hub,
    operations: application.operations,
    publicApi: application.publicApi,
    resources,
    billing: null,
    projectDashboard: null,
    usageDashboard: null,
    operatorConsole: null,
    providerApplications: null,
    automationSync: null,
    testTriggerRoutes: true,
    auth: (request) => auth.handle(request),
    browserAccount: (request) => auth.browserAccount!(request),
    signInEmail: (data, headers) => auth.signInEmail!(data, headers),
    signUpEmail: (data, headers) => auth.signUpEmail!(data, headers),
    signOut: (headers) => auth.signOut!(headers),
    organizationResources: (request) => auth.resources(request, resources),
    connectionStatus: () =>
      Promise.resolve(Response.json({ error: "provider_not_configured" }, { status: 409 })),
    connectionAction: () =>
      Promise.resolve(Response.json({ error: "provider_not_configured" }, { status: 409 })),
    connectionHandoff: () => Promise.resolve(Response.json({ path: null })),
    webhook: () => Promise.resolve(new Response("Not Found", { status: 404 })),
    billingWebhook: () => Promise.resolve(new Response("Not Found", { status: 404 })),
    billingPlans: () => Promise.resolve(null),
    billingConfigured: () => false,
    billingOverview: () => Promise.reject(new Error("billing is not configured")),
    billingCheckout: () => Promise.reject(new Error("billing is not configured")),
    billingPortal: () => Promise.reject(new Error("billing is not configured")),
    providerRequest: (name, request) =>
      name === "slack.interactivity"
        ? slackInteractivity.handle(request)
        : Promise.resolve(new Response("Not Found", { status: 404 })),
    async stop() {
      await hub?.stop();
      await auth.close();
      await entitlements.close();
    },
  }));
  const server = createFetchServer((request) => start.default.fetch(request));
  server.on("upgrade", (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    void hub?.handleUpgrade?.(request, socket, head);
  });
  server.listen(port, "127.0.0.1");

  async function shutdown(): Promise<void> {
    const failures: unknown[] = [];
    const listenerClosed = new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await attempt(() => hub?.stop(), failures);
    await attempt(() => auth.close(), failures);
    await attempt(() => entitlements.close(), failures);
    if ("closeIdleConnections" in server) server.closeIdleConnections();
    if ("closeAllConnections" in server) server.closeAllConnections();
    await attempt(() => listenerClosed, failures);
    await attempt(() => database.close(), failures);
    if (failures.length > 0) throw new AggregateError(failures, "Hub child shutdown failed");
  }

  const stop = () =>
    void shutdown().then(
      () => process.exit(0),
      (error: unknown) => {
        process.stderr.write(
          `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
        );
        process.exit(1);
      },
    );
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}

async function attempt(operation: () => Promise<unknown> | undefined, failures: unknown[]) {
  try {
    await operation();
  } catch (error) {
    failures.push(error);
  }
}

function requiredEnvironment(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

main().catch((error) => {
  process.stderr.write(
    `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
  );
  process.exit(1);
});
