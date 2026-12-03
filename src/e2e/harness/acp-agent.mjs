#!/usr/bin/env node
import { access, appendFile, mkdir, rename, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";

import { Readable, Writable } from "node:stream";
import { pathToFileURL } from "node:url";

const sdk = await import(pathToFileURL(requiredEnvironment("HUB_E2E_ACP_SDK")).href);

class PhaseFiveAgent {
  constructor(connection) {
    this.connection = connection;
  }

  async initialize() {
    return { protocolVersion: sdk.PROTOCOL_VERSION, agentCapabilities: { loadSession: true } };
  }

  async newSession(params) {
    this.cwd = params.cwd;
    // The daemon offers MCP servers when the session opens. A later prompt
    // does not repeat them, so the confirmation call has to use this list.
    this.sessionMcpServers = params.mcpServers ?? [];
    this.hubMcp = withTransportConfig(
      this.sessionMcpServers.find((server) => server.name === "hub"),
    );
    return {
      sessionId: crypto.randomUUID(),
      modes: {
        currentModeId: "default",
        availableModes: [{ id: "default", name: "Default" }],
      },
    };
  }

  async loadSession(params) {
    const session = await this.newSession(params);
    return { modes: session.modes };
  }

  async authenticate() {
    return {};
  }

  async setSessionMode() {
    return {};
  }

  async cancel() {}

  async prompt(params) {
    const prompt = params.prompt
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("\n");
    const service = /Deploy ([^ ]+) for/u.exec(prompt)?.[1] ?? "unknown";
    const output = `phase-five:${service}`;
    const sessionExecutionId = /Hub execution: ([a-f0-9-]+)/u.exec(prompt)?.[1];
    const executionId =
      sessionExecutionId ?? (this.hubMcp ? executionIdFromMcp(this.hubMcp) : null);
    const executionArgs = sessionExecutionId ? { executionId: sessionExecutionId } : {};
    let replySucceeded = null;
    let duplicateRejected = null;
    let elicitation = null;
    if (service === "mcp-elicitation") {
      // A real agent records the tool call before the server asks for
      // confirmation. The Hub card uses that name.
      await this.connection.sessionUpdate({
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "confirm-1",
          title: "confirm",
          status: "pending",
        },
      });
      // The daemon hands ACP a shim per MCP server. Start it like a real agent
      // would and call the tool that asks the person for confirmation.
      elicitation = await callElicitingTool(this.sessionMcpServers, "confirm");
    }
    if (service === "mcp-capability" && this.hubMcp) {
      await initializeMcp(this.hubMcp);
      const reply = await callMcp(this.hubMcp, 2, "tools/call", {
        name: "reply",
        arguments: { ...executionArgs, content: output },
      });
      const duplicate = await callMcp(this.hubMcp, 3, "tools/call", {
        name: "reply",
        arguments: { ...executionArgs, content: `${output}:duplicate` },
      });
      replySucceeded = reply.result?.isError !== true;
      duplicateRejected = duplicate.result?.isError === true;
    }
    await appendFile(
      requiredEnvironment("HUB_E2E_ACP_RECORD_FILE"),
      `${JSON.stringify({
        prompt,
        cwd: this.cwd,
        output,
        executionId,
        completionUrl: this.hubMcp?.url ?? null,
        replySucceeded,
        duplicateRejected,
        elicitation,
        secretCompletionEnvPresent: [
          "PASEO_HUB_EXECUTION_ID",
          "PASEO_HUB_EXECUTION_DONE_URL",
          "PASEO_HUB_EXECUTION_DONE_TOKEN",
          "PASEO_HUB_EXECUTION_ID",
        ].some((name) => process.env[name] !== undefined),
      })}\n`,
    );
    await this.connection.sessionUpdate({
      sessionId: params.sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: output,
        },
      },
    });
    if (service === "credential-restart") {
      const gate = requiredEnvironment("HUB_E2E_COMPLETE_GATE");
      while (
        !(await access(gate).then(
          () => true,
          () => false,
        ))
      ) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
    if (service === "daemon-restart" || prompt.includes("daemon-restart"))
      await runUntilInterrupted();
    if (this.hubMcp && sessionExecutionId) {
      const finish = await callMcp(this.hubMcp, 4, "tools/call", {
        name: "finish_execution",
        arguments: executionArgs,
      });
      if (finish.result?.isError) throw new Error(JSON.stringify(finish));
    } else if (this.hubMcp) await scheduleHubCompletion(this.hubMcp);
    return { stopReason: "end_turn" };
  }
}

// Starts the ACP-provided stdio shim and calls one tool on it. The shim is what
// advertises elicitation, so the confirmation request reaches Paseo.
async function callElicitingTool(servers, toolName) {
  const entry = servers?.find((server) => server.name === "local");
  if (!entry) return { error: "no local MCP server was offered" };
  // The installed tree owns the MCP SDK; resolve it from there, the way the
  // daemon itself would.
  const root = requiredDirectoryEnvironment("HUB_E2E_MCP_SDK");
  const requireFromRoot = createRequire(join(root, "package.json"));
  const { Client } = requireFromRoot("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = requireFromRoot("@modelcontextprotocol/sdk/client/stdio.js");
  const env = Object.fromEntries((entry.env ?? []).map((item) => [item.name, item.value]));
  const client = new Client({ name: "hub-e2e-agent", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: entry.command,
    args: entry.args ?? [],
    env,
    stderr: "pipe",
  });
  try {
    await client.connect(transport);
    const result = await client.callTool({ name: toolName, arguments: {} });
    return {
      isError: result.isError === true,
      text: result.content?.find((item) => item.type === "text")?.text ?? null,
    };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  } finally {
    await client.close().catch(() => undefined);
  }
}

async function scheduleHubCompletion(server) {
  const executionId = executionIdFromMcp(server);
  const jobs = requiredEnvironment("HUB_E2E_COMPLETION_JOBS");
  await mkdir(jobs, { recursive: true });
  const jobPath = join(jobs, `${executionId}.json`);
  const temporaryPath = `${jobPath}.${process.pid}.tmp`;
  await writeFile(temporaryPath, JSON.stringify(server), { mode: 0o600 });
  await rename(temporaryPath, jobPath);
}

// The daemon hands ACP one stdio shim per MCP server. The original HTTP
// transport lives in PASEO_MCP_PROXY_CONFIG, so read it back for the Hub server.
function withTransportConfig(entry) {
  if (!entry || entry.url) return entry;
  const encoded = entry.env?.find((item) => item.name === "PASEO_MCP_PROXY_CONFIG")?.value;
  if (typeof encoded !== "string") return entry;
  try {
    const config = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
    return {
      ...entry,
      type: config.type ?? "http",
      url: config.url,
      headers:
        config.headers === undefined
          ? undefined
          : Object.entries(config.headers).map(([name, value]) => ({ name, value })),
    };
  } catch {
    return entry;
  }
}

async function initializeMcp(server) {
  await callMcp(server, 1, "initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "hub-e2e", version: "1" },
  });
}

async function callMcp(server, id, method, params) {
  if (!server || server.type !== "http") throw new Error("Hub MCP server was not materialized");
  const response = await fetch(server.url, {
    method: "POST",
    headers: mcpHeaders(server),
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  if (!response.ok) throw new Error(`MCP ${method} failed: ${response.status}`);
  const body = await response.json();
  if (body.error) throw new Error(`MCP ${method} protocol error: ${JSON.stringify(body.error)}`);
  return body;
}

function mcpHeaders(server) {
  return {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    ...Object.fromEntries((server?.headers ?? []).map((header) => [header.name, header.value])),
  };
}

function executionIdFromMcp(server) {
  if (!server) throw new Error("Hub MCP server was not materialized");
  const match = /\/agent-executions\/([^/]+)\/mcp$/u.exec(new URL(server.url).pathname);
  if (!match?.[1]) throw new Error("Hub MCP URL has no execution ID");
  return decodeURIComponent(match[1]);
}

async function runUntilInterrupted() {
  await new Promise(() => undefined);
}

function requiredEnvironment(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function requiredDirectoryEnvironment(name) {
  return requiredEnvironment(name);
}

const output = Writable.toWeb(process.stdout);
const input = Readable.toWeb(process.stdin);
new sdk.AgentSideConnection(
  (connection) => new PhaseFiveAgent(connection),
  sdk.ndJsonStream(output, input),
);
