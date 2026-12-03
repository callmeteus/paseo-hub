import { z } from "zod";
import {
  readSlackForwardLocators,
  readSlackMessageFiles,
  readSlackMessageLead,
  readSlackMessageText,
} from "./forwarded-message.js";

/** A thread event that cannot open a case, kept only for interruption filters. */
export const SLACK_THREAD_SIGNAL_SOURCE = "slack.thread_signal";

/**
 * A user mention in Slack message text, such as `<@U123>` or `<@U123|kevin>`.
 *
 * Slack delivers a mention in a thread as a plain `message` next to `app_mention` (and
 * sometimes without it). The token is what makes that reply a mention instead of chatter.
 */
const SLACK_USER_MENTION = /<@[UW][A-Z0-9]+(?:\|[^>]*)?>/u;

/**
 * Whether Slack message text mentions a user.
 *
 * The workspace's bot user id is not known at intake, so this answers "mentions anyone".
 * The trigger matcher still requires the mention to be the bot before an automation runs.
 *
 * @param text - Raw Slack message text
 * @returns True when the text carries a user mention token
 */
export function mentionsSlackUser(text: string): boolean {
  return SLACK_USER_MENTION.test(text);
}

const SlackIdSchema = z.string().min(1).max(255);
const SlackTimestampSchema = z.string().regex(/^\d+\.\d+$/u);
const SlackAttachmentMetadataSchema = z.object({
  id: SlackIdSchema,
  filename: z.string().min(1).max(255),
  contentType: z.string().max(255).nullable(),
  size: z.number().int().nonnegative().nullable(),
});
export const SlackUrlVerificationSchema = z
  .object({
    type: z.literal("url_verification"),
    challenge: z.string().min(1),
    api_app_id: SlackIdSchema.optional(),
  })
  .passthrough();

export const SlackEventCallbackSchema = z
  .object({
    type: z.literal("event_callback"),
    team_id: SlackIdSchema,
    api_app_id: SlackIdSchema,
    event_id: SlackIdSchema,
    event_time: z.number().int().nonnegative(),
    event: z.unknown(),
  })
  .passthrough();

const SlackAppMentionSchema = z
  .object({
    type: z.literal("app_mention"),
    user: SlackIdSchema,
    channel: SlackIdSchema,
    text: z.string(),
    ts: SlackTimestampSchema,
    event_ts: SlackTimestampSchema,
    thread_ts: SlackTimestampSchema.optional(),
    bot_id: SlackIdSchema.optional(),
    subtype: z.string().optional(),
    files: z
      .array(
        z
          .object({
            id: SlackIdSchema,
            name: z.string().min(1).max(255).optional(),
            title: z.string().min(1).max(255).optional(),
            mimetype: z.string().max(255).optional(),
            size: z.number().int().nonnegative().optional(),
          })
          .passthrough(),
      )
      .optional(),
  })
  .passthrough();

const SlackChannelMessageSchema = z
  .object({
    type: z.literal("message"),
    user: SlackIdSchema.optional(),
    channel: SlackIdSchema,
    text: z.string().optional(),
    ts: SlackTimestampSchema,
    event_ts: SlackTimestampSchema,
    thread_ts: SlackTimestampSchema.optional(),
    bot_id: SlackIdSchema.optional(),
    subtype: z.string().optional(),
    channel_type: z.enum(["channel", "group", "im", "mpim"]).optional(),
    files: z
      .array(
        z
          .object({
            id: SlackIdSchema,
            name: z.string().min(1).max(255).optional(),
            title: z.string().min(1).max(255).optional(),
            mimetype: z.string().max(255).optional(),
            size: z.number().int().nonnegative().optional(),
          })
          .passthrough(),
      )
      .optional(),
  })
  .passthrough();

const SlackAssistantThreadLocatorSchema = z.object({
  channel_id: SlackIdSchema,
  thread_ts: SlackTimestampSchema,
});
const SlackAssistantThreadStartedSchema = z
  .object({
    type: z.literal("assistant_thread_started"),
    assistant_thread: SlackAssistantThreadLocatorSchema.extend({
      user_id: SlackIdSchema,
    }),
    event_ts: SlackTimestampSchema,
  })
  .passthrough();

export const NormalizedSlackMentionEventSchema = z.object({
  type: z.enum(["mention", "message"]),
  id: SlackIdSchema,
  teamId: SlackIdSchema,
  appId: SlackIdSchema,
  channelId: SlackIdSchema,
  messageTs: SlackTimestampSchema,
  threadTs: SlackTimestampSchema.nullable(),
  eventTs: SlackTimestampSchema,
  eventTime: z.number().int().nonnegative(),
  content: z.string(),
  /** The Slack thread is an app-agent thread, not a channel post. */
  assistantThread: z.boolean().optional(),
  /** Slack conversation kind. Absent on events stored before direct messages were kept. */
  channelType: z.enum(["channel", "group", "im", "mpim"]).optional(),
  lead: z.string().default(""),
  forwards: z
    .array(
      z.object({
        channelId: SlackIdSchema,
        messageTs: SlackTimestampSchema,
      }),
    )
    .default([]),
  author: z.object({ id: SlackIdSchema, username: z.string().min(1).max(255).optional() }),
  /** True when another Slack app posted the message. Absent on events stored before the flag. */
  fromBot: z.boolean().optional(),
  /**
   * The choice value the person clicked. Absent on a message Slack delivered.
   */
  planDecision: z.string().min(1).max(200).optional(),
  createdAt: z.string(),
  attachments: z.array(SlackAttachmentMetadataSchema).default([]),
});

export type NormalizedSlackMentionEvent = z.infer<typeof NormalizedSlackMentionEventSchema>;

export interface DroppedSlackEvent {
  reason: "bot" | "missing_user" | "subtype" | "direct_message" | "thread_reply";
  eventType: string;
  subtype?: string;
  channelType?: string;
  channelId?: string;
}

/**
 * Describes a message Slack delivered and the intake refused.
 *
 * Reactions and other event types are not messages, so they stay undescribed.
 *
 * @param event - Inner event of an Events API callback
 * @returns The drop, or undefined when this event is not a refused message
 */
export function describeDroppedSlackEvent(event: unknown): DroppedSlackEvent | undefined {
  if (!isRecord(event)) {
    return undefined;
  }

  const eventType = event["type"];

  if (eventType !== "message" && eventType !== "app_mention") {
    return undefined;
  }

  const reason = slackEventDropReason(event, eventType);

  if (reason === undefined) {
    return undefined;
  }

  return {
    reason,
    eventType,
    ...optionalString(event, "subtype", "subtype"),
    ...optionalString(event, "channel_type", "channelType"),
    ...optionalString(event, "channel", "channelId"),
  };
}

/**
 * A channel post Slack tags with a subtype that is still the post.
 * `file_share` is a person sending files. Every other subtype is an edit, a join, or a tombstone.
 *
 * @param subtype - Slack message subtype, when the event has one
 * @returns Whether intake should refuse the event for its subtype
 */
function isDroppedMessageSubtype(subtype: unknown): boolean {
  return typeof subtype === "string" && subtype !== "bot_message" && subtype !== "file_share";
}

/**
 * Another Slack app posted in the channel under its own bot user.
 * A webhook with no user stays dropped. The Hub's own user is filtered later.
 *
 * @param event - Inner Slack event
 * @returns Whether this is a channel message from another app
 */
function isForeignAppChannelMessage(event: Record<string, unknown>): boolean {
  if (typeof event["user"] !== "string") return false;
  const subtype = event["subtype"];
  if (typeof subtype === "string" && subtype !== "bot_message") return false;
  return event["bot_id"] !== undefined || subtype === "bot_message";
}

function slackEventDropReason(
  event: Record<string, unknown>,
  eventType: "message" | "app_mention",
): DroppedSlackEvent["reason"] | undefined {
  const foreignApp = eventType === "message" && isForeignAppChannelMessage(event);
  if (!foreignApp && (event["bot_id"] !== undefined || event["subtype"] === "bot_message")) {
    return "bot";
  }

  if (eventType === "app_mention") {
    return undefined;
  }

  if (typeof event["user"] !== "string") {
    return "missing_user";
  }

  if (isDroppedMessageSubtype(event["subtype"])) {
    return "subtype";
  }

  // A person continuing an app-agent thread is the conversation. The bot's own reply is not.
  if (eventType === "message" && readAssistantMessageThread(event) !== undefined) {
    if (event["bot_id"] !== undefined || event["subtype"] === "bot_message") {
      return "bot";
    }
    return undefined;
  }

  const channelType = event["channel_type"];

  // A group conversation stays out. A one-to-one message is kept, and the trigger filter decides.
  if (channelType === "mpim") {
    return "direct_message";
  }

  if (channelType === "im") {
    return undefined;
  }

  const threadTs = event["thread_ts"];

  // A thread reply carries a parent timestamp. The message that opened the thread uses its own.
  if (typeof threadTs === "string" && threadTs !== event["ts"]) {
    // A reply that mentions someone is how Slack delivers a mention inside a thread.
    // It is a mention, not thread chatter: the matcher still requires it to be the bot.
    return mentionsSlackUser(readSlackMessageText(event)) ? undefined : "thread_reply";
  }

  // The message passed every refusal. Intake keeps it.
  return undefined;
}

function optionalString(
  event: Record<string, unknown>,
  key: string,
  field: "subtype" | "channelType" | "channelId",
): Partial<Pick<DroppedSlackEvent, "subtype" | "channelType" | "channelId">> {
  const value = event[key];

  if (typeof value !== "string" || value.length === 0) {
    return {};
  }

  return { [field]: value };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function readStartedAssistantThread(
  event: unknown,
): { channelId: string; threadTs: string; userId: string; eventTs: string } | undefined {
  const parsed = SlackAssistantThreadStartedSchema.safeParse(event);
  if (!parsed.success) return undefined;
  return {
    channelId: parsed.data.assistant_thread.channel_id,
    threadTs: parsed.data.assistant_thread.thread_ts,
    userId: parsed.data.assistant_thread.user_id,
    eventTs: parsed.data.event_ts,
  };
}

/**
 * The thread a user message continues, when that thread is already an app-agent thread.
 *
 * Slack does not repeat `assistant_thread` on later messages. Those arrive as a direct
 * message that already carries the thread timestamp. A reply in a channel does not.
 *
 * @param event - Inner Slack event
 * @returns The assistant channel and thread, or undefined when this is not that message
 */
function readAssistantMessageThread(
  event: Record<string, unknown>,
): { channelId: string; threadTs: string } | undefined {
  if (event["type"] !== "message") return undefined;
  const marked = SlackAssistantThreadLocatorSchema.safeParse(event["assistant_thread"]);
  if (marked.success) {
    return { channelId: marked.data.channel_id, threadTs: marked.data.thread_ts };
  }
  if (event["channel_type"] !== "im") return undefined;
  const channelId = event["channel"];
  const threadTs = event["thread_ts"];
  if (typeof channelId !== "string" || typeof threadTs !== "string") return undefined;
  if (!SlackIdSchema.safeParse(channelId).success) return undefined;
  if (!SlackTimestampSchema.safeParse(threadTs).success) return undefined;
  return { channelId, threadTs };
}

const SlackAgentSessionStoppedSchema = z
  .object({
    type: z.literal("agent_session_stopped"),
    channel: SlackIdSchema,
    thread_ts: SlackTimestampSchema,
  })
  .passthrough();

/**
 * The thread a person stopped, when this callback is `agent_session_stopped`.
 *
 * The event does not open an automation. The intake stops the run for that thread.
 *
 * @param envelope - Events API callback
 * @returns The channel and thread, or undefined when this is some other event
 */
export function readAgentSessionStopped(
  envelope: z.infer<typeof SlackEventCallbackSchema>,
): { teamId: string; channelId: string; threadTs: string } | undefined {
  const parsed = SlackAgentSessionStoppedSchema.safeParse(envelope.event);
  if (!parsed.success) return undefined;
  return {
    teamId: envelope.team_id,
    channelId: parsed.data.channel,
    threadTs: parsed.data.thread_ts,
  };
}

export function normalizeSlackEvent(
  envelope: z.infer<typeof SlackEventCallbackSchema>,
): NormalizedSlackMentionEvent | undefined {
  const started = readStartedAssistantThread(envelope.event);
  if (started !== undefined) {
    return normalizedSlackEvent(envelope, "message", envelope.event, {
      channel: started.channelId,
      ts: started.threadTs,
      eventTs: started.eventTs,
      threadTs: started.threadTs,
      user: started.userId,
      assistantThread: true,
      channelType: "im",
    });
  }

  const mention = SlackAppMentionSchema.safeParse(envelope.event);
  if (mention.success) {
    if (mention.data.bot_id !== undefined || mention.data.subtype === "bot_message") {
      return undefined;
    }
    return normalizedSlackEvent(envelope, "mention", mention.data, {
      channel: mention.data.channel,
      ts: mention.data.ts,
      eventTs: mention.data.event_ts,
      threadTs: mention.data.thread_ts ?? null,
      user: mention.data.user,
    });
  }

  const message = SlackChannelMessageSchema.safeParse(envelope.event);
  if (!message.success) return undefined;
  if (message.data.user === undefined) return undefined;
  // Joins and edits stay out. A file_share is the post itself: Slack marks a message that
  // carries files with that subtype. A card from another app arrives as bot_message and has a user.
  if (isDroppedMessageSubtype(message.data.subtype)) return undefined;
  const assistantThread = isRecord(envelope.event)
    ? readAssistantMessageThread(envelope.event)
    : undefined;
  if (assistantThread !== undefined) {
    if (message.data.bot_id !== undefined || message.data.subtype === "bot_message") {
      return undefined;
    }
    const channelType = assistantThread.channelId.startsWith("D")
      ? ("im" as const)
      : message.data.channel_type;
    return normalizedSlackEvent(envelope, "message", message.data, {
      channel: assistantThread.channelId,
      ts: message.data.ts,
      eventTs: message.data.event_ts,
      threadTs: assistantThread.threadTs,
      user: message.data.user,
      assistantThread: true,
      ...(channelType === undefined ? {} : { channelType }),
    });
  }
  if (message.data.channel_type === "mpim") return undefined;
  // A thread reply carries a parent timestamp. The message that opened the thread uses its own.
  if (message.data.thread_ts !== undefined && message.data.thread_ts !== message.data.ts) {
    return normalizedThreadReply(envelope, message.data);
  }
  return normalizedSlackEvent(envelope, "message", message.data, {
    channel: message.data.channel,
    ts: message.data.ts,
    eventTs: message.data.event_ts,
    threadTs: null,
    user: message.data.user,
    fromBot: message.data.bot_id !== undefined || message.data.subtype === "bot_message",
    ...(message.data.channel_type === undefined ? {} : { channelType: message.data.channel_type }),
  });
}

/**
 * Reads a reply that carries a parent timestamp.
 *
 * Slack delivers a mention inside a thread as a reply, sometimes next to `app_mention` and
 * sometimes alone. A reply that mentions someone is that mention. Any other reply is not a
 * case and stays out; intake keeps it as a thread signal. The matcher still requires the
 * mention to be the bot before a trigger runs.
 *
 * @param envelope - Events API callback
 * @param message - Parsed channel message
 * @returns The mention, or undefined when the reply does not mention anyone
 */
function normalizedThreadReply(
  envelope: z.infer<typeof SlackEventCallbackSchema>,
  message: z.infer<typeof SlackChannelMessageSchema>,
): NormalizedSlackMentionEvent | undefined {
  if (message.thread_ts === undefined || message.thread_ts === message.ts) return undefined;
  if (message.user === undefined) return undefined;
  if (message.bot_id !== undefined || message.subtype === "bot_message") return undefined;
  if (!mentionsSlackUser(readSlackMessageText(message))) return undefined;
  return normalizedSlackEvent(envelope, "mention", message, {
    channel: message.channel,
    ts: message.ts,
    eventTs: message.event_ts,
    threadTs: message.thread_ts,
    user: message.user,
    ...(message.channel_type === undefined ? {} : { channelType: message.channel_type }),
  });
}

function normalizedSlackEvent(
  envelope: z.infer<typeof SlackEventCallbackSchema>,
  type: "mention" | "message",
  source: unknown,
  event: {
    channel: string;
    ts: string;
    eventTs: string;
    threadTs: string | null;
    user: string;
    fromBot?: boolean;
    assistantThread?: boolean;
    channelType?: "channel" | "group" | "im" | "mpim";
  },
): NormalizedSlackMentionEvent {
  // A forward keeps the original text on the attachment. `text` itself is often empty.
  const files = readSlackMessageFiles(source);
  return NormalizedSlackMentionEventSchema.parse({
    type,
    id: envelope.event_id,
    teamId: envelope.team_id,
    appId: envelope.api_app_id,
    channelId: event.channel,
    messageTs: event.ts,
    threadTs: event.threadTs,
    eventTs: event.eventTs,
    eventTime: envelope.event_time,
    content: readSlackMessageText(source),
    lead: readSlackMessageLead(source),
    forwards: readSlackForwardLocators(source),
    author: { id: event.user },
    ...(event.fromBot === true ? { fromBot: true } : {}),
    ...(event.assistantThread === true ? { assistantThread: true } : {}),
    ...(event.channelType === undefined ? {} : { channelType: event.channelType }),
    createdAt: new Date(Number(event.ts) * 1_000).toISOString(),
    attachments: files.map((file) => ({
      id: file.id,
      filename: file.name ?? file.title ?? file.id,
      contentType: file.mimetype ?? null,
      size: file.size ?? null,
    })),
  });
}
