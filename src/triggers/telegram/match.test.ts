import { describe, expect, it } from "vitest";
import { compileHubConfig, parseCompiledHubConfig } from "../../config/compiler.js";
import type { NormalizedTelegramMessageEvent } from "./events.js";
import { matchTelegramTriggers, readTelegramPromptBody } from "./match.js";
import { createTelegramTriggerProvider } from "./provider.js";

function event(
  overrides: Partial<NormalizedTelegramMessageEvent> = {},
): NormalizedTelegramMessageEvent {
  return {
    type: "mention",
    id: "chat:1",
    chatId: "-1001",
    chatType: "group",
    messageId: 1,
    content: "@kevin_bot oi",
    author: { id: "99", username: "gio", firstName: "Gio", isBot: false },
    mentionedBot: true,
    anyMention: true,
    createdAt: "2026-01-01T00:00:00.000Z",
    attachments: [],
    ...overrides,
  };
}

const triggers = [
  { name: "mention", on: "telegram.mention", filters: { from_users: ["*"] } },
  { name: "messages", on: "telegram.message", filters: { from_users: ["*"] } },
] as const;

describe("telegram materialized context", () => {
  it("exposes the trigger message author so the agent can resolve the SRE identity", async () => {
    const provider = createTelegramTriggerProvider({
      configurationStoreForProject: () => {
        throw new Error("not used");
      },
      getBotUsername: () => "kevin_bot",
    });
    const context = await provider.materializeContext!({
      executionId: "execution",
      organizationId: "org",
      projectId: "project",
      providerEventReceiptId: "receipt",
      triggerContext: {
        provider: "telegram",
        organizationId: "org",
        target: { provider: "telegram", chatId: "-1001", messageId: 1 },
        event: {
          telegram: {
            event_type: "mention",
            connection_id: null,
            chat: { id: "-1001", type: "group" },
            trigger_message: {
              id: "chat:1",
              text: "@kevin_bot oi",
              body: "oi",
              author: { id: "99", username: "gio", first_name: "Gio", is_bot: false },
              created_at: "2026-01-01T00:00:00.000Z",
              chat: { id: "-1001" },
            },
            trigger_thread_context: { status: "not_applicable" },
          },
        },
      },
    });
    expect(context.telegram.trigger_message.author.id).toBe("99");
  });
});

describe("matchTelegramTriggers", () => {
  it("matches a group mention for telegram.mention", () => {
    const result = matchTelegramTriggers({ triggers: [...triggers] }, event(), "kevin_bot");
    expect(result.map((match) => match.trigger.name)).toEqual(["mention"]);
  });

  it("rejects a group mention of someone else, whoever the trigger is", () => {
    const other = event({ content: "@giofolf me lembra", mentionedBot: false, anyMention: true });
    expect(matchTelegramTriggers({ triggers: [...triggers] }, other, "kevin_bot")).toHaveLength(0);
  });

  it("keeps self_mention_only accepted while a mention of this bot is already the default", () => {
    const strict = [
      {
        name: "mention",
        on: "telegram.mention",
        filters: { from_users: ["*"], self_mention_only: true },
      },
    ];
    const own = event({ content: "@kevin_bot oi", mentionedBot: true });
    const other = event({ content: "@folfa_bot me lembra", mentionedBot: false, anyMention: true });
    expect(matchTelegramTriggers({ triggers: strict }, own, "kevin_bot")).toHaveLength(1);
    expect(matchTelegramTriggers({ triggers: strict }, other, "kevin_bot")).toHaveLength(0);
  });

  it("accepts any @mention only when any_mention is on", () => {
    const anyMention = [
      {
        name: "mention",
        on: "telegram.mention",
        filters: { from_users: ["*"], any_mention: true },
      },
    ];
    const other = event({ content: "@giofolf me lembra", mentionedBot: false, anyMention: true });
    const own = event({ content: "@kevin_bot oi", mentionedBot: true });
    expect(matchTelegramTriggers({ triggers: anyMention }, other, "kevin_bot")).toHaveLength(1);
    expect(matchTelegramTriggers({ triggers: anyMention }, own, "kevin_bot")).toHaveLength(1);
    // A message with no mention at all stays out, even for any_mention.
    const plain = event({
      type: "message",
      content: "só um recado",
      mentionedBot: false,
      anyMention: false,
    });
    expect(matchTelegramTriggers({ triggers: anyMention }, plain, "kevin_bot")).toHaveLength(0);
  });

  it("treats groups: ['*'] as any group", () => {
    const anyGroup = [
      { name: "mention", on: "telegram.mention", filters: { from_users: ["*"], groups: ["*"] } },
    ];
    expect(
      matchTelegramTriggers({ triggers: anyGroup }, event({ chatId: "-5160361212" }), "kevin_bot"),
    ).toHaveLength(1);
  });
  it("does not match a plain group message to telegram.mention", () => {
    const plain = event({ type: "message", mentionedBot: false, content: "só um recado" });
    const result = matchTelegramTriggers({ triggers: [...triggers] }, plain, "kevin_bot");
    expect(result.map((match) => match.trigger.name)).toEqual(["messages"]);
  });

  it("matches a private message only when direct_messages is on", () => {
    const dm = event({ chatType: "private", chatId: "55", type: "message", mentionedBot: false });
    const withDm = [
      { name: "dm", on: "telegram.message", filters: { from_users: ["*"], direct_messages: true } },
    ];
    expect(matchTelegramTriggers({ triggers: withDm }, dm, "kevin_bot")).toHaveLength(1);
    expect(matchTelegramTriggers({ triggers: [...triggers] }, dm, "kevin_bot")).toHaveLength(0);
  });

  it("honours the groups allowlist", () => {
    const filtered = [
      { name: "g", on: "telegram.mention", filters: { from_users: ["*"], groups: ["-1001"] } },
    ];
    expect(matchTelegramTriggers({ triggers: filtered }, event(), "kevin_bot")).toHaveLength(1);
    const other = event({ chatId: "-9999" });
    expect(matchTelegramTriggers({ triggers: filtered }, other, "kevin_bot")).toHaveLength(0);
  });

  it("ignores messages from other bots unless include_bots is set", () => {
    const fromBot = event({ author: { id: "7", firstName: "Other", isBot: true } });
    expect(matchTelegramTriggers({ triggers: [...triggers] }, fromBot, "kevin_bot")).toHaveLength(
      0,
    );
    const allowed = [
      { name: "m", on: "telegram.mention", filters: { from_users: ["*"], include_bots: true } },
    ];
    expect(matchTelegramTriggers({ triggers: allowed }, fromBot, "kevin_bot")).toHaveLength(1);
  });

  it("ignores its own messages", () => {
    const own = event({ author: { id: "kevin_bot", firstName: "Kevin", isBot: true } });
    expect(matchTelegramTriggers({ triggers: [...triggers] }, own, "kevin_bot")).toHaveLength(0);
  });

  it("reads the prompt body without the mention token", () => {
    expect(readTelegramPromptBody(event(), "kevin_bot")).toBe("oi");
  });

  it("does not match a telegram.message that misses every contains_any term", () => {
    const compiled = telegramMessage({ contains_any: ["GATE-PROBE"] });
    const plain = event({ type: "message", mentionedBot: false, content: "só um recado" });
    expect(matchTelegramTriggers(compiled, plain, "kevin_bot")).toHaveLength(0);
  });

  it("matches a telegram.message that includes a contains_any term", () => {
    const compiled = telegramMessage({ contains_any: ["GATE-PROBE"] });
    const hit = event({
      type: "message",
      mentionedBot: false,
      content: "veja GATE-PROBE agora",
    });
    expect(matchTelegramTriggers(compiled, hit, "kevin_bot")).toHaveLength(1);
  });

  it("keeps contains_any on a stored telegram trigger that was saved before regex", () => {
    const compiled = telegramMessage({ contains_any: ["GATE-PROBE"] });
    const stored = structuredClone(compiled);
    Reflect.deleteProperty(stored.triggers[0]?.filters ?? {}, "regex");
    expect(stored.triggers[0]?.filters?.regex).toBeUndefined();
    const loaded = parseCompiledHubConfig(stored);
    const plain = event({ type: "message", mentionedBot: false, content: "só um recado" });
    const hit = event({
      type: "message",
      mentionedBot: false,
      content: "veja GATE-PROBE agora",
    });
    expect(matchTelegramTriggers(loaded, plain, "kevin_bot")).toHaveLength(0);
    expect(matchTelegramTriggers(loaded, hit, "kevin_bot")).toHaveLength(1);
  });

  it("matches a telegram.message that contains the contains term wherever it appears", () => {
    const compiled = telegramMessage({ contains: "prova-mcp-7f3a" });
    for (const content of literalProbeMessages("prova-mcp-7f3a")) {
      const hit = event({ type: "message", mentionedBot: false, content });
      expect(matchTelegramTriggers(compiled, hit, "kevin_bot"), content).toHaveLength(1);
    }
  });

  it("matches a telegram.message that contains any contains_any term wherever it appears", () => {
    const compiled = telegramMessage({ contains_any: ["prova-mcp-7f3a"] });
    for (const content of literalProbeMessages("prova-mcp-7f3a")) {
      const hit = event({ type: "message", mentionedBot: false, content });
      expect(matchTelegramTriggers(compiled, hit, "kevin_bot"), content).toHaveLength(1);
    }
  });

  it("keeps a letter or number boundary around a contains term", () => {
    const contains = telegramMessage({ contains: "prova-mcp-7f3a" });
    const gluedLeft = event({
      type: "message",
      mentionedBot: false,
      content: "xprova-mcp-7f3a",
    });
    const gluedRight = event({
      type: "message",
      mentionedBot: false,
      content: "prova-mcp-7f3ax",
    });
    expect(matchTelegramTriggers(contains, gluedLeft, "kevin_bot")).toHaveLength(0);
    expect(matchTelegramTriggers(contains, gluedRight, "kevin_bot")).toHaveLength(0);
    const any = telegramMessage({ contains_any: ["prova-mcp-7f3a"] });
    expect(matchTelegramTriggers(any, gluedLeft, "kevin_bot")).toHaveLength(0);
    expect(matchTelegramTriggers(any, gluedRight, "kevin_bot")).toHaveLength(0);
  });

  it("treats pattern as a case-sensitive prefix", () => {
    const compiled = telegramMessage({ pattern: "GATE" });
    const prefixed = event({ type: "message", mentionedBot: false, content: "GATE agora" });
    const lower = event({ type: "message", mentionedBot: false, content: "gate agora" });
    expect(matchTelegramTriggers(compiled, prefixed, "kevin_bot")).toHaveLength(1);
    expect(matchTelegramTriggers(compiled, lower, "kevin_bot")).toHaveLength(0);
  });
});

function literalProbeMessages(term: string): string[] {
  return [
    `${term} começou`,
    `isto ${term} aqui`,
    `termina em ${term}`,
    `${term}, resto`,
    `(${term}) resto`,
    `${term.toUpperCase()} em maiúsculas`,
    `@kevin_bot ${term}`,
  ];
}

function telegramMessage(filters: Record<string, unknown>) {
  return compileHubConfig({
    environments: [{ name: "runner", kind: "daemon", daemon: "runner", cwd: "/repo" }],
    triggers: [
      {
        name: "probe",
        on: "telegram.message",
        max_runtime: "1h",
        filters: { from_users: ["*"], ...filters },
        steps: [
          {
            id: "run",
            environment: "runner",
            max_runtime: "10m",
            idle_timeout: "1m",
            agent: { provider: "codex", mode: "default" },
            prompt: [{ text: "Read the message" }],
          },
        ],
      },
    ],
  });
}
