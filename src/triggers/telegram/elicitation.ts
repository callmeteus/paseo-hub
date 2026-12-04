import type { TelegramBotApi } from "../../providers/telegram/client.js";
import { reportFailure } from "../../failures/index.js";
import { editTelegramText, isParseFailure } from "./markdown.js";
import type {
  ElicitationCardInput,
  ElicitationCardPoster,
  ElicitationTarget,
} from "../../mcp/elicitation/index.js";

/**
 * MCP confirmation cards on Telegram.
 *
 * The answer travels in `callback_data`, which Telegram caps at 64 bytes: a
 * one-letter action, a separator, and the request id.
 */

const ALLOW_PREFIX = "elicit:allow:";
const DECLINE_PREFIX = "elicit:decline:";

export interface TelegramElicitationAction {
  requestId: string;
  decision: "allow" | "decline";
}

/** Reads a callback that belongs to an elicitation card. */
export function telegramElicitationAction(data: string): TelegramElicitationAction | undefined {
  if (data.startsWith(ALLOW_PREFIX))
    return { requestId: data.slice(ALLOW_PREFIX.length), decision: "allow" };
  if (data.startsWith(DECLINE_PREFIX))
    return { requestId: data.slice(DECLINE_PREFIX.length), decision: "decline" };
  return undefined;
}

const TELEGRAM_LIMIT = 4_000;

/**
 * The card as Telegram HTML.
 *
 * The title is bold. The command sits in an expandable quote under the
 * technical-details label, so it stays folded until the person opens it.
 */
export function telegramElicitationHtml(
  input: Pick<ElicitationCardInput, "title" | "body" | "details" | "detailsLabel">,
): string {
  const lines = [`<b>${escapeHtml(input.title)}</b>`];
  if (input.body.length > 0) lines.push(escapeHtml(input.body));
  if (input.details.length > 0) {
    lines.push(escapeHtml(input.detailsLabel));
    lines.push(`<blockquote expandable>${escapeHtml(fit(input.details))}</blockquote>`);
  }
  return lines.join("\n");
}

/** Plain fallback when Telegram refuses the HTML. The command is in a short code block. */
export function telegramElicitationPlain(
  input: Pick<ElicitationCardInput, "title" | "body" | "details" | "detailsLabel">,
): string {
  const lines = [input.title];
  if (input.body.length > 0) lines.push(input.body);
  if (input.details.length > 0) {
    lines.push("", input.detailsLabel, "```", fit(input.details), "```");
  }
  return lines.join("\n");
}

function fit(value: string): string {
  return value.length <= TELEGRAM_LIMIT ? value : `${value.slice(0, TELEGRAM_LIMIT - 1)}…`;
}

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/** Inline keyboard with the two buttons. */
export function telegramElicitationKeyboard(
  input: Pick<ElicitationCardInput, "allowLabel" | "declineLabel" | "requestId">,
): { inline_keyboard: { text: string; callback_data: string }[][] } {
  return {
    inline_keyboard: [
      [
        { text: input.allowLabel, callback_data: `${ALLOW_PREFIX}${input.requestId}` },
        { text: input.declineLabel, callback_data: `${DECLINE_PREFIX}${input.requestId}` },
      ],
    ],
  };
}

function telegramTarget(
  target: ElicitationTarget,
): target is Extract<ElicitationTarget, { provider: "telegram" }> {
  return target.provider === "telegram";
}

/** Draws the card with the bot the Hub already uses. */
export function telegramElicitationPoster(api: TelegramBotApi): ElicitationCardPoster {
  return {
    async post(input) {
      if (!telegramTarget(input.target)) return undefined;
      const replyMarkup = telegramElicitationKeyboard(input);
      try {
        const sent = await api.sendMessage({
          chatId: input.target.chatId,
          text: telegramElicitationHtml(input),
          parseMode: "HTML",
          replyMarkup,
        });
        return { messageTs: String(sent.messageId) };
      } catch (error) {
        if (!isParseFailure(error)) throw error;
        reportFailure(error, {
          operation: "telegram.elicitation.parse",
          component: "triggers",
          provider: "telegram",
        });
        const sent = await api.sendMessage({
          chatId: input.target.chatId,
          text: telegramElicitationPlain(input),
          replyMarkup,
        });
        return { messageTs: String(sent.messageId) };
      }
    },
    async update(input) {
      if (!telegramTarget(input.target)) return;
      const lead =
        input.body.length > 0 ? `**${input.title}**\n${input.body}` : `**${input.title}**`;
      await editTelegramText(api, {
        chatId: input.target.chatId,
        messageId: Number(input.messageTs),
        text: input.line.length > 0 ? `${lead}\n\n${input.line}` : lead,
        replyMarkup: { inline_keyboard: [] },
      });
    },
    async notice() {
      // Telegram has no ephemeral message; the click itself is acknowledged.
    },
  };
}

/** Answers the tap so Telegram stops the loading spinner on the button. */
export function acknowledgeTelegramElicitation(
  api: TelegramBotApi,
  callbackQueryId: string,
  text?: string,
): Promise<void> {
  return api.answerCallbackQuery(callbackQueryId, text);
}
