// A stdio MCP server the source-built daemon starts during a Hub preflight.
// Tools come from PASEO_E2E_MCP_TOOLS so one fixture covers the happy path and
// the "required tool is missing" path.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const names = (process.env["PASEO_E2E_MCP_TOOLS"] ?? "alpha")
  .split(",")
  .map((name) => name.trim())
  .filter((name) => name.length > 0);

const server = new Server(
  { name: "hub-e2e-mcp", version: "1.0.0" },
  { capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, () => ({
  tools: names.map((name) => ({
    name,
    description: name,
    inputSchema: { type: "object", properties: {} },
  })),
}));

await server.connect(new StdioServerTransport());
