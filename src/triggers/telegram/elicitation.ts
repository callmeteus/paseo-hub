import type { TelegramBotApi } from "../../providers/telegram/client.js";
import { editTelegramText } from "./markdown.js";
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
      const sent = await api.sendMessage({
        chatId: input.target.chatId,
        text: input.text,
        replyMarkup: telegramElicitationKeyboard(input),
      });
      return { messageTs: String(sent.messageId) };
    },
    async update(input) {
      if (!telegramTarget(input.target)) return;
      await editTelegramText(api, {
        chatId: input.target.chatId,
        messageId: Number(input.messageTs),
        text: input.line.length > 0 ? `${input.text}\n\n${input.line}` : input.text,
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
