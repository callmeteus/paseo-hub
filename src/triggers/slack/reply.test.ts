import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "vitest";
import { SlackThreadGoneError, type SlackBotClient, createSlackBotClient } from "./client.js";
import { SlackOutboundTextError } from "./outbound.js";
import { createSlackReplyExecutor } from "./reply.js";

describe("Slack reply output", () => {
  it("posts repeated replies into the same originating thread", async () => {
    const client = new RecordingSlackClient();
    const execute = createSlackReplyExecutor({ client });
    await execute({
      agentExecutionId: "execution-1",
      toolType: "slack.reply",
      args: { content: "Done" },
      outputContext: {
        provider: "slack",
        organizationId: "org-1",
        teamId: "T1",
        channelId: "C1",
        threadTs: "1700000000.000001",
        messageTs: "1700000000.000001",
      },
    });
    await execute({
      agentExecutionId: "execution-1",
      toolType: "slack.reply",
      args: { content: "Feito, o deploy subiu." },
      outputContext: {
        provider: "slack",
        organizationId: "org-1",
        teamId: "T1",
        channelId: "C1",
        threadTs: "1700000000.000001",
        messageTs: "1700000000.000001",
      },
    });
    assert.deepEqual(client.messages, [
      {
        organizationId: "org-1",
        teamId: "T1",
        channelId: "C1",
        threadTs: "1700000000.000001",
        content: "Done",
      },
      {
        organizationId: "org-1",
        teamId: "T1",
        channelId: "C1",
        threadTs: "1700000000.000001",
        content: "Feito, o deploy subiu.",
      },
    ]);
  });

  it("posts a reply with a table through the Slack client as table blocks", async () => {
    const bodies: Record<string, unknown>[] = [];
    const client = createSlackBotClient({
      tokenForWorkspace: () => Promise.resolve("xoxb-secret"),
      fetch: async (_input, init) => {
        const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
        assert.ok(typeof body === "object" && body !== null);
        bodies.push(Object.fromEntries(Object.entries(body)));
        return Response.json({
          ok: true,
          ts: "1700000001.000001",
          message: { ts: "1700000001.000001", thread_ts: "1700000000.000001", text: "..." },
        });
      },
    });
    const execute = createSlackReplyExecutor({ client });

    await execute({
      agentExecutionId: "execution-tables",
      toolType: "slack.reply",
      args: {
        content: "Daily numbers:\n\n| Owner | Total |\n|---|---|\n| <@U123ABC> | R$ 1,65 mi |",
      },
      outputContext: slackContext(),
    });

    assert.equal(bodies.length, 1);
    assert.equal(
      bodies[0]?.["text"],
      "Daily numbers:\n\n```\nOwner      |      Total\n-----------+-----------\n<@U123ABC> | R$ 1,65 mi\n```",
    );
    assert.deepEqual(bodies[0]?.["blocks"], [
      { type: "section", text: { type: "mrkdwn", text: "Daily numbers:" } },
      {
        type: "table",
        column_settings: [{ is_wrapped: true }, { align: "right" }],
        rows: [
          [
            { type: "raw_text", text: "Owner" },
            { type: "raw_text", text: "Total" },
          ],
          [
            {
              type: "rich_text",
              elements: [
                { type: "rich_text_section", elements: [{ type: "user", user_id: "U123ABC" }] },
              ],
            },
            { type: "raw_text", text: "R$ 1,65 mi" },
          ],
        ],
      },
    ]);
  });

  it("fails a reply Slack posted outside the thread and deletes it", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const client = createSlackBotClient({
      tokenForWorkspace: () => Promise.resolve("xoxb-secret"),
      fetch: async (input, init) => {
        const url = requestUrl(input);
        const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
        assert.ok(typeof body === "object" && body !== null);
        calls.push({ url, body: Object.fromEntries(Object.entries(body)) });
        if (url.endsWith("/chat.postMessage")) {
          return Response.json({
            ok: true,
            ts: "900.2",
            message: { ts: "900.2", text: "Done" },
          });
        }
        return Response.json({ ok: true });
      },
    });
    const execute = createSlackReplyExecutor({ client });

    await assert.rejects(
      () =>
        execute({
          agentExecutionId: "execution-gone",
          toolType: "slack.reply",
          args: { content: "Done" },
          outputContext: slackContext(),
        }),
      SlackThreadGoneError,
    );

    assert.deepEqual(
      calls.map((call) => call.url),
      ["https://slack.com/api/chat.postMessage", "https://slack.com/api/chat.delete"],
    );
    assert.deepEqual(calls[1]?.body, { channel: "C1", ts: "900.2" });
  });

  it("rejects invalid arguments before calling Slack", async () => {
    const client = new RecordingSlackClient();
    const execute = createSlackReplyExecutor({ client });
    await assert.rejects(() =>
      execute({
        agentExecutionId: "execution-1",
        toolType: "slack.reply",
        args: { content: "" },
        outputContext: {
          organizationId: "org-1",
          teamId: "T1",
          channelId: "C1",
          threadTs: "1.1",
        },
      }),
    );
    assert.deepEqual(client.messages, []);
  });

  it("fails closed for legacy output context without organization authority", async () => {
    const client = new RecordingSlackClient();
    const execute = createSlackReplyExecutor({ client });

    await assert.rejects(() =>
      execute({
        agentExecutionId: "legacy-execution",
        toolType: "slack.reply",
        args: { content: "Done" },
        outputContext: { teamId: "T1", channelId: "C1", threadTs: "1.1" },
      }),
    );
    assert.deepEqual(client.messages, []);
  });

  it("refuses a reply the model has to rewrite and posts nothing", async () => {
    const client = new RecordingSlackClient();
    const execute = createSlackReplyExecutor({ client });

    await assert.rejects(
      () =>
        execute({
          agentExecutionId: "execution-1",
          toolType: "slack.reply",
          args: {
            content: "I'll start by reacting to the message and reading the thread context.",
          },
          outputContext: slackContext("pt-BR"),
        }),
      (error: unknown) => {
        assert.ok(error instanceof SlackOutboundTextError);
        assert.match(error.message, /português/u);
        return true;
      },
    );
    assert.deepEqual(client.messages, []);
    assert.deepEqual(client.uploads, []);
  });

  it("posts an English reply when the trigger sets no locale", async () => {
    const client = new RecordingSlackClient();
    const execute = createSlackReplyExecutor({ client });

    await execute({
      agentExecutionId: "execution-1",
      toolType: "slack.reply",
      args: { content: "I'll start by reading the thread.\n\nDone." },
      outputContext: slackContext(),
    });

    assert.deepEqual(
      client.messages.map((message) => message.content),
      ["I'll start by reading the thread.\n\nDone."],
    );
  });

  it("refuses a reply that narrates the execution in Portuguese", async () => {
    const client = new RecordingSlackClient();
    const execute = createSlackReplyExecutor({ client });

    await assert.rejects(
      () =>
        execute({
          agentExecutionId: "execution-1",
          toolType: "slack.reply",
          args: { content: "Respondi na thread: o aviso é da cobrança." },
          outputContext: slackContext("pt-BR"),
        }),
      SlackOutboundTextError,
    );
    assert.deepEqual(client.messages, []);
  });

  it("refuses a reply that mentions something that is not a Slack id", async () => {
    const client = new RecordingSlackClient();
    const execute = createSlackReplyExecutor({ client });

    await assert.rejects(
      () =>
        execute({
          agentExecutionId: "execution-1",
          toolType: "slack.reply",
          args: { content: "Beleza <@phone-home>, já ajustei a rotina." },
          outputContext: slackContext(),
        }),
      SlackOutboundTextError,
    );
    assert.deepEqual(client.messages, []);
  });

  it("uploads a local attachment and posts the reply without the link", async () => {
    const root = await mkdtemp(join(tmpdir(), "paseo-attachments-"));
    try {
      const path = join(root, "hash.png");
      await writeFile(path, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      const client = new RecordingSlackClient();
      const execute = createSlackReplyExecutor({ client });

      await execute({
        agentExecutionId: "execution-1",
        toolType: "slack.reply",
        args: {
          content: `Segue o gráfico:\n<file://${path}|Image>\n\nAbraço.`,
        },
        outputContext: slackContext(),
      });

      assert.deepEqual(client.uploads, [
        {
          organizationId: "org-1",
          teamId: "T1",
          channelId: "C1",
          threadTs: "1700000000.000001",
          path,
        },
      ]);
      assert.deepEqual(
        client.messages.map((message) => message.content),
        ["Segue o gráfico:\n\nAbraço."],
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("posts nothing when the reply was only the attachment link", async () => {
    const root = await mkdtemp(join(tmpdir(), "paseo-attachments-"));
    try {
      const path = join(root, "hash.png");
      await writeFile(path, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      const client = new RecordingSlackClient();
      const execute = createSlackReplyExecutor({ client });

      await execute({
        agentExecutionId: "execution-1",
        toolType: "slack.reply",
        args: { content: `<file://${path}|Image>` },
        outputContext: slackContext(),
      });

      assert.deepEqual(client.uploads, [
        {
          organizationId: "org-1",
          teamId: "T1",
          channelId: "C1",
          threadTs: "1700000000.000001",
          path,
        },
      ]);
      assert.deepEqual(client.messages, []);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("drops the link and posts the reply when the file is gone", async () => {
    const root = await mkdtemp(join(tmpdir(), "paseo-attachments-"));
    try {
      const path = join(root, "sumiu.png");
      const client = new RecordingSlackClient();
      const execute = createSlackReplyExecutor({ client });

      await execute({
        agentExecutionId: "execution-1",
        toolType: "slack.reply",
        args: { content: `Gráfico: <file://${path}|Image> pronto.` },
        outputContext: slackContext(),
      });

      assert.deepEqual(client.uploads, []);
      assert.deepEqual(
        client.messages.map((message) => message.content),
        ["Gráfico: pronto."],
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("posts Slack mrkdwn instead of Markdown bold", async () => {
    const client = new RecordingSlackClient();
    const execute = createSlackReplyExecutor({ client });
    await execute({
      agentExecutionId: "execution-1",
      toolType: "slack.reply",
      args: { content: "O botão **Publicar** no detalhe…" },
      outputContext: slackContext(),
    });
    assert.deepEqual(
      client.messages.map((message) => message.content),
      ["O botão *Publicar* no detalhe…"],
    );
  });

  it("drops the upload and keeps the reply when Slack refuses the upload", async () => {
    const root = await mkdtemp(join(tmpdir(), "paseo-attachments-"));
    try {
      const path = join(root, "hash.png");
      await writeFile(path, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      const client = new RecordingSlackClient();
      client.failUploads = true;
      const execute = createSlackReplyExecutor({ client });

      await execute({
        agentExecutionId: "execution-1",
        toolType: "slack.reply",
        args: { content: `Gráfico: <file://${path}|Image> pronto.` },
        outputContext: slackContext(),
      });

      assert.equal(client.uploads.length, 1);
      assert.deepEqual(
        client.messages.map((message) => message.content),
        ["Gráfico: pronto."],
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  return input instanceof URL ? input.toString() : input.url;
}

function slackContext(locale?: string) {
  return {
    provider: "slack",
    organizationId: "org-1",
    teamId: "T1",
    channelId: "C1",
    threadTs: "1700000000.000001",
    messageTs: "1700000000.000001",
    ...(locale === undefined ? {} : { locale }),
  };
}

class RecordingSlackClient implements SlackBotClient {
  messages: Array<{
    organizationId: string;
    teamId: string;
    channelId: string;
    threadTs: string;
    content: string;
  }> = [];
  uploads: Array<{
    organizationId: string;
    teamId: string;
    channelId: string;
    threadTs: string;
    path: string;
  }> = [];
  failUploads = false;

  sendMessage(input: (typeof this.messages)[number]): Promise<void> {
    this.messages.push(input);
    return Promise.resolve();
  }
  addReaction(): Promise<void> {
    return Promise.resolve();
  }
  removeReaction(): Promise<void> {
    return Promise.resolve();
  }
  uploadFile(input: (typeof this.uploads)[number]): Promise<void> {
    this.uploads.push(input);
    if (this.failUploads) return Promise.reject(new Error("Slack API file_uploads_disabled"));
    return Promise.resolve();
  }
}
