import type { ProviderEventAcceptance } from "../../db/types.js";
import { reportFailure } from "../../failures/index.js";
import { readBoundedRequestBody } from "../../http/request-body.js";
import { logProviderEventIntake } from "../audit.js";
import type { ProviderEventDropReasonCode } from "../drop-reason.js";
import type { TriggerHandler, TriggerSource } from "../index.js";
import type { TelegramBotApi } from "../../providers/telegram/client.js";
import {
  NormalizedTelegramMessageEventSchema,
  TelegramUpdateSchema,
  type NormalizedTelegramMessageEvent,
  type TelegramAttachment,
  type TelegramEntity,
  type TelegramMessage,
  type TelegramUpdate,
} from "./events.js";
import { localeFromLanguageCode } from "../../i18n/messages.js";
import {
  settleTelegramChoice,
  telegramChoiceArrival,
  telegramChoiceLabelFromMarkup,
} from "./feedback.js";
import { telegramElicitationAction } from "./elicitation.js";

const MAX_BODY_BYTES = 1_048_576;

export interface TelegramAcceptInput {
  chatId: string;
  deliveryId: string;
  source: string;
  payload: unknown;
  receivedAt: Date;
  dropReason?: ProviderEventDropReasonCode;
}

export interface CreateTelegramSourceOptions {
  /** Read at message time: getMe resolves asynchronously after the source starts. */
  getBotUsername(): string;
  /** The bot's numeric id, which is the only handle a text_mention carries. */
  getBotId?(): number | undefined;
  secretToken?: string;
  webhookUrl?: string;
  api: TelegramBotApi;
  accept(input: TelegramAcceptInput): Promise<ProviderEventAcceptance>;
  /** Chooses the label for a callback value, from the choices the last finish offered. */
  choiceLabel?(value: string): string | undefined;
  /** Locale of the run that offered the buttons, read from its stored receipt. */
  localeFor?(receiptId: string): Promise<string | undefined>;
  /** Answers a tap on an MCP confirmation card; it never becomes a run. */
  settleElicitation?(input: TelegramElicitationClickInput): Promise<void>;
}

export interface TelegramElicitationClickInput {
  chatId: string;
  messageId: number;
  requestId: string;
  decision: "allow" | "decline";
  actor: { id: string; username?: string | undefined; firstName?: string | undefined };
  languageCode?: string | undefined;
}

export interface TelegramSource extends TriggerSource {
  handle(request: Request): Promise<Response>;
}

/**
 * A Telegram webhook intake. The bot token is not accepted as a query parameter: the webhook
 * is protected by Telegram's `X-Telegram-Bot-Api-Secret-Token` header.
 */
export function createTelegramSource(options: CreateTelegramSourceOptions): TelegramSource {
  const handlers = new Set<TriggerHandler>();
  return {
    async start(handler) {
      handlers.add(handler);
      if (options.webhookUrl !== undefined) {
        await options.api.setWebhook(options.webhookUrl, options.secretToken);
      }
    },
    async stop() {
      handlers.clear();
    },
    async handle(request) {
      return handleUpdate(request, handlers, options);
    },
  };
}

/** The path the Hub must route Telegram updates to. */
export const TELEGRAM_WEBHOOK_PATH = "/api/integrations/telegram/events";

export function telegramWebhookUrl(baseUrl: string): string {
  return new URL(TELEGRAM_WEBHOOK_PATH, baseUrl).toString();
}

async function handleUpdate(
  request: Request,
  handlers: Set<TriggerHandler>,
  options: CreateTelegramSourceOptions,
): Promise<Response> {
  if (
    options.secretToken !== undefined &&
    request.headers.get("x-telegram-bot-api-secret-token") !== options.secretToken
  ) {
    return new Response("Unauthorized", { status: 401 });
  }
  const body = await readBoundedRequestBody(request, MAX_BODY_BYTES);
  if (body instanceof Response) return body;
  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
  } catch {
    return Response.json({ error: "invalid update" }, { status: 400 });
  }
  const parsed = TelegramUpdateSchema.safeParse(payload);
  if (!parsed.success) return Response.json({ error: "invalid update" }, { status: 400 });

  const update = parsed.data;
  // A callback query is the click of an inline-keyboard button. Turn it into a normal message
  // so the next run sees the same arrival sentence Slack uses for a choice.
  if (update.callback_query !== undefined) {
    await handleTelegramCallback(update.callback_query, handlers, options);
    return new Response("OK", { status: 200 });
  }

  const message = update.message ?? update.edited_message;
  if (message !== undefined) {
    const normalized = normalizeMessage(message, options.getBotUsername(), options.getBotId?.());
    if (normalized !== undefined) await dispatch(normalized, handlers, options);
  }
  return new Response("OK", { status: 200 });
}

/**
 * A confirmation button answers the MCP call. It is not a run of its own.
 *
 * @returns Whether this tap was an elicitation answer
 */
async function acknowledgeElicitationTap(
  callback: NonNullable<TelegramUpdate["callback_query"]>,
  options: CreateTelegramSourceOptions,
): Promise<boolean> {
  if (callback.data === undefined || options.settleElicitation === undefined) return false;
  const elicitation = telegramElicitationAction(callback.data);
  if (elicitation === undefined) return false;
  await options.api.answerCallbackQuery(callback.id).catch((error: unknown) => {
    reportCodeFailure(error, "telegram.elicitation_ack", `callback ${callback.id}`);
  });
  const username = callback.from.username;
  await options.settleElicitation({
    chatId: String(callback.message?.chat.id ?? callback.from.id),
    messageId: callback.message?.message_id ?? 0,
    requestId: elicitation.requestId,
    decision: elicitation.decision,
    actor:
      username === undefined
        ? { id: String(callback.from.id), firstName: callback.from.first_name }
        : { id: String(callback.from.id), username },
    ...(callback.from.language_code === undefined
      ? {}
      : { languageCode: callback.from.language_code }),
  });
  return true;
}

/** One button tap: acknowledge, enqueue the choice, then settle the card. */
async function handleTelegramCallback(
  callback: NonNullable<TelegramUpdate["callback_query"]>,
  handlers: Set<TriggerHandler>,
  options: CreateTelegramSourceOptions,
): Promise<void> {
  if (callback.data === undefined) return;
  if (await acknowledgeElicitationTap(callback, options)) return;
  const choiceLabel = telegramChoiceLabelFromMarkup(callback.message?.reply_markup, callback.data);
  const arrival = telegramChoiceArrival({ label: choiceLabel, value: callback.data });
  // Acknowledging the tap is cosmetic. A stale or replayed callback id must not
  // stop the choice from reaching the agent, but a real failure goes to the log.
  await options.api.answerCallbackQuery(callback.id).catch((error: unknown) => {
    reportCodeFailure(error, "telegram.callback_ack", `callback ${callback.id}`);
  });
  const receiptId = await dispatch(
    {
      type: "message",
      // Keyed by the card and the choice, never by the tap id: a repeated or
      // delayed tap on the same card must reuse the same durable receipt.
      id: `callback-${callback.message?.message_id ?? 0}-${callback.data}`,
      chatId: String(callback.message?.chat.id ?? callback.from.id),
      chatType: callback.message?.chat.type ?? "private",
      messageId: callback.message?.message_id ?? 0,
      content: arrival,
      author: {
        id: String(callback.from.id),
        username: callback.from.username,
        firstName: callback.from.first_name,
        isBot: callback.from.is_bot ?? false,
      },
      mentionedBot: false,
      anyMention: false,
      createdAt: new Date().toISOString(),
      attachments: [],
    },
    handlers,
    options,
  );
  if (receiptId === undefined) return;
  await settleCallbackCard(callback, choiceLabel, receiptId, options);
}

async function settleCallbackCard(
  callback: NonNullable<TelegramUpdate["callback_query"]>,
  choiceLabel: string,
  receiptId: string,
  options: CreateTelegramSourceOptions,
): Promise<void> {
  // Trigger locale first, then the language the clicker set on their client.
  const configured = await options.localeFor?.(receiptId).catch(() => undefined);
  const locale = configured ?? localeFromLanguageCode(callback.from.language_code);
  const user =
    callback.from.username === undefined ? callback.from.first_name : `@${callback.from.username}`;
  try {
    await settleTelegramChoice(options.api, {
      chatId: String(callback.message?.chat.id ?? callback.from.id),
      messageId: callback.message?.message_id ?? 0,
      text: callback.message?.text ?? choiceLabel,
      label: choiceLabel,
      user,
      locale,
    });
  } catch (error) {
    reportCodeFailure(error, "telegram.choice_edit", "card edit");
  }
}

function reportCodeFailure(error: unknown, operation: string, detail: string): void {
  const code =
    error instanceof Error && "code" in error && typeof error.code === "string"
      ? error.code
      : undefined;
  reportFailure(
    new Error(`${operation} failed for ${detail}: ${code ?? "unknown"}`, { cause: error }),
    {
      operation,
      component: "triggers",
      provider: "telegram",
    },
  );
}

async function dispatch(
  event: NormalizedTelegramMessageEvent,
  handlers: Set<TriggerHandler>,
  options: CreateTelegramSourceOptions,
): Promise<string | undefined> {
  const deliveryId = `telegram-${event.chatId}-${event.messageId}-${event.id}`;
  let acceptance: ProviderEventAcceptance;
  try {
    acceptance = await options.accept({
      chatId: event.chatId,
      source: `telegram.${event.type}`,
      deliveryId,
      payload: event,
      receivedAt: new Date(event.createdAt),
      ...(handlers.size === 0 ? { dropReason: "configuration_unavailable" as const } : {}),
    });
  } catch (error) {
    reportFailure(error, {
      operation: "telegram.source.accept",
      component: "triggers",
      provider: "telegram",
    });
    return undefined;
  }
  logProviderEventIntake({
    provider: "telegram",
    source: `telegram.${event.type}`,
    deliveryId,
    resourceId: event.chatId,
    acceptance,
  });
  if (acceptance.status !== "accepted") return undefined;
  for (const accepted of acceptance.events) {
    for (const handler of handlers) await handler(accepted);
  }
  return acceptance.receiptId;
}

/** Converts a raw Telegram message into a normalized event. */
export function normalizeMessage(
  message: TelegramMessage,
  botUsername: string,
  botId?: number,
): NormalizedTelegramMessageEvent | undefined {
  const text = message.text ?? message.caption ?? "";
  const entities = message.entities ?? message.caption_entities ?? [];
  const mention = readMention(text, entities, botUsername, botId);
  // A group message that mentions anybody stays a `mention` event so a trigger can read
  // `any_mention`. Only a mention of this Hub's own bot opens a `telegram.mention` trigger.
  const type: "message" | "mention" =
    message.chat.type !== "private" && mention.any ? "mention" : "message";
  const repliedContent = readRepliedContent(message);
  const replyTo =
    message.reply_to_message === undefined || repliedContent === undefined
      ? undefined
      : {
          messageId: message.reply_to_message.message_id,
          content: repliedContent,
          ...(message.reply_to_message.from === undefined
            ? {}
            : { author: message.reply_to_message.from }),
        };
  return NormalizedTelegramMessageEventSchema.parse({
    type,
    id: `${message.chat.id}:${message.message_id}`,
    chatId: String(message.chat.id),
    chatType: message.chat.type,
    messageId: message.message_id,
    content: text,
    author: {
      id: String(message.from?.id ?? message.chat.id),
      username: message.from?.username,
      firstName: message.from?.first_name ?? message.chat.title ?? "Telegram",
      isBot: message.from?.is_bot ?? false,
    },
    mentionedBot: mention.bot,
    anyMention: mention.any,
    ...(replyTo === undefined ? {} : { replyTo }),
    createdAt: new Date(message.date * 1000).toISOString(),
    attachments: normalizeAttachments(message),
  });
}

/** Who a message mentions: `bot` is this Hub's bot, `any` is anybody at all. */
interface TelegramMention {
  bot: boolean;
  any: boolean;
}

/**
 * Reads the mentions of a message. Telegram tags an @handle with a `mention` entity and a
 * handle-less user with `text_mention`, whose only identifier is the user id. The entity is
 * the source of truth; the text is a fallback for a payload that arrives without entities.
 *
 * @param text - Message text, already resolved from `text` or `caption`
 * @param entities - Entities of that text
 * @param botUsername - The Hub bot's handle, empty until getMe resolves
 * @param botId - The bot's numeric id, which is what a text_mention carries
 * @returns Whether this bot is mentioned and whether anybody is
 */
function readMention(
  text: string,
  entities: readonly TelegramEntity[],
  botUsername: string,
  botId: number | undefined,
): TelegramMention {
  const handle = botUsername.replace(/^@/u, "").toLowerCase();
  let any = false;
  let bot = false;
  for (const entity of entities) {
    if (entity.type === "text_mention") {
      any = true;
      if (botId !== undefined && entity.user?.id === botId) bot = true;
      else if (handle !== "" && entity.user?.username?.toLowerCase() === handle) bot = true;
      continue;
    }
    if (entity.type !== "mention") continue;
    any = true;
    const token = (entity.text ?? sliceEntity(text, entity)).trim().toLowerCase();
    if (handle !== "" && token === `@${handle}`) bot = true;
  }
  if (bot) return { bot: true, any: true };
  const tokens = readTextMentionTokens(text);
  return {
    bot: handle !== "" && tokens.includes(`@${handle}`),
    any: any || tokens.length > 0,
  };
}

/**
 * The @handles written in a message text, with the boundary that keeps an email address from
 * counting. Telegram usernames are letters, digits and underscores, so anything else ends one.
 *
 * @param text - Message text
 * @returns The handles found, lowercased, each still carrying its @
 */
function readTextMentionTokens(text: string): string[] {
  const tokens: string[] = [];
  for (const match of text.matchAll(/@[A-Za-z0-9_]{2,}/gu)) {
    const start = match.index ?? 0;
    // `gio@example.com` and `@@named` are not mentions of anybody.
    if (start > 0 && /[\w@]/u.test(text[start - 1] ?? "")) continue;
    tokens.push(match[0].toLowerCase());
  }
  return tokens;
}

/** Text and links of the message this update replied to, for the agent's prompt. */
function readRepliedContent(message: TelegramMessage): string | undefined {
  const replied = message.reply_to_message;
  if (replied === undefined) return undefined;
  const text = replied.text ?? replied.caption ?? "";
  const urls = (replied.entities ?? replied.caption_entities ?? [])
    .filter((entity) => entity.type === "url" || entity.type === "text_link")
    // text_link carries the address in `url`, not in `text`.
    .map((entity) =>
      entity.type === "text_link" ? (entity.url ?? "") : (entity.text ?? sliceEntity(text, entity)),
    )
    .filter((url) => url.length > 0 && !text.includes(url));
  const content = [text, ...urls].filter((part) => part.length > 0).join("\n");
  return content.length > 0 ? content : undefined;
}

function sliceEntity(text: string, entity: { offset: number; length: number }): string {
  return text.slice(entity.offset, entity.offset + entity.length);
}

function normalizeAttachments(message: TelegramMessage): TelegramAttachment[] {
  const attachments: TelegramAttachment[] = [];
  if (message.photo !== undefined && message.photo.length > 0) {
    const largest = message.photo.at(-1)!;
    attachments.push({
      fileId: largest.file_id,
      filename: `photo-${largest.file_id}.jpg`,
      contentType: "image/jpeg",
      size: 0,
    });
  }
  for (const item of [message.document, message.video]) {
    if (item === undefined) continue;
    attachments.push({
      fileId: item.file_id,
      filename: item.file_name ?? item.file_id,
      contentType: item.mime_type ?? null,
      size: item.file_size ?? 0,
    });
  }
  return attachments;
}
