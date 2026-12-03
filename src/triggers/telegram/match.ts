import type {
  CompiledTriggerConfig as CompiledTrigger,
  TriggerFilter,
} from "../../config/index.js";
import { compileSlackTextClauses } from "../slack/text-filter.js";
import type { NormalizedTelegramMessageEvent } from "./events.js";

type MatchedTriggerDefinition = Pick<CompiledTrigger, "name" | "on" | "filters">;

export interface MatchedTelegramTrigger {
  event: NormalizedTelegramMessageEvent;
  trigger: MatchedTriggerDefinition;
}

/**
 * Matches a normalized Telegram message against `telegram.message` / `telegram.mention` triggers.
 *
 * `telegram.mention` means a mention of this Hub's own bot. A group message that mentions
 * somebody else needs a `telegram.message` trigger, unless the trigger opts into `any_mention`.
 * Private messages run `telegram.message` triggers when `direct_messages` is on.
 */
export function matchTelegramTriggers(
  config: { triggers: readonly MatchedTriggerDefinition[] },
  event: NormalizedTelegramMessageEvent,
  botUsername: string,
  connectionId?: string | null,
): MatchedTelegramTrigger[] {
  if (event.author.id === botUsername) return [];
  return config.triggers.flatMap((trigger) => {
    const expected = `telegram.${event.type}`;
    if (trigger.on !== expected) return [];
    if (!matchesFilter(event, trigger.filters, connectionId)) return [];
    return [{ event, trigger }];
  });
}

function matchesFilter(
  event: NormalizedTelegramMessageEvent,
  filter: TriggerFilter | undefined,
  connectionId?: string | null,
): boolean {
  if (filter === undefined) return false;

  if (event.author.isBot && filter.include_bots !== true) return false;

  if (filter.connectionId !== undefined && filter.connectionId !== connectionId) return false;

  if (
    filter.from_users === undefined ||
    (!filter.from_users.includes("*") &&
      !filter.from_users.includes(event.author.id) &&
      (event.author.username === undefined || !filter.from_users.includes(event.author.username)))
  ) {
    return false;
  }

  // Group allowlist. Telegram chat ids are numeric strings. "*" means any chat.
  if (!matchesChatList(readStrings(filter, "groups"), event.chatId)) return false;
  if (!matchesChatList(readStrings(filter, "channels"), event.chatId)) return false;

  if (event.chatType === "private") {
    if (filter.direct_messages !== true) return false;
  } else if (event.type === "mention" && !opensMentionTrigger(event, filter)) {
    return false;
  }

  return matchesText(event.content, filter);
}

/**
 * A `telegram.mention` trigger opens on a mention of this Hub's bot. `any_mention` is the
 * explicit opt-in to the older meaning — any @mention in the group, whoever it names.
 *
 * @param event - Normalized group message
 * @param filter - The trigger's filters
 * @returns Whether this message opens the trigger
 */
function opensMentionTrigger(
  event: NormalizedTelegramMessageEvent,
  filter: TriggerFilter,
): boolean {
  if (event.mentionedBot) return true;
  return filter.any_mention === true && (event.anyMention ?? false);
}

function matchesText(text: string, filter: TriggerFilter): boolean {
  const clauses = compileSlackTextClauses(filter);
  if (clauses === undefined) return true;
  return clauses.every((clause) => clause.test(text));
}

function readStrings(filter: TriggerFilter, key: "groups" | "channels"): string[] | undefined {
  const value = Reflect.get(filter, key);
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string" && entry.length > 0)
    : undefined;
}

/** Removes the leading `@botusername` token so prompts do not include the mention. */
export function readTelegramPromptBody(
  event: NormalizedTelegramMessageEvent,
  botUsername: string,
): string {
  const token = `@${botUsername.replace(/^@/u, "")}`;
  const index = event.content.indexOf(token);
  return index < 0 ? event.content : event.content.slice(index + token.length).trimStart();
}

function matchesChatList(list: readonly string[] | undefined, chatId: string): boolean {
  return list === undefined || list.includes("*") || list.includes(chatId);
}
