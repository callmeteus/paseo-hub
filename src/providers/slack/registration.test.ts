import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { z } from "zod";
import type { OrganizationAccessValue } from "../../auth/organization-access.js";
import type { AuthServer } from "../../auth/server.js";
import { createMemoryDatabase } from "../../db/memory.js";
import type {
  BindSlackConnectionInput,
  ConnectionAttemptRecord,
  StartConnectionAttemptInput,
} from "../../db/types.js";
import { OutputExecutorRegistry } from "../../execution-capabilities/outputs.js";
import type { SlackBotClient } from "../../triggers/slack/client.js";
import {
  SLACK_REQUIRED_BOT_SCOPES,
  SlackBotVerificationError,
  type SlackConnectionClient,
  type SlackInstallation,
} from "./client.js";
import { createSlackRegistration, SLACK_OUTPUT_TYPES } from "./index.js";

function requestUrl(input: string | URL | Request): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

describe("Slack registration", () => {
  it("constructs the complete webhook slice and starts OAuth with a protected state", async () => {
    const callback = callbackDatabase();
    const database = callback.database;
    let attempt: StartConnectionAttemptInput | undefined;
    database.startConnectionAttempt = (input) => {
      attempt = input;
      return Promise.resolve();
    };
    const bot = new SlackBotFake();
    const registration = createSlackRegistration({
      database,
      auth: new RegistrationAuth(),
      applicationBaseUrl: "https://hub.test",
      publicBaseUrl: "https://hub.test",
      configuration: slackConfiguration(),
      configurationVersion: 3,
      expectedConfigurationVersion: 2,
      activateConfiguration: true,
      connectionClient: new SlackConnectionFake(),
      botClient: bot,
    });

    assert.equal(registration.connection.name, "slack");
    assert.equal(registration.slackNames, bot);
    assert.equal(registration.sources.length, 1);
    assert.equal(registration.triggerProviders.length, 1);
    assert.deepEqual(
      registration.outputs.map((output) => output.type),
      [
        "slack.reply",
        "slack.react",
        "slack.outcome_reaction",
        "slack.notice_new_thread",
        "slack.read_messages",
        "slack.post",
        "slack.agent.stage",
        "slack.agent.tool",
        "slack.agent.say",
        "slack.agent.finish",
        "slack.agent.fail",
        "slack.agent.outcome",
        "slack.agent.title",
        "slack.agent.prompts",
      ],
    );
    // A hosted Slack app exposes only the declared list, so it has to name every output.
    assert.deepEqual(
      registration.outputs.map((output) => output.type),
      SLACK_OUTPUT_TYPES,
    );
    assert.deepEqual(
      registration.requests.map((request) => request.name),
      ["slack.events", "slack.interactivity"],
    );

    const response = await registration.connection.actions["start"]!(
      new Request("https://hub.test/start?organizationSlug=org", { method: "POST" }),
    );
    assert.equal(response.status, 200);
    assert.equal(attempt?.provider, "slack");
    assert.equal(attempt?.configurationVersion, 3);
    assert.equal(attempt?.callbackOrigin, "https://hub.test");
    assert.deepEqual(attempt?.configurationSnapshot, {
      provider: "slack",
      ...slackConfiguration(),
    });
    assert.equal(attempt?.expectedConfigurationVersion, 2);
    assert.equal(attempt?.activateConfiguration, true);
    const body = z.object({ url: z.string() }).parse(await response.json());
    const state = new URL(body.url).searchParams.get("state");
    assert(state !== null && state.length > 20);
    assert.notEqual(attempt?.stateVerifier, state);
  });

  it("does not construct partial behavior when app configuration is absent", () => {
    const registration = createSlackRegistration({
      database: createMemoryDatabase(),
      auth: new RegistrationAuth(),
      applicationBaseUrl: "https://hub.test",
      publicBaseUrl: "https://hub.test",
      configuration: null,
    });
    assert.deepEqual(
      registration.connection.status({ github: [], discord: [], slack: [], linear: [] }),
      {
        status: "notConfigured",
      },
    );
    assert.deepEqual(registration.sources, []);
    assert.deepEqual(registration.outputs, []);
    assert.deepEqual(registration.requests, []);
  });

  it("verifies the returned bot before activating and binding the workspace", async () => {
    const callback = callbackDatabase();
    const database = callback.database;
    const client = new CompletingSlackConnectionFake();
    let activated = false;
    const registration = createSlackRegistration({
      database,
      auth: new RegistrationAuth(),
      applicationBaseUrl: "https://hub.test",
      publicBaseUrl: "https://callback.test",
      configuration: slackConfiguration(),
      connectionClient: client,
      botClient: new SlackBotFake(),
      configurationVersion: 1,
      activateConfiguration: true,
      onVerifiedInstallation: async (input) => {
        assert.equal(client.verified, true);
        assert.deepEqual(input.configuration, { provider: "slack", ...slackConfiguration() });
        assert.equal(input.callbackOrigin, "https://callback.test");
        assert.equal(input.installation.teamName, "Acme");
        await database.bindSlackConnection(input.binding);
        activated = true;
      },
    });
    const start = await registration.connection.actions["start"]!(
      new Request("https://hub.test/start?organizationSlug=org", { method: "POST" }),
    );
    const state = new URL(
      z.object({ url: z.string() }).parse(await start.json()).url,
    ).searchParams.get("state");
    assert(state !== null);

    const response = await registration.connection.actions["callback"]!(
      new Request(`https://hub.test/callback?state=${state}&code=accepted`),
    );

    assert.equal(activated, true);
    assert.equal(
      response.headers.get("location"),
      "https://callback.test/o/org/connections?app=slack&result=slack_connected",
    );
    assert.equal(callback.boundInstallation?.teamName, "Acme");
  });

  it("does not activate or bind Slack when the returned bot token fails", async () => {
    const callback = callbackDatabase();
    const database = callback.database;
    const client = new CompletingSlackConnectionFake(true);
    let activated = false;
    const registration = createSlackRegistration({
      database,
      auth: new RegistrationAuth(),
      applicationBaseUrl: "https://hub.test",
      publicBaseUrl: "https://callback.test",
      configuration: slackConfiguration(),
      connectionClient: client,
      botClient: new SlackBotFake(),
      activateConfiguration: true,
      onVerifiedInstallation: () => {
        activated = true;
        return Promise.resolve();
      },
    });
    const start = await registration.connection.actions["start"]!(
      new Request("https://hub.test/start?organizationSlug=org", { method: "POST" }),
    );
    const state = new URL(
      z.object({ url: z.string() }).parse(await start.json()).url,
    ).searchParams.get("state");
    assert(state !== null);

    const response = await registration.connection.actions["callback"]!(
      new Request(`https://hub.test/callback?state=${state}&code=accepted`),
    );

    assert.equal(activated, false);
    assert.equal(
      response.headers.get("location"),
      "https://callback.test/o/org/connections?app=slack&result=slack_bot_failed",
    );
    assert.equal(callback.boundInstallation, undefined);
  });

  it("rejects a new installation that did not grant every required bot scope", async () => {
    const callback = callbackDatabase();
    const client = new CompletingSlackConnectionFake(false, ["app_mentions:read", "chat:write"]);
    let activated = false;
    const registration = createSlackRegistration({
      database: callback.database,
      auth: new RegistrationAuth(),
      applicationBaseUrl: "https://hub.test",
      publicBaseUrl: "https://callback.test",
      configuration: slackConfiguration(),
      connectionClient: client,
      botClient: new SlackBotFake(),
      activateConfiguration: true,
      onVerifiedInstallation: () => {
        activated = true;
        return Promise.resolve();
      },
    });
    const start = await registration.connection.actions["start"]!(
      new Request("https://hub.test/start?organizationSlug=org", { method: "POST" }),
    );
    const state = new URL(
      z.object({ url: z.string() }).parse(await start.json()).url,
    ).searchParams.get("state");
    assert(state !== null);

    const response = await registration.connection.actions["callback"]!(
      new Request(`https://hub.test/callback?state=${state}&code=accepted`),
    );

    assert.equal(activated, false);
    assert.equal(callback.boundInstallation, undefined);
    assert.equal(
      response.headers.get("location"),
      "https://callback.test/o/org/connections?app=slack&result=slack_bot_failed",
    );
  });

  it("does not publish configuration when the durable workspace bind fails", async () => {
    const callback = callbackDatabase();
    callback.database.bindSlackConnection = () => Promise.reject(new Error("bind failed"));
    let published = false;
    const registration = createSlackRegistration({
      database: callback.database,
      auth: new RegistrationAuth(),
      applicationBaseUrl: "https://hub.test",
      publicBaseUrl: "https://callback.test",
      configuration: slackConfiguration(),
      connectionClient: new CompletingSlackConnectionFake(),
      botClient: new SlackBotFake(),
      activateConfiguration: true,
      onVerifiedInstallation: async (input) => {
        await callback.database.bindSlackConnection(input.binding);
        published = true;
      },
    });
    const start = await registration.connection.actions["start"]!(
      new Request("https://hub.test/start?organizationSlug=org", { method: "POST" }),
    );
    const state = new URL(
      z.object({ url: z.string() }).parse(await start.json()).url,
    ).searchParams.get("state");
    assert(state !== null);

    await registration.connection.actions["callback"]!(
      new Request(`https://hub.test/callback?state=${state}&code=accepted`),
    );

    assert.equal(published, false);
  });

  it("returns a trusted callback result when the operator cancels at Slack", async () => {
    const callback = callbackDatabase();
    const registration = createSlackRegistration({
      database: callback.database,
      auth: new RegistrationAuth(),
      applicationBaseUrl: "https://hub.test",
      publicBaseUrl: "https://callback.test",
      configuration: slackConfiguration(),
      connectionClient: new CompletingSlackConnectionFake(),
      botClient: new SlackBotFake(),
    });
    const start = await registration.connection.actions["start"]!(
      new Request("https://hub.test/start?organizationSlug=org", { method: "POST" }),
    );
    const state = new URL(
      z.object({ url: z.string() }).parse(await start.json()).url,
    ).searchParams.get("state");
    assert(state !== null);

    const response = await registration.connection.actions["callback"]!(
      new Request(`https://hub.test/callback?state=${state}&error=access_denied`),
    );

    assert.equal(
      response.headers.get("location"),
      "https://callback.test/o/org/connections?app=slack&result=slack_cancelled",
    );
    assert.equal(callback.boundInstallation, undefined);
  });

  it("reauthorizes a Socket Mode workspace from the bot token Hub already saved", async () => {
    const connectionId = "11111111-1111-4111-8111-111111111111";
    const database = createMemoryDatabase({
      memberships: [
        {
          userId: "user",
          organizationId: "org",
          organizationName: "Org",
          organizationSlug: "org",
          membershipId: "membership",
          role: "owner",
        },
      ],
      slackConnections: [
        {
          id: connectionId,
          organizationId: "org",
          slug: "slack-t0959u3jjtb",
          teamId: "T0959U3JJTB",
          teamName: "Old name",
          botUserId: "UBOT",
          botAccessToken: "xoxb-secret",
          scopes: ["chat:write"],
          providerApplicationId: "A1",
        },
      ],
    });
    const registration = createSlackRegistration({
      database,
      auth: new RegistrationAuth(),
      applicationBaseUrl: "https://hub.test",
      publicBaseUrl: "https://hub.test",
      configuration: { transport: "socket", appId: "A1", appToken: "xapp-token" },
      fetch: async (input, init) => {
        const url = requestUrl(input);
        assert.equal(url, "https://slack.com/api/auth.test");
        assert.equal(new Headers(init?.headers).get("authorization"), "Bearer xoxb-secret");
        return new Response(
          JSON.stringify({
            ok: true,
            team_id: "T0959U3JJTB",
            team: "Even Tecnologia",
            user_id: "UBOT",
          }),
          { headers: { "x-oauth-scopes": SLACK_REQUIRED_BOT_SCOPES.join(",") } },
        );
      },
    });
    const stored = (await database.organizationConnectionUsage("org")).slack[0];
    assert.ok(stored);
    assert.deepEqual(registration.connection.status(bindings(stored)), {
      status: "requiresReauthorization",
      transport: "socket",
    });

    const response = await registration.connection.actions["reauthorize"]!(
      new Request(
        `https://hub.test/reauthorize?organizationSlug=org&connectionId=${connectionId}`,
        { method: "POST" },
      ),
    );
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { complete: true, teamName: "Even Tecnologia" });
    const saved = (await database.organizationConnectionUsage("org")).slack[0];
    if (saved === undefined) throw new Error("missing slack connection");
    assert.equal(saved.teamName, "Even Tecnologia");
    assert.deepEqual(registration.connection.status(bindings(saved)), {
      status: "connected",
      transport: "socket",
    });
  });

  it("surfaces legacy Slack installations that need the expanded grant", () => {
    const registration = createSlackRegistration({
      database: createMemoryDatabase(),
      auth: null,
      applicationBaseUrl: "https://hub.test",
      publicBaseUrl: "https://hub.test",
      configuration: slackConfiguration(),
    });
    assert.deepEqual(
      registration.connection.status({
        github: [],
        discord: [],
        slack: [
          {
            id: "slack-connection",
            organizationId: "org",
            slug: "slack-workspace",
            teamId: "T1",
            teamName: "Workspace",
            botUserId: "UBOT",
            botAccessToken: "token",
            scopes: [],
            providerApplicationId: "A1",
          },
        ],
        linear: [],
      }),
      { status: "requiresReauthorization", transport: "webhook" },
    );
  });

  it("does not lend a rebound workspace token to an older organization execution", async () => {
    const database = createMemoryDatabase();
    database.findSlackConnectionForOrganization = () =>
      Promise.resolve({
        id: "slack-connection",
        organizationId: "org-b",
        slug: "slack-workspace",
        teamId: "T1",
        teamName: "Workspace",
        botUserId: "UBOT-B",
        botAccessToken: "token-b",
        providerApplicationId: "A1",
        scopes: [...SLACK_REQUIRED_BOT_SCOPES],
      });
    const requests: string[] = [];
    const registration = createSlackRegistration({
      database,
      auth: null,
      applicationBaseUrl: "https://hub.test",
      publicBaseUrl: "https://hub.test",
      configuration: slackConfiguration(),
      fetch: async (_input, init) => {
        requests.push(new Headers(init?.headers).get("authorization") ?? "");
        return slackPostMessageResponse(init);
      },
    });
    const reply = registration.outputs[0]?.execute;
    assert(reply !== undefined);
    const context = {
      provider: "slack",
      teamId: "T1",
      channelId: "C1",
      threadTs: "1.1",
      messageTs: "1.1",
    };

    await assert.rejects(() =>
      reply({
        agentExecutionId: "old-org-a-execution",
        toolType: "slack.reply",
        args: { content: "old reply" },
        outputContext: { ...context, organizationId: "org-a" },
      }),
    );
    assert.deepEqual(requests, []);

    await reply({
      agentExecutionId: "new-org-b-execution",
      toolType: "slack.reply",
      args: { content: "new reply" },
      outputContext: { ...context, organizationId: "org-b" },
    });
    assert.deepEqual(requests, ["Bearer token-b"]);
  });

  it("replies when the workspace is missing only the channel-list scopes", async () => {
    const requests: string[] = [];
    const registration = slackReplyRegistration(
      SLACK_REQUIRED_BOT_SCOPES.filter(
        (scope) => scope !== "channels:read" && scope !== "groups:read",
      ),
      requests,
    );
    const reply = registration.outputs[0]?.execute;
    assert(reply !== undefined);

    await reply({
      agentExecutionId: "execution",
      toolType: "slack.reply",
      args: { content: "reply" },
      outputContext: slackReplyContext(),
    });

    assert.deepEqual(requests, ["Bearer token"]);
  });

  it("does not reply when the workspace cannot post messages", async () => {
    const requests: string[] = [];
    const registration = slackReplyRegistration(
      SLACK_REQUIRED_BOT_SCOPES.filter((scope) => scope !== "chat:write"),
      requests,
    );
    const reply = registration.outputs[0]?.execute;
    assert(reply !== undefined);

    await assert.rejects(
      () =>
        reply({
          agentExecutionId: "execution",
          toolType: "slack.reply",
          args: { content: "reply" },
          outputContext: slackReplyContext(),
        }),
      /not connected/u,
    );
    assert.deepEqual(requests, []);
  });

  it("offers slack.post to a scheduled run and posts to the channel the trigger fixed", async () => {
    const database = createMemoryDatabase({
      slackConnections: [
        {
          id: "11111111-1111-4111-8111-111111111111",
          organizationId: "org",
          slug: "slack-t0959u3jjtb",
          teamId: "T0959U3JJTB",
          teamName: "Acme",
          botUserId: "UBOT",
          botAccessToken: "xoxb-secret",
          scopes: [...SLACK_REQUIRED_BOT_SCOPES],
          providerApplicationId: "A1",
        },
      ],
    });
    const calls: { url: string; authorization: string | null; body: unknown }[] = [];
    const registration = createSlackRegistration({
      database,
      auth: null,
      applicationBaseUrl: "https://hub.test",
      publicBaseUrl: "https://hub.test",
      configuration: slackConfiguration(),
      fetch: async (input, init) => {
        calls.push({
          url: requestUrl(input),
          authorization: new Headers(init?.headers).get("authorization"),
          body: JSON.parse(typeof init?.body === "string" ? init.body : "null"),
        });
        return Response.json({ ok: true, channel: "C0BTRPZ54H5", ts: "1700000001.000100" });
      },
    });
    const registry = new OutputExecutorRegistry();
    for (const output of registration.outputs) registry.register(output);
    const declaration = {
      type: "slack.post",
      max: 6,
      connection: "slack-t0959u3jjtb",
      channel: "C0BTRPZ54H5",
    };
    const scheduled = { provider: "schedule" };

    const materialized = registry.materialize(
      [declaration, { type: "slack.reply", required: false }],
      scheduled,
    );
    assert.deepEqual(
      materialized.map((output) => [output.declaration.type, output.capability.tool.name]),
      [["slack.post", "post"]],
    );

    const result = await registry.execute({
      agentExecutionId: "scheduled-execution",
      organizationId: "org",
      toolType: "slack.post",
      args: { content: "# Weekly report" },
      outputContext: scheduled,
      triggerContext: { provider: "schedule" },
      declaration,
    });

    assert.deepEqual(calls, [
      {
        url: "https://slack.com/api/chat.postMessage",
        authorization: "Bearer xoxb-secret",
        body: { channel: "C0BTRPZ54H5", text: "*Weekly report*" },
      },
    ]);
    assert.match(String(result), /1700000001\.000100/u);
  });
});

function slackPostMessageResponse(init?: RequestInit): Response {
  const body = z
    .object({ channel: z.string().optional(), thread_ts: z.string().optional() })
    .parse(typeof init?.body === "string" ? JSON.parse(init.body) : {});
  const ts = "1700000002.000200";
  return Response.json({
    ok: true,
    channel: body.channel,
    ts,
    ...(body.thread_ts === undefined ? {} : { message: { ts, thread_ts: body.thread_ts } }),
  });
}

function slackReplyContext() {
  return {
    provider: "slack" as const,
    organizationId: "org",
    teamId: "T1",
    channelId: "C1",
    threadTs: "1.1",
    messageTs: "1.1",
  };
}

function slackReplyRegistration(scopes: readonly string[], requests: string[]) {
  const database = createMemoryDatabase();
  database.findSlackConnectionForOrganization = () =>
    Promise.resolve({
      id: "slack-connection",
      organizationId: "org",
      slug: "slack-workspace",
      teamId: "T1",
      teamName: "Workspace",
      botUserId: "UBOT",
      botAccessToken: "token",
      providerApplicationId: "A1",
      scopes: [...scopes],
    });
  return createSlackRegistration({
    database,
    auth: null,
    applicationBaseUrl: "https://hub.test",
    publicBaseUrl: "https://hub.test",
    configuration: slackConfiguration(),
    fetch: async (_input, init) => {
      requests.push(new Headers(init?.headers).get("authorization") ?? "");
      return slackPostMessageResponse(init);
    },
  });
}

function bindings(connection: {
  id: string;
  organizationId: string;
  slug: string;
  teamId: string;
  teamName: string;
  botUserId: string;
  botAccessToken: string;
  scopes: string[];
  providerApplicationId: string | null;
}) {
  return { github: [], discord: [], slack: [connection], linear: [] };
}

function slackConfiguration() {
  return {
    transport: "webhook" as const,
    appId: "A1",
    clientId: "client",
    clientSecret: "secret",
    signingSecret: "signing",
  };
}

function callbackDatabase() {
  const database = createMemoryDatabase({
    memberships: [
      {
        userId: "user",
        organizationId: "org",
        organizationName: "Org",
        organizationSlug: "org",
        membershipId: "membership",
        role: "owner",
      },
    ],
  });
  let attempt: ConnectionAttemptRecord | undefined;
  let boundInstallation: BindSlackConnectionInput | undefined;
  database.startConnectionAttempt = (input) => {
    attempt = {
      id: "attempt",
      provider: "slack",
      phase: "slack_authorization",
      organizationId: input.access.organizationId,
      returnRoute: input.access.returnRoute,
      userId: input.access.userId,
      sessionId: input.access.sessionId,
      candidateExternalId: null,
      pkceVerifier: null,
      configurationVersion: input.configurationVersion,
      providerApplicationId: input.providerApplicationId,
      callbackOrigin: input.callbackOrigin,
      configurationSnapshot: input.configurationSnapshot,
      expectedConfigurationVersion: input.expectedConfigurationVersion,
      activateConfiguration: input.activateConfiguration,
      expiresAt: new Date(Date.now() + 60_000),
      consumedAt: null,
    };
    return Promise.resolve();
  };
  database.readConnectionAttempt = () => {
    if (attempt === undefined) return Promise.reject(new Error("attempt unavailable"));
    return Promise.resolve(attempt);
  };
  database.consumeConnectionAttempt = () => {
    attempt = undefined;
    return Promise.resolve();
  };
  database.bindSlackConnection = (input) => {
    boundInstallation = input;
    return Promise.resolve();
  };
  return {
    database,
    get boundInstallation() {
      return boundInstallation;
    },
  };
}

class SlackConnectionFake implements SlackConnectionClient {
  authorizationUrl(state: string): string {
    return `https://slack.test/oauth?state=${state}`;
  }
  exchangeCode(): Promise<never> {
    return Promise.reject(new Error("unused"));
  }
  verifyInstallation(): Promise<void> {
    return Promise.resolve();
  }
  revoke(): Promise<void> {
    return Promise.resolve();
  }
}

class CompletingSlackConnectionFake implements SlackConnectionClient {
  verified = false;

  constructor(
    private readonly failVerification = false,
    private readonly scopes = [...SLACK_REQUIRED_BOT_SCOPES],
  ) {}

  authorizationUrl(state: string): string {
    return `https://slack.test/oauth?state=${state}`;
  }

  exchangeCode(): Promise<SlackInstallation> {
    return Promise.resolve({
      appId: "A1",
      teamId: "T1",
      teamName: "Acme",
      botUserId: "UBOT",
      botAccessToken: "xoxb-token",
      scopes: this.scopes,
    });
  }

  verifyInstallation(): Promise<void> {
    if (this.failVerification) return Promise.reject(new SlackBotVerificationError());
    this.verified = true;
    return Promise.resolve();
  }

  revoke(): Promise<void> {
    return Promise.resolve();
  }
}

class SlackBotFake implements SlackBotClient {
  sendMessage(): Promise<void> {
    return Promise.resolve();
  }
  addReaction(): Promise<void> {
    return Promise.resolve();
  }
  removeReaction(): Promise<void> {
    return Promise.resolve();
  }
}

class RegistrationAuth implements AuthServer {
  handle(): Promise<Response> {
    return Promise.resolve(new Response());
  }
  resources(): Promise<never> {
    return Promise.reject(new Error("unused"));
  }
  resolveOrganizationAccess(): Promise<OrganizationAccessValue> {
    return Promise.resolve({
      session: { id: "session" },
      account: { id: "user", name: "User", email: "user@example.test" },
      organization: { id: "org", name: "Org" },
      membership: { id: "membership", role: "owner" },
      capabilities: { view: true, manageMembers: true, manageOwners: true, manageResources: true },
    });
  }
  async resolveAccount() {
    const access = await this.resolveOrganizationAccess();
    return {
      session: { id: access.session.id, activeOrganizationId: null },
      account: access.account,
      isInstanceOperator: false,
    };
  }
  rejectCookieMutation(): Response | undefined {
    return undefined;
  }
  close(): Promise<void> {
    return Promise.resolve();
  }
}
