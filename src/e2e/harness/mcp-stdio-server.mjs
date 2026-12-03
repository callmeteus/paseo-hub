// A stdio MCP server the source-built daemon starts during a Hub preflight.
// Tools come from PASEO_E2E_MCP_TOOLS so one fixture covers the happy path and
// the "required tool is missing" path.
//
// With PASEO_E2E_MCP_ELICIT=1 it also advertises `confirm`, which asks the
// client for operator input before answering. A Hub execution must show that
// request as buttons in the conversation, not as a card on the daemon.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const names = (process.env["PASEO_E2E_MCP_TOOLS"] ?? "alpha")
  .split(",")
  .map((name) => name.trim())
  .filter((name) => name.length > 0);
const elicits = process.env["PASEO_E2E_MCP_ELICIT"] === "1";
const tools = elicits ? [...new Set([...names, "confirm"])] : names;

const server = new Server(
  { name: "hub-e2e-mcp", version: "1.0.0" },
  { capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, () => ({
  tools: tools.map((name) => ({
    name,
    description: name,
    inputSchema: { type: "object", properties: {} },
  })),
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  if (request.params.name !== "confirm") {
    return { content: [{ type: "text", text: request.params.name }] };
  }
  const answer = await server.elicitInput({
    message: process.env["PASEO_E2E_MCP_ELICIT_MESSAGE"] ?? "Run `hostname` on prod-1?",
    requestedSchema: { type: "object", properties: {} },
  });
  return {
    content: [{ type: "text", text: JSON.stringify(answer) }],
  };
});

await server.connect(new StdioServerTransport());
