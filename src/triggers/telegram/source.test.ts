import { describe, expect, it } from "vitest";
import { createTelegramSource, normalizeMessage } from "./source.js";
import type { TelegramMessage } from "./events.js";

const BOT_ID = 42;
const BOT_USERNAME = "kevin_bot";

function message(text: string, entities: TelegramMessage["entities"]): TelegramMessage {
  return {
    message_id: 1,
    chat: { id: -1001, type: "group" },
    date: 1_700_000_000,
    text,
    entities,
  };
}

function normalize(text: string, entities: TelegramMessage["entities"]) {
  return normalizeMessage(message(text, entities), BOT_USERNAME, BOT_ID);
}

describe("Telegram mention normalization", () => {
  it("marks a mention of this bot", () => {
    const event = normalize("@kevin_bot oi", [
      { type: "mention", offset: 0, length: 10, text: "@kevin_bot" },
    ]);
    expect(event?.mentionedBot).toBe(true);
    expect(event?.anyMention).toBe(true);
    expect(event?.type).toBe("mention");
  });

  it("reads the bot mention from the entity offsets when the entity carries no text", () => {
    const event = normalize("@kevin_bot oi", [{ type: "mention", offset: 0, length: 10 }]);
    expect(event?.mentionedBot).toBe(true);
  });

  it("does not mark a mention of another person as a mention of this bot", () => {
    const text = "@giofolf nesse caso q não é js e não é plugin, é só o cache frio?";
    const event = normalize(text, [{ type: "mention", offset: 0, length: 8, text: "@giofolf" }]);
    expect(event?.mentionedBot).toBe(false);
    // Someone was mentioned, so a trigger that opts into `any_mention` can still see this.
    expect(event?.anyMention).toBe(true);
    expect(event?.type).toBe("mention");
  });

  it("marks a text_mention of this bot's user id", () => {
    const event = normalize("Kevin", [
      {
        type: "text_mention",
        offset: 0,
        length: 5,
        user: { id: BOT_ID, is_bot: true, first_name: "Kevin" },
      },
    ]);
    expect(event?.mentionedBot).toBe(true);
    expect(event?.type).toBe("mention");
  });

  it("does not mark a text_mention of another person", () => {
    const event = normalize("Gio", [
      { type: "text_mention", offset: 0, length: 3, user: { id: 99, first_name: "Gio" } },
    ]);
    expect(event?.mentionedBot).toBe(false);
    expect(event?.anyMention).toBe(true);
  });

  it("does not treat a reply to the bot's own message as a mention, like Slack and Discord", () => {
    const update = {
      message_id: 347,
      chat: { id: -5160361212, type: "supergroup" as const },
      date: 1_764_077_030,
      text: "e o cache frio?",
      reply_to_message: {
        message_id: 346,
        chat: { id: -5160361212, type: "supergroup" as const },
        date: 1_764_077_000,
        from: { id: BOT_ID, is_bot: true, first_name: "Kevin", username: BOT_USERNAME },
        text: "cache frio é o disco",
      },
    };
    const event = normalizeMessage(update, BOT_USERNAME, BOT_ID);
    expect(event?.mentionedBot).toBe(false);
    expect(event?.anyMention).toBe(false);
    expect(event?.replyTo?.content).toBe("cache frio é o disco");
  });

  it("ignores an unresolved bot username instead of matching every @", () => {
    const event = normalizeMessage(message("@giofolf oi", undefined), "", undefined);
    expect(event?.mentionedBot).toBe(false);
    expect(event?.anyMention).toBe(true);
  });

  it("does not read an @handle inside an email address", () => {
    const event = normalize("manda para gio@example.com", undefined);
    expect(event?.mentionedBot).toBe(false);
    expect(event?.anyMention).toBe(false);
  });

  it("keeps the replied-to message link when the reply text is only @e7kevinbot", () => {
    const link = "https://x.com/tldrcve/status/2125131518389657720";
    const update = {
      message_id: 347,
      chat: { id: -5160361212, type: "supergroup" as const },
      date: 1_764_077_030,
      text: "@e7kevinbot",
      entities: [{ type: "mention", offset: 0, length: 12 }],
      reply_to_message: {
        message_id: 346,
        chat: { id: -5160361212, type: "supergroup" as const },
        date: 1_764_077_000,
        from: { id: 123, is_bot: true, first_name: "tl;dr CVE" },
        text: link,
        entities: [{ type: "url", offset: 0, length: link.length }],
      },
    };
    const event = normalizeMessage(update, "e7kevinbot");
    expect(event?.content).toBe("@e7kevinbot");
    expect(event?.replyTo?.content).toContain(link);
  });

  it("keys a repeated tap by card and choice, not by callback id", async () => {
    const deliveries: string[] = [];
    const source = createTelegramSource({
      getBotUsername: () => "kevin_bot",
      getBotId: () => BOT_ID,
      api: {
        getMe: async () => ({ id: 1, username: "kevin_bot", firstName: "Kevin" }),
        getChat: async (chatId) => ({ id: Number(chatId), type: "group" }),
        setWebhook: async () => undefined,
        deleteWebhook: async () => undefined,
        sendMessage: async () => ({ messageId: 1, chatId: -1001 }),
        sendChatAction: async () => undefined,
        editMessageText: async () => undefined,
        answerCallbackQuery: async () => undefined,
        getFile: async () => undefined,
      },
      accept: async (input) => {
        deliveries.push(input.deliveryId);
        return {
          status: "accepted",
          receiptId: "receipt",
          events: [],
        };
      },
    });
    const tap = (id: string) =>
      new Request("https://hub.test/api/integrations/telegram/events", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          update_id: 1,
          callback_query: {
            id,
            from: { id: 7, is_bot: false, first_name: "Gio", username: "giofoli" },
            message: { message_id: 42, date: 1_700_000_000, chat: { id: -1001, type: "group" } },
            data: "cve_plan",
          },
        }),
      });
    await source.handle(tap("first-tap"));
    await source.handle(tap("late-duplicate-tap"));
    expect(deliveries).toEqual([
      "telegram--1001-42-callback-42-cve_plan",
      "telegram--1001-42-callback-42-cve_plan",
    ]);
  });

  it("keeps a text_link URL from the replied-to message when its text has no URL", () => {
    const url = "https://cve.now/CVE-2026-99288";
    const update = {
      message_id: 348,
      chat: { id: -5160361212, type: "supergroup" as const },
      date: 1_764_077_040,
      text: "@e7kevinbot",
      entities: [{ type: "mention", offset: 0, length: 12 }],
      reply_to_message: {
        message_id: 347,
        chat: { id: -5160361212, type: "supergroup" as const },
        date: 1_764_077_035,
        from: { id: 123, is_bot: true, first_name: "tl;dr CVE" },
        text: "NoisyTCP",
        entities: [{ type: "text_link", offset: 0, length: 8, url }],
      },
    };
    const event = normalizeMessage(update, "e7kevinbot");
    expect(event?.content).toBe("@e7kevinbot");
    expect(event?.replyTo?.content).toContain(url);
  });
});
