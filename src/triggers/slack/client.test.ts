import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, vi } from "vitest";
import { logger } from "../../logger.js";
import { createSlackBotClient, SlackThreadGoneError } from "./client.js";

describe("Slack Web API client", () => {
  it("looks up an authored username with the workspace bot token", async () => {
    let request:
      | {
          url: string;
          method: string | undefined;
          contentType: string | null;
          body: string | undefined;
        }
      | undefined;
    const client = createSlackBotClient({
      tokenForWorkspace: () => Promise.resolve("xoxb-secret"),
      fetch: async (input, init) => {
        request = {
          url: requestUrl(input),
          method: init?.method,
          contentType: new Headers(init?.headers).get("content-type"),
          body: requestBody(init?.body),
        };
        return Response.json({ ok: true, user: { name: "operator" } });
      },
    });

    assert.equal(
      await client.lookupUserName?.({ organizationId: "org-1", teamId: "T1", userId: "U1" }),
      "operator",
    );
    assert.deepEqual(request, {
      url: "https://slack.com/api/users.info",
      method: "POST",
      contentType: "application/x-www-form-urlencoded",
      body: "user=U1",
    });
  });

  it("looks up a channel name with the same workspace bot token", async () => {
    const token = "xoxb-secret";
    let request:
      | {
          url: string;
          method: string | undefined;
          authorization: string | null;
          body: unknown;
        }
      | undefined;
    const client = createSlackBotClient({
      tokenForWorkspace: () => Promise.resolve(token),
      fetch: async (input, init) => {
        request = {
          url: requestUrl(input),
          method: init?.method,
          authorization: new Headers(init?.headers).get("authorization"),
          body: requestBody(init?.body),
        };
        return Response.json({ ok: true, channel: { name: "alertas" } });
      },
    });

    assert.equal(
      await client.lookupChannelName?.({
        organizationId: "org-1",
        teamId: "T1",
        channelId: "C096V21TE0K",
      }),
      "alertas",
    );
    assert.deepEqual(request, {
      url: "https://slack.com/api/conversations.info",
      method: "POST",
      authorization: `Bearer ${token}`,
      body: "channel=C096V21TE0K",
    });
  });

  it("leaves a channel unresolved when Slack refuses the lookup", async () => {
    const client = createSlackBotClient({
      tokenForWorkspace: () => Promise.resolve("xoxb-secret"),
      fetch: () => Promise.resolve(Response.json({ ok: false, error: "channel_not_found" })),
    });
    await assert.rejects(
      () =>
        client.lookupChannelName?.({
          organizationId: "org-1",
          teamId: "T1",
          channelId: "C0BB3ESNU9W",
        }) ?? Promise.reject(new Error("channel lookup is missing")),
      /channel_not_found/u,
    );
  });

  it("lists user group names with the workspace bot token", async () => {
    const token = "xoxb-secret";
    let request: { url: string; authorization: string | null } | undefined;
    const client = createSlackBotClient({
      tokenForWorkspace: () => Promise.resolve(token),
      fetch: async (input, init) => {
        request = {
          url: requestUrl(input),
          authorization: new Headers(init?.headers).get("authorization"),
        };
        return Response.json({
          ok: true,
          usergroups: [{ id: "S097UJTSNH2", name: "plantao" }, { id: "S0000000000" }],
        });
      },
    });

    const names = await client.listUserGroupNames?.({ organizationId: "org-1", teamId: "T1" });

    assert.equal(names?.get("S097UJTSNH2"), "plantao");
    assert.equal(names?.has("S0000000000"), false);
    assert.deepEqual(request, {
      url: "https://slack.com/api/usergroups.list",
      authorization: `Bearer ${token}`,
    });
  });

  it("resolves the workspace token internally and checks Slack's ok field", async () => {
    const requests: Array<{ url: string; authorization: string | null; body: unknown }> = [];
    const authorities: Array<[string, string]> = [];
    const client = createSlackBotClient({
      tokenForWorkspace: (organizationId, teamId) => {
        authorities.push([organizationId, teamId]);
        return Promise.resolve(
          organizationId === "org-1" && teamId === "T1" ? "xoxb-secret" : undefined,
        );
      },
      fetch: async (input, init) => {
        requests.push({
          url: requestUrl(input),
          authorization: new Headers(init?.headers).get("authorization"),
          body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
        });
        return Response.json({
          ok: true,
          ts: "1.2",
          message: { type: "message", ts: "1.2", thread_ts: "1.1", text: "Hi" },
        });
      },
    });
    await client.sendMessage({
      organizationId: "org-1",
      teamId: "T1",
      channelId: "C1",
      threadTs: "1.1",
      content: "Hi",
    });
    assert.deepEqual(authorities, [["org-1", "T1"]]);
    assert.deepEqual(requests, [
      {
        url: "https://slack.com/api/chat.postMessage",
        authorization: "Bearer xoxb-secret",
        body: { channel: "C1", thread_ts: "1.1", text: "Hi" },
      },
    ]);

    const rejected = createSlackBotClient({
      tokenForWorkspace: () => Promise.resolve("xoxb-secret"),
      fetch: () => Promise.resolve(Response.json({ ok: false, error: "ratelimited" })),
    });
    await assert.rejects(
      () =>
        rejected.addReaction({
          organizationId: "org-1",
          teamId: "T1",
          channelId: "C1",
          messageTs: "1.1",
          name: "eyes",
        }),
      /Slack API ratelimited/u,
    );
  });

  it("fails closed without making a request when workspace ownership does not match", async () => {
    let fetches = 0;
    const client = createSlackBotClient({
      tokenForWorkspace: (organizationId, teamId) =>
        Promise.resolve(organizationId === "org-b" && teamId === "T1" ? "token-b" : undefined),
      fetch: () => {
        fetches += 1;
        return Promise.resolve(Response.json({ ok: true }));
      },
    });

    await assert.rejects(
      () =>
        client.removeReaction({
          organizationId: "org-a",
          teamId: "T1",
          channelId: "C1",
          messageTs: "1.1",
          name: "eyes",
        }),
      /not connected/u,
    );
    assert.equal(fetches, 0);
  });

  it("aborts a Slack API call that does not respond before its deadline", async () => {
    let requestSignal: AbortSignal | undefined;
    const client = createSlackBotClient({
      tokenForWorkspace: () => Promise.resolve("xoxb-secret"),
      requestTimeoutMs: 5,
      fetch: (_input, init) => {
        const signal = init?.signal;
        assert(signal instanceof AbortSignal);
        requestSignal = signal;
        return new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      },
    });

    await assert.rejects(
      () =>
        client.addReaction({
          organizationId: "org-1",
          teamId: "T1",
          channelId: "C1",
          messageTs: "1.1",
          name: "hourglass_flowing_sand",
        }),
      { name: "TimeoutError" },
    );
    assert.equal(requestSignal?.aborted, true);
  });

  it("keeps the root with the latest 49 preceding Slack replies, oldest first", async () => {
    const requests: Array<{ method: string; url: string; body: BodyInit | null | undefined }> = [];
    const messages = [
      { ts: "1700000000.000000", text: "root request", user: "UROOT" },
      ...Array.from({ length: 455 }, (_, index) => {
        const sequence = index + 1;
        return {
          ts: `1700000000.${String(sequence).padStart(6, "0")}`,
          text: `reply-${sequence}`,
          ...(sequence === 455 ? { bot_id: "B455" } : { user: `U${sequence}` }),
        };
      }),
    ];
    const pageSize = 100;
    const client = createSlackBotClient({
      tokenForWorkspace: () => Promise.resolve("xoxb-secret"),
      fetch: async (input, init) => {
        requests.push({
          method: init?.method ?? "GET",
          url: requestUrl(input),
          body: init?.body,
        });
        const cursor = new URL(requestUrl(input)).searchParams.get("cursor");
        const page = cursor === null ? 0 : Number(cursor.replace("page-", ""));
        const current = messages.slice(page * pageSize, (page + 1) * pageSize);
        return Response.json({
          ok: true,
          messages: current,
          response_metadata:
            (page + 1) * pageSize < messages.length
              ? { next_cursor: `page-${page + 1}` }
              : { next_cursor: "" },
        });
      },
    });

    const hydrated = await client.readThreadMessages?.({
      organizationId: "org-1",
      teamId: "T1",
      channelId: "C1",
      threadTs: "1700000000.000000",
      beforeTs: "1700000000.000456",
    });

    assert.equal(hydrated?.messages.length, 50);
    assert.equal(hydrated?.messages[0]?.content, "root request");
    assert.equal(hydrated?.messages[1]?.content, "reply-407");
    assert.equal(hydrated?.messages.at(-1)?.content, "reply-455");
    assert.deepEqual(hydrated?.messages.at(-1)?.author, { id: "B455" });
    assert.equal(hydrated?.complete, true);
    assert.equal(requests.length, 5);
    assert.deepEqual(
      requests.map(({ method, body }) => ({ method, body })),
      Array.from({ length: 5 }, () => ({ method: "GET", body: undefined })),
    );
    const firstRequest = new URL(requests[0]!.url);
    assert.equal(firstRequest.searchParams.get("channel"), "C1");
    assert.equal(firstRequest.searchParams.get("ts"), "1700000000.000000");
    assert.equal(firstRequest.searchParams.get("latest"), "1700000000.000456");
    assert.equal(firstRequest.searchParams.get("inclusive"), "false");
    assert.equal(firstRequest.searchParams.get("limit"), "100");
    assert.deepEqual(
      requests.map(({ url }) => new URL(url).searchParams.get("cursor")),
      [null, "page-1", "page-2", "page-3", "page-4"],
    );
  });

  it("keeps earlier Slack replies when a later page is rate-limited", async () => {
    let requests = 0;
    const client = createSlackBotClient({
      tokenForWorkspace: () => Promise.resolve("xoxb-secret"),
      fetch: async () => {
        requests += 1;
        return requests === 1
          ? Response.json({
              ok: true,
              messages: [
                { ts: "1700000000.000000", text: "root request", user: "UROOT" },
                { ts: "1700000000.000001", text: "reply-1", user: "U1" },
                { ts: "1700000000.000002", text: "reply-2", user: "U2" },
              ],
              response_metadata: { next_cursor: "next-page" },
            })
          : Response.json({ ok: false, error: "ratelimited" });
      },
    });

    const hydrated = await client.readThreadMessages?.({
      organizationId: "org-1",
      teamId: "T1",
      channelId: "C1",
      threadTs: "1700000000.000000",
      beforeTs: "1700000000.000003",
    });

    assert.deepEqual(
      hydrated?.messages.map((message) => message.content),
      ["root request", "reply-1", "reply-2"],
    );
    assert.equal(hydrated?.complete, false);
    assert.equal(requests, 2);
  });

  it("returns nothing when the forwarded conversation is closed", async () => {
    const client = createSlackBotClient({
      tokenForWorkspace: () => Promise.resolve("xoxb-secret"),
      fetch: async () => Response.json({ ok: false, error: "channel_not_found" }),
    });
    const message = await client.readSharedMessage?.({
      organizationId: "org-1",
      teamId: "T1",
      channelId: "C09QAPR0VT7",
      messageTs: "1700000000.000010",
    });

    assert.equal(message, undefined);
  });

  it("returns the source message when the bot is in that channel", async () => {
    const client = createSlackBotClient({
      tokenForWorkspace: () => Promise.resolve("xoxb-secret"),
      fetch: async () =>
        Response.json({
          ok: true,
          messages: [{ ts: "1700000000.000020", text: "Pessoal, boa tarde." }],
        }),
    });
    const message = await client.readSharedMessage?.({
      organizationId: "org-1",
      teamId: "T1",
      channelId: "C0BA6DKUQJJ",
      messageTs: "1700000000.000020",
    });

    assert.equal(
      typeof message === "object" && message !== null && "text" in message ? message.text : "",
      "Pessoal, boa tarde.",
    );
  });

  it("reads a thread reply by its timestamp with the attachment text", async () => {
    const urls: string[] = [];
    const client = createSlackBotClient({
      tokenForWorkspace: () => Promise.resolve("xoxb-secret"),
      fetch: async (input) => {
        urls.push(requestUrl(input));
        // Slack returns the thread root with the reply it was asked for.
        return Response.json({
          ok: true,
          messages: [
            { ts: "1700000000.000000", thread_ts: "1700000000.000000", text: "root", user: "U1" },
            {
              ts: "1700000000.000005",
              thread_ts: "1700000000.000000",
              text: "Use staging.",
              user: "UBOT",
              bot_id: "B1",
              attachments: [{ text: "card body" }],
            },
          ],
        });
      },
    });

    const message = await client.readMessage?.({
      organizationId: "org-1",
      teamId: "T1",
      channelId: "C1",
      messageTs: "1700000000.000005",
    });

    assert.deepEqual(message, {
      ts: "1700000000.000005",
      threadTs: "1700000000.000000",
      author: { id: "UBOT" },
      fromBot: true,
      text: "Use staging.\n\ncard body",
    });
    assert.equal(urls.length, 1);
    const url = new URL(urls[0]!);
    assert.equal(url.pathname, "/api/conversations.replies");
    assert.equal(url.searchParams.get("ts"), "1700000000.000005");
    assert.equal(url.searchParams.get("inclusive"), "true");
  });

  it("falls back to channel history when Slack refuses the thread read", async () => {
    const methods: string[] = [];
    const client = createSlackBotClient({
      tokenForWorkspace: () => Promise.resolve("xoxb-secret"),
      fetch: async (input) => {
        const method = new URL(requestUrl(input)).pathname;
        methods.push(method);
        if (method.endsWith("conversations.replies")) {
          return Response.json({ ok: false, error: "thread_not_found" });
        }
        return Response.json({
          ok: true,
          messages: [{ ts: "1700000000.000007", text: "top level", user: "U2" }],
        });
      },
    });

    const message = await client.readMessage?.({
      organizationId: "org-1",
      teamId: "T1",
      channelId: "C1",
      messageTs: "1700000000.000007",
    });

    assert.deepEqual(message, {
      ts: "1700000000.000007",
      author: { id: "U2" },
      fromBot: false,
      text: "top level",
    });
    assert.deepEqual(methods, ["/api/conversations.replies", "/api/conversations.history"]);
  });

  it("reads a permalink and whether a user is a bot", async () => {
    const client = createSlackBotClient({
      tokenForWorkspace: () => Promise.resolve("xoxb-secret"),
      fetch: async (input) => {
        const method = new URL(requestUrl(input)).pathname;
        if (method.endsWith("chat.getPermalink")) {
          return Response.json({ ok: true, permalink: "https://acme.slack.com/archives/C1/p1" });
        }
        return Response.json({ ok: true, user: { name: "kevin", is_bot: true } });
      },
    });

    assert.equal(
      await client.readPermalink?.({
        organizationId: "org-1",
        teamId: "T1",
        channelId: "C1",
        messageTs: "1700000000.000001",
      }),
      "https://acme.slack.com/archives/C1/p1",
    );
    assert.deepEqual(
      await client.lookupUser?.({ organizationId: "org-1", teamId: "T1", userId: "UBOT" }),
      { name: "kevin", isBot: true },
    );
  });

  it("reads forwarded layers inside a thread reply", async () => {
    const client = createSlackBotClient({
      tokenForWorkspace: () => Promise.resolve("xoxb-secret"),
      fetch: () =>
        Promise.resolve(
          Response.json({
            ok: true,
            messages: [
              { ts: "1700000000.000000", text: "root", user: "UROOT" },
              {
                ts: "1700000000.000001",
                text: "",
                user: "U1",
                attachments: [
                  {
                    is_share: true,
                    author_name: "João",
                    text: "repassa",
                    attachments: [{ is_share: true, author_name: "Maria", text: "o problema" }],
                  },
                ],
              },
            ],
          }),
        ),
    });

    const hydrated = await client.readThreadMessages?.({
      organizationId: "org-1",
      teamId: "T1",
      channelId: "C1",
      threadTs: "1700000000.000000",
      beforeTs: "1700000000.000002",
    });

    assert.equal(
      hydrated?.messages[1]?.content,
      "Encaminhada de João:\nrepassa\nEncaminhada de Maria:\no problema",
    );
  });

  it("rejects Slack thread context when the API omits its root", async () => {
    const client = createSlackBotClient({
      tokenForWorkspace: () => Promise.resolve("xoxb-secret"),
      fetch: () =>
        Promise.resolve(
          Response.json({
            ok: true,
            messages: [{ ts: "1700000000.000001", text: "reply-1", user: "U1" }],
          }),
        ),
    });
    await assert.rejects(
      () =>
        client.readThreadMessages!({
          organizationId: "org-1",
          teamId: "T1",
          channelId: "C1",
          threadTs: "1700000000.000000",
          beforeTs: "1700000000.000002",
        }),
      /thread root unavailable/u,
    );
  });

  it("keeps Slack file credentials and private URLs inside the client", async () => {
    const requests: Array<{
      url: string;
      authorization: string | null;
      contentType: string | null;
      body: string | undefined;
    }> = [];
    const client = createSlackBotClient({
      tokenForWorkspace: () => Promise.resolve("xoxb-secret"),
      fetch: async (input, init) => {
        const url = requestUrl(input);
        requests.push({
          url,
          authorization: new Headers(init?.headers).get("authorization"),
          contentType: new Headers(init?.headers).get("content-type"),
          body: requestBody(init?.body),
        });
        if (url.endsWith("files.info")) {
          return Response.json({
            ok: true,
            file: {
              id: "F1",
              url_private_download: "https://files.slack.com/files-pri/T1-F1/download/image.png",
            },
          });
        }
        return new Response("slack-image-bytes", {
          headers: { "content-type": "image/png", etag: '"file-1"' },
        });
      },
    });

    const response = await client.downloadAttachment?.({
      organizationId: "org-1",
      teamId: "T1",
      fileId: "F1",
    });

    assert.equal(await response?.text(), "slack-image-bytes");
    assert.deepEqual(requests, [
      {
        url: "https://slack.com/api/files.info",
        authorization: "Bearer xoxb-secret",
        contentType: "application/x-www-form-urlencoded",
        body: "file=F1",
      },
      {
        url: "https://files.slack.com/files-pri/T1-F1/download/image.png",
        authorization: "Bearer xoxb-secret",
        contentType: null,
        body: undefined,
      },
    ]);
  });

  it("sets and clears the status on an assistant thread", async () => {
    const requests: Array<{ url: string; body: unknown }> = [];
    const client = createSlackBotClient({
      tokenForWorkspace: () => Promise.resolve("xoxb-secret"),
      fetch: async (input, init) => {
        requests.push({
          url: requestUrl(input),
          body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
        });
        return Response.json({ ok: true });
      },
    });

    await client.setAssistantStatus?.({
      organizationId: "org-1",
      teamId: "T1",
      channelId: "D1",
      threadTs: "1729999327.187299",
      status: "is thinking...",
    });
    await client.setAssistantStatus?.({
      organizationId: "org-1",
      teamId: "T1",
      channelId: "D1",
      threadTs: "1729999327.187299",
      status: "",
    });

    assert.deepEqual(requests, [
      {
        url: "https://slack.com/api/assistant.threads.setStatus",
        body: {
          channel_id: "D1",
          thread_ts: "1729999327.187299",
          status: "is thinking...",
        },
      },
      {
        url: "https://slack.com/api/assistant.threads.setStatus",
        body: { channel_id: "D1", thread_ts: "1729999327.187299", status: "" },
      },
    ]);
  });

  it("posts with chat.postMessage when the token does not have assistant:write", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const requests: Array<{ url: string; body: unknown }> = [];
    const client = createSlackBotClient({
      tokenForWorkspace: () => Promise.resolve("xoxb-secret"),
      fetch: async (input, init) => {
        const url = requestUrl(input);
        requests.push({
          url,
          body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
        });
        if (url.endsWith("/assistant.threads.setStatus")) {
          return Response.json({ ok: false, error: "missing_scope", needed: "assistant:write" });
        }
        return Response.json({
          ok: true,
          ts: "1729999329.000300",
          message: {
            type: "message",
            ts: "1729999329.000300",
            thread_ts: "1729999327.187299",
            text: "Pronto",
          },
        });
      },
    });

    await client.setAssistantStatus?.({
      organizationId: "org-1",
      teamId: "T1",
      channelId: "D1",
      threadTs: "1729999327.187299",
      status: "is thinking...",
    });
    await client.sendMessage({
      organizationId: "org-1",
      teamId: "T1",
      channelId: "D1",
      threadTs: "1729999327.187299",
      content: "Pronto",
    });

    assert.equal(
      warn.mock.calls.some((call) => call[1] === "Slack token does not have assistant:write"),
      true,
    );
    assert.equal(JSON.stringify(warn.mock.calls).includes("xoxb-secret"), false);
    assert.deepEqual(requests[1], {
      url: "https://slack.com/api/chat.postMessage",
      body: { channel: "D1", thread_ts: "1729999327.187299", text: "Pronto" },
    });
    warn.mockRestore();
  });

  it("posts agent stream chunks as JSON and treats a warning as success", async () => {
    const requests: Array<{ url: string; body: unknown }> = [];
    const client = createSlackBotClient({
      tokenForWorkspace: () => Promise.resolve("xoxb-secret"),
      fetch: async (input, init) => {
        requests.push({
          url: requestUrl(input),
          body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
        });
        return Response.json({
          ok: true,
          ts: "1729999328.000200",
          warning: "missing_agent_session_stopped_event_subscription",
        });
      },
    });

    const started = await client.startAgentStream?.({
      organizationId: "org-1",
      teamId: "T1",
      channelId: "C1",
      threadTs: "1729999327.187299",
      taskDisplayMode: "plan",
      recipientUserId: "U1",
      recipientTeamId: "T1",
      chunks: [
        { type: "plan_update", title: "A tratar" },
        {
          type: "task_update",
          id: "read",
          title: "Reading the thread",
          status: "in_progress",
        },
      ],
    });
    const direct = await client.startAgentStream?.({
      organizationId: "org-1",
      teamId: "T1",
      channelId: "D1",
      threadTs: "1729999327.187299",
      taskDisplayMode: "timeline",
    });

    assert.equal(started?.ok, true);
    assert.equal(started?.warning, "missing_agent_session_stopped_event_subscription");
    assert.equal(direct?.ok, true);
    assert.deepEqual(requests[0], {
      url: "https://slack.com/api/chat.startStream",
      body: {
        channel: "C1",
        thread_ts: "1729999327.187299",
        task_display_mode: "plan",
        recipient_user_id: "U1",
        recipient_team_id: "T1",
        chunks: [
          { type: "plan_update", title: "A tratar" },
          { type: "task_update", id: "read", title: "Reading the thread", status: "in_progress" },
        ],
      },
    });
    assert.deepEqual(requests[1]?.body, {
      channel: "D1",
      thread_ts: "1729999327.187299",
      task_display_mode: "timeline",
    });
  });

  it("returns ok false from an agent session call instead of throwing", async () => {
    const client = createSlackBotClient({
      tokenForWorkspace: () => Promise.resolve("xoxb-secret"),
      fetch: () => Promise.resolve(Response.json({ ok: false, error: "missing_scope" })),
    });
    const result = await client.setAgentSessionStatus?.({
      organizationId: "org-1",
      teamId: "T1",
      channelId: "C1",
      threadTs: "1729999327.187299",
      status: "processing",
      title: "Pedido",
    });
    assert.deepEqual(result, { ok: false, error: "missing_scope" });
  });

  it("sends plan buttons on stopStream and replaces a card with chat.update", async () => {
    const requests: Array<{ url: string; body: unknown }> = [];
    const client = createSlackBotClient({
      tokenForWorkspace: () => Promise.resolve("xoxb-secret"),
      fetch: async (input, init) => {
        requests.push({
          url: requestUrl(input),
          body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
        });
        return Response.json({ ok: true });
      },
    });
    const blocks = [{ type: "actions", block_id: "paseo_plan_feedback" }];
    const stopped = await client.stopAgentStream?.({
      organizationId: "org-1",
      teamId: "T1",
      channelId: "C1",
      streamTs: "1729999328.000200",
      sessionStatus: "active",
      blocks,
    });
    const updated = await client.updateMessage?.({
      organizationId: "org-1",
      teamId: "T1",
      channelId: "C1",
      messageTs: "1729999328.000200",
      text: "The plan",
      blocks: [{ type: "context" }],
    });
    assert.equal(stopped?.ok, true);
    assert.equal(updated?.ok, true);
    assert.deepEqual(requests[0], {
      url: "https://slack.com/api/chat.stopStream",
      body: {
        channel: "C1",
        ts: "1729999328.000200",
        session_status: "active",
        blocks,
      },
    });
    assert.deepEqual(requests[1], {
      url: "https://slack.com/api/chat.update",
      body: {
        channel: "C1",
        ts: "1729999328.000200",
        text: "The plan",
        blocks: [{ type: "context" }],
      },
    });
  });

  it("sets suggested prompts without a thread timestamp", async () => {
    let body: unknown;
    const client = createSlackBotClient({
      tokenForWorkspace: () => Promise.resolve("xoxb-secret"),
      fetch: async (_input, init) => {
        body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
        return Response.json({ ok: true });
      },
    });
    await client.setSuggestedPrompts?.({
      organizationId: "org-1",
      teamId: "T1",
      channelId: "D1",
      title: "Next",
      prompts: [{ title: "Status", message: "What is the status?" }],
    });
    assert.deepEqual(body, {
      channel_id: "D1",
      title: "Next",
      prompts: [{ title: "Status", message: "What is the status?" }],
    });
  });

  it("opens a code channel, publishes the diff, and archives without a thread", async () => {
    const requests: Array<{ url: string; body: unknown }> = [];
    const client = createSlackBotClient({
      tokenForWorkspace: () => Promise.resolve("xoxb-secret"),
      fetch: async (input, init) => {
        requests.push({
          url: requestUrl(input),
          body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
        });
        return Response.json({ ok: true, channel_id: "CCODE" });
      },
    });
    const created = await client.createCodeChannel?.({
      organizationId: "org-1",
      teamId: "T1",
      name: "Pedido",
      sessionId: "exec-1",
      originChannelId: "C1",
      originMessageTs: "1.1",
    });
    assert.deepEqual(created, { ok: true, channel: "CCODE" });
    await client.setCodeChannelView?.({
      organizationId: "org-1",
      teamId: "T1",
      channelId: "CCODE",
      patch: "diff --git a/a b/a",
      baseBranch: "main",
      headBranch: "agent",
    });
    await client.archiveCodeChannel?.({
      organizationId: "org-1",
      teamId: "T1",
      channelId: "CCODE",
      summaryMessageTs: "1.2",
    });
    await client.setAgentSessionStatus?.({
      organizationId: "org-1",
      teamId: "T1",
      channelId: "CCODE",
      status: "processing",
    });
    assert.deepEqual(
      requests.map((request) => request.body),
      [
        {
          name: "Pedido",
          session_id: "exec-1",
          origin_channel_id: "C1",
          origin_message_ts: "1.1",
        },
        {
          channel_id: "CCODE",
          type: "diff",
          content: "diff --git a/a b/a",
          base_branch: "main",
          head_branch: "agent",
        },
        { channel_id: "CCODE", summary_message_ts: "1.2" },
        { channel_id: "CCODE", status: "processing" },
      ],
    );
  });

  it("uploads a local file and shares it in the thread it belongs to", async () => {
    const root = await mkdtemp(join(tmpdir(), "hub-slack-upload-"));
    try {
      const path = join(root, "grafico.png");
      await writeFile(path, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      const requests: Array<{
        url: string;
        method: string | undefined;
        contentType: string | null;
        body: unknown;
      }> = [];
      const client = createSlackBotClient({
        tokenForWorkspace: () => Promise.resolve("xoxb-secret"),
        fetch: async (input, init) => {
          requests.push({
            url: requestUrl(input),
            method: init?.method,
            contentType: new Headers(init?.headers).get("content-type"),
            body: requestBody(init?.body),
          });
          if (requestUrl(input).includes("getUploadURLExternal")) {
            return Response.json({
              ok: true,
              file_id: "F1",
              upload_url: "https://files.slack.com/upload/v1/abc",
            });
          }
          return Response.json({ ok: true });
        },
      });

      await client.uploadFile?.({
        organizationId: "org-1",
        teamId: "T1",
        channelId: "C1",
        threadTs: "1.1",
        path,
        title: "Gráfico",
      });

      assert.deepEqual(requests, [
        {
          url: "https://slack.com/api/files.getUploadURLExternal",
          method: "POST",
          contentType: "application/x-www-form-urlencoded",
          body: "filename=grafico.png&length=4",
        },
        {
          url: "https://files.slack.com/upload/v1/abc",
          method: "POST",
          contentType: null,
          body: undefined,
        },
        {
          url: "https://slack.com/api/files.completeUploadExternal",
          method: "POST",
          contentType: "application/x-www-form-urlencoded",
          body:
            `files=${encodeURIComponent(JSON.stringify([{ id: "F1", title: "Gráfico" }]))}` +
            "&channel_id=C1&thread_ts=1.1",
        },
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("leaves the upload unshared when Slack refuses the upload URL", async () => {
    const root = await mkdtemp(join(tmpdir(), "hub-slack-upload-"));
    try {
      const path = join(root, "grafico.png");
      await writeFile(path, Buffer.from([0x00]));
      let uploads = 0;
      const client = createSlackBotClient({
        tokenForWorkspace: () => Promise.resolve("xoxb-secret"),
        fetch: async (input) => {
          if (requestUrl(input).includes("files.slack.com")) uploads += 1;
          return Response.json({ ok: false, error: "file_uploads_disabled" });
        },
      });

      await assert.rejects(
        () =>
          client.uploadFile?.({
            organizationId: "org-1",
            teamId: "T1",
            channelId: "C1",
            threadTs: "1.1",
            path,
          }) ?? Promise.reject(new Error("upload is missing")),
        /file_uploads_disabled/u,
      );
      assert.equal(uploads, 0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("Slack Web API client tables", () => {
  const report = "**Report**\n\n| Service | Status |\n|---|---|\n| api | ok |";
  const fallback = "*Report*\n\n```\nService | Status\n--------+-------\napi     | ok\n```";

  const target = { organizationId: "org-1", teamId: "T1", channelId: "C1", threadTs: "1.1" };

  it("posts a message with a table as section and table blocks, with the table as text too", async () => {
    const { client, bodies } = recordingClient([
      { ok: true, ts: "2.2", message: { thread_ts: "1.1", ts: "2.2" } },
    ]);

    const sent = await client.sendMessage({ ...target, content: report });

    assert.equal(sent?.ts, "2.2");
    assert.deepEqual(bodies, [
      {
        channel: "C1",
        thread_ts: "1.1",
        text: fallback,
        blocks: [
          { type: "section", text: { type: "mrkdwn", text: "*Report*" } },
          {
            type: "table",
            column_settings: [{ is_wrapped: true }, {}],
            rows: [
              [
                { type: "raw_text", text: "Service" },
                { type: "raw_text", text: "Status" },
              ],
              [
                { type: "raw_text", text: "api" },
                { type: "raw_text", text: "ok" },
              ],
            ],
          },
        ],
      },
    ]);
  });

  it("posts the text alone once when Slack refuses the blocks", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const { client, bodies } = recordingClient([
      { ok: false, error: "invalid_blocks" },
      { ok: true, ts: "3.3", message: { thread_ts: "1.1", ts: "3.3" } },
    ]);

    const sent = await client.sendMessage({ ...target, content: report });

    assert.equal(sent?.ts, "3.3");
    assert.equal(bodies.length, 2);
    assert.deepEqual(bodies[1], { channel: "C1", thread_ts: "1.1", text: fallback });
    const warned = warn.mock.calls.filter(
      (call) => call[1] === "Slack refused the table blocks; posting the message as text",
    );
    assert.equal(warned.length, 1);
    assert.equal(JSON.stringify(warned).includes("Service"), false);
    warn.mockRestore();
  });

  it("does not retry when the text-only post fails too, or the error is not about blocks", async () => {
    vi.spyOn(logger, "warn").mockImplementation(() => {});
    const twice = recordingClient([
      { ok: false, error: "invalid_blocks" },
      { ok: false, error: "msg_too_long" },
    ]);
    const refused = await twice.client.sendMessage({ ...target, content: report });
    assert.deepEqual(
      [refused?.ok, refused?.error, twice.bodies.length],
      [false, "msg_too_long", 2],
    );

    const missing = recordingClient([{ ok: false, error: "channel_not_found" }]);
    const failed = await missing.client.sendMessage({ ...target, content: report });
    assert.deepEqual([failed?.error, missing.bodies.length], ["channel_not_found", 1]);
    vi.restoreAllMocks();
  });

  it("posts a message without tables as text only", async () => {
    const { client, bodies } = recordingClient([]);

    await client.sendMessage({ ...target, content: "**Done** | no table here" });

    assert.deepEqual(bodies, [{ channel: "C1", thread_ts: "1.1", text: "*Done* | no table here" }]);
  });

  it("keeps the caller's blocks and does not read tables out of their text", async () => {
    const { client, bodies } = recordingClient([]);
    const buttons = [{ type: "actions", elements: [] }];

    await client.sendMessage({ ...target, content: report, blocks: buttons });

    assert.deepEqual(bodies[0]?.["blocks"], buttons);
  });
});

describe("Slack Web API client thread check", () => {
  const target = { organizationId: "org-1", teamId: "T1", channelId: "C1", threadTs: "1.1" };

  it("deletes a reply Slack posted outside the thread and fails the call", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const client = createSlackBotClient({
      tokenForWorkspace: () => Promise.resolve("xoxb-secret"),
      fetch: async (input, init) => {
        const url = requestUrl(input);
        requests.push({ url, body: jsonBody(init?.body) });
        if (url.endsWith("/chat.postMessage")) {
          return Response.json({
            ok: true,
            channel: "C1",
            ts: "9.9",
            message: { type: "message", ts: "9.9", text: "Reply text secret", bot_id: "B1" },
          });
        }
        if (url.endsWith("/chat.delete")) return Response.json({ ok: true });
        return Response.json({ ok: false, error: "unexpected_method" });
      },
    });

    await assert.rejects(
      () => client.sendMessage({ ...target, content: "Reply text secret" }),
      (error: unknown) => {
        assert.ok(error instanceof SlackThreadGoneError);
        assert.match(error.message, /no longer exists/u);
        assert.match(error.message, /nothing was posted/u);
        return true;
      },
    );
    assert.deepEqual(requests, [
      {
        url: "https://slack.com/api/chat.postMessage",
        body: { channel: "C1", thread_ts: "1.1", text: "Reply text secret" },
      },
      {
        url: "https://slack.com/api/chat.delete",
        body: { channel: "C1", ts: "9.9" },
      },
    ]);
    const logged = JSON.stringify(warn.mock.calls);
    assert.match(logged, /"provider":"slack"/u);
    assert.match(logged, /"operation":"slack\.message\.thread"/u);
    assert.match(logged, /"teamId":"T1"/u);
    assert.match(logged, /"channelId":"C1"/u);
    assert.match(logged, /"threadTs":"1\.1"/u);
    assert.equal(logged.includes("Reply text secret"), false);
    warn.mockRestore();
  });

  it("keeps a reply normalized to the root thread", async () => {
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    const client = createSlackBotClient({
      tokenForWorkspace: () => Promise.resolve("xoxb-secret"),
      fetch: async (input, init) => {
        const url = requestUrl(input);
        requests.push({ url, body: jsonBody(init?.body) });
        if (url.endsWith("/chat.postMessage")) {
          return Response.json({
            ok: true,
            ts: "9.9",
            message: { ts: "9.9", thread_ts: "2.2" },
          });
        }
        return Response.json({ ok: true });
      },
    });

    const sent = await client.sendMessage({ ...target, content: "Reply" });

    assert.equal(sent?.ts, "9.9");
    assert.deepEqual(requests, [
      {
        url: "https://slack.com/api/chat.postMessage",
        body: { channel: "C1", thread_ts: "1.1", text: "Reply" },
      },
    ]);
  });

  it("accepts a reply Slack reports inside the requested thread", async () => {
    const { client, bodies } = recordingClient([
      { ok: true, ts: "2.2", message: { ts: "2.2", thread_ts: "1.1" } },
    ]);

    const sent = await client.sendMessage({ ...target, content: "Hi" });

    assert.equal(sent?.ts, "2.2");
    assert.deepEqual(bodies, [{ channel: "C1", thread_ts: "1.1", text: "Hi" }]);
  });

  it("does not check a top-level post", async () => {
    const { client, bodies } = recordingClient([
      { ok: true, ts: "4.4", message: { ts: "4.4", text: "Top" } },
    ]);

    const sent = await client.sendMessage({
      organizationId: "org-1",
      teamId: "T1",
      channelId: "C1",
      content: "Top",
    });

    assert.equal(sent?.ts, "4.4");
    assert.deepEqual(bodies, [{ channel: "C1", text: "Top" }]);
  });

  it("posts Slack metadata and keeps it on the text-only fallback", async () => {
    const notice = {
      event_type: "paseo_notice",
      event_payload: { trigger_run_id: "run-1", step_id: "announce" },
    };
    const { client, bodies } = recordingClient([
      { ok: false, error: "invalid_blocks" },
      { ok: true, ts: "5.5", message: { ts: "5.5" } },
    ]);

    const sent = await client.sendMessage({
      organizationId: "org-1",
      teamId: "T1",
      channelId: "C1",
      content: "**Report**\n\n| Service | Status |\n|---|---|\n| api | ok |",
      metadata: notice,
    });

    assert.equal(sent?.ts, "5.5");
    assert.equal(bodies.length, 2);
    assert.deepEqual(
      bodies.map((body) => body["metadata"]),
      [notice, notice],
    );
  });
});

describe("Slack Web API client metadata lookup", () => {
  const metadata = {
    event_type: "paseo_notice",
    event_payload: { trigger_run_id: "run-1", step_id: "announce" },
  };

  it("finds the bot's own post with matching metadata using include_all_metadata", async () => {
    const urls: string[] = [];
    const client = createSlackBotClient({
      tokenForWorkspace: () => Promise.resolve("xoxb-secret"),
      fetch: async (input) => {
        urls.push(requestUrl(input));
        return Response.json({
          ok: true,
          messages: [
            {
              ts: "1700000001.000001",
              user: "U1",
              metadata,
            },
            {
              ts: "1700000001.000002",
              bot_id: "B1",
              metadata: {
                event_type: "paseo_notice",
                event_payload: { trigger_run_id: "run-2", step_id: "announce" },
              },
            },
            {
              ts: "1700000001.000003",
              bot_id: "B1",
              metadata,
            },
          ],
        });
      },
    });

    const ts = await client.findMessageByMetadata?.({
      organizationId: "org-1",
      teamId: "T1",
      channelId: "C1",
      oldest: "1700000000.000000",
      metadata,
    });

    assert.equal(ts, "1700000001.000003");
    const url = new URL(urls[0] ?? "");
    assert.equal(url.pathname, "/api/conversations.history");
    assert.equal(url.searchParams.get("channel"), "C1");
    assert.equal(url.searchParams.get("oldest"), "1700000000.000000");
    assert.equal(url.searchParams.get("include_all_metadata"), "true");
    assert.equal(url.searchParams.get("limit"), "100");
  });

  it("ignores metadata for another run or step and human messages", async () => {
    const client = createSlackBotClient({
      tokenForWorkspace: () => Promise.resolve("xoxb-secret"),
      fetch: async () =>
        Response.json({
          ok: true,
          messages: [
            { ts: "1700000001.000001", user: "U1", metadata },
            {
              ts: "1700000001.000002",
              bot_id: "B1",
              metadata: {
                event_type: "paseo_notice",
                event_payload: { trigger_run_id: "run-other", step_id: "announce" },
              },
            },
            {
              ts: "1700000001.000003",
              bot_id: "B1",
              metadata: {
                event_type: "paseo_notice",
                event_payload: { trigger_run_id: "run-1", step_id: "other-step" },
              },
            },
          ],
        }),
    });

    const ts = await client.findMessageByMetadata?.({
      organizationId: "org-1",
      teamId: "T1",
      channelId: "C1",
      oldest: "1700000000.000000",
      metadata,
    });

    assert.equal(ts, undefined);
  });

  it("fails the lookup when Slack refuses the history call", async () => {
    const client = createSlackBotClient({
      tokenForWorkspace: () => Promise.resolve("xoxb-secret"),
      fetch: async () => Response.json({ ok: false, error: "ratelimited" }),
    });

    await assert.rejects(
      () =>
        client.findMessageByMetadata?.({
          organizationId: "org-1",
          teamId: "T1",
          channelId: "C1",
          oldest: "1700000000.000000",
          metadata,
        }) ?? Promise.reject(new Error("metadata lookup is missing")),
      /ratelimited/u,
    );
  });
});

function recordingClient(answers: readonly Record<string, unknown>[]) {
  const bodies: Record<string, unknown>[] = [];
  const client = createSlackBotClient({
    tokenForWorkspace: () => Promise.resolve("xoxb-secret"),
    fetch: async (_input, init) => {
      bodies.push(jsonBody(init?.body));
      return Response.json(
        answers[bodies.length - 1] ?? {
          ok: true,
          ts: "1.1",
          message: { thread_ts: "1.1", ts: "1.1" },
        },
      );
    },
  });
  return { client, bodies };
}

function jsonBody(body: BodyInit | null | undefined): Record<string, unknown> {
  const parsed: unknown = JSON.parse(requestBody(body) ?? "{}");
  assert.ok(typeof parsed === "object" && parsed !== null && !Array.isArray(parsed));
  return Object.fromEntries(Object.entries(parsed));
}

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  return input instanceof URL ? input.toString() : input.url;
}

function requestBody(body: BodyInit | null | undefined): string | undefined {
  if (typeof body === "string") return body;
  if (body instanceof URLSearchParams) return body.toString();
  return undefined;
}
