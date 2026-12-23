import assert from "node:assert/strict";
import { describe, it } from "vitest";
import type { OutputExecutionInput } from "../../execution-capabilities/outputs.js";
import type { SlackApiResult, SlackBotClient } from "./client.js";
import { createSlackNoticeNewThreadExecutor } from "./notice-new-thread.js";

describe("Slack notice new thread output", () => {
  it("posts a top-level message in the output context channel and returns its ts", async () => {
    const client = new RecordingSlackClient();
    const execute = createSlackNoticeNewThreadExecutor({ client });

    const result = await execute(notice());

    assert.deepEqual(client.messages, [
      {
        organizationId: "org-1",
        teamId: "T1",
        channelId: "C1",
        content: "*Storm:* 5 alerts",
      },
    ]);
    assert.equal(result, "1700000001.000100");
  });

  it("fails when Slack does not return the new message ts", async () => {
    const client = new RecordingSlackClient();
    client.result = { ok: true };
    const execute = createSlackNoticeNewThreadExecutor({ client });

    await assert.rejects(() => execute(notice()), /ts/u);
  });

  it("fails when Slack refuses the message", async () => {
    const client = new RecordingSlackClient();
    client.result = { ok: false, error: "not_in_channel" };
    const execute = createSlackNoticeNewThreadExecutor({ client });

    await assert.rejects(() => execute(notice()), /not_in_channel/u);
  });
});

function notice(): OutputExecutionInput {
  return {
    agentExecutionId: "workflow-notice",
    organizationId: "org-1",
    toolType: "slack.notice_new_thread",
    args: { content: "**Storm:** 5 alerts" },
    outputContext: {
      provider: "slack",
      organizationId: "org-1",
      teamId: "T1",
      channelId: "C1",
      threadTs: "1700000000.000001",
      messageTs: "1700000000.000002",
    },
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
