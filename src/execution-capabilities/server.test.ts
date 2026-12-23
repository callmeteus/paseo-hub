import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { Ajv } from "ajv";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { describe, it, vi } from "vitest";
import { z } from "zod";
import { hashAgentExecutionCompletionToken } from "../agent-executions/completion-token.js";
import type { JsonValue } from "../config/compiler.js";
import { createMemoryDatabase } from "../db/memory.js";
import type { CompiledGitHubAuthority } from "../config/github-authority.js";
import { createExecutionAuthority } from "../execution-authority/index.js";
import type { LaunchMachineIntent } from "../dispatcher/launch-machine-intent.js";
import { createFetchServer } from "../http/node-server.js";
import { registerResponseLifecycle, takeResponseLifecycle } from "../http/response-lifecycle.js";
import {
  executionToolDefinitions,
  OutputExecutorRegistry,
  replyOutputTool,
  type MaterializedOutputCapability,
  type OutputCapability,
} from "./outputs.js";
import { createExecutionCapabilityServer } from "./server.js";

const RpcResponseSchema = z
  .object({
    result: z.unknown().optional(),
    error: z.object({ code: z.number() }).passthrough().optional(),
  })
  .passthrough();
const ToolResultSchema = z.object({ isError: z.boolean().optional() }).passthrough();
const ToolTextResultSchema = ToolResultSchema.extend({
  content: z.array(z.object({ type: z.literal("text"), text: z.string() })),
});
function textOf(value: unknown): string {
  return typeof value === "string" ? value : "";
}
const ToolsListSchema = z
  .object({
    tools: z.array(z.object({ name: z.string(), inputSchema: z.unknown() }).passthrough()),
  })
  .passthrough();

describe("execution capability MCP boundary", () => {
  it("exposes reply as an alias when the Telegram reply tool is materialized", () => {
    const telegramReply = { ...replyOutputTool, name: "telegram_reply" };
    const materialized: MaterializedOutputCapability[] = [
      {
        declaration: { type: "telegram.reply", max: 1 },
        capability: {
          type: "telegram.reply",
          tool: telegramReply,
          execute: async () => {},
        },
      },
    ];
    const tools = executionToolDefinitions(undefined, materialized);
    const names = new Set(tools.map((tool) => tool.name));
    assert.ok(names.has("telegram_reply"));
    assert.ok(names.has("reply"));
  });

  it.each([
    {
      name: "missing bearer",
      request: () => mcpRequest("tools/list"),
      token: undefined,
      expectedStatus: 401,
      expectedCode: undefined,
    },
    {
      name: "wrong bearer",
      request: () => mcpRequest("tools/list"),
      token: "wrong",
      expectedStatus: 401,
      expectedCode: undefined,
    },
    {
      name: "terminal execution",
      request: () => mcpRequest("tools/list"),
      token: "token",
      terminal: true,
      expectedStatus: 409,
      expectedCode: undefined,
    },
    {
      name: "malformed JSON",
      request: () => "{",
      token: "token",
      expectedStatus: 400,
      expectedCode: -32700,
    },
    {
      name: "invalid request",
      request: () => JSON.stringify({ jsonrpc: "1.0", id: 1, method: "ping" }),
      token: "token",
      expectedStatus: 400,
      expectedCode: -32700,
    },
    {
      name: "unsupported method",
      request: () => mcpRequest("resources/list"),
      token: "token",
      expectedStatus: 200,
      expectedCode: -32601,
    },
    {
      name: "unknown tool",
      request: () => mcpRequest("tools/call", { name: "missing", arguments: {} }),
      token: "token",
      expectedStatus: 200,
      expectedCode: undefined,
      expectedToolError: true,
    },
    {
      name: "finish arguments",
      request: () =>
        mcpRequest("tools/call", {
          name: "finish_execution",
          arguments: { summary: "not accepted" },
        }),
      token: "token",
      expectedStatus: 200,
      expectedCode: undefined,
      expectedToolError: true,
    },
    {
      name: "reply arguments",
      request: () =>
        mcpRequest("tools/call", {
          name: "reply",
          arguments: { content: "hello", channelId: "attacker-selected" },
        }),
      token: "token",
      expectedStatus: 200,
      expectedCode: undefined,
      expectedToolError: true,
    },
  ])("handles $name", async (testCase) => {
    const fixture = await capabilityFixture();
    if (testCase.terminal === true) {
      await fixture.database.transitionAgentExecution(fixture.executionId, "failed");
    }
    const response = await fixture.server.handle(
      new Request(`https://hub.test/agent-executions/${fixture.executionId}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...(testCase.token === undefined ? {} : { authorization: `Bearer ${testCase.token}` }),
        },
        body: testCase.request(),
      }),
      fixture.executionId,
    );

    assert.equal(response.status, testCase.expectedStatus);
    if (testCase.expectedCode !== undefined || testCase.expectedToolError === true) {
      const body = RpcResponseSchema.parse(await response.json());
      if (testCase.expectedCode !== undefined)
        assert.equal(body.error?.code, testCase.expectedCode);
      if (testCase.expectedToolError === true) {
        assert.equal(ToolResultSchema.parse(body.result).isError, true);
      }
    }
  });

  it("interoperates with the official MCP client for discovery and completion", async () => {
    const fixture = await capabilityFixture();
    const endpoint = await serveFixture(fixture);
    const client = new Client({ name: "paseo-hub-test", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(endpoint.url), {
      requestInit: { headers: { authorization: "Bearer token" } },
    });
    try {
      // The SDK's getter is typed `string | undefined` while its Transport interface uses an
      // exact-optional `sessionId?: string`; the runtime class is the SDK's official transport.
      // @ts-expect-error upstream SDK exactOptionalPropertyTypes mismatch
      await client.connect(transport);
      assert.deepEqual(
        (await client.listTools()).tools.map((tool) => tool.name),
        [
          "finish_execution",
          "clear_hard_deadline",
          "memory_save",
          "memory_search",
          "feedback_search",
          "reply",
        ],
      );
      const result = await client.callTool({
        name: "finish_execution",
        arguments: {},
      });
      assert.equal(result.isError, undefined);
      assert.deepEqual(fixture.completions, [{ executionId: fixture.executionId, token: "token" }]);
    } finally {
      await client.close();
      await closeServer(endpoint.server);
    }
  });

  it("allows an event-native reply to be sent repeatedly without a synthetic cap", async () => {
    const fixture = await capabilityFixture(undefined, "succeeded", null);

    for (const content of ["Starting.", "Still working.", "Done."]) {
      const response = await fixture.call("tools/call", {
        name: "reply",
        arguments: { content },
      });
      assert.equal(ToolResultSchema.parse(response.result).isError, undefined);
    }

    assert.equal(fixture.outbound.length, 3);
    assert.deepEqual(
      (await fixture.database.findAgentExecutionById(fixture.executionId))?.outputEmissions,
      { "slack.reply": 3 },
    );
  });

  it("enforces a configured argument maximum on a tool call", async () => {
    const limitedTool = {
      ...replyOutputTool,
      inputSchema: {
        ...replyOutputTool.inputSchema,
        properties: {
          ...replyOutputTool.inputSchema.properties,
          limit: { type: "integer" },
        },
      },
    };
    const fixture = await capabilityFixture(
      undefined,
      "succeeded",
      null,
      undefined,
      false,
      [],
      limitedTool,
      [],
      { limit: 10 },
    );

    const allowed = ToolTextResultSchema.parse(
      (
        await fixture.call("tools/call", {
          name: "reply",
          arguments: { content: "ok", limit: 10 },
        })
      ).result,
    );
    assert.equal(allowed.isError, undefined);

    const rejected = ToolTextResultSchema.parse(
      (
        await fixture.call("tools/call", {
          name: "reply",
          arguments: { content: "too much", limit: 20 },
        })
      ).result,
    );
    assert.equal(rejected.isError, true);
    assert.match(rejected.content[0]?.text ?? "", /limit/u);
  });

  it("rejects a final reply after a plan reply in the same execution with max 1", async () => {
    const fixture = await capabilityFixture(undefined, "succeeded", 1);

    const plan = ToolTextResultSchema.parse(
      (
        await fixture.call("tools/call", {
          name: "reply",
          arguments: { content: "Plan ready: four cases covered." },
        })
      ).result,
    );
    assert.equal(plan.isError, undefined);

    const final = ToolTextResultSchema.parse(
      (
        await fixture.call("tools/call", {
          name: "reply",
          arguments: { content: "Final: PR <https://example.test/pull/1|1> is open." },
        })
      ).result,
    );
    assert.equal(final.isError, true);
    assert.match(final["content"][0]?.text ?? "", /limit/u);
  });

  it("caps replies at the configured maximum", async () => {
    const fixture = await capabilityFixture();
    const first = ToolTextResultSchema.parse(
      (await fixture.call("tools/call", { name: "reply", arguments: { content: "first" } })).result,
    );
    const second = ToolTextResultSchema.parse(
      (await fixture.call("tools/call", { name: "reply", arguments: { content: "second" } }))
        .result,
    );
    assert.equal(first.isError, undefined);
    assert.equal(second.isError, true);
    assert.match(second.content[0]?.text ?? "", /limit/u);
  });

  it("enforces a final reply contract without blocking intermediate replies", async () => {
    const contract = {
      require: ["content", "pr_links", "state", "evidence"],
      stateEnum: ["open", "awaiting_review", "merged", "deployed"],
    };
    const en = await capabilityFixture(
      undefined,
      "succeeded",
      10,
      undefined,
      false,
      [],
      replyOutputTool,
      [],
      undefined,
      undefined,
      contract,
      "en",
    );

    const intermediate = ToolTextResultSchema.parse(
      (
        await en.call("tools/call", {
          name: "reply",
          arguments: { content: "Plan ready: four cases covered." },
        })
      ).result,
    );
    assert.equal(intermediate.isError, undefined);

    const missing = ToolTextResultSchema.parse(
      (
        await en.call("tools/call", {
          name: "final_reply",
          arguments: { content: "Pronto: the site is live." },
        })
      ).result,
    );
    assert.equal(missing.isError, true);
    assert.match(missing["content"][0]?.text ?? "", /missing/i);

    const accepted = ToolTextResultSchema.parse(
      (
        await en.call("tools/call", {
          name: "final_reply",
          arguments: {
            content: "The change is in a pull request.",
            pr_links: ["https://example.test/pull/1"],
            state: "awaiting_review",
            evidence: "no production read",
          },
        })
      ).result,
    );
    assert.equal(accepted.isError, undefined);
    assert.match(textOf(en.outbound[1]?.args["content"]), /State: awaiting_review/u);
    assert.match(textOf(en.outbound[1]?.args["content"]), /example\.test\/pull\/1/u);

    const pt = await capabilityFixture(
      undefined,
      "succeeded",
      10,
      undefined,
      false,
      [],
      replyOutputTool,
      [],
      undefined,
      undefined,
      contract,
      "pt-BR",
    );
    await pt.call("tools/call", {
      name: "final_reply",
      arguments: {
        content: "A mudança está em uma pull request.",
        pr_links: ["https://example.test/pull/1"],
        state: "awaiting_review",
        evidence: "sem leitura em produção",
      },
    });
    assert.match(textOf(pt.outbound[0]?.args["content"]), /Estado: awaiting_review/u);
  });

  it("refuses a reply and ends the execution when the guard matches", async () => {
    const fixture = await capabilityFixture(
      undefined,
      "succeeded",
      10,
      undefined,
      false,
      [],
      replyOutputTool,
      [],
      undefined,
      undefined,
      undefined,
      undefined,
      true,
    );

    const result = ToolTextResultSchema.parse(
      (
        await fixture.call("tools/call", {
          name: "reply",
          arguments: { content: "Final answer" },
        })
      ).result,
    );
    assert.equal(result.isError, true);
    assert.match(result["content"][0]?.text ?? "", /not sent/u);
    assert.deepEqual(fixture.completions, [{ executionId: fixture.executionId, token: "token" }]);
    assert.deepEqual(fixture.outbound, []);
  });

  it("rejects a call to a denied tool", async () => {
    const fixture = await capabilityFixture(
      undefined,
      "succeeded",
      null,
      undefined,
      false,
      [],
      replyOutputTool,
      [],
      undefined,
      ["reply"],
    );
    const result = ToolTextResultSchema.parse(
      (
        await fixture.call("tools/call", {
          name: "reply",
          arguments: { content: "blocked" },
        })
      ).result,
    );
    assert.equal(result.isError, true);
    assert.match(result.content[0]?.text ?? "", /denied/u);
  });

  it("renders the structured execution MCP contract exposed by the server", async () => {
    const fixture = await capabilityFixture(undefined, "succeeded", 1, {
      type: "object",
      additionalProperties: false,
      required: ["repo"],
      properties: { repo: { type: "string", enum: ["paseo", "hub"] } },
    });
    const endpoint = await serveFixture(fixture);
    const client = new Client({ name: "paseo-hub-test", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(endpoint.url), {
      requestInit: { headers: { authorization: "Bearer token" } },
    });
    try {
      // @ts-expect-error upstream SDK exactOptionalPropertyTypes mismatch
      await client.connect(transport);
      const exposedTools = await client.listTools();
      assert.deepEqual(
        exposedTools.tools.map(({ name, description }) => ({ name, description })),
        [
          {
            name: "finish_execution",
            description: "Completes this execution and records the configured structured output.",
          },
          {
            name: "clear_hard_deadline",
            description:
              "Removes the hard time limit on this execution and the run that owns it. The idle timeout still applies. Any execution can call this when the work will outlast the current limit.",
          },
          {
            name: "memory_save",
            description:
              "Saves a finding for this organization. Requires the fact, the Slack replies that support it, and the tool call used to verify it. This does not post to Slack.",
          },
          {
            name: "memory_search",
            description:
              "Searches this organization's findings. Each result includes the fact, the Slack replies, and the tool call stored with it.",
          },
          {
            name: "feedback_search",
            description:
              "Searches thumbs on this organization's agent cards. Each result is a rating, an optional comment, the channel, and the message timestamp. Findings stay in memory_search.",
          },
          {
            name: "reply",
            description:
              "Sends a reply to the conversation that triggered this execution. (up to 1 times).",
          },
        ],
      );
      assert.equal(
        exposedTools.tools.find((tool) => tool.name === "finish_execution")?.description,
        "Completes this execution and records the configured structured output.",
      );
      assert.deepEqual(
        exposedTools.tools.find((tool) => tool.name === "finish_execution")?.inputSchema,
        {
          type: "object",
          additionalProperties: false,
          required: ["output"],
          properties: {
            output: {
              $id: "urn:paseo:hub:finish-execution-output",
              type: "object",
              additionalProperties: false,
              required: ["repo"],
              properties: { repo: { type: "string", enum: ["paseo", "hub"] } },
            },
          },
        },
      );
    } finally {
      await client.close();
      await closeServer(endpoint.server);
    }
  });

  it("flushes a successful MCP response without reconciling the pending archive", async () => {
    let responseFinished = false;
    const fixture = await capabilityFixture(undefined, "succeeded", 1, undefined, true);
    const endpoint = await serveFixture(fixture);
    const observeFinish = (_request: IncomingMessage, response: ServerResponse) => {
      response.once("finish", () => {
        responseFinished = true;
      });
    };
    endpoint.server.on("request", observeFinish);
    try {
      const response = await fetch(endpoint.url, {
        method: "POST",
        headers: {
          authorization: "Bearer token",
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: mcpRequest("tools/call", {
          name: "finish_execution",
          arguments: {},
        }),
      });
      assert.equal(response.status, 200);
      await response.text();
      assert.equal(responseFinished, true);
      assert.equal(
        (await fixture.database.findAgentExecutionById(fixture.executionId))?.status,
        "succeeded",
      );
      const execution = await fixture.database.findAgentExecutionById(fixture.executionId);
      assert.equal(execution?.hubAction, "archive");
      assert.equal(execution?.hubActionReadyAt, null);
      assert.equal(execution?.hubActionCompletedAt, null);
    } finally {
      await closeServer(endpoint.server);
    }
  });

  it("closes MCP transport on response abort while leaving the archive pending", async () => {
    const fixture = await capabilityFixture(undefined, "succeeded", 1, undefined, true);
    let releaseBody!: () => void;
    const bodyRelease = new Promise<void>((resolve) => {
      releaseBody = resolve;
    });
    let closeObserved!: () => void;
    const transportClosed = new Promise<void>((resolve) => {
      closeObserved = resolve;
    });
    const closeTransport = WebStandardStreamableHTTPServerTransport.prototype["close"];
    const closeSpy = vi
      .spyOn(WebStandardStreamableHTTPServerTransport.prototype, "close")
      .mockImplementation(async function (this: WebStandardStreamableHTTPServerTransport) {
        closeObserved();
        await closeTransport.call(this);
      });
    const server = createFetchServer(async (request) => {
      const response = await fixture.server.handle(request, fixture.executionId);
      const lifecycle = takeResponseLifecycle(response);
      if (lifecycle === undefined || response.body === null) return response;
      const reader = response.body.getReader();
      const delayedBody = new ReadableStream<Uint8Array>({
        async start(controller) {
          const first = await reader.read();
          if (!first.done) controller.enqueue(first.value);
          await bodyRelease;
          for (;;) {
            const next = await reader.read();
            if (next.done) {
              controller.close();
              return;
            }
            controller.enqueue(next.value);
          }
        },
        cancel(reason) {
          void reader.cancel(reason);
        },
      });
      return registerResponseLifecycle(
        new Response(delayedBody, {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        }),
        lifecycle,
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("server did not bind");
    try {
      await abortHttpRequestAfterFirstResponseData({
        port: address.port,
        path: `/agent-executions/${fixture.executionId}/mcp`,
        body: mcpRequest("tools/call", { name: "finish_execution", arguments: {} }),
        onFirstData: releaseBody,
      });
      await transportClosed;
      const execution = await fixture.database.findAgentExecutionById(fixture.executionId);
      assert.equal(execution?.status, "succeeded");
      assert.equal(execution?.hubAction, "archive");
      assert.equal(execution?.hubActionReadyAt, null);
      assert.equal(execution?.hubActionCompletedAt, null);
      assert.ok(closeSpy.mock.calls.length >= 1);
    } finally {
      releaseBody();
      closeSpy.mockRestore();
      await closeServer(server);
    }
  });

  it("advertises and enforces the exact configured structured output schema", async () => {
    const schema = {
      $schema: "http://json-schema.org/draft-07/schema#",
      $defs: {
        repo: { type: "string", minLength: 3, pattern: "^(paseo|hub)$" },
        count: { type: "integer", minimum: 1, maximum: 3 },
      },
      type: "object",
      additionalProperties: false,
      required: ["repo", "attempts", "tags", "metadata"],
      properties: {
        repo: { $ref: "#/$defs/repo" },
        attempts: {
          oneOf: [{ $ref: "#/$defs/count" }, { const: 99 }],
        },
        tags: {
          type: "array",
          minItems: 1,
          maxItems: 2,
          items: { type: "string", minLength: 2 },
        },
        metadata: {
          anyOf: [
            { type: "null" },
            {
              type: "object",
              additionalProperties: false,
              required: ["source"],
              properties: { source: { type: "string" } },
            },
          ],
        },
      },
    };
    const fixture = await capabilityFixture(() => Promise.resolve(), "succeeded", 1, schema);
    const tools = await fixture.call("tools/list");
    const tool = ToolsListSchema.parse(tools.result).tools.find(
      (candidate) => candidate.name === "finish_execution",
    );
    assert.ok(tool);
    assert.ok(isRecord(tool.inputSchema));
    const independentValidator = new Ajv({
      allErrors: true,
      strict: true,
    }).compile(tool.inputSchema);
    assert.equal(
      independentValidator({
        output: {
          repo: "hub",
          attempts: 2,
          tags: ["ok"],
          metadata: { source: "agent" },
        },
      }),
      true,
    );
    assert.equal(
      independentValidator({
        output: { repo: "hub", attempts: 4, tags: ["ok"], metadata: null },
      }),
      false,
    );
    assert.deepEqual(tool?.inputSchema, {
      type: "object",
      additionalProperties: false,
      required: ["output"],
      properties: {
        output: {
          $id: "urn:paseo:hub:finish-execution-output",
          $schema: "http://json-schema.org/draft-07/schema#",
          $defs: {
            repo: { type: "string", minLength: 3, pattern: "^(paseo|hub)$" },
            count: { type: "integer", minimum: 1, maximum: 3 },
          },
          type: "object",
          additionalProperties: false,
          required: ["repo", "attempts", "tags", "metadata"],
          properties: {
            repo: { $ref: "#/$defs/repo" },
            attempts: {
              oneOf: [{ $ref: "#/$defs/count" }, { const: 99 }],
            },
            tags: {
              type: "array",
              minItems: 1,
              maxItems: 2,
              items: { type: "string", minLength: 2 },
            },
            metadata: {
              anyOf: [
                { type: "null" },
                {
                  type: "object",
                  additionalProperties: false,
                  required: ["source"],
                  properties: { source: { type: "string" } },
                },
              ],
            },
          },
        },
      },
    });

    const invalid = await fixture.call("tools/call", {
      name: "finish_execution",
      arguments: {
        output: { repo: "hub", attempts: 4, tags: ["ok"], metadata: null },
      },
    });
    assert.equal(ToolResultSchema.parse(invalid.result).isError, true);
    assert.deepEqual(fixture.completions, []);
    assert.equal(
      (await fixture.database.findAgentExecutionById(fixture.executionId))?.status,
      "spawning",
    );

    const valid = await fixture.call("tools/call", {
      name: "finish_execution",
      arguments: {
        output: {
          repo: "hub",
          attempts: 2,
          tags: ["ok"],
          metadata: { source: "agent" },
        },
      },
    });
    assert.equal(ToolResultSchema.parse(valid.result).isError, undefined);
    assert.deepEqual(fixture.completions, [
      {
        executionId: fixture.executionId,
        token: "token",
        output: {
          repo: "hub",
          attempts: 2,
          tags: ["ok"],
          metadata: { source: "agent" },
        },
      },
    ]);
  });

  it("reports a failed durable completion as a tool error", async () => {
    const fixture = await capabilityFixture(undefined, "failed");

    const response = await fixture.call("tools/call", {
      name: "finish_execution",
      arguments: {},
    });

    assert.equal(ToolResultSchema.parse(response.result).isError, true);
    assert.deepEqual(fixture.completions, [{ executionId: fixture.executionId, token: "token" }]);
  });

  it("keeps finish recoverable until a required output is emitted", async () => {
    const fixture = await capabilityFixture(
      undefined,
      "succeeded",
      1,
      undefined,
      false,
      ["slack.reply"],
      { ...replyOutputTool, name: "post_to_slack" },
    );

    const missing = await fixture.call("tools/call", {
      name: "finish_execution",
      arguments: {},
    });
    assert.equal(ToolResultSchema.parse(missing.result).isError, true);
    const missingText = z
      .object({ content: z.array(z.object({ type: z.literal("text"), text: z.string() })) })
      .parse(missing.result).content[0]?.text;
    assert.match(missingText ?? "", /slack\.reply/iu);
    assert.match(missingText ?? "", /`post_to_slack`/u);
    assert.match(missingText ?? "", /retry `finish_execution`/u);
    assert.deepEqual(fixture.completions, []);
    assert.equal(
      (await fixture.database.findAgentExecutionById(fixture.executionId))?.status,
      "spawning",
    );

    const reply = await fixture.call("tools/call", {
      name: "post_to_slack",
      arguments: { content: "hello" },
    });
    assert.equal(ToolResultSchema.parse(reply.result).isError, undefined);
    assert.deepEqual(
      (await fixture.database.findAgentExecutionById(fixture.executionId))?.outputEmissions,
      { "slack.reply": 1 },
    );

    const completed = await fixture.call("tools/call", {
      name: "finish_execution",
      arguments: {},
    });
    assert.equal(ToolResultSchema.parse(completed.result).isError, undefined);
    assert.deepEqual(fixture.completions, [{ executionId: fixture.executionId, token: "token" }]);
  });

  it("rejects a required output that has no materialized Hub capability", async () => {
    const fixture = await capabilityFixture(undefined, "succeeded", 1, undefined, false, [
      "manual.reply",
    ]);
    const response = await fixture.server.handle(
      new Request(`https://hub.test/agent-executions/${fixture.executionId}/mcp`, {
        method: "POST",
        headers: {
          authorization: "Bearer token",
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: mcpRequest("tools/list"),
      }),
      fixture.executionId,
    );
    assert.equal(response.status, 409);
    const body = JSON.stringify(await response.json());
    assert.match(body, /manual\.reply/iu);
    assert.match(body, /register a Hub output tool/iu);
  });

  it("guides and materializes multiple required output capabilities", async () => {
    const fixture = await capabilityFixture(
      undefined,
      "succeeded",
      1,
      undefined,
      false,
      ["slack.reply", "manual.reply"],
      { ...replyOutputTool, name: "post_to_slack" },
      [
        {
          type: "manual.reply",
          tool: { ...replyOutputTool, name: "send_manual_reply" },
          execute: async () => undefined,
        },
      ],
    );
    const missing = await fixture.call("tools/call", {
      name: "finish_execution",
      arguments: {},
    });
    const missingText = z
      .object({ content: z.array(z.object({ type: z.literal("text"), text: z.string() })) })
      .parse(missing.result).content[0]?.text;
    assert.match(missingText ?? "", /`post_to_slack`/u);
    assert.match(missingText ?? "", /`send_manual_reply`/u);

    for (const name of ["post_to_slack", "send_manual_reply"]) {
      const output = await fixture.call("tools/call", {
        name,
        arguments: { content: name },
      });
      assert.equal(ToolResultSchema.parse(output.result).isError, undefined);
    }
    const completed = await fixture.call("tools/call", {
      name: "finish_execution",
      arguments: {},
    });
    assert.equal(ToolResultSchema.parse(completed.result).isError, undefined);
    assert.deepEqual(
      (await fixture.database.findAgentExecutionById(fixture.executionId))?.outputEmissions,
      { "slack.reply": 1, "manual.reply": 1 },
    );
  });

  it("claims before one reply and rejects a concurrent duplicate with one outbound call", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fixture = await capabilityFixture(async () => gate);
    const first = fixture.call("tools/call", {
      name: "reply",
      arguments: { content: "first" },
    });
    await waitFor(() => fixture.outbound.length === 1);
    const duplicate = await fixture.call("tools/call", {
      name: "reply",
      arguments: { content: "second" },
    });
    release();
    const successful = await first;

    assert.equal(successful.error, undefined);
    assert.equal(ToolResultSchema.parse(duplicate.result).isError, true);
    assert.equal(fixture.outbound.length, 1);
    assert.deepEqual(
      fixture.outbound[0] && {
        agentExecutionId: fixture.outbound[0].agentExecutionId,
        toolType: fixture.outbound[0].toolType,
        args: fixture.outbound[0].args,
        outputContext: fixture.outbound[0].outputContext,
      },
      {
        agentExecutionId: fixture.executionId,
        toolType: "slack.reply",
        args: { content: "first" },
        outputContext: slackOutputContext,
      },
    );
    assert.equal(typeof fixture.outbound[0]?.attemptId, "string");
  });

  it("allows replies up to the configured maximum", async () => {
    const fixture = await capabilityFixture(() => Promise.resolve(), "succeeded", 3);

    for (const content of ["first", "second", "third"]) {
      const response = await fixture.call("tools/call", {
        name: "reply",
        arguments: { content },
      });
      assert.equal(ToolResultSchema.parse(response.result).isError, undefined);
    }
    const exhausted = await fixture.call("tools/call", {
      name: "reply",
      arguments: { content: "fourth" },
    });

    assert.equal(ToolResultSchema.parse(exhausted.result).isError, true);
    assert.equal(fixture.outbound.length, 3);
  });

  it("allows a failed required reply delivery to be retried before finish", async () => {
    let attempts = 0;
    const fixture = await capabilityFixture(
      async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("delivery timeout");
      },
      "succeeded",
      1,
      undefined,
      false,
      ["slack.reply"],
    );
    const failed = await fixture.call("tools/call", {
      name: "reply",
      arguments: { content: "first" },
    });
    const retry = await fixture.call("tools/call", {
      name: "reply",
      arguments: { content: "second" },
    });

    assert.equal(ToolResultSchema.parse(failed.result).isError, true);
    assert.equal(ToolResultSchema.parse(retry.result).isError, undefined);
    assert.equal(
      (await fixture.database.findAgentExecutionById(fixture.executionId))?.outputEmissions[
        "slack.reply"
      ],
      1,
    );
    const completed = await fixture.call("tools/call", {
      name: "finish_execution",
      arguments: {},
    });
    assert.equal(ToolResultSchema.parse(completed.result).isError, undefined);
    assert.equal(fixture.outbound.length, 2);
  });

  it("tells the agent a timed-out reply delivery has an unknown outcome", async () => {
    const timeout = new Error("The operation was aborted due to timeout");
    timeout.name = "TimeoutError";
    const fixture = await capabilityFixture(async () => {
      throw timeout;
    });
    const response = await fixture.call("tools/call", {
      name: "reply",
      arguments: { content: "first" },
    });
    const result = ToolTextResultSchema.parse(response.result);

    assert.equal(result.isError, true);
    const text = result.content.map((item) => item.text).join("\n");
    assert.match(text, /outcome is unknown/iu);
    assert.match(text, /(do not|must not) resend/iu);
  });

  it("returns one catalog file and refuses a path outside the catalog", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "hub-load-instruction-"));
    try {
      await writeFile(
        path.join(directory, "ajuste-de-saldo.md"),
        "---\nwhen: ajuste de saldo\n---\nUse este arquivo.\n",
        "utf8",
      );
      const plain = await capabilityFixture();
      const plainTools = ToolsListSchema.parse((await plain.call("tools/list")).result).tools.map(
        (tool) => tool.name,
      );
      assert.equal(plainTools.includes("load_instruction"), false);

      const database = createMemoryDatabase();
      const executionId = randomUUID();
      const token = "token";
      await database.insertAgentExecution({
        id: executionId,
        organizationId: "org-1",
        projectId: "project-1",
        machineId: null,
        triggerContext: { provider: "slack" },
        outputContext: slackOutputContext,
        configurationRevisionId: randomUUID(),
        completionTokenHash: hashAgentExecutionCompletionToken(token),
        launchIntent: {
          ...launchIntent(),
          instructions: [{ path: "ajuste-de-saldo.md", root: directory }],
        },
      });
      const server = createExecutionCapabilityServer({
        database,
        outputs: new OutputExecutorRegistry(),
        async completeExecution() {
          throw new Error("unused");
        },
      });
      const call = async (method: string, params?: unknown) => {
        const response = await server.handle(
          new Request(`https://hub.test/agent-executions/${executionId}/mcp`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${token}`,
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
            },
            body: mcpRequest(method, params),
          }),
          executionId,
        );
        return RpcResponseSchema.parse(await response.json());
      };
      const listed = ToolsListSchema.parse((await call("tools/list")).result).tools.map(
        (tool) => tool.name,
      );
      assert.deepEqual(listed, [
        "finish_execution",
        "clear_hard_deadline",
        "memory_save",
        "memory_search",
        "feedback_search",
        "load_instruction",
      ]);
      const loaded = await call("tools/call", {
        name: "load_instruction",
        arguments: { path: "ajuste-de-saldo.md" },
      });
      assert.equal(ToolResultSchema.parse(loaded.result).isError, undefined);
      assert.equal(
        z
          .object({ content: z.array(z.object({ type: z.literal("text"), text: z.string() })) })
          .parse(loaded.result).content[0]?.text,
        "Use este arquivo.\n",
      );
      const refused = await call("tools/call", {
        name: "load_instruction",
        arguments: { path: "secret.md" },
      });
      assert.equal(ToolResultSchema.parse(refused.result).isError, true);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("lets this execution remove its own hard deadline and the run that owns it", async () => {
    const database = createMemoryDatabase();
    const now = new Date("2026-11-08T04:00:00.000Z");
    const created = await database.createAcceptedTriggerRun({
      organizationId: "org-1",
      projectId: "project-1",
      configurationRevisionId: randomUUID(),
      providerEventReceiptId: randomUUID(),
      configuredTriggerName: "kevin",
      prompt: "work",
      inputs: {},
      triggerContext: {},
      outputContext: {},
      deadlineAt: new Date(now.getTime() + 60_000),
      stepIds: ["run"],
      createdAt: now,
    });
    const step = (await database.listWorkflowStepRunsForTriggerRun(created.run.id))[0];
    assert.ok(step);
    const executionId = randomUUID();
    const token = "token";
    const idleDeadlineAt = new Date(now.getTime() + 30_000);
    await database.insertAgentExecution({
      id: executionId,
      organizationId: "org-1",
      projectId: "project-1",
      machineId: null,
      triggerContext: { provider: "slack" },
      outputContext: slackOutputContext,
      configurationRevisionId: created.run.configurationRevisionId,
      completionTokenHash: hashAgentExecutionCompletionToken(token),
      deadlineAt: new Date(now.getTime() + 60_000),
      idleDeadlineAt,
      workflowStepRunId: step.id,
      startedAt: now,
    });
    const server = createExecutionCapabilityServer({
      database,
      outputs: new OutputExecutorRegistry(),
      completeExecution: () => {
        throw new Error("not used");
      },
    });
    const response = await server.handle(
      new Request(`https://hub.test/agent-executions/${executionId}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: mcpRequest("tools/call", { name: "clear_hard_deadline", arguments: {} }),
      }),
      executionId,
    );
    const body = RpcResponseSchema.parse(await response.json());
    assert.equal(ToolResultSchema.parse(body.result).isError, undefined);
    const execution = await database.findAgentExecutionById(executionId);
    assert.equal(execution?.deadlineAt, null);
    assert.equal(execution?.idleDeadlineAt?.toISOString(), idleDeadlineAt.toISOString());
    const run = await database.findTriggerRunById(created.run.id);
    assert.equal(run?.outcome === "accepted" ? run.deadlineAt : "rejected", null);
    assert.equal((await database.findWorkflowStepRunById(step.id))?.deadlineAt, null);
  });
});

describe("execution output door", () => {
  function stageCapability(calls: Array<Record<string, unknown>>): OutputCapability {
    return {
      type: "test.stage",
      tool: {
        name: "test_stage",
        description: "Moves one row of a card.",
        inputSchema: {
          type: "object",
          properties: {
            id: { type: "string", minLength: 1 },
            title: { type: "string", minLength: 1 },
            status: { type: "string", enum: ["pending", "in_progress", "complete", "error"] },
          },
          required: ["id", "title", "status"],
          additionalProperties: false,
        },
      },
      execute: async (input) => {
        calls.push(input.args);
      },
    };
  }

  async function stageFixture(calls: Array<Record<string, unknown>>) {
    return capabilityFixture(
      undefined,
      "succeeded",
      1,
      undefined,
      false,
      ["test.stage"],
      replyOutputTool,
      [stageCapability(calls)],
    );
  }

  function outputRequest(
    fixture: Awaited<ReturnType<typeof stageFixture>>,
    type: string,
    body: string,
    token: string | null = "token",
  ): Promise<Response> {
    return fixture.server.handleOutput(
      new Request(
        `https://hub.test/agent-executions/${fixture.executionId}/outputs/${encodeURIComponent(type)}`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(token === null ? {} : { authorization: `Bearer ${token}` }),
          },
          body,
        },
      ),
      fixture.executionId,
      type,
    );
  }

  it("runs an allowed output with the execution token and no model turn", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const fixture = await stageFixture(calls);
    const response = await outputRequest(
      fixture,
      "test.stage",
      JSON.stringify({ id: "row-1", title: "Compiling", status: "in_progress" }),
    );
    assert.equal(response.status, 202);
    assert.deepEqual(calls, [{ id: "row-1", title: "Compiling", status: "in_progress" }]);
    assert.equal(fixture.completions.length, 0);
  });

  it("refuses an output this execution was not allowed to use", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const fixture = await stageFixture(calls);
    const response = await outputRequest(
      fixture,
      "slack.agent.stage",
      JSON.stringify({ id: "row-1", title: "Compiling", status: "in_progress" }),
    );
    assert.equal(response.status, 409);
    assert.equal(calls.length, 0);
  });

  it("enforces the output schema before running it", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const fixture = await stageFixture(calls);
    const response = await outputRequest(fixture, "test.stage", JSON.stringify({ id: "row-1" }));
    assert.equal(response.status, 400);
    assert.equal(calls.length, 0);
  });

  it("rejects a call without the execution token", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const fixture = await stageFixture(calls);
    const response = await outputRequest(
      fixture,
      "test.stage",
      JSON.stringify({ id: "row-1", title: "Compiling", status: "in_progress" }),
      null,
    );
    assert.equal(response.status, 401);
    assert.equal(calls.length, 0);
  });

  it("refuses the door once the execution is no longer live", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const fixture = await stageFixture(calls);
    await fixture.database.transitionAgentExecution(fixture.executionId, "failed");
    const response = await outputRequest(
      fixture,
      "test.stage",
      JSON.stringify({ id: "row-1", title: "Compiling", status: "in_progress" }),
    );
    assert.equal(response.status, 409);
    assert.equal(calls.length, 0);
  });
});

describe("execution GitHub token door", () => {
  const renewing = {
    connection: "getpaseo-github",
    repositories: ["getpaseo/paseo"],
    permissions: { contents: "write" },
    durationMs: 60 * 60 * 1000,
    renew: true,
  } satisfies CompiledGitHubAuthority;

  async function tokenFixture(github: CompiledGitHubAuthority | null = renewing) {
    const fixture = await capabilityFixture();
    const minted: string[] = [];
    const authority = createExecutionAuthority({
      database: fixture.database,
      connectionsForProject: () => async () => "unused",
      githubAuthority: {
        async mint() {
          minted.push(`github-token-${minted.length + 1}`);
          return {
            token: minted.at(-1)!,
            expiresAt: Date.now() + 60 * 60 * 1000,
            botUserId: 1,
            botLogin: "paseo[bot]",
          };
        },
        async revoke() {},
      },
      isExecutionActive: async (executionId) => {
        const execution = await fixture.database.findAgentExecutionById(executionId);
        return execution?.status === "spawning" || execution?.status === "running";
      },
    });
    await authority.materialize({
      executionId: fixture.executionId,
      projectId: "project-1",
      triggerContext: { provider: "manual" },
      ...(github === null ? { env: { STATIC: "value" } } : { github }),
    });
    const server = createExecutionCapabilityServer({
      database: fixture.database,
      outputs: fixture.outputs,
      completeExecution: async () => {
        throw new Error("unused");
      },
      renewGitHubToken: (executionId) => authority.renewGitHubToken(executionId),
    });
    const request = (headers: Record<string, string> = {}, token: string | null = "token") =>
      server.handleGitHubToken(
        new Request(`https://hub.test/agent-executions/${fixture.executionId}/github-token`, {
          method: "POST",
          headers: {
            ...(token === null ? {} : { authorization: `Bearer ${token}` }),
            ...headers,
          },
        }),
        fixture.executionId,
      );
    return { ...fixture, minted, request };
  }

  it("returns the current token as JSON or as bare text for the credential helper", async () => {
    const fixture = await tokenFixture();
    const json = await fixture.request();
    assert.equal(json.status, 200);
    assert.equal(json.headers.get("cache-control"), "no-store");
    const body = z
      .object({ token: z.string(), expiresAt: z.iso.datetime() })
      .parse(await json.json());
    assert.equal(body.token, "github-token-1");
    const text = await fixture.request({ accept: "text/plain" });
    assert.equal(text.status, 200);
    assert.equal(await text.text(), "github-token-1");
    assert.deepEqual(fixture.minted, ["github-token-1"]);
  });

  it("rejects a call without the execution token", async () => {
    const fixture = await tokenFixture();
    assert.equal((await fixture.request({}, null)).status, 401);
    assert.equal((await fixture.request({}, "wrong")).status, 401);
  });

  it("refuses a step without renewal or without GitHub authority", async () => {
    const disabled = await tokenFixture({ ...renewing, renew: undefined });
    const refused = await disabled.request();
    assert.equal(refused.status, 403);
    assert.deepEqual(await refused.json(), { error: "github_renewal_disabled" });
    const missing = await tokenFixture(null);
    const absent = await missing.request();
    assert.equal(absent.status, 404);
    assert.deepEqual(await absent.json(), { error: "github_authority_not_configured" });
  });

  it("refuses the door once the execution is no longer live", async () => {
    const fixture = await tokenFixture();
    await fixture.database.transitionAgentExecution(fixture.executionId, "failed");
    const response = await fixture.request({ accept: "text/plain" });
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), { error: "execution_not_live" });
  });
});

const slackOutputContext = {
  provider: "slack",
  teamId: "T1",
  channelId: "C1",
  threadTs: "100.1",
  messageTs: "100.2",
};

async function capabilityFixture(
  execute: (() => Promise<void>) | undefined = () => Promise.resolve(),
  completionStatus: "succeeded" | "failed" = "succeeded",
  maxReplies: number | null = 1,
  outputSchema?: JsonValue,
  autoArchive = false,
  requiredOutputTypes: readonly string[] = [],
  outputTool = replyOutputTool,
  additionalCapabilities: readonly OutputCapability[] = [],
  argsLimit?: Record<string, number>,
  deniedTools?: readonly string[],
  replyContract?: { require: string[]; stateEnum: string[] },
  locale?: string,
  guardMatched = false,
) {
  const database = createMemoryDatabase();
  const executionId = randomUUID();
  const token = "token";
  const intent = launchIntent(
    maxReplies,
    outputSchema,
    autoArchive,
    requiredOutputTypes,
    argsLimit,
    deniedTools,
    replyContract,
  );
  await database.insertAgentExecution({
    id: executionId,
    organizationId: "org-1",
    projectId: "project-1",
    machineId: null,
    triggerContext: { provider: "slack" },
    outputContext: {
      ...slackOutputContext,
      ...(locale === undefined ? {} : { locale }),
    },
    configurationRevisionId: randomUUID(),
    completionTokenHash: hashAgentExecutionCompletionToken(token),
    launchIntent: intent,
  });
  const outbound: Array<import("./outputs.js").OutputExecutionInput> = [];
  const outputs = new OutputExecutorRegistry();
  outputs.register({
    type: "slack.reply",
    tool: outputTool,
    execute: async (input) => {
      outbound.push(input);
      await execute();
    },
  });
  for (const capability of additionalCapabilities) outputs.register(capability);
  const completions: Array<{
    executionId: string;
    token: string;
    output?: unknown;
  }> = [];
  const server = createExecutionCapabilityServer({
    database,
    outputs,
    ...(guardMatched ? { checkReplyGuard: () => Promise.resolve({ matched: true }) } : {}),
    async completeExecution(input) {
      completions.push(input);
      return (
        await database.transitionAgentExecution(
          input.executionId,
          completionStatus,
          autoArchive ? { hubAction: "archive" } : undefined,
        )
      ).execution;
    },
  });
  let id = 0;
  return {
    database,
    executionId,
    intent,
    server,
    outputs,
    outbound,
    completions,
    async call(method: string, params?: unknown) {
      id += 1;
      const response = await server.handle(
        new Request(`https://hub.test/agent-executions/${executionId}/mcp`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: mcpRequest(method, params, id),
        }),
        executionId,
      );
      return RpcResponseSchema.parse(await response.json());
    },
  };
}

async function serveFixture(fixture: Awaited<ReturnType<typeof capabilityFixture>>) {
  const server = createFetchServer((request) =>
    fixture.server.handle(request, fixture.executionId),
  );
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    await closeServer(server);
    throw new Error("MCP fixture did not bind a TCP port");
  }
  return { server, url: `http://127.0.0.1:${address.port}/mcp` };
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error !== undefined) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}

async function abortHttpRequestAfterFirstResponseData(options: {
  port: number;
  path: string;
  body: string;
  onFirstData: () => void;
}): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    let clientAborted = false;
    const request = httpRequest(
      {
        host: "127.0.0.1",
        port: options.port,
        path: options.path,
        method: "POST",
        headers: {
          authorization: "Bearer token",
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
      },
      (response) => {
        response.once("data", () => {
          clientAborted = true;
          request.destroy();
          options.onFirstData();
        });
        response.once("close", resolve);
        response.once("error", (error) => {
          if (!clientAborted) reject(error);
        });
        response.resume();
      },
    );
    request.once("error", (error) => {
      if (!clientAborted) reject(error);
    });
    request.end(options.body);
  });
}

function launchIntent(
  maxReplies: number | null = 1,
  outputSchema?: JsonValue,
  autoArchive = false,
  requiredOutputTypes: readonly string[] = [],
  argsLimit?: Record<string, number>,
  deniedTools?: readonly string[],
  replyContract?: { require: string[]; stateEnum: string[] },
): LaunchMachineIntent {
  return {
    kind: "launch_machine",
    organizationId: "org-1",
    projectId: "project-1",
    triggerRunId: randomUUID(),
    triggerName: "slack-mention",
    environmentName: "daemon",
    environment: {
      kind: "daemon",
      daemonId: "daemon-1",
      authoredSlug: "daemon",
      cwd: "/workspace",
    },
    prompt: "reply",
    agent: { provider: "codex", mode: "full-access" },
    allowOutputs: [
      {
        type: "slack.reply",
        ...(maxReplies === null ? {} : { max: maxReplies }),
        ...(requiredOutputTypes.includes("slack.reply") ? { required: true } : {}),
        ...(argsLimit === undefined ? {} : { args_limit: argsLimit }),
        ...(replyContract === undefined
          ? {}
          : {
              contract: {
                required: replyContract.require,
                stateEnum: replyContract.stateEnum,
              },
            }),
      },
      ...requiredOutputTypes
        .filter((type) => type !== "slack.reply")
        .map((type) => ({ type, max: 1, required: true as const })),
    ],
    ...(deniedTools === undefined ? {} : { deniedTools: [...deniedTools] }),
    autoArchive,
    background: false,
    triggerContext: { provider: "slack" },
    outputContext: slackOutputContext,
    ...(outputSchema === undefined ? {} : { outputSchema }),
    configurationRevisionId: randomUUID(),
    hubConfig: {},
  };
}

function mcpRequest(method: string, params?: unknown, id = 1): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    id,
    method,
    ...(params === undefined ? {} : { params }),
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function waitFor(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error("condition not met");
}
