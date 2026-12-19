import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { z } from "zod";
import { compileTriggerDocument } from "../configuration/index.js";
import { compiledConfigurationHash } from "../../config/compiler.js";
import { createMemoryDatabase } from "../../db/memory.js";
import type { Database } from "../../db/types.js";
import type { TriggerHandler } from "../index.js";
import { isAcceptedTriggerProviderMatch } from "../index.js";
import { continuationKey } from "../continuation.js";
import { intakeSlackEvent } from "./source/internal/intake.js";
import { createSlackTriggerProvider } from "./provider.js";
import type { SlackBotClient } from "./client.js";
import { ProjectConfigurationStore } from "../../configuration/store.js";

const teamId = "T1";
const botUserId = "UBOT";
const conversationTs = "1795611989.216289";
const replyTs = "1795612980.000001";
const daemonId = "daemon-office";

interface Accepted {
  deliveryId: string;
  source: string;
  payload: Record<string, unknown>;
}

interface Harness {
  accepted: Accepted[];
  dispatched: Accepted[];
  handlers: Set<TriggerHandler>;
}

/**
 * Runs the Slack intake over one Events API callback.
 *
 * @param callback - Raw `event_callback` envelope
 * @param harness - Counter for accepted receipts and dispatched events
 * @returns Nothing.
 */
async function intake(callback: unknown, harness: Harness): Promise<void> {
  await intakeSlackEvent(callback, "signature", harness.handlers, {
    appId: "A1",
    accept: (input) => {
      const payload = z.record(z.string(), z.unknown()).safeParse(input.payload);
      harness.accepted.push({
        deliveryId: input.deliveryId,
        source: input.source,
        payload: payload.success ? payload.data : {},
      });
      return Promise.resolve({
        status: "accepted",
        receiptId: `receipt-${input.deliveryId}`,
        events: [
          {
            providerEventReceiptId: `receipt-${input.deliveryId}`,
            organizationId: "org-1",
            projectId: "project-1",
            configurationRevisionId: "revision-1",
            deliveryId: input.deliveryId,
            source: input.source,
            payload: input.payload,
            receivedAt: input.receivedAt,
            connectionId: null,
            resourceId: input.teamId,
          },
        ],
      });
    },
  });
}

function newHarness(): Harness {
  const collected: Harness = { accepted: [], dispatched: [], handlers: new Set() };
  collected.handlers.add(((event) => {
    const payload = z.record(z.string(), z.unknown()).safeParse(event.payload);
    collected.dispatched.push({
      deliveryId: event.deliveryId,
      source: event.source,
      payload: payload.success ? payload.data : {},
    });
    return Promise.resolve();
  }) as TriggerHandler);
  return collected;
}

function threadReply(input: {
  eventId: string;
  ts?: string;
  text: string;
  user?: string;
  subtype?: string;
}) {
  return {
    type: "event_callback",
    team_id: teamId,
    api_app_id: "A1",
    event_id: input.eventId,
    event_time: 1_795_612_980,
    event: {
      type: "message",
      user: input.user ?? "U1",
      channel: "C1",
      channel_type: "channel",
      text: input.text,
      ts: input.ts ?? replyTs,
      event_ts: "1795612980.000002",
      thread_ts: conversationTs,
      ...(input.subtype === undefined ? {} : { subtype: input.subtype }),
    },
  };
}

function appMention(input: { eventId: string; ts: string; text: string }) {
  return {
    type: "event_callback",
    team_id: teamId,
    api_app_id: "A1",
    event_id: input.eventId,
    event_time: 1_795_612_980,
    event: {
      type: "app_mention",
      user: "U1",
      channel: "C1",
      text: input.text,
      ts: input.ts,
      event_ts: "1795612980.000003",
      thread_ts: conversationTs,
    },
  };
}

const slackDocument = `
name: luckyops
enabled: true
on:
  slack.mention:
    filters:
      workspace: T1
      channels: [C1]
      from_users: [U1]
run:
  target:
    daemon: office
    cwd: /workspace
  continuation:
    mode: conversation
  agent:
    provider: opencode
    mode: default
  prompt: Handle the Slack mention.
  outputs:
    slack.reply: {}
`;

const interruptionDocument = `
name: luckyops-interrupt
enabled: true
on:
  slack.thread_signal:
    filters:
      workspace: T1
      channels: [C1]
      from_users: ["*"]
      interrupt_active_thread_execution: true
run:
  target:
    daemon: office
    cwd: /workspace
  agent:
    provider: opencode
    mode: default
  prompt: Notice the thread.
`;

/**
 * Stores one compiled automation as the project's active configuration.
 *
 * @param database - Database that receives the revision
 * @param documents - Automation YAML, one per trigger
 * @returns The project, its revision, and the provider that reads it
 */
async function providerFor(database: Database, ...documents: readonly string[]) {
  const project = await database.createProject({
    organizationId: "org-1",
    name: "luckyops",
    slug: "luckyops",
    createdByUserId: "test-user",
  });
  const environments = [];
  const triggers = [];
  for (const document of documents) {
    const compiled = compileTriggerDocument(document);
    const environment = compiled.environment;
    const resolved =
      environment.kind === "daemon"
        ? Object.assign({}, environment, {
            daemonId: environment.daemon === "office" ? daemonId : `daemon-${environment.daemon}`,
          })
        : environment;
    environments.push(resolved);
    triggers.push(...compiled.events);
  }
  const configuration = { environments, triggers };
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
    client: new RecordingSlackClient(),
  });
  return { project, revision, provider, configuration };
}

class RecordingSlackClient implements SlackBotClient {
  sendMessage(): Promise<void> {
    return Promise.resolve();
  }
  addReaction(): Promise<void> {
    return Promise.resolve();
  }
  removeReaction(): Promise<void> {
    return Promise.resolve();
  }
  setAgentSessionStatus(): Promise<{ ok: boolean }> {
    return Promise.resolve({ ok: true });
  }
  renameAgentSession(): Promise<{ ok: boolean }> {
    return Promise.resolve({ ok: true });
  }
  startAgentStream(): Promise<{ ok: boolean; ts: string }> {
    return Promise.resolve({ ok: true, ts: "1.2" });
  }
  appendAgentStream(): Promise<{ ok: boolean }> {
    return Promise.resolve({ ok: true });
  }
  stopAgentStream(): Promise<{ ok: boolean }> {
    return Promise.resolve({ ok: true });
  }
  setSuggestedPrompts(): Promise<{ ok: boolean }> {
    return Promise.resolve({ ok: true });
  }
}

describe("a thread reply that mentions the bot", () => {
  it("resumes the open conversation with the new message", async () => {
    const collected = newHarness();
    await intake(
      threadReply({ eventId: "Ev-metebala", text: `<@${botUserId}> mete bala` }),
      collected,
    );

    assert.equal(collected.accepted.length, 1);
    assert.equal(collected.accepted[0]?.source, "slack.mention");
    const dispatched = collected.dispatched[0];
    assert.equal(dispatched?.source, "slack.mention");
    assert.equal(dispatched?.payload["threadTs"], conversationTs);

    const database = createMemoryDatabase();
    const { project, revision, provider, configuration } = await providerFor(
      database,
      slackDocument,
    );
    const result = await provider.match({
      providerEventReceiptId: "11111111-1111-4111-8111-111111111140",
      organizationId: "org-1",
      projectId: project.id,
      configurationRevisionId: revision.id,
      deliveryId: dispatched.deliveryId,
      source: dispatched.source,
      receivedAt: new Date("2026-12-03T02:16:00Z"),
      resourceId: teamId,
      payload: dispatched.payload,
    });
    if (typeof result === "string") throw new Error(`mention was dropped: ${result}`);
    assert.equal(result.length, 1);
    const match = result[0]!;
    if (!isAcceptedTriggerProviderMatch(match)) throw new Error("mention must start a run");
    assert.equal(match.interruptOnly, undefined);
    assert.equal(match.conversation?.key, JSON.stringify(["slack", teamId, "C1", conversationTs]));
    assert.equal(match.invocation.prompt, `<@${botUserId}> mete bala`);

    const step = configuration.triggers[0]?.steps[0];
    assert.equal(step?.continuation?.mode, "conversation");
    assert.equal(
      continuationKey(step.continuation, match.conversation, () => undefined),
      match.conversation?.key,
    );
  });

  it("is one receipt with the app mention Slack sends for the same message", async () => {
    const collected = newHarness();
    await intake(
      threadReply({ eventId: "Ev-reply", text: `<@${botUserId}> mete bala` }),
      collected,
    );
    await intake(
      appMention({ eventId: "Ev-mention", ts: replyTs, text: `<@${botUserId}> mete bala` }),
      collected,
    );

    assert.equal(collected.accepted.length, 2);
    assert.equal(collected.accepted[0]?.deliveryId, collected.accepted[1]?.deliveryId);
  });
});

describe("a thread signal that is not a mention", () => {
  it("does not open an execution for a reply without a mention", async () => {
    const collected = newHarness();
    await intake(threadReply({ eventId: "Ev-thanks", text: "obrigado!" }), collected);

    assert.equal(collected.accepted[0]?.source, "slack.thread_signal");
    const dispatched = collected.dispatched[0];
    assert.equal(dispatched?.source, "slack.thread_signal");

    const database = createMemoryDatabase();
    const { project, revision, provider } = await providerFor(database, slackDocument);
    const result = await provider.match({
      providerEventReceiptId: "11111111-1111-4111-8111-111111111141",
      organizationId: "org-1",
      projectId: project.id,
      configurationRevisionId: revision.id,
      deliveryId: dispatched.deliveryId,
      source: dispatched.source,
      receivedAt: new Date("2026-12-03T02:16:00Z"),
      resourceId: teamId,
      payload: dispatched.payload,
    });
    assert.equal(result, "trigger_filters_rejected");
  });

  it("does not open an execution for an edited card, even when it carries the mention", async () => {
    const collected = newHarness();
    await intake(
      {
        type: "event_callback",
        team_id: teamId,
        api_app_id: "A1",
        event_id: "Ev-edit",
        event_time: 1_795_612_200,
        event: {
          type: "message",
          subtype: "message_changed",
          channel: "C1",
          channel_type: "channel",
          ts: "1795612200.000001",
          event_ts: "1795612200.000002",
          message: {
            type: "message",
            user: "U1",
            text: `<@${botUserId}> mete bala`,
            ts: replyTs,
            thread_ts: conversationTs,
          },
        },
      },
      collected,
    );

    assert.equal(collected.accepted[0]?.source, "slack.thread_signal");
    const dispatched = collected.dispatched[0]!;
    const database = createMemoryDatabase();
    const { project, revision, provider } = await providerFor(database, slackDocument);
    const result = await provider.match({
      providerEventReceiptId: "11111111-1111-4111-8111-111111111142",
      organizationId: "org-1",
      projectId: project.id,
      configurationRevisionId: revision.id,
      deliveryId: dispatched.deliveryId,
      source: dispatched.source,
      receivedAt: new Date("2026-12-03T02:16:00Z"),
      resourceId: teamId,
      payload: dispatched.payload,
    });
    assert.equal(result, "trigger_filters_rejected");
  });

  it("keeps a reaction out of the thread: it is its own slack.reaction event", async () => {
    const collected = newHarness();
    await intake(
      {
        type: "event_callback",
        team_id: teamId,
        api_app_id: "A1",
        event_id: "Ev-reaction",
        event_time: 1_795_612_980,
        event: {
          type: "reaction_added",
          user: "U1",
          reaction: "eyes",
          item: { type: "message", channel: "C1", ts: conversationTs },
          event_ts: "1795612980.000003",
        },
      },
      collected,
    );
    assert.deepEqual(
      collected.accepted.map((event) => event.source),
      ["slack.reaction"],
    );
  });

  it("still reaches the interruption trigger of a running execution", async () => {
    const collected = newHarness();
    await intake(
      threadReply({ eventId: "Ev-interrupt", text: "o valor ficou errado", user: "U2" }),
      collected,
    );
    assert.equal(collected.accepted[0]?.source, "slack.thread_signal");
    assert.equal(collected.dispatched.length, 1);

    const database = createMemoryDatabase();
    const { project, revision, provider } = await providerFor(database, interruptionDocument);
    const dispatched = collected.dispatched[0]!;
    const result = await provider.match({
      providerEventReceiptId: "11111111-1111-4111-8111-111111111143",
      organizationId: "org-1",
      projectId: project.id,
      configurationRevisionId: revision.id,
      deliveryId: dispatched.deliveryId,
      source: dispatched.source,
      receivedAt: new Date("2026-12-03T02:16:00Z"),
      resourceId: teamId,
      payload: dispatched.payload,
    });
    if (typeof result === "string") throw new Error(`signal was dropped: ${result}`);
    assert.deepEqual(
      result.map((match) => [match.triggerName, match.interruptOnly]),
      [["luckyops-interrupt", true]],
    );
  });
});
