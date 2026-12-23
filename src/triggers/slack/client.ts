import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { z } from "zod";
import { reportFailure } from "../../failures/index.js";
import { logger } from "../../logger.js";
import { readSlackMessageFiles, readSlackMessageText } from "./forwarded-message.js";
import { toSlackMrkdwn } from "./mrkdwn.js";
import { buildSlackMessage, isSlackBlocksError } from "./tables.js";

const SlackApiResponseSchema = z
  .object({ ok: z.boolean(), error: z.string().optional() })
  .passthrough();
const SlackPostedMessageSchema = z.object({ thread_ts: z.string().optional() }).passthrough();
const SlackApiResultSchema = SlackApiResponseSchema.extend({
  warning: z.string().optional(),
  channel: z.string().optional(),
  channel_id: z.string().optional(),
  ts: z.string().optional(),
  message: SlackPostedMessageSchema.optional(),
});
const SlackFileSchema = z
  .object({
    id: z.string().min(1).max(255),
    name: z.string().min(1).max(255).optional(),
    title: z.string().min(1).max(255).optional(),
    mimetype: z.string().min(1).max(255).optional(),
    size: z.number().int().nonnegative().optional(),
  })
  .passthrough();
const SlackThreadMessageSchema = z
  .object({
    ts: z.string().regex(/^\d+\.\d+$/u),
    text: z.string().default(""),
    user: z.string().min(1).max(255).optional(),
    bot_id: z.string().min(1).max(255).optional(),
    files: z.array(SlackFileSchema).optional(),
  })
  .passthrough();
const SlackSharedMessageSchema = SlackApiResponseSchema.extend({
  messages: z.array(z.object({ ts: z.string() }).passthrough()).optional(),
});
const SlackThreadRepliesSchema = SlackApiResponseSchema.extend({
  messages: z.array(SlackThreadMessageSchema).optional(),
  response_metadata: z.object({ next_cursor: z.string().optional() }).optional(),
});
const SlackFileInfoSchema = SlackApiResponseSchema.extend({
  file: z
    .object({
      id: z.string().min(1).max(255),
      url_private_download: z.url(),
    })
    .optional(),
});
const SlackUserInfoSchema = SlackApiResponseSchema.extend({
  user: z.object({ name: z.string().min(1).max(255) }).optional(),
});
const SlackUserProfileSchema = SlackApiResponseSchema.extend({
  user: z
    .object({
      name: z.string().min(1).max(255).optional(),
      is_bot: z.boolean().optional(),
    })
    .optional(),
});
const SlackReadMessageSchema = SlackApiResponseSchema.extend({
  messages: z
    .array(
      z
        .object({
          ts: z.string().regex(/^\d+\.\d+$/u),
          thread_ts: z
            .string()
            .regex(/^\d+\.\d+$/u)
            .optional(),
          user: z.string().min(1).max(255).optional(),
          bot_id: z.string().min(1).max(255).optional(),
          subtype: z.string().optional(),
        })
        .passthrough(),
    )
    .optional(),
});
const SlackMetadataMessageSchema = SlackApiResponseSchema.extend({
  messages: z
    .array(
      z
        .object({
          ts: z.string().regex(/^\d+\.\d+$/u),
          bot_id: z.string().min(1).max(255).optional(),
          subtype: z.string().optional(),
          metadata: z
            .object({
              event_type: z.string().optional(),
              event_payload: z.record(z.string(), z.unknown()).optional(),
            })
            .passthrough()
            .nullish(),
        })
        .passthrough(),
    )
    .optional(),
  response_metadata: z.object({ next_cursor: z.string().optional() }).optional(),
});
const SlackPermalinkSchema = SlackApiResponseSchema.extend({
  permalink: z.string().min(1).optional(),
});
const SlackChannelInfoSchema = SlackApiResponseSchema.extend({
  channel: z.object({ name: z.string().min(1).max(255).optional() }).optional(),
});
const SlackUploadUrlSchema = SlackApiResponseSchema.extend({
  upload_url: z.string().min(1).optional(),
  file_id: z.string().min(1).optional(),
});
const SlackUserGroupListSchema = SlackApiResponseSchema.extend({
  usergroups: z
    .array(
      z.object({
        id: z.string().min(1).max(255),
        name: z.string().min(1).max(255).optional(),
      }),
    )
    .optional(),
});
const SLACK_API_TIMEOUT_MS = 10_000;
const SLACK_THREAD_REPLIES_MAX_PAGES = 10;
const SLACK_METADATA_HISTORY_MAX_PAGES = 10;
const SLACK_THREAD_CONTEXT_LIMIT = 50;

/** Slack message metadata attached to a notice so a retry can find the post it made. */
export interface SlackMessageMetadata {
  event_type: string;
  event_payload: Readonly<Record<string, string>>;
}

/** What Slack returned. `ok: false` stays a result; the caller decides which errors are fatal. */
export interface SlackApiResult {
  ok: boolean;
  error?: string | undefined;
  /** Present when Slack accepted the call and added a warning, such as a missing stop subscription. */
  warning?: string | undefined;
  channel?: string | undefined;
  ts?: string | undefined;
  /** `message.thread_ts` from `chat.postMessage`: the thread root when Slack put it in a thread. */
  messageThreadTs?: string | undefined;
}

/** Slack accepted a reply into a thread whose first message no longer exists. */
export class SlackThreadGoneError extends Error {
  constructor(message = "The thread's first message no longer exists; nothing was posted.") {
    super(message);
    this.name = "SlackThreadGoneError";
  }
}

export type SlackAgentSessionStatus = "active" | "processing" | "suspended" | "closed";

export type SlackStreamTaskStatus = "pending" | "in_progress" | "complete" | "error";

export interface SlackStreamSource {
  type: "url";
  text: string;
  url: string;
}

/** One chunk of a Slack agent stream. The visible task card is `task_update`. */
export type SlackStreamChunk =
  | { type: "markdown_text"; text: string }
  | {
      type: "task_update";
      id: string;
      title: string;
      status: SlackStreamTaskStatus;
      details?: string;
      output?: string;
      sources?: SlackStreamSource[];
    }
  | { type: "plan_update"; title: string };

export interface SlackSuggestedPrompt {
  title: string;
  message: string;
}

export interface SlackAttachmentMetadata {
  id: string;
  filename: string;
  contentType: string | null;
  size: number | null;
}

export interface SlackThreadMessage {
  ts: string;
  createdAt: string;
  content: string;
  author: { id: string };
  attachments: SlackAttachmentMetadata[];
}

export interface SlackThreadReadResult {
  messages: SlackThreadMessage[];
  complete: boolean;
}

/** One message read by its channel and timestamp, wherever it sits in a thread. */
export interface SlackReadMessage {
  ts: string;
  /** Root of the thread the message belongs to. Absent for a message outside a thread. */
  threadTs?: string | undefined;
  /** The Slack user that posted it. An app message carries its bot user. */
  author: { id: string };
  /** True when an app posted the message. */
  fromBot: boolean;
  /** Text, plus the text of attachments and blocks, the way a thread message reads. */
  text: string;
}

/** What `users.info` says about one Slack user. */
export interface SlackUserProfile {
  name?: string | undefined;
  isBot: boolean;
}

export interface SlackBotClient {
  /**
   * Posts a message. The result carries `ts` when the app needs to edit that
   * message later, such as an elicitation card.
   */
  sendMessage(input: {
    organizationId: string;
    teamId: string;
    channelId: string;
    /** Absent posts a top-level message in the channel. */
    threadTs?: string;
    content: string;
    /** Block Kit on the message. Choice buttons use this when no stream is open. */
    blocks?: readonly Record<string, unknown>[];
    /** Slack message metadata, such as the identity of a workflow notice. */
    metadata?: SlackMessageMetadata;
  }): Promise<SlackApiResult | void>;
  /**
   * Finds a message this app posted earlier that carries matching Slack metadata.
   *
   * Reads `conversations.history` from `oldest` with `include_all_metadata`, considering
   * only app-posted messages. Returns the earlier message's timestamp, or undefined.
   */
  findMessageByMetadata?(input: {
    organizationId: string;
    teamId: string;
    channelId: string;
    oldest: string;
    metadata: SlackMessageMetadata;
  }): Promise<string | undefined>;
  /**
   * Answers one person in a channel only they see. A click the policy refuses
   * uses this instead of changing the card.
   */
  postEphemeral?(input: {
    organizationId: string;
    teamId: string;
    channelId: string;
    userId: string;
    content: string;
  }): Promise<void>;
  addReaction(input: {
    organizationId: string;
    teamId: string;
    channelId: string;
    messageTs: string;
    name: string;
  }): Promise<void>;
  removeReaction(input: {
    organizationId: string;
    teamId: string;
    channelId: string;
    messageTs: string;
    name: string;
  }): Promise<void>;
  readSharedMessage?(input: {
    organizationId: string;
    teamId: string;
    channelId: string;
    messageTs: string;
  }): Promise<unknown>;
  /**
   * Reads one message by channel and timestamp. A thread reply is found too, which
   * `conversations.history` alone does not return.
   */
  readMessage?(input: {
    organizationId: string;
    teamId: string;
    channelId: string;
    messageTs: string;
  }): Promise<SlackReadMessage | undefined>;
  /** Link to one message, from `chat.getPermalink`. */
  readPermalink?(input: {
    organizationId: string;
    teamId: string;
    channelId: string;
    messageTs: string;
  }): Promise<string | undefined>;
  readThreadMessages?(input: {
    organizationId: string;
    teamId: string;
    channelId: string;
    threadTs: string;
    beforeTs: string;
    /** When set, return replies newer than this timestamp instead of older than `beforeTs`. */
    afterTs?: string;
  }): Promise<SlackThreadReadResult>;
  lookupUserName?(input: {
    organizationId: string;
    teamId: string;
    userId: string;
  }): Promise<string | undefined>;
  /** Name and bot flag of one user, from `users.info`. */
  lookupUser?(input: {
    organizationId: string;
    teamId: string;
    userId: string;
  }): Promise<SlackUserProfile | undefined>;
  lookupChannelName?(input: {
    organizationId: string;
    teamId: string;
    channelId: string;
  }): Promise<string | undefined>;
  listUserGroupNames?(input: {
    organizationId: string;
    teamId: string;
  }): Promise<ReadonlyMap<string, string>>;
  /**
   * Shows or clears the app-agent status in a thread.
   *
   * An empty `status` clears the indicator. `missing_scope` means the saved token
   * does not have `assistant:write` yet; the caller still posts with `chat.postMessage`.
   */
  setAssistantStatus?(input: {
    organizationId: string;
    teamId: string;
    channelId: string;
    threadTs: string;
    status: string;
  }): Promise<void>;
  /**
   * Sets the agent-session state. `title` is sent only when the caller is creating the session.
   * A warning such as `missing_agent_session_stopped_event_subscription` still counts as success.
   */
  setAgentSessionStatus?(input: {
    organizationId: string;
    teamId: string;
    channelId: string;
    /** Omitted inside a code channel. Slack rejects a separate thread session there. */
    threadTs?: string;
    status: SlackAgentSessionStatus;
    title?: string;
  }): Promise<SlackApiResult>;
  /** Renames an agent session that `setAgentSessionStatus` or a stream already created. */
  renameAgentSession?(input: {
    organizationId: string;
    teamId: string;
    channelId: string;
    threadTs: string;
    title: string;
  }): Promise<SlackApiResult>;
  /**
   * Opens a streaming message. Channel posts (not a DM with the app) must include the recipient.
   * The returned `ts` is the message later calls append to.
   */
  startAgentStream?(input: {
    organizationId: string;
    teamId: string;
    channelId: string;
    threadTs: string;
    taskDisplayMode: "plan" | "timeline";
    chunks?: SlackStreamChunk[];
    recipientUserId?: string;
    recipientTeamId?: string;
  }): Promise<SlackApiResult>;
  /** Appends chunks to the message `startAgentStream` opened. */
  appendAgentStream?(input: {
    organizationId: string;
    teamId: string;
    channelId: string;
    streamTs: string;
    chunks: SlackStreamChunk[];
  }): Promise<SlackApiResult>;
  /** Closes the streaming message. `sessionStatus` defaults to active on Slack's side when omitted. */
  stopAgentStream?(input: {
    organizationId: string;
    teamId: string;
    channelId: string;
    streamTs: string;
    chunks?: SlackStreamChunk[];
    sessionStatus?: SlackAgentSessionStatus;
    /** Rendered under the finalized message. Choice buttons use this. */
    blocks?: readonly Record<string, unknown>[];
  }): Promise<SlackApiResult>;
  /** Replaces a message the app posted. `ok: false` is returned, not thrown. */
  updateMessage?(input: {
    organizationId: string;
    teamId: string;
    channelId: string;
    messageTs: string;
    text: string;
    blocks: readonly Record<string, unknown>[];
  }): Promise<SlackApiResult>;
  /** Deletes a message the app posted. Used when a rotated agent card is superseded. */
  deleteMessage?(input: {
    organizationId: string;
    teamId: string;
    channelId: string;
    messageTs: string;
  }): Promise<SlackApiResult>;
  /**
   * Replaces the suggested prompts on the latest message in the channel.
   * An agent app ignores `thread_ts`, so this call never sends one.
   */
  /**
   * Opens a Slack Code channel for this run. `missing_scope` means the app was not
   * reinstalled with `code_channels:manage`; the thread stream continues.
   */
  createCodeChannel?(input: {
    organizationId: string;
    teamId: string;
    name: string;
    sessionId: string;
    originChannelId: string;
    originMessageTs: string;
  }): Promise<SlackApiResult>;
  setCodeChannelProperties?(input: {
    organizationId: string;
    teamId: string;
    channelId: string;
    items: readonly { key: string; label: string }[];
  }): Promise<SlackApiResult>;
  setCodeChannelView?(input: {
    organizationId: string;
    teamId: string;
    channelId: string;
    patch: string;
    baseBranch?: string;
    headBranch?: string;
  }): Promise<SlackApiResult>;
  archiveCodeChannel?(input: {
    organizationId: string;
    teamId: string;
    channelId: string;
    summaryMessageTs?: string;
  }): Promise<SlackApiResult>;
  setSuggestedPrompts?(input: {
    organizationId: string;
    teamId: string;
    channelId: string;
    prompts: readonly SlackSuggestedPrompt[];
    title?: string;
  }): Promise<SlackApiResult>;
  downloadAttachment?(input: {
    organizationId: string;
    teamId: string;
    fileId: string;
  }): Promise<Response>;
  /**
   * Uploads a file from the Hub host into a channel or thread.
   *
   * Slack receives the bytes in two steps: the upload URL this call posts them to, then a
   * completion call that shares the file in the conversation. A throw means the caller
   * drops the link; the reply it belonged to is still posted.
   */
  uploadFile?(input: {
    organizationId: string;
    teamId: string;
    channelId: string;
    threadTs: string;
    path: string;
    title?: string;
  }): Promise<void>;
}

export function createSlackBotClient(options: {
  tokenForWorkspace(organizationId: string, teamId: string): Promise<string | undefined>;
  fetch?: typeof fetch;
  requestTimeoutMs?: number;
}): SlackBotClient {
  const request = options.fetch ?? fetch;

  async function call(
    organizationId: string,
    teamId: string,
    method: string,
    body: Record<string, unknown>,
  ): Promise<void> {
    const token = await options.tokenForWorkspace(organizationId, teamId);
    if (token === undefined) throw new Error("Slack workspace is not connected");
    const response = await request(`https://slack.com/api/${method}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json; charset=utf-8",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(options.requestTimeoutMs ?? SLACK_API_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`Slack API HTTP ${response.status}`);
    const result = SlackApiResponseSchema.parse(await response.json());
    if (!result.ok) throw new Error(`Slack API ${result.error ?? "unknown_error"}`);
  }

  /**
   * Posts a JSON body that may contain arrays. The string-only `callJson` stays as it is.
   * Slack's `ok: false` is returned, not thrown, so the agent surface can tell a missing
   * scope from a dead stream.
   */
  async function postAgentJson(
    organizationId: string,
    teamId: string,
    method: string,
    body: Record<string, unknown>,
  ): Promise<SlackApiResult> {
    const token = await options.tokenForWorkspace(organizationId, teamId);
    if (token === undefined) throw new Error("Slack workspace is not connected");
    const response = await request(`https://slack.com/api/${method}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json; charset=utf-8",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(options.requestTimeoutMs ?? SLACK_API_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`Slack API HTTP ${response.status}`);
    const result = SlackApiResultSchema.parse(await response.json());
    return {
      ok: result.ok,
      ...(result.error === undefined ? {} : { error: result.error }),
      ...(result.warning === undefined ? {} : { warning: result.warning }),
      ...(result.channel === undefined && result.channel_id === undefined
        ? {}
        : { channel: result.channel ?? result.channel_id }),
      ...(result.ts === undefined ? {} : { ts: result.ts }),
      ...(result.message?.thread_ts === undefined
        ? {}
        : { messageThreadTs: result.message.thread_ts }),
    };
  }

  async function callJson(
    organizationId: string,
    teamId: string,
    method: string,
    body: Record<string, string>,
  ): Promise<unknown> {
    const token = await options.tokenForWorkspace(organizationId, teamId);
    if (token === undefined) throw new Error("Slack workspace is not connected");
    const response = await request(`https://slack.com/api/${method}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json; charset=utf-8",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(options.requestTimeoutMs ?? SLACK_API_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`Slack API HTTP ${response.status}`);
    return response.json();
  }

  /**
   * Slack rejects a JSON body on `files.info`, `users.info`, and `conversations.info`.
   * The same arguments as form fields succeed. `usergroups.list` still accepts JSON.
   */
  async function callForm(
    organizationId: string,
    teamId: string,
    method: string,
    body: Record<string, string>,
  ): Promise<unknown> {
    const token = await options.tokenForWorkspace(organizationId, teamId);
    if (token === undefined) throw new Error("Slack workspace is not connected");
    const response = await request(`https://slack.com/api/${method}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams(body),
      signal: AbortSignal.timeout(options.requestTimeoutMs ?? SLACK_API_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`Slack API HTTP ${response.status}`);
    return response.json();
  }

  async function queryJson(
    organizationId: string,
    teamId: string,
    method: string,
    query: Record<string, string>,
  ): Promise<unknown> {
    const token = await options.tokenForWorkspace(organizationId, teamId);
    if (token === undefined) throw new Error("Slack workspace is not connected");
    const url = new URL(`https://slack.com/api/${method}`);
    for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
    const response = await request(url, {
      method: "GET",
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(options.requestTimeoutMs ?? SLACK_API_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`Slack API HTTP ${response.status}`);
    return response.json();
  }

  async function readSharedMessage(input: {
    organizationId: string;
    teamId: string;
    channelId: string;
    messageTs: string;
  }): Promise<unknown> {
    let result: z.infer<typeof SlackSharedMessageSchema>;

    try {
      result = SlackSharedMessageSchema.parse(
        await queryJson(input.organizationId, input.teamId, "conversations.history", {
          channel: input.channelId,
          latest: input.messageTs,
          oldest: input.messageTs,
          inclusive: "true",
          limit: "1",
        }),
      );
    } catch (error) {
      reportFailure(
        error,
        { operation: "slack.forward.read", component: "providers", provider: "slack" },
        { diagnostic: { teamId: input.teamId, channelId: input.channelId } },
      );
      return undefined;
    }

    // A private conversation the bot is not in, or a message Slack will not return.
    if (!result.ok) {
      return undefined;
    }

    return result.messages?.find((message) => message.ts === input.messageTs);
  }

  async function findMessageByMetadata(input: {
    organizationId: string;
    teamId: string;
    channelId: string;
    oldest: string;
    metadata: SlackMessageMetadata;
  }): Promise<string | undefined> {
    const wanted = Object.entries(input.metadata.event_payload);
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < SLACK_METADATA_HISTORY_MAX_PAGES; page += 1) {
      const result = SlackMetadataMessageSchema.parse(
        await queryJson(input.organizationId, input.teamId, "conversations.history", {
          channel: input.channelId,
          oldest: input.oldest,
          include_all_metadata: "true",
          limit: "100",
          ...(cursor === undefined ? {} : { cursor }),
        }),
      );
      if (!result.ok) throw new Error(`Slack API ${result.error ?? "unknown_error"}`);
      for (const message of result.messages ?? []) {
        if (message.bot_id === undefined && message.subtype !== "bot_message") continue;
        if (message.metadata?.event_type !== input.metadata.event_type) continue;
        const payload = message.metadata.event_payload;
        if (payload === undefined) continue;
        if (wanted.every(([name, value]) => payload[name] === value)) return message.ts;
      }
      const next = result.response_metadata?.next_cursor;
      if (next === undefined || next.length === 0 || seenCursors.has(next)) return undefined;
      seenCursors.add(next);
      cursor = next;
    }
    return undefined;
  }

  async function readThreadMessages(input: {
    organizationId: string;
    teamId: string;
    channelId: string;
    threadTs: string;
    beforeTs: string;
    afterTs?: string;
  }): Promise<SlackThreadReadResult> {
    const afterTs = input.afterTs;
    let cursor: string | undefined;
    let root: SlackThreadMessage | undefined;
    let selectedReplies: SlackThreadMessage[] = [];
    const seenCursors = new Set<string>();
    let complete = true;
    let pagesRead = 0;
    while (true) {
      let result: z.infer<typeof SlackThreadRepliesSchema>;
      try {
        result = SlackThreadRepliesSchema.parse(
          await queryJson(input.organizationId, input.teamId, "conversations.replies", {
            channel: input.channelId,
            ts: input.threadTs,
            inclusive: "false",
            limit: "100",
            ...(afterTs === undefined ? { latest: input.beforeTs } : { oldest: afterTs }),
            ...(cursor === undefined ? {} : { cursor }),
          }),
        );
        if (!result.ok) throw new Error(`Slack API ${result.error ?? "unknown_error"}`);
      } catch (error) {
        if (root === undefined && selectedReplies.length === 0) throw error;
        reportFailure(
          error,
          { operation: "slack.thread.history.page", component: "providers", provider: "slack" },
          { diagnostic: { teamId: input.teamId, channelId: input.channelId, pagesRead } },
        );
        complete = false;
        break;
      }
      const page = (result.messages ?? [])
        .map(normalizeThreadMessage)
        .filter((message) =>
          afterTs === undefined
            ? compareSlackTs(message.ts, input.beforeTs) < 0
            : compareSlackTs(message.ts, afterTs) > 0,
        );
      root ??= page.find((message) => message.ts === input.threadTs);
      selectedReplies = [
        ...selectedReplies,
        ...page.filter((message) => message.ts !== input.threadTs),
      ]
        .sort((left, right) => compareSlackTs(right.ts, left.ts))
        .slice(0, SLACK_THREAD_CONTEXT_LIMIT - 1);
      pagesRead += 1;
      const next = result.response_metadata?.next_cursor;
      cursor = next === undefined || next.length === 0 ? undefined : next;
      if (cursor === undefined) break;
      if (seenCursors.has(cursor)) {
        complete = false;
        break;
      }
      seenCursors.add(cursor);
      if (pagesRead === SLACK_THREAD_REPLIES_MAX_PAGES) {
        complete = false;
        break;
      }
    }

    const replies = selectedReplies.sort((left, right) => compareSlackTs(left.ts, right.ts));
    // A read of replies after the parent does not include the parent itself.
    if (root === undefined) {
      if (afterTs !== undefined) return { messages: replies, complete };
      throw new Error("Slack thread root unavailable");
    }
    return {
      messages: [root, ...replies],
      complete,
    };
  }

  async function downloadAttachment(input: {
    organizationId: string;
    teamId: string;
    fileId: string;
  }): Promise<Response> {
    const token = await options.tokenForWorkspace(input.organizationId, input.teamId);
    if (token === undefined) throw new Error("Slack workspace is not connected");
    const result = SlackFileInfoSchema.parse(
      await callForm(input.organizationId, input.teamId, "files.info", { file: input.fileId }),
    );
    if (!result.ok || result.file?.id !== input.fileId) {
      throw new Error(`Slack file ${input.fileId} is unavailable`);
    }
    const downloadUrl = new URL(result.file.url_private_download);
    if (
      downloadUrl.protocol !== "https:" ||
      !["files.slack.com", "slack.com"].includes(downloadUrl.hostname)
    ) {
      throw new Error("Slack returned an invalid attachment URL");
    }
    return request(downloadUrl, {
      method: "GET",
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(options.requestTimeoutMs ?? SLACK_API_TIMEOUT_MS),
    });
  }

  /**
   * Uploads a local file and shares it in the conversation.
   *
   * `files.getUploadURLExternal` gives a one-off URL, the bytes go to that URL, and
   * `files.completeUploadExternal` shares the file. `channel_id` and `thread_ts` on the
   * last call are what put the upload inside the thread the reply belongs to.
   */
  async function uploadFile(input: {
    organizationId: string;
    teamId: string;
    channelId: string;
    threadTs: string;
    path: string;
    title?: string;
  }): Promise<void> {
    const bytes = await readFile(input.path);
    const filename = basename(input.path);
    const granted = SlackUploadUrlSchema.parse(
      await callForm(input.organizationId, input.teamId, "files.getUploadURLExternal", {
        filename,
        length: String(bytes.byteLength),
      }),
    );
    if (!granted.ok || granted.upload_url === undefined || granted.file_id === undefined) {
      throw new Error(`Slack API ${granted.error ?? "upload_url_unavailable"}`);
    }
    const sent = await request(granted.upload_url, {
      method: "POST",
      body: bytes,
      signal: AbortSignal.timeout(options.requestTimeoutMs ?? SLACK_API_TIMEOUT_MS),
    });
    if (!sent.ok) throw new Error(`Slack upload HTTP ${sent.status}`);
    const completed = SlackApiResponseSchema.parse(
      await callForm(input.organizationId, input.teamId, "files.completeUploadExternal", {
        files: JSON.stringify([{ id: granted.file_id, title: input.title ?? filename }]),
        channel_id: input.channelId,
        thread_ts: input.threadTs,
      }),
    );
    if (!completed.ok) throw new Error(`Slack API ${completed.error ?? "unknown_error"}`);
  }

  async function lookupUserName(input: {
    organizationId: string;
    teamId: string;
    userId: string;
  }): Promise<string | undefined> {
    const result = SlackUserInfoSchema.parse(
      await callForm(input.organizationId, input.teamId, "users.info", { user: input.userId }),
    );
    if (!result.ok) throw new Error(`Slack API ${result.error ?? "unknown_error"}`);
    return result.user?.name;
  }

  async function lookupUser(input: {
    organizationId: string;
    teamId: string;
    userId: string;
  }): Promise<SlackUserProfile | undefined> {
    const result = SlackUserProfileSchema.parse(
      await callForm(input.organizationId, input.teamId, "users.info", { user: input.userId }),
    );
    if (!result.ok) throw new Error(`Slack API ${result.error ?? "unknown_error"}`);
    if (result.user === undefined) return undefined;
    return {
      ...(result.user.name === undefined ? {} : { name: result.user.name }),
      isBot: result.user.is_bot === true,
    };
  }

  /**
   * Reads one message wherever it is.
   *
   * `conversations.replies` returns a thread reply and a message outside a thread alike.
   * `conversations.history` is the fallback for a channel that refuses the first call.
   */
  async function readMessage(input: {
    organizationId: string;
    teamId: string;
    channelId: string;
    messageTs: string;
  }): Promise<SlackReadMessage | undefined> {
    const window = {
      channel: input.channelId,
      latest: input.messageTs,
      oldest: input.messageTs,
      inclusive: "true",
      limit: "2",
    };
    for (const method of ["conversations.replies", "conversations.history"] as const) {
      const result = SlackReadMessageSchema.parse(
        await queryJson(
          input.organizationId,
          input.teamId,
          method,
          method === "conversations.replies" ? { ...window, ts: input.messageTs } : window,
        ),
      );
      if (!result.ok) continue;
      const message = result.messages?.find((candidate) => candidate.ts === input.messageTs);
      if (message === undefined) continue;
      return {
        ts: message.ts,
        ...(message.thread_ts === undefined ? {} : { threadTs: message.thread_ts }),
        author: { id: message.user ?? message.bot_id ?? "unknown" },
        fromBot: message.bot_id !== undefined || message.subtype === "bot_message",
        text: readSlackMessageText(message),
      };
    }
    return undefined;
  }

  async function readPermalink(input: {
    organizationId: string;
    teamId: string;
    channelId: string;
    messageTs: string;
  }): Promise<string | undefined> {
    const result = SlackPermalinkSchema.parse(
      await queryJson(input.organizationId, input.teamId, "chat.getPermalink", {
        channel: input.channelId,
        message_ts: input.messageTs,
      }),
    );
    if (!result.ok) throw new Error(`Slack API ${result.error ?? "unknown_error"}`);
    return result.permalink;
  }

  async function lookupChannelName(input: {
    organizationId: string;
    teamId: string;
    channelId: string;
  }): Promise<string | undefined> {
    const result = SlackChannelInfoSchema.parse(
      await callForm(input.organizationId, input.teamId, "conversations.info", {
        channel: input.channelId,
      }),
    );
    if (!result.ok) throw new Error(`Slack API ${result.error ?? "unknown_error"}`);
    return result.channel?.name;
  }

  async function listUserGroupNames(input: {
    organizationId: string;
    teamId: string;
  }): Promise<ReadonlyMap<string, string>> {
    const result = SlackUserGroupListSchema.parse(
      await callJson(input.organizationId, input.teamId, "usergroups.list", {}),
    );
    if (!result.ok) throw new Error(`Slack API ${result.error ?? "unknown_error"}`);
    const names = new Map<string, string>();
    for (const group of result.usergroups ?? []) {
      if (group.name !== undefined) names.set(group.id, group.name);
    }
    return names;
  }

  async function setAssistantStatus(input: {
    organizationId: string;
    teamId: string;
    channelId: string;
    threadTs: string;
    status: string;
  }): Promise<void> {
    const result = SlackApiResponseSchema.parse(
      await callJson(input.organizationId, input.teamId, "assistant.threads.setStatus", {
        channel_id: input.channelId,
        thread_ts: input.threadTs,
        status: input.status,
      }),
    );
    if (result.ok) return;
    if (result.error === "missing_scope") {
      logger.warn(
        {
          provider: "slack",
          operation: "slack.assistant.status",
          teamId: input.teamId,
          channelId: input.channelId,
        },
        "Slack token does not have assistant:write",
      );
      return;
    }
    throw new Error(`Slack API ${result.error ?? "unknown_error"}`);
  }

  async function setAgentSessionStatus(input: {
    organizationId: string;
    teamId: string;
    channelId: string;
    threadTs?: string;
    status: SlackAgentSessionStatus;
    title?: string;
  }): Promise<SlackApiResult> {
    return postAgentJson(
      input.organizationId,
      input.teamId,
      "agents.sessions.setStatus",
      definedBody({
        channel_id: input.channelId,
        thread_ts: input.threadTs,
        status: input.status,
        title: input.title,
      }),
    );
  }

  async function renameAgentSession(input: {
    organizationId: string;
    teamId: string;
    channelId: string;
    threadTs: string;
    title: string;
  }): Promise<SlackApiResult> {
    return postAgentJson(input.organizationId, input.teamId, "agents.sessions.rename", {
      channel_id: input.channelId,
      thread_ts: input.threadTs,
      title: input.title,
    });
  }

  async function startAgentStream(input: {
    organizationId: string;
    teamId: string;
    channelId: string;
    threadTs: string;
    taskDisplayMode: "plan" | "timeline";
    chunks?: SlackStreamChunk[];
    recipientUserId?: string;
    recipientTeamId?: string;
  }): Promise<SlackApiResult> {
    return postAgentJson(
      input.organizationId,
      input.teamId,
      "chat.startStream",
      definedBody({
        channel: input.channelId,
        thread_ts: input.threadTs,
        task_display_mode: input.taskDisplayMode,
        chunks: input.chunks,
        recipient_user_id: input.recipientUserId,
        recipient_team_id: input.recipientTeamId,
      }),
    );
  }

  async function appendAgentStream(input: {
    organizationId: string;
    teamId: string;
    channelId: string;
    streamTs: string;
    chunks: SlackStreamChunk[];
  }): Promise<SlackApiResult> {
    return postAgentJson(input.organizationId, input.teamId, "chat.appendStream", {
      channel: input.channelId,
      ts: input.streamTs,
      chunks: input.chunks,
    });
  }

  async function stopAgentStream(input: {
    organizationId: string;
    teamId: string;
    channelId: string;
    streamTs: string;
    chunks?: SlackStreamChunk[];
    sessionStatus?: SlackAgentSessionStatus;
    blocks?: readonly Record<string, unknown>[];
  }): Promise<SlackApiResult> {
    return postAgentJson(
      input.organizationId,
      input.teamId,
      "chat.stopStream",
      definedBody({
        channel: input.channelId,
        ts: input.streamTs,
        chunks: input.chunks,
        session_status: input.sessionStatus,
        blocks: input.blocks,
      }),
    );
  }

  /**
   * A reply to a deleted thread root lands top-level instead of failing. Check the response and
   * remove the stray message before failing the call.
   */
  async function verifyPostedInThread(
    input: Parameters<SlackBotClient["sendMessage"]>[0],
    sent: SlackApiResult,
  ): Promise<void> {
    // A reply to a thread reply lands under the root, so Slack reports the root as
    // `thread_ts`. Any present `thread_ts` means the message is in a thread; only an absent
    // one means it landed top-level because the requested thread is gone.
    if (input.threadTs === undefined || sent.messageThreadTs !== undefined) return;
    if (sent.ts !== undefined) {
      try {
        const deleted = await deleteMessage({
          organizationId: input.organizationId,
          teamId: input.teamId,
          channelId: input.channelId,
          messageTs: sent.ts,
        });
        if (!deleted.ok) {
          logger.warn(
            {
              provider: "slack",
              operation: "slack.message.thread.delete",
              teamId: input.teamId,
              channelId: input.channelId,
              threadTs: input.threadTs,
              error: deleted.error,
            },
            "Slack could not delete a message posted outside the requested thread",
          );
        }
      } catch (error) {
        logger.warn(
          {
            provider: "slack",
            operation: "slack.message.thread.delete",
            teamId: input.teamId,
            channelId: input.channelId,
            threadTs: input.threadTs,
            err: error,
          },
          "Slack could not delete a message posted outside the requested thread",
        );
      }
    }
    logger.warn(
      {
        provider: "slack",
        operation: "slack.message.thread",
        teamId: input.teamId,
        channelId: input.channelId,
        threadTs: input.threadTs,
      },
      "Slack posted a reply outside the requested thread because its first message no longer exists",
    );
    throw new SlackThreadGoneError();
  }

  /**
   * Posts a message. Without caller blocks, pipe tables in the content become table blocks;
   * when Slack refuses those blocks, the same message posts once more as text only, with the
   * tables drawn as code blocks, so the answer is not lost.
   */
  async function sendMessage(input: Parameters<SlackBotClient["sendMessage"]>[0]) {
    const metadata = input.metadata === undefined ? {} : { metadata: input.metadata };
    const post = async (body: Record<string, unknown>) => {
      const sent = await postAgentJson(input.organizationId, input.teamId, "chat.postMessage", {
        channel: input.channelId,
        thread_ts: input.threadTs,
        ...metadata,
        ...body,
      });
      if (input.threadTs !== undefined && sent.ok) await verifyPostedInThread(input, sent);
      return sent;
    };
    if (input.blocks !== undefined) {
      return post({ text: toSlackMrkdwn(input.content), blocks: input.blocks });
    }
    const message = buildSlackMessage(input.content);
    if (message.blocks === undefined) return post({ text: message.text });
    const sent = await post({ text: message.text, blocks: message.blocks });
    if (sent.ok || !isSlackBlocksError(sent.error)) return sent;
    logger.warn(
      {
        provider: "slack",
        operation: "slack.message.tables",
        teamId: input.teamId,
        channelId: input.channelId,
        error: sent.error,
      },
      "Slack refused the table blocks; posting the message as text",
    );
    return post({ text: message.text });
  }

  async function updateMessage(input: {
    organizationId: string;
    teamId: string;
    channelId: string;
    messageTs: string;
    text: string;
    blocks: readonly Record<string, unknown>[];
  }): Promise<SlackApiResult> {
    return postAgentJson(input.organizationId, input.teamId, "chat.update", {
      channel: input.channelId,
      ts: input.messageTs,
      text: toSlackMrkdwn(input.text),
      blocks: input.blocks,
    });
  }

  async function deleteMessage(input: {
    organizationId: string;
    teamId: string;
    channelId: string;
    messageTs: string;
  }): Promise<SlackApiResult> {
    return postAgentJson(input.organizationId, input.teamId, "chat.delete", {
      channel: input.channelId,
      ts: input.messageTs,
    });
  }

  async function createCodeChannel(input: {
    organizationId: string;
    teamId: string;
    name: string;
    sessionId: string;
    originChannelId: string;
    originMessageTs: string;
  }): Promise<SlackApiResult> {
    return postAgentJson(input.organizationId, input.teamId, "agents.conversations.create", {
      name: input.name,
      session_id: input.sessionId,
      origin_channel_id: input.originChannelId,
      origin_message_ts: input.originMessageTs,
    });
  }

  async function setCodeChannelProperties(input: {
    organizationId: string;
    teamId: string;
    channelId: string;
    items: readonly { key: string; label: string }[];
  }): Promise<SlackApiResult> {
    return postAgentJson(input.organizationId, input.teamId, "agents.conversations.setProperties", {
      channel_id: input.channelId,
      code_channel: {
        context_bar_items: input.items.map((item) => ({ key: item.key, label: item.label })),
      },
    });
  }

  async function setCodeChannelView(input: {
    organizationId: string;
    teamId: string;
    channelId: string;
    patch: string;
    baseBranch?: string;
    headBranch?: string;
  }): Promise<SlackApiResult> {
    return postAgentJson(
      input.organizationId,
      input.teamId,
      "agents.conversations.setView",
      definedBody({
        channel_id: input.channelId,
        type: "diff",
        content: input.patch,
        base_branch: input.baseBranch,
        head_branch: input.headBranch,
      }),
    );
  }

  async function archiveCodeChannel(input: {
    organizationId: string;
    teamId: string;
    channelId: string;
    summaryMessageTs?: string;
  }): Promise<SlackApiResult> {
    return postAgentJson(
      input.organizationId,
      input.teamId,
      "agents.conversations.archive",
      definedBody({
        channel_id: input.channelId,
        summary_message_ts: input.summaryMessageTs,
      }),
    );
  }

  async function setSuggestedPrompts(input: {
    organizationId: string;
    teamId: string;
    channelId: string;
    prompts: readonly SlackSuggestedPrompt[];
    title?: string;
  }): Promise<SlackApiResult> {
    return postAgentJson(
      input.organizationId,
      input.teamId,
      "assistant.threads.setSuggestedPrompts",
      definedBody({
        channel_id: input.channelId,
        prompts: input.prompts,
        title: input.title,
      }),
    );
  }

  return {
    sendMessage,
    postEphemeral: async (input) => {
      const result = await postAgentJson(input.organizationId, input.teamId, "chat.postEphemeral", {
        channel: input.channelId,
        user: input.userId,
        text: toSlackMrkdwn(input.content),
      });
      if (!result.ok) throw new Error(`Slack API ${result.error ?? "unknown_error"}`);
    },
    setAssistantStatus,
    setAgentSessionStatus,
    renameAgentSession,
    startAgentStream,
    appendAgentStream,
    stopAgentStream,
    updateMessage,
    deleteMessage,
    createCodeChannel,
    setCodeChannelProperties,
    setCodeChannelView,
    archiveCodeChannel,
    setSuggestedPrompts,
    addReaction: (input) =>
      call(input.organizationId, input.teamId, "reactions.add", {
        channel: input.channelId,
        timestamp: input.messageTs,
        name: input.name,
      }),
    removeReaction: (input) =>
      call(input.organizationId, input.teamId, "reactions.remove", {
        channel: input.channelId,
        timestamp: input.messageTs,
        name: input.name,
      }),
    readThreadMessages,
    findMessageByMetadata,
    readSharedMessage,
    readMessage,
    readPermalink,
    lookupUserName,
    lookupUser,
    lookupChannelName,
    listUserGroupNames,
    downloadAttachment,
    uploadFile,
  };
}

/**
 * The name lookups Home can ask of the bot the Hub already connected.
 *
 * A test double that never grew these methods answers with nothing, which leaves the stored
 * id on the row.
 */
export interface SlackNameDirectory {
  lookupUserName(input: {
    organizationId: string;
    teamId: string;
    userId: string;
  }): Promise<string | undefined>;
  lookupChannelName(input: {
    organizationId: string;
    teamId: string;
    channelId: string;
  }): Promise<string | undefined>;
  listUserGroupNames(input: {
    organizationId: string;
    teamId: string;
  }): Promise<ReadonlyMap<string, string>>;
}

/**
 * Adapts the bot client Home already has. Missing methods stay empty rather than throwing,
 * so an older double does not take the review down.
 *
 * @param client - The workspace bot
 * @returns The three lookups the review uses
 */
export function slackNameDirectory(client: SlackBotClient): SlackNameDirectory {
  return {
    lookupUserName(input) {
      return client.lookupUserName?.(input) ?? Promise.resolve(undefined);
    },
    lookupChannelName(input) {
      return client.lookupChannelName?.(input) ?? Promise.resolve(undefined);
    },
    listUserGroupNames(input) {
      return client.listUserGroupNames?.(input) ?? Promise.resolve(new Map());
    },
  };
}

function normalizeThreadMessage(
  message: z.infer<typeof SlackThreadMessageSchema>,
): SlackThreadMessage {
  return {
    ts: message.ts,
    createdAt: new Date(Number(message.ts) * 1_000).toISOString(),
    content: readSlackMessageText(message),
    author: { id: message.user ?? message.bot_id ?? "unknown" },
    attachments: readSlackMessageFiles(message).map((file) => ({
      id: file.id,
      filename: file.name ?? file.title ?? file.id,
      contentType: file.mimetype ?? null,
      size: file.size ?? null,
    })),
  };
}

function compareSlackTs(left: string, right: string): number {
  return Number(left) - Number(right);
}

/** Drops omitted fields so a DM stream is not sent empty recipient ids. */
function definedBody(fields: Record<string, unknown>): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value !== undefined) body[key] = value;
  }
  return body;
}
