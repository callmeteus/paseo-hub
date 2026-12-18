import assert from "node:assert/strict";
import { beforeEach, describe, it } from "vitest";
import type { OutputExecutionInput } from "../../execution-capabilities/outputs.js";
import type { SlackApiResult, SlackBotClient } from "./client.js";
import { createSlackPostExecutor, resetSlackPostsForTests, SlackPostRefusal } from "./post.js";

const declaration = {
  type: "slack.post",
  max: 6,
  connection: "slack-t0959u3jjtb",
  channel: "C0BTRPZ54H5",
};

describe("Slack post output", () => {
  beforeEach(() => {
    resetSlackPostsForTests();
  });

  it("posts a top-level message in the configured channel and returns its ts", async () => {
    const client = new RecordingSlackClient();
    const execute = postExecutor(client);

    const result = await execute(post({ args: { content: "**Weekly report**" } }));

    assert.deepEqual(client.messages, [
      {
        organizationId: "org-1",
        teamId: "T0959U3JJTB",
        channelId: "C0BTRPZ54H5",
        content: "*Weekly report*",
      },
    ]);
    assert.match(String(result), /1700000001\.000100/u);
  });

  it("posts into the thread of a message an earlier post returned", async () => {
    const client = new RecordingSlackClient();
    const execute = postExecutor(client);

    await execute(post({ args: { content: "Summary" } }));
    await execute(post({ args: { content: "Details", thread_ts: "1700000001.000100" } }));

    assert.deepEqual(client.messages[1], {
      organizationId: "org-1",
      teamId: "T0959U3JJTB",
      channelId: "C0BTRPZ54H5",
      threadTs: "1700000001.000100",
      content: "Details",
    });
  });

  it("refuses a thread_ts this execution did not post", async () => {
    const client = new RecordingSlackClient();
    const execute = postExecutor(client);
    // Another execution's message is not this execution's thread.
    await execute(post({ agentExecutionId: "execution-2", args: { content: "Other" } }));

    await assert.rejects(
      () => execute(post({ args: { content: "Details", thread_ts: "1700000001.000100" } })),
      (error: unknown) =>
        error instanceof SlackPostRefusal && /earlier `post`/u.test(error.message),
    );
    await assert.rejects(
      () => execute(post({ args: { content: "Details", thread_ts: "1699999999.000001" } })),
      SlackPostRefusal,
    );
    assert.equal(client.messages.length, 1);
  });

  it("posts to the configured channel even when the run came from another Slack conversation", async () => {
    const client = new RecordingSlackClient();
    const execute = postExecutor(client);

    await execute(
      post({
        args: { content: "Report" },
        outputContext: {
          provider: "slack",
          organizationId: "org-1",
          teamId: "T0959U3JJTB",
          channelId: "C-TRIGGER",
          threadTs: "1.1",
        },
      }),
    );

    assert.equal(client.messages[0]?.channelId, "C0BTRPZ54H5");
    assert.equal(client.messages[0]?.threadTs, undefined);
  });

  it("does not let the agent name a channel", async () => {
    const client = new RecordingSlackClient();
    const execute = postExecutor(client);

    await assert.rejects(() =>
      execute(post({ args: { content: "Report", channel: "C-ELSEWHERE" } })),
    );
    assert.deepEqual(client.messages, []);
  });

  it("fails without posting when the connection is no longer in the organization", async () => {
    const client = new RecordingSlackClient();
    const execute = createSlackPostExecutor({
      client,
      findConnection: () => Promise.resolve(undefined),
    });

    await assert.rejects(
      () => execute(post({ args: { content: "Report" } })),
      /slack-t0959u3jjtb/u,
    );
    assert.deepEqual(client.messages, []);
  });

  it("fails when Slack refuses the message", async () => {
    const client = new RecordingSlackClient();
    client.result = { ok: false, error: "not_in_channel" };
    const execute = postExecutor(client);

    await assert.rejects(() => execute(post({ args: { content: "Report" } })), /not_in_channel/u);
  });
});

function postExecutor(client: SlackBotClient) {
  return createSlackPostExecutor({
    client,
    findConnection: (organizationId, slug) =>
      Promise.resolve(
        organizationId === "org-1" && slug === "slack-t0959u3jjtb"
          ? { teamId: "T0959U3JJTB" }
          : undefined,
      ),
  });
}

function post(input: {
  agentExecutionId?: string;
  args: Record<string, unknown>;
  outputContext?: unknown;
}): OutputExecutionInput {
  return {
    agentExecutionId: input.agentExecutionId ?? "execution-1",
    organizationId: "org-1",
    toolType: "slack.post",
    args: input.args,
    outputContext: input.outputContext ?? { provider: "schedule" },
    declaration,
  };
}

class RecordingSlackClient implements SlackBotClient {
  messages: Array<{
    organizationId: string;
    teamId: string;
    channelId: string;
    threadTs?: string;
    content: string;
  }> = [];
  result: SlackApiResult | undefined;

  sendMessage(input: {
    organizationId: string;
    teamId: string;
    channelId: string;
    threadTs?: string;
    content: string;
  }): Promise<SlackApiResult> {
    this.messages.push(input);
    return Promise.resolve(this.result ?? { ok: true, ts: "1700000001.000100" });
  }
  addReaction(): Promise<void> {
    return Promise.resolve();
  }
  removeReaction(): Promise<void> {
    return Promise.resolve();
  }
}
