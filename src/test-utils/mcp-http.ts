import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { Server as McpServer } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { Server } from "node:http";
import { createFetchServer } from "../http/node-server.js";
import { registerResponseLifecycle } from "../http/response-lifecycle.js";

export interface FixtureTool {
  name: string;
  /** Text returned by tools/call. */
  text?: string;
  /** When true, tools/call returns an MCP tool error instead of a normal result. */
  isError?: boolean;
}

/**
 * Serves a stateless streamable HTTP MCP endpoint on 127.0.0.1.
 *
 * Each request gets its own MCP server. An optional authorize callback runs
 * before MCP and can answer 401 without echoing the header.
 *
 * @param options - Tools to list and an optional header check
 * @returns The base URL ending in `/mcp`, and a close function
 */
export async function serveMcpTools(options: {
  tools: readonly FixtureTool[];
  authorize?: (authorization: string | null) => boolean;
}): Promise<{ url: string; close: () => Promise<void> }> {
  const httpServer = createFetchServer((request) => handle(request, options));
  await listen(httpServer);
  const address = httpServer.address();
  if (address === null || typeof address === "string") {
    await close(httpServer);
    throw new Error("MCP fixture did not bind a TCP port");
  }
  return {
    url: `http://127.0.0.1:${String(address.port)}/mcp`,
    close: () => close(httpServer),
  };
}

async function handle(
  request: Request,
  options: {
    tools: readonly FixtureTool[];
    authorize?: (authorization: string | null) => boolean;
  },
): Promise<Response> {
  if (options.authorize !== undefined && !options.authorize(request.headers.get("authorization"))) {
    return new Response("unauthorized", { status: 401 });
  }
  const mcp = new McpServer(
    { name: "fixture-tools", version: "1.0.0" },
    { capabilities: { tools: {} } },
  );
  mcp.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: options.tools.map((tool) => ({
      name: tool.name,
      description: tool.name,
      inputSchema: { type: "object" as const, properties: {} },
    })),
  }));
  mcp.setRequestHandler(CallToolRequestSchema, (call) => {
    const tool = options.tools.find((item) => item.name === call.params.name);
    const text = tool?.text ?? "ok";
    if (tool?.isError === true) {
      return { content: [{ type: "text" as const, text }], isError: true as const };
    }
    return { content: [{ type: "text" as const, text }] };
  });
  const transport = new WebStandardStreamableHTTPServerTransport({
    enableJsonResponse: true,
    enableDnsRebindingProtection: false,
  });
  const closeMcp = async (): Promise<void> => {
    await mcp.close().catch(() => undefined);
    await transport.close().catch(() => undefined);
  };
  try {
    await mcp.connect(transport);
    const response = await transport.handleRequest(request);
    return registerResponseLifecycle(response, { onFinish: closeMcp, onAbort: closeMcp });
  } catch (error) {
    await closeMcp();
    throw error;
  }
}

/**
 * Lists tools on a streamable HTTP MCP server. Test doubles use this to stand
 * in for the daemon's preflight. Production preflight runs on the daemon.
 */
export async function listStreamableHttpTools(input: {
  url: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
}): Promise<string[]> {
  const timeoutMs = input.timeoutMs ?? 10_000;
  const client = new Client({ name: "paseo-hub-test", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(input.url), {
    requestInit: {
      ...(input.headers === undefined ? {} : { headers: input.headers }),
      signal: AbortSignal.timeout(timeoutMs),
    },
  });
  const listed = withTimeout(
    (async () => {
      // The SDK's getter is typed `string | undefined` while its Transport interface uses an
      // exact-optional `sessionId?: string`; the runtime class is the SDK's official transport.
      // @ts-expect-error upstream SDK exactOptionalPropertyTypes mismatch
      await client.connect(transport);
      const result = await client.listTools();
      return result.tools.map((tool) => tool.name);
    })(),
    timeoutMs,
  );
  try {
    return await listed;
  } finally {
    await client.close().catch(() => undefined);
  }
}

function withTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const guarded = work.catch((error: unknown) => Promise.reject(error));
  void guarded.catch(() => undefined);
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("timed out")), timeoutMs);
  });
  return Promise.race([guarded, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

function listen(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
}

function close(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (error === undefined) {
        resolve();
        return;
      }
      reject(error);
    });
  });
}
