import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { z } from "zod";
import { compiledConfigurationHash } from "../../config/compiler.js";
import { ProjectConfigurationStore } from "../../configuration/store.js";
import { createMemoryDatabase } from "../../db/memory.js";
import type { ProviderEventAcceptance } from "../../db/types.js";
import { enforceSlackGuardrails, slackGuardrailCheck } from "../../workflows/guardrails.js";
import { compileTriggerDocument, TriggerDocumentError } from "../configuration/index.js";
import { isAcceptedTriggerProviderMatch, type TriggerHandler } from "../index.js";
import type {
  SlackBotClient,
  SlackReadMessage,
  SlackThreadMessage,
  SlackThreadReadResult,
} from "./client.js";
import { createSlackTriggerProvider } from "./provider.js";
import {
  normalizeSlackReactionEvent,
  normalizeSlackReactionName,
  slackReactionMatchesNames,
} from "./reaction.js";
import { createSlackReactExecutor } from "./react.js";
import { createSlackReplyExecutor } from "./reply.js";
import { intakeSlackEvent } from "./source/internal/intake.js";

const teamId = "T1";
const botUserId = "UBOT";
const threadRoot = "1795611989.216289";
const botAnswerTs = "1795612980.000001";

describe("Slack reaction names", () => {
  it("folds aliases, colons and skin tones into one name", () => {
    assert.equal(normalizeSlackReactionName("+1"), "+1");
    assert.equal(normalizeSlackReactionName("thumbsup"), "+1");
    assert.equal(normalizeSlackReactionName("+1::skin-tone-3"), "+1");
    assert.equal(normalizeSlackReactionName(":thumbsdown::skin-tone-6:"), "-1");
    assert.equal(normalizeSlackReactionName("-1"), "-1");
    assert.equal(normalizeSlackReactionName("eyes"), "eyes");
  });

  it("matches a configured alias against the reaction Slack sent", () => {
    assert.equal(slackReactionMatchesNames("+1::skin-tone-2", ["thumbsup"]), true);
    assert.equal(slackReactionMatchesNames("thumbsdown", ["+1", "-1"]), true);
    assert.equal(slackReactionMatchesNames("eyes", ["+1", "-1"]), false);
    assert.equal(slackReactionMatchesNames("eyes", undefined), true);
  });
});

describe("normalizeSlackReactionEvent", () => {
  it("keeps a reaction added to a message", () => {
    const event = normalizeSlackReactionEvent(
      reactionCallback({ eventId: "Ev1", reaction: "+1::skin-tone-3" }),
    );

    assert.deepEqual(event, {
      type: "reaction",
      id: "Ev1",
      teamId,
      appId: "A1",
      channelId: "C1",
      messageTs: botAnswerTs,
      eventTs: "1795613000.000100",
      eventTime: 1_795_613_000,
      reactor: { id: "U1" },
      reaction: { name: "+1", raw: "+1::skin-tone-3" },
      itemUser: botUserId,
      createdAt: new Date(1_795_613_000_000).toISOString(),
    });
  });

  it("ignores a reaction on a file and a removed reaction", () => {
    const file = reactionCallback({ eventId: "Ev2" });
    file.event.item = { type: "file", file: "F1" };
    assert.equal(normalizeSlackReactionEvent(file), undefined);

    const removed = reactionCallback({ eventId: "Ev3" });
    removed.event.type = "reaction_removed";
    assert.equal(normalizeSlackReactionEvent(removed), undefined);
  });
});

describe("slack.reaction intake", () => {
  it("accepts one receipt per message, person and reaction", async () => {
    const receipts = new ReceiptStore();
    const handlers = new Set<TriggerHandler>();
    const intake = (callback: unknown) =>
      intakeSlackEvent(callback, `signature-${JSON.stringify(callback).length}`, handlers, {
        appId: "A1",
        accept: (input) => receipts.accept(input),
      });

    await intake(reactionCallback({ eventId: "Ev-first", reaction: "+1" }));
    // Slack retries, or the person removes the thumb and adds it again with another skin tone.
    await intake(reactionCallback({ eventId: "Ev-retry", reaction: "+1" }));
    await intake(reactionCallback({ eventId: "Ev-again", reaction: "+1::skin-tone-4" }));
    await intake(reactionCallback({ eventId: "Ev-down", reaction: "-1" }));
    await intake(reactionCallback({ eventId: "Ev-other", reaction: "+1", user: "U2" }));
    const removed = reactionCallback({ eventId: "Ev-removed", reaction: "+1" });
    removed.event.type = "reaction_removed";
    await intake(removed);

    assert.deepEqual(
      receipts.decisions.map((decision) => [decision.source, decision.status]),
      [
        ["slack.reaction", "accepted"],
        ["slack.reaction", "duplicate"],
        ["slack.reaction", "duplicate"],
        ["slack.reaction", "accepted"],
        ["slack.reaction", "accepted"],
      ],
    );
    assert.equal(
      receipts.decisions[0]?.deliveryId,
      `slack-reaction-${teamId}-C1-${botAnswerTs}-U1-+1`,
    );
  });
});

describe("slack.reaction filters", () => {
  it("runs for a thumb on the bot's own message, by alias and skin tone", async () => {
    const { provider, project, revision } = await providerFor(reactionDocument());

    for (const reaction of ["+1", "thumbsup", "+1::skin-tone-3", "-1", "thumbsdown"]) {
      const result = await provider.match(
        external(project.id, revision.id, reactionCallback({ eventId: "Ev", reaction })),
      );
      assert.notEqual(typeof result, "string", reaction);
    }
    assert.equal(
      await provider.match(
        external(project.id, revision.id, reactionCallback({ eventId: "Ev", reaction: "eyes" })),
      ),
      "trigger_filters_rejected",
    );
  });

  it("ignores the bot's own reaction and every other bot", async () => {
    const client = new ReactionSlackClient({ bots: ["UOTHERBOT"] });
    const { provider, project, revision } = await providerFor(reactionDocument(), client);

    assert.equal(
      await provider.match(
        external(project.id, revision.id, reactionCallback({ eventId: "Ev", user: botUserId })),
      ),
      "trigger_filters_rejected",
    );
    assert.equal(
      await provider.match(
        external(project.id, revision.id, reactionCallback({ eventId: "Ev", user: "UOTHERBOT" })),
      ),
      "trigger_filters_rejected",
    );
  });

  it("requires the bot's message unless item_from_bot is false", async () => {
    const onBot = await providerFor(reactionDocument());
    const onPerson = reactionCallback({ eventId: "Ev", itemUser: "U9" });
    assert.equal(
      await onBot.provider.match(external(onBot.project.id, onBot.revision.id, onPerson)),
      "trigger_filters_rejected",
    );

    const anyMessage = await providerFor(reactionDocument({ itemFromBot: false }));
    assert.notEqual(
      typeof (await anyMessage.provider.match(
        external(anyMessage.project.id, anyMessage.revision.id, onPerson),
      )),
      "string",
    );
  });

  it("reads the message to decide when Slack leaves out item_user", async () => {
    const client = new ReactionSlackClient();
    const { provider, project, revision } = await providerFor(reactionDocument(), client);
    const withoutAuthor = reactionCallback({ eventId: "Ev", itemUser: null });

    assert.notEqual(
      typeof (await provider.match(external(project.id, revision.id, withoutAuthor))),
      "string",
    );
    assert.deepEqual(client.messageReads, [`C1:${botAnswerTs}`]);

    const personMessage = new ReactionSlackClient({ messageAuthor: "U9" });
    const other = await providerFor(reactionDocument(), personMessage);
    assert.equal(
      await other.provider.match(external(other.project.id, other.revision.id, withoutAuthor)),
      "trigger_filters_rejected",
    );
  });

  it("takes any channel for * and only the listed ones otherwise", async () => {
    const anywhere = await providerFor(reactionDocument({ channels: ["*"] }));
    const listed = await providerFor(reactionDocument({ channels: ["C2"] }));
    const event = reactionCallback({ eventId: "Ev" });

    assert.notEqual(
      typeof (await anywhere.provider.match(
        external(anywhere.project.id, anywhere.revision.id, event),
      )),
      "string",
    );
    assert.equal(
      await listed.provider.match(external(listed.project.id, listed.revision.id, event)),
      "trigger_filters_rejected",
    );
  });

  it("applies from_users to the person who reacted", async () => {
    const { provider, project, revision } = await providerFor(
      reactionDocument({ fromUsers: ["U2"] }),
    );

    assert.equal(
      await provider.match(external(project.id, revision.id, reactionCallback({ eventId: "Ev" }))),
      "trigger_filters_rejected",
    );
    assert.notEqual(
      typeof (await provider.match(
        external(project.id, revision.id, reactionCallback({ eventId: "Ev", user: "U2" })),
      )),
      "string",
    );
  });
});

describe("slack.reaction run", () => {
  it("materializes the reaction, the reacted message and its thread", async () => {
    const client = new ReactionSlackClient();
    const { provider, project, revision } = await providerFor(reactionDocument(), client);
    const match = (
      await provider.match(
        external(project.id, revision.id, reactionCallback({ eventId: "Ev", reaction: "+1" })),
      )
    )[0];
    if (!isAcceptedTriggerProviderMatch(match)) throw new Error("expected accepted match");

    assert.equal(match.invocation.prompt, "Reaction +1 by gio on a message by kevin");
    assert.equal(match.conversation?.label, "Slack reaction");
    const context = await provider.materializeContext!({
      executionId: "execution-reaction",
      organizationId: "org-1",
      projectId: project.id,
      providerEventReceiptId: "11111111-1111-4111-8111-111111111150",
      triggerContext: match.triggerContext,
    });

    assert.equal(context.slack.event_type, "reaction");
    assert.deepEqual(context.slack.reaction, { name: "+1", raw: "+1" });
    assert.deepEqual(context.slack.reactor, { id: "U1", name: "gio" });
    assert.deepEqual(context.slack.reacted_message, {
      channel: "C1",
      ts: botAnswerTs,
      thread_ts: threadRoot,
      author: { id: botUserId, name: "kevin" },
      text: "Use the staging database.\nattached card text",
      permalink: `https://acme.slack.com/archives/C1/p${botAnswerTs.replace(".", "")}`,
    });
    assert.equal(context.slack.thread.status, "available");
    // The root and the newest 20 replies, oldest first.
    assert.equal(context.slack.thread.messages.length, 21);
    assert.equal(context.slack.thread.messages[0]?.ts, threadRoot);
    assert.equal(context.slack.thread.messages[1]?.ts, "1795612000.000005");
    assert.equal(context.slack.thread.messages.at(-1)?.ts, "1795612000.000024");
  });

  it("truncates a long reacted message", async () => {
    const client = new ReactionSlackClient({ messageText: "x".repeat(10_000) });
    const { provider, project, revision } = await providerFor(reactionDocument(), client);
    const match = (
      await provider.match(external(project.id, revision.id, reactionCallback({ eventId: "Ev" })))
    )[0];
    if (!isAcceptedTriggerProviderMatch(match)) throw new Error("expected accepted match");
    const context = await provider.materializeContext!({
      executionId: "execution-reaction",
      organizationId: "org-1",
      projectId: project.id,
      providerEventReceiptId: "11111111-1111-4111-8111-111111111151",
      triggerContext: match.triggerContext,
    });

    const text = context.slack.reacted_message?.text ?? "";
    assert.ok(text.length <= 4_001);
    assert.ok(text.endsWith("…"));
  });

  it("reacts on the reacted message and replies in its thread, inside the guardrails", async () => {
    const client = new ReactionSlackClient();
    const { provider, project, revision } = await providerFor(
      reactionDocument({ guardrails: true }),
      client,
    );
    const match = (
      await provider.match(external(project.id, revision.id, reactionCallback({ eventId: "Ev" })))
    )[0];
    if (!isAcceptedTriggerProviderMatch(match)) throw new Error("expected accepted match");

    for (const toolType of ["slack.react", "slack.reply"]) {
      enforceSlackGuardrails(
        slackGuardrailCheck({
          guardrails: [{ id: "slack.same_channel" }, { id: "slack.same_thread" }],
          toolType,
          triggerContext: match.triggerContext,
          outputContext: match.outputContext,
        }),
      );
    }
    await createSlackReactExecutor({ client })({
      agentExecutionId: "execution-reaction",
      toolType: "slack.react",
      args: { name: "memo" },
      outputContext: match.outputContext,
      triggerContext: match.triggerContext,
    });
    await createSlackReplyExecutor({ client })({
      agentExecutionId: "execution-reaction",
      toolType: "slack.reply",
      args: { content: "Noted." },
      outputContext: match.outputContext,
      triggerContext: match.triggerContext,
    });

    assert.deepEqual(client.added, [{ channelId: "C1", messageTs: botAnswerTs, name: "memo" }]);
    assert.deepEqual(client.sent, [{ channelId: "C1", threadTs: threadRoot, content: "Noted." }]);
  });

  it("starts its own conversation instead of resuming the thread's agent", async () => {
    const { provider, project, revision } = await providerFor(reactionDocument());
    const match = (
      await provider.match(external(project.id, revision.id, reactionCallback({ eventId: "Ev" })))
    )[0];
    if (!isAcceptedTriggerProviderMatch(match)) throw new Error("expected accepted match");

    assert.notEqual(match.conversation?.key, JSON.stringify(["slack", teamId, "C1", threadRoot]));
  });
});

describe("slack.reaction document", () => {
  it("accepts the reaction filters", () => {
    const compiled = compileTriggerDocument(reactionDocument());

    assert.deepEqual(compiled.events[0]?.filters?.reactions, ["+1", "-1"]);
    assert.equal(compiled.events[0]?.filters?.item_from_bot, true);
  });

  it("rejects an unknown filter, an empty reaction and reaction filters on another event", () => {
    assert.throws(
      () => compileTriggerDocument(reactionDocument({ extraFilter: "emoji: '+1'" })),
      TriggerDocumentError,
    );
    assert.throws(
      () => compileTriggerDocument(reactionDocument({ reactions: '["+1", ""]' })),
      TriggerDocumentError,
    );
    assert.throws(
      () => compileTriggerDocument(reactionDocument({ reactions: "[]" })),
      TriggerDocumentError,
    );
    assert.throws(
      () => compileTriggerDocument(reactionDocument({ event: "slack.message" })),
      /slack\.message does not read reactions, item_from_bot/u,
    );
    assert.throws(
      () => compileTriggerDocument(reactionDocument({ extraFilter: "regex: ['ok']" })),
      /slack\.reaction does not read regex/u,
    );
  });
});

interface ReactionDocumentOptions {
  event?: string;
  channels?: readonly string[];
  fromUsers?: readonly string[];
  itemFromBot?: boolean;
  reactions?: string;
  extraFilter?: string;
  guardrails?: boolean;
}

function reactionDocument(options: ReactionDocumentOptions = {}): string {
  return `
name: reaction-lesson
enabled: true
on:
  ${options.event ?? "slack.reaction"}:
    filters:
      reactions: ${options.reactions ?? '["+1", "-1"]'}
      channels: ${JSON.stringify(options.channels ?? ["*"])}
      from_users: ${JSON.stringify(options.fromUsers ?? ["*"])}
      item_from_bot: ${String(options.itemFromBot ?? true)}
${options.extraFilter === undefined ? "" : `      ${options.extraFilter}\n`}run:
  target:
    daemon: office
    cwd: /workspace
  agent:
    provider: opencode
    mode: default
  prompt: "Turn this reaction into a lesson. \${{ paseo.context }}"
  outputs:
    slack.reply: {}
    slack.react: {}
${options.guardrails === true ? "  guardrails:\n    - id: slack.same_channel\n    - id: slack.same_thread\n" : ""}`;
}

function reactionCallback(input: {
  eventId: string;
  reaction?: string;
  user?: string;
  itemUser?: string | null;
}) {
  return {
    type: "event_callback" as const,
    team_id: teamId,
    api_app_id: "A1",
    event_id: input.eventId,
    event_time: 1_795_613_000,
    event: {
      type: "reaction_added",
      user: input.user ?? "U1",
      reaction: input.reaction ?? "+1",
      item: { type: "message", channel: "C1", ts: botAnswerTs } as Record<string, string>,
      ...(input.itemUser === null ? {} : { item_user: input.itemUser ?? botUserId }),
      event_ts: "1795613000.000100",
    },
  };
}

function external(projectId: string, configurationRevisionId: string, callback: unknown) {
  const callbackEnvelope = z
    .object({
      team_id: z.string(),
      api_app_id: z.string(),
      event_id: z.string(),
      event_time: z.number(),
      event: z.unknown(),
    })
    .parse(callback);
  const payload = normalizeSlackReactionEvent({ type: "event_callback", ...callbackEnvelope });
  if (payload === undefined) throw new Error("expected a reaction");
  return {
    providerEventReceiptId: "11111111-1111-4111-8111-111111111150",
    organizationId: "org-1",
    projectId,
    configurationRevisionId,
    source: "slack.reaction",
    deliveryId: `slack-reaction-${payload.id}`,
    receivedAt: new Date(payload.eventTime * 1_000),
    resourceId: teamId,
    payload,
  };
}

/**
 * Stores one compiled automation as the project's active configuration.
 *
 * @param document - Automation YAML
 * @param client - Slack client the provider reads through
 * @returns The project, its revision, and the provider that reads it
 */
async function providerFor(document: string, client = new ReactionSlackClient()) {
  const database = createMemoryDatabase();
  const project = await database.createProject({
    organizationId: "org-1",
    name: "reactions",
    slug: "reactions",
    createdByUserId: "test-user",
  });
  const compiled = compileTriggerDocument(document);
  const configuration = {
    environments: [Object.assign({}, compiled.environment, { daemonId: "daemon-office" })],
    triggers: [...compiled.events],
  };
  const revision = await database.insertProjectConfigurationRevision({
    projectId: project.id,
    sourceKind: "manual",
    sourceEvidence: { kind: "test" },
    normalizedConfiguration: configuration,
    contentHash: compiledConfigurationHash(configuration),
    createdByUserId: "test-user",
  });
  await database.activateProjectConfigurationRevision(project.id, revision.id);
  const store = new ProjectConfigurationStore(database, project.id);
  const provider = createSlackTriggerProvider({
    configurationStoreForProject: () => store,
    botUserIdForWorkspace: () => Promise.resolve(botUserId),
    client,
  });
  return { project, revision, provider };
}

/**
 * Receipt identity the database enforces: one receipt per organization and delivery id.
 */
class ReceiptStore {
  decisions: Array<{ deliveryId: string; source: string; status: string }> = [];
  private readonly seen = new Set<string>();

  accept(input: {
    deliveryId: string;
    source: string;
    payload: unknown;
    receivedAt: Date;
    teamId: string;
  }): Promise<ProviderEventAcceptance> {
    const duplicate = this.seen.has(input.deliveryId);
    this.seen.add(input.deliveryId);
    this.decisions.push({
      deliveryId: input.deliveryId,
      source: input.source,
      status: duplicate ? "duplicate" : "accepted",
    });
    if (duplicate) return Promise.resolve({ status: "duplicate", receiptId: input.deliveryId });
    return Promise.resolve({ status: "accepted", receiptId: input.deliveryId, events: [] });
  }
}

/**
 * A workspace with one bot answer inside a long thread.
 */
class ReactionSlackClient implements SlackBotClient {
  added: Array<{ channelId: string; messageTs: string; name: string }> = [];
  sent: Array<{ channelId: string; threadTs: string | undefined; content: string }> = [];
  messageReads: string[] = [];

  constructor(
    private readonly options: {
      bots?: readonly string[];
      messageAuthor?: string;
      messageText?: string;
    } = {},
  ) {}

  sendMessage(input: { channelId: string; threadTs?: string; content: string }): Promise<void> {
    this.sent.push({
      channelId: input.channelId,
      threadTs: input.threadTs,
      content: input.content,
    });
    return Promise.resolve();
  }

  addReaction(input: { channelId: string; messageTs: string; name: string }): Promise<void> {
    this.added.push({ channelId: input.channelId, messageTs: input.messageTs, name: input.name });
    return Promise.resolve();
  }

  removeReaction(): Promise<void> {
    return Promise.resolve();
  }

  lookupUser(input: { userId: string }): Promise<{ name?: string; isBot: boolean }> {
    const names: Record<string, string> = { U1: "gio", U2: "ana", [botUserId]: "kevin" };
    const name = names[input.userId];
    return Promise.resolve({
      ...(name === undefined ? {} : { name }),
      isBot: input.userId === botUserId || this.options.bots?.includes(input.userId) === true,
    });
  }

  lookupUserName(input: { userId: string }): Promise<string | undefined> {
    return this.lookupUser(input).then((user) => user.name);
  }

  readMessage(input: { channelId: string; messageTs: string }): Promise<SlackReadMessage> {
    this.messageReads.push(`${input.channelId}:${input.messageTs}`);
    const author = this.options.messageAuthor ?? botUserId;
    return Promise.resolve({
      ts: input.messageTs,
      threadTs: threadRoot,
      author: { id: author },
      fromBot: author === botUserId,
      text: this.options.messageText ?? "Use the staging database.\nattached card text",
    });
  }

  readPermalink(input: { channelId: string; messageTs: string }): Promise<string> {
    return Promise.resolve(
      `https://acme.slack.com/archives/${input.channelId}/p${input.messageTs.replace(".", "")}`,
    );
  }

  readThreadMessages(input: { threadTs: string }): Promise<SlackThreadReadResult> {
    const root: SlackThreadMessage = {
      ts: input.threadTs,
      createdAt: new Date(Number(input.threadTs) * 1_000).toISOString(),
      content: "How do I reset the cache?",
      author: { id: "U1" },
      attachments: [],
    };
    // The client already keeps the root and the newest 49 replies.
    const replies = Array.from({ length: 24 }, (_, index) => {
      const ts = `1795612000.${String(index + 1).padStart(6, "0")}`;
      return {
        ts,
        createdAt: new Date(Number(ts) * 1_000).toISOString(),
        content: `reply ${String(index + 1)}`,
        author: { id: index % 2 === 0 ? botUserId : "U1" },
        attachments: [],
      };
    });
    return Promise.resolve({ complete: true, messages: [root, ...replies] });
  }
}
