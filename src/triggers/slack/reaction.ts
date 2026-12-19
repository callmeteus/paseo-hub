import { z } from "zod";
import type { TriggerFilter } from "../../config/index.js";

/** Trigger source of an emoji reaction added to a Slack message. */
export const SLACK_REACTION_SOURCE = "slack.reaction";

/**
 * Longest reacted message text the context carries. Longer text keeps its start and ends in "…".
 * A Slack message can hold 40,000 characters; the agent needs the gist of what was rated.
 */
export const SLACK_REACTED_TEXT_LIMIT = 4_000;

/** Replies after the root the reaction context keeps: the newest ones. */
export const SLACK_REACTION_THREAD_REPLIES = 20;

const SlackIdSchema = z.string().min(1).max(255);
const SlackTimestampSchema = z.string().regex(/^\d+\.\d+$/u);

const SlackReactionAddedSchema = z
  .object({
    type: z.literal("reaction_added"),
    user: SlackIdSchema,
    reaction: z.string().min(1).max(255),
    item: z
      .object({
        type: z.literal("message"),
        channel: SlackIdSchema,
        ts: SlackTimestampSchema,
      })
      .passthrough(),
    item_user: SlackIdSchema.optional(),
    event_ts: SlackTimestampSchema,
  })
  .passthrough();

export const NormalizedSlackReactionEventSchema = z
  .object({
    type: z.literal("reaction"),
    id: SlackIdSchema,
    teamId: SlackIdSchema,
    appId: SlackIdSchema,
    /** Channel of the message that received the reaction. */
    channelId: SlackIdSchema,
    /** Timestamp of the message that received the reaction. */
    messageTs: SlackTimestampSchema,
    eventTs: SlackTimestampSchema,
    eventTime: z.number().int().nonnegative(),
    /** The person who reacted. */
    reactor: z.object({ id: SlackIdSchema, username: z.string().min(1).max(255).optional() }),
    reaction: z.object({ name: z.string().min(1).max(255), raw: z.string().min(1).max(255) }),
    /** Author of the reacted message, when Slack sent it. */
    itemUser: SlackIdSchema.optional(),
    createdAt: z.string(),
  })
  .strict();

export type NormalizedSlackReactionEvent = z.infer<typeof NormalizedSlackReactionEventSchema>;

/** Aliases of one emoji, mapped to the name Slack uses for it: the thumbs are `+1` and `-1`. */
const REACTION_ALIASES: Readonly<Record<string, string>> = {
  thumbsup: "+1",
  thumbsdown: "-1",
};

/**
 * One name per emoji: no colons, no skin tone, and the canonical alias.
 *
 * Slack sends `+1::skin-tone-3` for a toned thumb and may send `thumbsup` for the same emoji.
 *
 * @param raw - Reaction name from the event or from the trigger filter
 * @returns The canonical name, such as `+1`
 */
export function normalizeSlackReactionName(raw: string): string {
  const trimmed = raw.trim().replace(/^:/u, "").replace(/:$/u, "");
  const base = trimmed.replace(/::skin-tone-\d$/u, "");
  return REACTION_ALIASES[base] ?? base;
}

/**
 * Whether the reaction is one the trigger listens for.
 *
 * @param raw - Reaction name Slack sent
 * @param configured - `filters.reactions`, absent for every reaction
 * @returns True when the names agree after normalization
 */
export function slackReactionMatchesNames(
  raw: string,
  configured: readonly string[] | undefined,
): boolean {
  if (configured === undefined) return true;
  const name = normalizeSlackReactionName(raw);
  return configured.some((candidate) => normalizeSlackReactionName(candidate) === name);
}

/**
 * Reads `reaction_added` on a message. Every other event, a reaction on a file, and
 * `reaction_removed` give nothing: removing a reaction does not undo a run.
 *
 * @param envelope - Events API callback
 * @returns The normalized reaction, or undefined when the event is not one
 */
export function normalizeSlackReactionEvent(envelope: {
  type: "event_callback";
  team_id: string;
  api_app_id: string;
  event_id: string;
  event_time: number;
  event: unknown;
}): NormalizedSlackReactionEvent | undefined {
  const parsed = SlackReactionAddedSchema.safeParse(envelope.event);
  if (!parsed.success) return undefined;
  const event = parsed.data;
  return NormalizedSlackReactionEventSchema.parse({
    type: "reaction",
    id: envelope.event_id,
    teamId: envelope.team_id,
    appId: envelope.api_app_id,
    channelId: event.item.channel,
    messageTs: event.item.ts,
    eventTs: event.event_ts,
    eventTime: envelope.event_time,
    reactor: { id: event.user },
    reaction: { name: normalizeSlackReactionName(event.reaction), raw: event.reaction },
    ...(event.item_user === undefined ? {} : { itemUser: event.item_user }),
    createdAt: new Date(envelope.event_time * 1_000).toISOString(),
  });
}

/**
 * Receipt identity of one reaction: workspace, message, person, and emoji.
 *
 * Slack retries with the same event, and a person who removes the thumb and adds it again
 * (or picks another skin tone) sends a new event for the same rating. All of them share one
 * receipt, so only the first starts a run.
 *
 * @param event - Normalized reaction
 * @returns The delivery id
 */
export function slackReactionDeliveryId(event: NormalizedSlackReactionEvent): string {
  return [
    "slack-reaction",
    event.teamId,
    event.channelId,
    event.messageTs,
    event.reactor.id,
    event.reaction.name,
  ].join("-");
}

/**
 * The filters that do not need Slack: emoji, connection, workspace, and channel.
 *
 * `channels: ["*"]` is any conversation the bot receives events from. An absent list is the same.
 *
 * @param event - Normalized reaction
 * @param filters - Trigger filters
 * @param connectionId - Connection that delivered the event
 * @returns Whether the trigger can still run for this reaction
 */
export function matchesSlackReactionPlace(
  event: NormalizedSlackReactionEvent,
  filters: TriggerFilter | undefined,
  connectionId: string | null | undefined,
): boolean {
  if (filters === undefined) return false;
  if (!slackReactionMatchesNames(event.reaction.raw, filters.reactions)) return false;
  if (filters.connectionId !== undefined && filters.connectionId !== connectionId) return false;
  if (filters.workspace !== undefined && filters.workspace !== event.teamId) return false;
  const channels = filters.channels;
  return channels === undefined || channels.includes("*") || channels.includes(event.channelId);
}

/**
 * `from_users` names the person who reacted, by id or username. `*` is everyone and an absent
 * list is no one, as on every Slack event.
 *
 * @param event - Normalized reaction, with the reactor's username when it was looked up
 * @param filters - Trigger filters
 * @returns Whether this person may run the trigger
 */
export function matchesSlackReactor(
  event: NormalizedSlackReactionEvent,
  filters: TriggerFilter | undefined,
): boolean {
  const users = filters?.from_users;
  if (users === undefined) return false;
  if (users.includes("*") || users.includes(event.reactor.id)) return true;
  return event.reactor.username !== undefined && users.includes(event.reactor.username);
}

/**
 * Whether the trigger only takes reactions on this connection's own bot messages.
 *
 * @param filters - Trigger filters
 * @returns True unless the author set `item_from_bot: false`
 */
export function requiresBotItem(filters: TriggerFilter | undefined): boolean {
  return filters?.item_from_bot !== false;
}

/**
 * Cuts long text to {@link SLACK_REACTED_TEXT_LIMIT} characters.
 *
 * @param text - Message text
 * @returns The text, or its start followed by "…"
 */
export function truncateReactedText(text: string): string {
  if (text.length <= SLACK_REACTED_TEXT_LIMIT) return text;
  return `${text.slice(0, SLACK_REACTED_TEXT_LIMIT)}…`;
}

/**
 * The prompt line of a reaction run: there is no text the person wrote.
 *
 * @param event - Normalized reaction
 * @param author - Author of the reacted message, when known
 * @returns One line such as `Reaction +1 by gio on a message by kevin`
 */
export function slackReactionPrompt(
  event: NormalizedSlackReactionEvent,
  author: { id: string; name?: string | undefined } | undefined,
): string {
  const reactor = event.reactor.username ?? event.reactor.id;
  const by = author === undefined ? "" : ` by ${author.name ?? author.id}`;
  return `Reaction ${event.reaction.name} by ${reactor} on a message${by}`;
}

/**
 * The continuation scope of a reaction run.
 *
 * It is not the thread: the thread belongs to the run that posted the message, and a rating
 * must not resume that agent. Each accepted reaction is its own conversation.
 *
 * @param event - Normalized reaction
 * @returns The conversation key and label stored on the match
 */
export function slackReactionConversation(event: NormalizedSlackReactionEvent): {
  key: string;
  label: string;
} {
  return {
    key: JSON.stringify([
      "slack.reaction",
      event.teamId,
      event.channelId,
      event.messageTs,
      event.reactor.id,
      event.reaction.name,
    ]),
    label: "Slack reaction",
  };
}

const REACTION_FILTER_KEYS = ["reactions", "item_from_bot"] as const;

/**
 * Rejects the reaction filters on an event that does not read them.
 *
 * @param eventName - Trigger event, such as `slack.message`
 * @param filters - Authored filters
 * @throws When `reactions` or `item_from_bot` is set on another event
 */
export function assertEventReadsReactionFilters(
  eventName: string,
  filters: { reactions?: unknown; item_from_bot?: unknown },
): void {
  if (eventName === SLACK_REACTION_SOURCE) return;
  const unread = REACTION_FILTER_KEYS.filter((key) => filters[key] !== undefined);
  if (unread.length === 0) return;
  throw new Error(
    `${eventName} does not read ${unread.join(", ")} and would ignore ${unread.length === 1 ? "it" : "them"}.`,
  );
}
