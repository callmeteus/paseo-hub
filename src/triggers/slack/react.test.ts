import assert from "node:assert/strict";
import { describe, it } from "vitest";
import type { SlackBotClient } from "./client.js";
import {
  appendSlackReactGrant,
  createSlackOutcomeReactionExecutor,
  createSlackReactExecutor,
  slackReactGrant,
} from "./react.js";

describe("Slack react output", () => {
  it("adds the emoji the agent names on the triggering message", async () => {
    const client = new RecordingSlackClient();
    const execute = createSlackReactExecutor({ client });

    await execute({
      agentExecutionId: "execution-1",
      toolType: "slack.react",
      args: { name: ":eyes:" },
      outputContext: slackContext(),
    });

    assert.deepEqual(client.reactions, [
      {
        organizationId: "org-1",
        teamId: "T1",
        channelId: "C1",
        messageTs: "1700000000.000001",
        name: "eyes",
      },
    ]);
  });

  it("removes eyes when the agent marks the message finished", async () => {
    const client = new RecordingSlackClient();
    const execute = createSlackReactExecutor({ client });

    await execute({
      agentExecutionId: "execution-1",
      toolType: "slack.react",
      args: { name: "white_check_mark" },
      outputContext: slackContext(),
    });

    assert.deepEqual(
      client.reactions.map((reaction) => reaction.name),
      ["white_check_mark"],
    );
    assert.deepEqual(
      client.removed.map((reaction) => reaction.name),
      ["eyes"],
    );
  });

  it("removes eyes when the agent finishes with a warning that needs attention", async () => {
    const client = new RecordingSlackClient();
    const execute = createSlackReactExecutor({ client });

    await execute({
      agentExecutionId: "execution-1",
      toolType: "slack.react",
      args: { name: "warning" },
      outputContext: slackContext(),
    });

    assert.deepEqual(
      client.reactions.map((reaction) => reaction.name),
      ["warning"],
    );
    assert.deepEqual(
      client.removed.map((reaction) => reaction.name),
      ["eyes"],
    );
  });

  it("removes eyes when the agent marks a repeated alert it already reviewed", async () => {
    const client = new RecordingSlackClient();
    const execute = createSlackReactExecutor({ client });

    await execute({
      agentExecutionId: "execution-1",
      toolType: "slack.react",
      args: { name: "arrows_counterclockwise" },
      outputContext: slackContext(),
    });

    assert.deepEqual(
      client.removed.map((reaction) => reaction.name),
      ["eyes"],
    );
  });

  it("treats check as finished and ignores eyes that were never added", async () => {
    const client = new RecordingSlackClient();
    client.missingEyes = true;
    const execute = createSlackReactExecutor({ client });

    await execute({
      agentExecutionId: "execution-1",
      toolType: "slack.react",
      args: { name: ":check:" },
      outputContext: slackContext(),
    });

    assert.deepEqual(
      client.removed.map((reaction) => reaction.name),
      ["eyes"],
    );
  });

  it("reacts to the thread root when the agent names that message", async () => {
    const client = new RecordingSlackClient();
    const execute = createSlackReactExecutor({ client });

    await execute({
      agentExecutionId: "execution-1",
      toolType: "slack.react",
      args: { name: "eyes", ts: "1700000000.000001" },
      outputContext: {
        ...slackContext(),
        threadTs: "1700000000.000001",
        messageTs: "1700000000.000010",
      },
    });

    assert.equal(client.reactions[0]?.messageTs, "1700000000.000001");
    assert.equal(client.reactions[0]?.name, "eyes");
  });

  it("removes eyes from the thread root when that message is marked finished", async () => {
    const client = new RecordingSlackClient();
    const execute = createSlackReactExecutor({ client });

    await execute({
      agentExecutionId: "execution-1",
      toolType: "slack.react",
      args: { name: "white_check_mark", ts: "1700000000.000001" },
      outputContext: {
        ...slackContext(),
        threadTs: "1700000000.000001",
        messageTs: "1700000000.000010",
      },
    });

    assert.equal(client.reactions[0]?.messageTs, "1700000000.000001");
    assert.equal(client.removed[0]?.messageTs, "1700000000.000001");
    assert.equal(client.removed[0]?.name, "eyes");
  });

  it("refuses a reaction on a message that is neither the mention nor the thread root", async () => {
    const client = new RecordingSlackClient();
    const execute = createSlackReactExecutor({ client });

    await assert.rejects(
      () =>
        execute({
          agentExecutionId: "execution-1",
          toolType: "slack.react",
          args: { name: "eyes", ts: "1700000000.000099" },
          outputContext: {
            ...slackContext(),
            threadTs: "1700000000.000001",
            messageTs: "1700000000.000010",
          },
        }),
      /thread root/u,
    );
    assert.deepEqual(client.reactions, []);
  });

  it("rejects an emoji name Slack would not accept", async () => {
    const client = new RecordingSlackClient();
    const execute = createSlackReactExecutor({ client });

    await assert.rejects(() =>
      execute({
        agentExecutionId: "execution-1",
        toolType: "slack.react",
        args: { name: "Eyes" },
        outputContext: slackContext(),
      }),
    );
    assert.deepEqual(client.reactions, []);
  });

  it("rejects a Slack context that has no triggering message", async () => {
    const client = new RecordingSlackClient();
    const execute = createSlackReactExecutor({ client });

    await assert.rejects(() =>
      execute({
        agentExecutionId: "execution-1",
        toolType: "slack.react",
        args: { name: "eyes" },
        outputContext: {
          organizationId: "org-1",
          teamId: "T1",
          channelId: "C1",
        },
      }),
    );
    assert.deepEqual(client.reactions, []);
  });

  it("leaves the resolved mark on the thread root and takes the pending one off", async () => {
    const client = new RecordingSlackClient();
    const execute = createSlackOutcomeReactionExecutor({ client });

    await execute({
      agentExecutionId: "workflow-reaction",
      toolType: "slack.outcome_reaction",
      args: {
        outcome: "resolved",
        marks: { resolved: "white_check_mark", pending: "hourglass_flowing_sand" },
      },
      outputContext: {
        ...slackContext(),
        threadTs: "1700000000.000001",
        messageTs: "1700000000.000010",
      },
    });

    assert.deepEqual(client.reactions, [
      {
        organizationId: "org-1",
        teamId: "T1",
        channelId: "C1",
        messageTs: "1700000000.000001",
        name: "white_check_mark",
      },
    ]);
    const removed = client.removed.map((reaction) => [reaction.messageTs, reaction.name]);
    assert.ok(
      removed.some(([ts, name]) => ts === "1700000000.000001" && name === "hourglass_flowing_sand"),
    );
    assert.ok(removed.some(([, name]) => name === "eyes"));
    assert.equal(
      removed.some(([, name]) => name === "white_check_mark"),
      false,
    );
  });

  it("takes the check mark off when the step declares the work pending again", async () => {
    const client = new RecordingSlackClient();
    const execute = createSlackOutcomeReactionExecutor({ client });

    await execute({
      agentExecutionId: "workflow-reaction",
      toolType: "slack.outcome_reaction",
      args: {
        outcome: "pending",
        marks: { resolved: "white_check_mark", pending: "hourglass_flowing_sand" },
      },
      outputContext: slackContext(),
    });

    assert.deepEqual(
      client.reactions.map((reaction) => reaction.name),
      ["hourglass_flowing_sand"],
    );
    const removed = new Set(client.removed.map((reaction) => reaction.name));
    assert.ok(removed.has("white_check_mark"));
    // The check names a model may have added on its own go away with it.
    assert.ok(removed.has("heavy_check_mark"));
    assert.equal(removed.has("hourglass_flowing_sand"), false);
  });

  it("swaps the working eyes for the failure mark when the run failed", async () => {
    const client = new RecordingSlackClient();
    const execute = createSlackOutcomeReactionExecutor({ client });

    await execute({
      agentExecutionId: "workflow-reaction",
      toolType: "slack.outcome_reaction",
      args: { outcome: "failed", marks: { resolved: "white_check_mark", failed: "x" } },
      outputContext: slackContext(),
    });

    assert.deepEqual(
      client.reactions.map((reaction) => reaction.name),
      ["x"],
    );
    assert.ok(client.removed.some((reaction) => reaction.name === "eyes"));
  });

  it("swaps the working eyes for the queue mark when the run is still waiting", async () => {
    const client = new RecordingSlackClient();
    const execute = createSlackOutcomeReactionExecutor({ client });

    await execute({
      agentExecutionId: "workflow-reaction",
      toolType: "slack.outcome_reaction",
      args: { outcome: "pending", marks: { pending: "hourglass_flowing_sand", failed: "x" } },
      outputContext: slackContext(),
    });

    assert.deepEqual(
      client.reactions.map((reaction) => reaction.name),
      ["hourglass_flowing_sand"],
    );
    const removed = new Set(client.removed.map((reaction) => reaction.name));
    assert.ok(removed.has("eyes"));
    assert.ok(removed.has("x"));
  });

  it("clears the working and failure marks, adds nothing, and keeps a check mark", async () => {
    const client = new RecordingSlackClient();
    const execute = createSlackOutcomeReactionExecutor({ client });

    await execute({
      agentExecutionId: "workflow-reaction",
      toolType: "slack.outcome_reaction",
      args: {
        clear: true,
        marks: {
          resolved: "white_check_mark",
          pending: "hourglass_flowing_sand",
          needs_human: "warning",
          failed: "x",
        },
      },
      outputContext: {
        ...slackContext(),
        threadTs: "1700000000.000001",
        messageTs: "1700000000.000010",
      },
    });

    assert.deepEqual(client.reactions, []);
    assert.deepEqual(
      new Set(client.removed.map((reaction) => reaction.name)),
      new Set(["eyes", "hourglass_flowing_sand", "warning", "x"]),
    );
    // The message that owns the run is the thread root, where the card lives.
    assert.ok(client.removed.every((reaction) => reaction.messageTs === "1700000000.000001"));
  });

  it("refuses a step that names neither an outcome nor clear", async () => {
    const client = new RecordingSlackClient();
    const execute = createSlackOutcomeReactionExecutor({ client });

    await assert.rejects(
      execute({
        agentExecutionId: "workflow-reaction",
        toolType: "slack.outcome_reaction",
        args: { marks: { failed: "x" } },
        outputContext: slackContext(),
      }),
    );
    assert.deepEqual(client.removed, []);
  });

  it("changes nothing when the step declares no mark for that outcome", async () => {
    const client = new RecordingSlackClient();
    const execute = createSlackOutcomeReactionExecutor({ client });

    await execute({
      agentExecutionId: "workflow-reaction",
      toolType: "slack.outcome_reaction",
      args: { outcome: "resolved", marks: { pending: "hourglass_flowing_sand" } },
      outputContext: slackContext(),
    });

    assert.deepEqual(client.reactions, []);
    assert.deepEqual(client.removed, []);
  });

  it("grants slack.react for a Slack launch and leaves other providers alone", () => {
    const granted = slackReactGrant([{ type: "slack.reply", required: false }], {
      provider: "slack",
    });
    assert.deepEqual(granted, [
      { type: "slack.reply", required: false },
      { type: "slack.react", required: false },
    ]);

    const discord = slackReactGrant([{ type: "discord.reply", required: false }], {
      provider: "discord",
    });
    assert.deepEqual(discord, [{ type: "discord.reply", required: false }]);
    assert.deepEqual(appendSlackReactGrant([{ type: "slack.react", required: true }]), [
      { type: "slack.react", required: true },
    ]);
  });
});

function slackContext() {
  return {
    provider: "slack",
    organizationId: "org-1",
    teamId: "T1",
    channelId: "C1",
    threadTs: "1700000000.000001",
    messageTs: "1700000000.000001",
  };
}

class RecordingSlackClient implements SlackBotClient {
  reactions: Array<{
    organizationId: string;
    teamId: string;
    channelId: string;
    messageTs: string;
    name: string;
  }> = [];

  removed: Array<(typeof this.reactions)[number]> = [];
  missingEyes = false;

  sendMessage(): Promise<void> {
    return Promise.resolve();
  }

  addReaction(input: (typeof this.reactions)[number]): Promise<void> {
    this.reactions.push(input);
    return Promise.resolve();
  }

  removeReaction(input: (typeof this.reactions)[number]): Promise<void> {
    this.removed.push(input);
    if (this.missingEyes) return Promise.reject(new Error("Slack API no_reaction"));
    return Promise.resolve();
  }
}
