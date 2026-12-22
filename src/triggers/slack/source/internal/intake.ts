import { z } from "zod";
import type { ProviderEventAcceptance } from "../../../../db/types.js";
import { logger } from "../../../../logger.js";
import { logProviderEventIntake } from "../../../audit.js";
import type { ProviderEventDropReasonCode } from "../../../drop-reason.js";
import type { TriggerHandler } from "../../../index.js";
import { noteSlackAgentSessionStopped } from "../../agent-surface.js";
import {
  describeDroppedSlackEvent,
  normalizeSlackEvent,
  readAgentSessionStopped,
  SlackEventCallbackSchema,
  SLACK_THREAD_SIGNAL_SOURCE,
} from "../../events.js";
import { readSlackMessageText } from "../../forwarded-message.js";
import {
  normalizeSlackReactionEvent,
  SLACK_REACTION_SOURCE,
  slackReactionDeliveryId,
} from "../../reaction.js";

export interface SlackEventIntakeOptions {
  appId: string;
  accept(input: {
    teamId: string;
    deliveryId: string;
    signatureHash: string;
    source: string;
    payload: unknown;
    receivedAt: Date;
    dropReason?: ProviderEventDropReasonCode;
  }): Promise<ProviderEventAcceptance>;
}

export class SlackEventIntakeValidationError extends Error {
  override name = "SlackEventIntakeValidationError";
}

const UnknownRecordSchema = z.record(z.string(), z.unknown());

const ThreadSignalSchema = z
  .object({
    type: z.literal("message"),
    teamId: z.string().min(1).optional(),
    channelId: z.string().min(1),
    messageTs: z.string().min(1),
    threadTs: z.string().min(1),
    text: z.string(),
    authorId: z.string().min(1),
    channelType: z.string().optional(),
    botId: z.string().optional(),
    subtype: z.string().optional(),
    fromBot: z.boolean(),
  })
  .strict();

type ThreadSignal = z.infer<typeof ThreadSignalSchema>;

/**
 * A message that cannot open a case can still carry news for the thread it belongs to.
 * Replies and edits have no usable top-level author or carry a parent timestamp, so
 * normal intake drops them. Their text and thread are kept as a small signal instead.
 *
 * @param event - Inner event of an Events API callback
 * @returns The signal payload, or undefined when the event has no thread to point at
 */
function readThreadSignal(event: unknown, teamId?: string): ThreadSignal | undefined {
  const parsedEvent = UnknownRecordSchema.safeParse(event);
  if (!parsedEvent.success) return undefined;
  const record = parsedEvent.data;
  const parsedInner = UnknownRecordSchema.safeParse(record["message"]);
  const inner = parsedInner.success ? parsedInner.data : {};
  const botId = record["bot_id"] ?? inner["bot_id"];
  const subtype = record["subtype"];
  // An app card keeps its body, and the "Ack dado por" line, in attachment blocks
  // with an empty `text`. A filter on the signal has to see what a person sees.
  const source = parsedInner.success ? inner : record;
  const previous = UnknownRecordSchema.safeParse(record["previous_message"]);
  const candidate = {
    type: "message",
    ...(teamId === undefined ? {} : { teamId }),
    channelId: record["channel"],
    messageTs: record["ts"],
    threadTs: record["thread_ts"] ?? inner["thread_ts"] ?? inner["ts"] ?? record["ts"],
    text: previous.success
      ? addedLines(readSlackMessageText(previous.data), readSlackMessageText(source))
      : readSlackMessageText(source),
    authorId: record["user"] ?? inner["user"] ?? botId ?? "unknown",
    channelType: record["channel_type"],
    botId,
    subtype,
    fromBot: botId !== undefined || subtype === "bot_message",
  };
  const parsed = ThreadSignalSchema.safeParse(candidate);
  return parsed.success ? parsed.data : undefined;
}

/**
 * Lines an edit added. An app that rewrites its card on a timer keeps every line it
 * already had, such as "Ack dado por", so a filter on the full text fired on every
 * rewrite. The news in an edit is what it added.
 *
 * @param before - Text of the message before the edit
 * @param after - Text of the message after the edit
 * @returns The lines of `after` that `before` did not have, in order
 */
function addedLines(before: string, after: string): string {
  const old = new Set(before.split("\n").map((line) => line.trim()));
  return after
    .split("\n")
    .filter((line) => line.trim().length > 0 && !old.has(line.trim()))
    .join("\n");
}

/**
 * The receipt identity of one Slack message.
 *
 * Slack sends an `app_mention` and a `message` for the same message, and it retries with the
 * same event id. The message itself — channel plus timestamp — is the unit the Hub can act on
 * once, so both deliveries share one receipt and one run.
 *
 * @param channelId - Channel the message was posted in
 * @param messageTs - Timestamp Slack gave the message
 * @returns The delivery id for that message
 */
function slackDeliveryId(channelId: string, messageTs: string): string {
  return `slack-${channelId}-${messageTs}`;
}

/** Transport-blind durable handoff for Slack Events API callbacks. */
export async function intakeSlackEvent(
  payload: unknown,
  signatureHash: string,
  handlers: ReadonlySet<TriggerHandler>,
  options: SlackEventIntakeOptions,
): Promise<void> {
  const callback = SlackEventCallbackSchema.safeParse(payload);
  if (!callback.success) throw new SlackEventIntakeValidationError();
  if (callback.data.api_app_id !== options.appId) {
    throw new SlackEventIntakeValidationError();
  }
  const stopped = readAgentSessionStopped(callback.data);
  if (stopped !== undefined) {
    await noteSlackAgentSessionStopped(stopped);
    return;
  }
  const reaction = normalizeSlackReactionEvent(callback.data);
  if (reaction !== undefined) {
    await intakeSlackReaction(reaction, signatureHash, handlers, options);
    return;
  }
  const normalizedEvent = normalizeSlackEvent(callback.data);
  // A dropped message never reaches the trigger log. Say why, without the text.
  if (normalizedEvent === undefined) {
    const dropped = describeDroppedSlackEvent(callback.data.event);
    if (dropped !== undefined) {
      logger.info(
        { provider: "slack", operation: "slack.event.ignore", ...dropped },
        "Slack message ignored",
      );
      // The routed event carries the project's route, whose resource can be empty,
      // so the signal keeps its own workspace.
      const signal = readThreadSignal(callback.data.event, callback.data.team_id);
      if (signal !== undefined) {
        const deliveryId = slackDeliveryId(signal.channelId, signal.messageTs);
        const acceptance = await options.accept({
          teamId: callback.data.team_id,
          deliveryId,
          signatureHash,
          source: SLACK_THREAD_SIGNAL_SOURCE,
          payload: signal,
          receivedAt: new Date(callback.data.event_time * 1_000),
        });
        logProviderEventIntake({
          provider: "slack",
          source: SLACK_THREAD_SIGNAL_SOURCE,
          deliveryId,
          resourceId: callback.data.team_id,
          acceptance,
          ...(process.env["NODE_ENV"] === "production" ? { debugHandlerCount: handlers.size } : {}),
        });
        // The signal is the only way an automation can stop a running execution in that
        // thread, so it reaches routing like any other event. A mention inside the thread
        // never gets here: it is normalized as a mention above.
        await dispatchAcceptedEvents(acceptance, handlers);
      }
    }
    return;
  }

  const source = normalizedEvent.type === "message" ? "slack.message" : "slack.mention";
  const deliveryId = slackDeliveryId(normalizedEvent.channelId, normalizedEvent.messageTs);
  const acceptance = await options.accept({
    teamId: normalizedEvent.teamId,
    deliveryId,
    signatureHash,
    source,
    payload: normalizedEvent,
    receivedAt: new Date(normalizedEvent.eventTime * 1_000),
    ...(handlers.size === 0 ? { dropReason: "configuration_unavailable" } : {}),
  });
  logProviderEventIntake({
    provider: "slack",
    source,
    deliveryId,
    resourceId: normalizedEvent.teamId,
    acceptance,
    ...(process.env["NODE_ENV"] === "production" ? { debugHandlerCount: handlers.size } : {}),
  });
  await dispatchAcceptedEvents(acceptance, handlers);
}

/**
 * Keeps one receipt per reaction. Whether the reactor is a bot and whether the message is the
 * bot's own is decided by the trigger, which knows the connection's bot user.
 *
 * @param reaction - Normalized `reaction_added`
 * @param signatureHash - Hash of the delivery envelope
 * @param handlers - Triggers that receive the event
 * @param options - Receipt store
 * @returns Nothing.
 */
async function intakeSlackReaction(
  reaction: NonNullable<ReturnType<typeof normalizeSlackReactionEvent>>,
  signatureHash: string,
  handlers: ReadonlySet<TriggerHandler>,
  options: SlackEventIntakeOptions,
): Promise<void> {
  const deliveryId = slackReactionDeliveryId(reaction);
  const acceptance = await options.accept({
    teamId: reaction.teamId,
    deliveryId,
    signatureHash,
    source: SLACK_REACTION_SOURCE,
    payload: reaction,
    receivedAt: new Date(reaction.eventTime * 1_000),
    ...(handlers.size === 0 ? { dropReason: "configuration_unavailable" } : {}),
  });
  logProviderEventIntake({
    provider: "slack",
    source: SLACK_REACTION_SOURCE,
    deliveryId,
    resourceId: reaction.teamId,
    acceptance,
    ...(process.env["NODE_ENV"] === "production" ? { debugHandlerCount: handlers.size } : {}),
  });
  await dispatchAcceptedEvents(acceptance, handlers);
}

/**
 * Hands every accepted event to the registered triggers.
 *
 * @param acceptance - What the receipt store decided for this delivery
 * @param handlers - Triggers that receive the event
 * @returns Nothing.
 */
async function dispatchAcceptedEvents(
  acceptance: ProviderEventAcceptance,
  handlers: ReadonlySet<TriggerHandler>,
): Promise<void> {
  const events = acceptance.status === "accepted" ? acceptance.events : [];
  await Promise.all(
    events.flatMap((acceptedEvent) => Array.from(handlers, (handler) => handler(acceptedEvent))),
  );
}
