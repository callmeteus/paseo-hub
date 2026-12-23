import assert from "node:assert/strict";
import { describe, it, vi } from "vitest";
import type { OutputExecutionInput } from "../../execution-capabilities/outputs.js";
import { logger } from "../../logger.js";
import {
  createSlackBotClient,
  type SlackApiResult,
  type SlackBotClient,
  type SlackMessageMetadata,
} from "./client.js";
import { createSlackNoticeNewThreadExecutor } from "./notice-new-thread.js";

const metadata: SlackMessageMetadata = {
  event_type: "paseo_notice",
  event_payload: {
    trigger_run_id: "run-1",
    step_id: "announce",
  },
};

describe("Slack notice new thread output", () => {
  it("posts a top-level message with its notice metadata and returns its ts", async () => {
    const client = new RecordingSlackClient();
    const execute = createSlackNoticeNewThreadExecutor({ client });

    const result = await execute(notice());

    assert.deepEqual(client.messages, [
      {
        organizationId: "org-1",
        teamId: "T1",
        channelId: "C1",
        content: "*Storm:* 5 alerts",
        metadata,
      },
    ]);
    assert.deepEqual(client.lookups, [
      {
        organizationId: "org-1",
        teamId: "T1",
        channelId: "C1",
        oldest: "1699999940.000000",
        metadata,
      },
    ]);
    assert.equal(result, "1700000001.000100");
  });

  it("reuses the earlier post when the lookup finds the same run and step", async () => {
    const client = new RecordingSlackClient();
    client.foundTs = "1700000001.000200";
    const execute = createSlackNoticeNewThreadExecutor({ client });

    const result = await execute(notice());

    assert.equal(result, "1700000001.000200");
    assert.deepEqual(client.messages, []);
  });

  it("posts anyway and logs a warning when the lookup fails", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const client = new RecordingSlackClient();
    client.lookupError = new Error("ratelimited");
    const execute = createSlackNoticeNewThreadExecutor({ client });

    const result = await execute(notice());

    assert.equal(result, "1700000001.000100");
    assert.deepEqual(client.messages, [
      {
        organizationId: "org-1",
        teamId: "T1",
        channelId: "C1",
        content: "*Storm:* 5 alerts",
        metadata,
      },
    ]);
    const warned = warn.mock.calls.filter(
      (call) => call[1] === "Slack notice history lookup failed; posting the notice anyway",
    );
    const logged = JSON.stringify(warned);
    assert.equal(warned.length, 1);
    assert.match(logged, /"operation":"slack\.notice\.lookup"/u);
    assert.match(logged, /"triggerRunId":"run-1"/u);
    assert.match(logged, /"stepId":"announce"/u);
    warn.mockRestore();
  });

  it("ignores metadata for another run or step and posts its own notice", async () => {
    const posts: Record<string, unknown>[] = [];
    const client = createSlackBotClient({
      tokenForWorkspace: () => Promise.resolve("xoxb-secret"),
      fetch: async (input, init) => {
        const url = new URL(requestUrl(input));
        if (url.pathname.endsWith("conversations.history")) {
          return Response.json({
            ok: true,
            messages: [
              {
                ts: "1700000001.000001",
                bot_id: "B1",
                metadata: {
                  event_type: "paseo_notice",
                  event_payload: { trigger_run_id: "run-other", step_id: "announce" },
                },
              },
              {
                ts: "1700000001.000002",
                bot_id: "B1",
                metadata: {
                  event_type: "paseo_notice",
                  event_payload: { trigger_run_id: "run-1", step_id: "other-step" },
                },
              },
            ],
          });
        }
        if (typeof init?.body !== "string") throw new Error("Slack post body is not JSON");
        const parsed: unknown = JSON.parse(init.body);
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
          throw new Error("Slack post body is not an object");
        }
        posts.push(Object.fromEntries(Object.entries(parsed)));
        return Response.json({ ok: true, ts: "1700000001.000300" });
      },
    });
    const execute = createSlackNoticeNewThreadExecutor({ client });

    const result = await execute(notice());

    assert.equal(result, "1700000001.000300");
    assert.equal(posts.length, 1);
    assert.deepEqual(posts[0]?.["metadata"], metadata);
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
    args: {
      content: "**Storm:** 5 alerts",
      trigger_run_id: "run-1",
      step_id: "announce",
      oldest: "1699999940.000000",
    },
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
    metadata?: SlackMessageMetadata;
  }> = [];
  lookups: Array<{
    organizationId: string;
    teamId: string;
    channelId: string;
    oldest: string;
    metadata: SlackMessageMetadata;
  }> = [];
  foundTs: string | undefined;
  lookupError: Error | undefined;
  result: SlackApiResult | undefined;

  sendMessage(input: {
    organizationId: string;
    teamId: string;
    channelId: string;
    threadTs?: string;
    content: string;
    metadata?: SlackMessageMetadata;
  }): Promise<SlackApiResult> {
    this.messages.push(input);
    return Promise.resolve(this.result ?? { ok: true, ts: "1700000001.000100" });
  }
  findMessageByMetadata(input: {
    organizationId: string;
    teamId: string;
    channelId: string;
    oldest: string;
    metadata: SlackMessageMetadata;
  }): Promise<string | undefined> {
    this.lookups.push(input);
    if (this.lookupError !== undefined) return Promise.reject(this.lookupError);
    return Promise.resolve(this.foundTs);
  }
  addReaction(): Promise<void> {
    return Promise.resolve();
  }
  removeReaction(): Promise<void> {
    return Promise.resolve();
  }
}

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  return input instanceof URL ? input.toString() : input.url;
}
