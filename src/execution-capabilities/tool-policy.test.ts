import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { OutputExecutorRegistry, replyOutputTool } from "./outputs.js";
import { executionToolPolicy } from "./tool-policy.js";

describe("execution tool policy", () => {
  it("omits configured tool names from the granted set", () => {
    const capabilities = new OutputExecutorRegistry();
    capabilities.register({
      type: "discord.reply",
      tool: replyOutputTool,
      available: (context) =>
        typeof context === "object" && context !== null && Reflect.get(context, "reply") === true,
      execute: async () => undefined,
    });

    const policy = executionToolPolicy({
      allowOutputs: [{ type: "discord.reply", max: 1 }],
      outputContext: { reply: true },
      capabilities,
      deniedTools: ["reply"],
    });

    assert.equal(
      policy.preapproved.some((grant) => grant.tool === "reply"),
      false,
    );
  });

  it("preapproves finish plus exactly the materialized execution capabilities", () => {
    const capabilities = new OutputExecutorRegistry();
    capabilities.register({
      type: "discord.reply",
      tool: replyOutputTool,
      available: (context) =>
        typeof context === "object" && context !== null && Reflect.get(context, "reply") === true,
      execute: async () => undefined,
    });
    capabilities.register({
      type: "future.publish",
      tool: {
        name: "publish",
        description: "Publishes the materialized output.",
        inputSchema: { type: "object" },
      },
      execute: async () => undefined,
    });

    const materialized = executionToolPolicy({
      allowOutputs: [
        { type: "discord.reply", max: 1 },
        { type: "future.publish", max: 1 },
      ],
      outputContext: { reply: true },
      capabilities,
    });
    const unavailable = executionToolPolicy({
      allowOutputs: [{ type: "discord.reply", max: 1 }],
      outputContext: { reply: false },
      capabilities,
    });

    assert.deepEqual(materialized, {
      preapproved: [
        { kind: "mcp", server: "hub", tool: "finish_execution" },
        { kind: "mcp", server: "hub", tool: "clear_hard_deadline" },
        { kind: "mcp", server: "hub", tool: "memory_save" },
        { kind: "mcp", server: "hub", tool: "memory_search" },
        { kind: "mcp", server: "hub", tool: "feedback_search" },
        { kind: "mcp", server: "hub", tool: "reply" },
        { kind: "mcp", server: "hub", tool: "publish" },
      ],
    });
    assert.deepEqual(unavailable, {
      preapproved: [
        { kind: "mcp", server: "hub", tool: "finish_execution" },
        { kind: "mcp", server: "hub", tool: "clear_hard_deadline" },
        { kind: "mcp", server: "hub", tool: "memory_save" },
        { kind: "mcp", server: "hub", tool: "memory_search" },
        { kind: "mcp", server: "hub", tool: "feedback_search" },
      ],
    });
    assert.deepEqual(
      executionToolPolicy({
        allowOutputs: [],
        outputContext: {},
        loadInstructions: true,
        capabilities,
      }),
      {
        preapproved: [
          { kind: "mcp", server: "hub", tool: "finish_execution" },
          { kind: "mcp", server: "hub", tool: "clear_hard_deadline" },
          { kind: "mcp", server: "hub", tool: "memory_save" },
          { kind: "mcp", server: "hub", tool: "memory_search" },
          { kind: "mcp", server: "hub", tool: "feedback_search" },
          { kind: "mcp", server: "hub", tool: "load_instruction" },
        ],
      },
    );
  });

  it("preapproves declared server tools and still honors denied names", () => {
    const policy = executionToolPolicy({
      allowOutputs: [],
      outputContext: {},
      capabilities: new OutputExecutorRegistry(),
      deniedTools: ["beta"],
      externalTools: [
        { server: "tools", tool: "alpha" },
        { server: "tools", tool: "beta" },
        { server: "hub", tool: "smuggled" },
      ],
    });
    assert.equal(
      policy.preapproved.some((grant) => grant.server === "tools" && grant.tool === "alpha"),
      true,
    );
    assert.equal(
      policy.preapproved.some((grant) => grant.tool === "beta" || grant.tool === "smuggled"),
      false,
    );
  });
});
