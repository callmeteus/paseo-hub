import type { JsonValue } from "../config/compiler.js";
import type { ToolPolicy } from "../daemons/protocol.js";
import {
  executionToolDefinitions,
  type AllowedOutput,
  type OutputExecutorRegistry,
} from "./outputs.js";
import { HUB_MCP_SERVER } from "./hub-server.js";

export function executionToolPolicy(input: {
  allowOutputs: readonly AllowedOutput[];
  outputContext: unknown;
  outputSchema?: JsonValue;
  loadInstructions?: boolean;
  capabilities: OutputExecutorRegistry;
  deniedTools?: readonly string[];
  /** Tools listed by declared MCP servers. Names in `deniedTools` are left out. */
  externalTools?: readonly { server: string; tool: string }[];
}): ToolPolicy {
  const materializedOutputs = input.capabilities.materialize(
    input.allowOutputs,
    input.outputContext,
  );
  const hubTools = executionToolDefinitions(
    input.outputSchema,
    materializedOutputs,
    input.loadInstructions === true,
  )
    .filter((tool) => !input.deniedTools?.includes(tool.name))
    .map((tool) => ({
      kind: "mcp" as const,
      server: HUB_MCP_SERVER,
      tool: tool.name,
    }));
  const externalTools = (input.externalTools ?? [])
    .filter((tool) => tool.server !== HUB_MCP_SERVER && !input.deniedTools?.includes(tool.tool))
    .map((tool) => ({
      kind: "mcp" as const,
      server: tool.server,
      tool: tool.tool,
    }));
  return { preapproved: [...hubTools, ...externalTools] };
}
