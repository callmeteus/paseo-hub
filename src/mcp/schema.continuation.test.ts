import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { mcpServersForContinuation, type CompiledMcpServers } from "./schema.js";

const tools: CompiledMcpServers = {
  tools: {
    command: "node",
    args: ["server.js"],
    elicitation: { approvers: ["U1"], timeoutSeconds: 900 },
  },
  plain: { url: "https://tools.example/mcp" },
};

describe("mcpServersForContinuation", () => {
  it("drops the confirmation policy and leaves the tools the agent runs", () => {
    const continued = mcpServersForContinuation(tools);
    assert.deepEqual(continued["tools"], { command: "node", args: ["server.js"] });
    assert.deepEqual(continued["plain"], tools["plain"]);
    assert.equal("elicitation" in (continued["tools"] ?? {}), false);
  });

  it("keeps a server that has no confirmation policy unchanged", () => {
    const servers: CompiledMcpServers = { plain: { url: "https://tools.example/mcp" } };
    assert.deepEqual(mcpServersForContinuation(servers), servers);
  });
});
