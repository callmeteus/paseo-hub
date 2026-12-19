import { z } from "zod";

/**
 * Bot scopes a Slack connection must grant.
 *
 * `channels:read` and `groups:read` list the channels the bot is in, so the trigger editor can
 * offer those names. Message delivery still uses the history scopes. `assistant:write` lets the
 * bot act as an app agent. A token saved before that grant can still post with `chat.postMessage`.
 */
export const SLACK_REQUIRED_BOT_SCOPES = [
  "app_mentions:read",
  "assistant:write",
  "channels:history",
  "channels:read",
  "chat:write",
  "files:read",
  "groups:history",
  "groups:read",
  "reactions:write",
  "users:read",
] as const;

/**
 * Bot scopes a feature needs, requested at installation but not required.
 *
 * `reactions:read` delivers `reaction_added` for `slack.reaction`. A workspace installed before
 * it keeps working for every other event; the connection shows the missing scope instead.
 */
export const SLACK_FEATURE_BOT_SCOPES = ["reactions:read"] as const;

/** Every bot scope the install link and the app manifest ask for, in manifest order. */
export const SLACK_REQUESTED_BOT_SCOPES: readonly string[] = [
  ...SLACK_REQUIRED_BOT_SCOPES,
  ...SLACK_FEATURE_BOT_SCOPES,
].sort();

/**
 * Feature scopes a workspace has not granted.
 *
 * @param scopes - Bot scopes stored for the workspace
 * @returns The missing feature scopes, empty when every one is granted
 */
export function missingSlackFeatureScopes(scopes: readonly string[]): string[] {
  const granted = new Set(scopes);
  return SLACK_FEATURE_BOT_SCOPES.filter((scope) => !granted.has(scope));
}

/**
 * Scopes a saved workspace needs before Hub accepts its events and posts a reply.
 *
 * Channel listing stays on the install grant. An older workspace that has not been
 * reauthorized can still run a message trigger.
 */
const SLACK_DISPATCH_BOT_SCOPES = [
  "app_mentions:read",
  "channels:history",
  "chat:write",
  "files:read",
  "groups:history",
  "users:read",
] as const;

const SlackOAuthResponseSchema = z
  .object({
    ok: z.boolean(),
    error: z.string().optional(),
    app_id: z.string().optional(),
    access_token: z.string().optional(),
    bot_user_id: z.string().optional(),
    scope: z.string().optional(),
    team: z.object({ id: z.string().min(1), name: z.string().min(1) }).optional(),
  })
  .passthrough();

const SlackApiResponseSchema = z
  .object({ ok: z.boolean(), error: z.string().optional() })
  .passthrough();
const SlackAuthTestResponseSchema = SlackApiResponseSchema.extend({
  team_id: z.string().min(1).optional(),
  user_id: z.string().min(1).optional(),
});

/**
 * Slug a Slack connection is stored under, derived from the workspace id.
 *
 * The workspace id is the external identity, so it is also the stable part of the slug: two
 * flows that save the same workspace (the panel connect flow and the environment declaration)
 * must agree on it, otherwise a trigger authored against one of them cannot see the connection.
 *
 * @param teamId - Slack workspace id, as returned by `auth.test`
 * @returns Connection slug such as `slack-t0123456789`
 */
export function slackConnectionSlug(teamId: string): string {
  return `slack-${teamId.toLowerCase()}`.slice(0, 120);
}

export interface SlackInstallation {
  appId: string;
  teamId: string;
  teamName: string;
  botUserId: string;
  botAccessToken: string;
  scopes: string[];
}

export function hasRequiredSlackScopes(scopes: readonly string[]): boolean {
  const granted = new Set(scopes);
  return SLACK_REQUIRED_BOT_SCOPES.every((scope) => granted.has(scope));
}

/**
 * Reports whether a saved workspace can receive events and post a reply.
 *
 * @param scopes - Bot scopes stored for the workspace
 * @returns True when every dispatch scope is present
 */
export function hasSlackDispatchScopes(scopes: readonly string[]): boolean {
  const granted = new Set(scopes);
  return SLACK_DISPATCH_BOT_SCOPES.every((scope) => granted.has(scope));
}

export interface SlackConnectionClient {
  authorizationUrl(state: string): string;
  exchangeCode(code: string): Promise<SlackInstallation>;
  verifyInstallation(installation: SlackInstallation): Promise<void>;
  revoke(botAccessToken: string): Promise<void>;
}

export function createSlackConnectionClient(options: {
  appId: string;
  clientId: string;
  clientSecret: string;
  publicBaseUrl: string;
  fetch?: typeof fetch;
}): SlackConnectionClient {
  const request = options.fetch ?? fetch;
  const redirectUri = new URL("/api/integrations/slack/callback", options.publicBaseUrl).toString();

  return {
    authorizationUrl(state) {
      const parameters = new URLSearchParams({
        client_id: options.clientId,
        scope: SLACK_REQUESTED_BOT_SCOPES.join(","),
        redirect_uri: redirectUri,
        state,
      });
      return `https://slack.com/oauth/v2/authorize?${parameters.toString()}`;
    },
    async exchangeCode(code) {
      const response = await request("https://slack.com/api/oauth.v2.access", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: options.clientId,
          client_secret: options.clientSecret,
          code,
          redirect_uri: redirectUri,
        }),
      });
      if (!response.ok) throw new Error(`Slack OAuth HTTP ${response.status}`);
      const result = SlackOAuthResponseSchema.parse(await response.json());
      if (!result.ok) throw new Error(`Slack OAuth ${result.error ?? "unknown_error"}`);
      if (
        result.app_id !== options.appId ||
        result.access_token === undefined ||
        result.bot_user_id === undefined ||
        result.team === undefined
      ) {
        throw new Error("Slack OAuth returned an invalid installation");
      }
      return {
        appId: result.app_id,
        teamId: result.team.id,
        teamName: result.team.name,
        botUserId: result.bot_user_id,
        botAccessToken: result.access_token,
        scopes: parseSlackScopes(result.scope),
      };
    },
    async verifyInstallation(installation) {
      if (!hasRequiredSlackScopes(installation.scopes)) throw new SlackBotVerificationError();
      const response = await request("https://slack.com/api/auth.test", {
        headers: { authorization: `Bearer ${installation.botAccessToken}` },
      });
      if (!response.ok) throw new SlackBotVerificationError();
      const result = SlackAuthTestResponseSchema.parse(await response.json());
      if (
        !result.ok ||
        result.team_id !== installation.teamId ||
        result.user_id !== installation.botUserId
      ) {
        throw new SlackBotVerificationError();
      }
    },
    async revoke(botAccessToken) {
      const response = await request("https://slack.com/api/auth.revoke", {
        method: "POST",
        headers: {
          authorization: `Bearer ${botAccessToken}`,
          "content-type": "application/x-www-form-urlencoded",
        },
      });
      if (!response.ok) throw new Error(`Slack revoke HTTP ${response.status}`);
      const result = SlackApiResponseSchema.parse(await response.json());
      if (!result.ok) throw new Error(`Slack revoke ${result.error ?? "unknown_error"}`);
    },
  };
}

export class SlackBotVerificationError extends Error {
  constructor() {
    super("Slack bot verification failed");
    this.name = "SlackBotVerificationError";
  }
}

function parseSlackScopes(scope: string | undefined): string[] {
  return [
    ...new Set(
      (scope ?? "")
        .split(",")
        .map((value) => value.trim())
        .filter(Boolean),
    ),
  ].sort();
}
