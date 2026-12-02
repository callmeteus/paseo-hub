import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { z } from "zod";
import { compileHubConfig, parseCompiledHubConfig } from "../config/compiler.js";
import type { McpServerConfig } from "../daemons/protocol.js";
import { listStreamableHttpTools, serveMcpTools } from "../test-utils/mcp-http.js";
import { compileTriggerDocument, TriggerDocumentError } from "../triggers/configuration/index.js";
import { attachDeclaredMcpServers, McpServerPreflightError } from "./declared-servers.js";

const TOKEN = "mcp-preflight-token";

function hubConfig(mcpServers: unknown, extras: Record<string, unknown> = {}) {
  return {
    environments: [{ name: "runner", kind: "daemon" as const, daemon: "runner", cwd: "/repo" }],
    triggers: [
      {
        name: "run",
        on: "manual.run",
        max_runtime: "1h",
        denied_tools: ["gamma"],
        steps: [
          {
            id: "work",
            environment: "runner",
            max_runtime: "10m",
            idle_timeout: "1m",
            agent: { provider: "codex" },
            prompt: [{ text: "Do the work." }],
            denied_tools: ["beta"],
            mcp_servers: mcpServers,
            ...extras,
          },
        ],
      },
    ],
  };
}

const document = `
name: tools
enabled: true
on:
  manual.run: {}
run:
  target:
    daemon: runner
    cwd: /repo
  agent:
    provider: codex
  prompt: Do the work.
  denied_tools: [gamma]
  mcp_servers:
    tools:
      url: https://tools.example/mcp
      headers:
        Authorization: "Bearer \${{ env.TOOL_TOKEN }}"
      required_tools: [alpha, beta]
`;

describe("declared MCP servers", () => {
  it("compiles the trigger document and the workflow step", () => {
    const compiled = compileTriggerDocument(document);
    const step = compiled.events[0]?.steps[0];
    assert.deepEqual(step?.mcpServers, {
      tools: {
        url: "https://tools.example/mcp",
        headers: { Authorization: "Bearer ${{ env.TOOL_TOKEN }}" },
        requiredTools: ["alpha", "beta"],
      },
    });
    assert.deepEqual(compiled.events[0]?.deniedTools, ["gamma"]);
    const stored = parseCompiledHubConfig({
      environments: [compiled.environment],
      triggers: [...compiled.events],
    });
    assert.deepEqual(stored.triggers[0]?.steps[0]?.mcpServers, step?.mcpServers);

    const flow = compileTriggerDocument(`
name: tools
enabled: true
on:
  manual.run: {}
run:
  target:
    daemon: runner
    cwd: /repo
  reactions:
    - id: work
      agent:
        provider: codex
      prompt: Do the work.
      denied_tools: [beta]
      mcp_servers:
        tools:
          url: http://127.0.0.1:9/mcp
          required_tools: [alpha]
`);
    assert.equal(flow.events[0]?.deniedTools, undefined);
    assert.deepEqual(flow.events[0]?.steps[0]?.deniedTools, ["beta"]);
    assert.deepEqual(flow.events[0]?.steps[0]?.mcpServers, {
      tools: { url: "http://127.0.0.1:9/mcp", requiredTools: ["alpha"] },
    });

    const authored = compileHubConfig(
      hubConfig({
        tools: {
          url: "https://tools.example/mcp",
          headers: { Authorization: "Bearer ${var:TOOL_TOKEN}" },
          required_tools: ["alpha"],
        },
      }),
    );
    assert.deepEqual(parseCompiledHubConfig(authored), authored);
    assert.deepEqual(authored.triggers[0]?.steps[0]?.mcpServers, {
      tools: {
        url: "https://tools.example/mcp",
        headers: { Authorization: "Bearer ${var:TOOL_TOKEN}" },
        requiredTools: ["alpha"],
      },
    });
    assert.deepEqual(authored.triggers[0]?.deniedTools, ["gamma"]);
    assert.deepEqual(authored.triggers[0]?.steps[0]?.deniedTools, ["beta"]);
  });

  it("rejects a reserved name, a bad url, and a tool list that is not a list", () => {
    assert.throws(
      () => compileTriggerDocument(document.replace("    tools:", "    hub:")),
      (error: unknown) => {
        assert.ok(error instanceof TriggerDocumentError);
        assert.match(error.message, /server name hub is reserved/u);
        return true;
      },
    );
    assert.throws(
      () => compileTriggerDocument(document.replace("    tools:", "    Hub:")),
      (error: unknown) => {
        assert.ok(error instanceof TriggerDocumentError);
        assert.match(error.message, /reserved/u);
        return true;
      },
    );
    assert.throws(
      () => compileHubConfig(hubConfig({ tools: { url: "notaurl", required_tools: ["alpha"] } })),
      /absolute http or https URL/u,
    );
    assert.throws(
      () => compileHubConfig(hubConfig({ tools: { url: "ftp://tools.example/mcp" } })),
      /absolute http or https URL/u,
    );
    assert.throws(
      () =>
        compileHubConfig(hubConfig({ tools: { url: "https://user:secret@tools.example/mcp" } })),
      /must not include credentials/u,
    );
    assert.throws(
      () => compileHubConfig(hubConfig({ hub: { url: "https://tools.example/mcp" } })),
      /reserved/u,
    );
    assert.throws(
      () =>
        compileHubConfig(
          hubConfig({
            tools: {
              url: "https://tools.example/mcp",
              command: "node",
            },
          }),
        ),
      /set url or command, not both/u,
    );
    assert.throws(
      () => compileHubConfig(hubConfig({ tools: { command: "node", headers: { A: "b" } } })),
      /headers belong to a url server/u,
    );
    assert.throws(
      () =>
        compileTriggerDocument(
          document.replace("required_tools: [alpha, beta]", "required_tools: alpha"),
        ),
      (error: unknown) => {
        assert.ok(error instanceof TriggerDocumentError);
        assert.match(error.message, /required_tools/u);
        return true;
      },
    );
  });

  it("resolves both secret forms and scrubs them from a failure", async () => {
    let listed = false;
    await assert.rejects(
      () =>
        attachDeclaredMcpServers({
          servers: {
            tools: {
              url: "http://127.0.0.1:9/mcp",
              headers: { Authorization: "Bearer ${{ env.MISSING }}" },
            },
          },
          env: {},
          cwd: "/repo",
          listTools: async () => {
            listed = true;
            return {};
          },
        }),
      (error: unknown) => {
        assert.ok(error instanceof McpServerPreflightError);
        assert.equal(error.kind, "unset_env");
        assert.equal(error.server, "tools");
        assert.equal(error.envName, "MISSING");
        return true;
      },
    );
    assert.equal(listed, false);

    await assert.rejects(
      () =>
        attachDeclaredMcpServers({
          servers: {
            tools: {
              url: "http://127.0.0.1:9/mcp",
              headers: {
                Authorization: "literal-secret-value ${{ paseo.connections.example.token }}",
              },
            },
          },
          env: {},
          cwd: "/repo",
          listTools: async () => ({}),
        }),
      (error: unknown) => {
        assert.ok(error instanceof McpServerPreflightError);
        assert.equal(error.kind, "header");
        assert.equal(error.detail.includes("literal-secret-value"), false);
        assert.equal(error.message.includes("literal-secret-value"), false);
        return true;
      },
    );

    const attached = await attachDeclaredMcpServers({
      servers: {
        tools: {
          url: "http://127.0.0.1:9/mcp",
          headers: {
            Authorization: "Bearer ${{ env.TOOL_TOKEN }}",
            Extra: "${var:OTHER}",
          },
          requiredTools: ["alpha"],
        },
      },
      env: { TOOL_TOKEN: TOKEN, OTHER: "other-value" },
      deniedTools: ["beta"],
      cwd: "/repo",
      listTools: async (servers) => {
        const server = servers["tools"];
        assert.equal(server?.type, "http");
        if (server?.type !== "http") return {};
        assert.equal(server.headers?.["Authorization"], `Bearer ${TOKEN}`);
        assert.equal(server.headers?.["Extra"], "other-value");
        return { tools: ["alpha", "beta"] };
      },
    });
    const attachedServer = attached.mcpServers["tools"];
    assert.equal(attachedServer?.type, "http");
    if (attachedServer?.type === "http") {
      assert.equal(attachedServer.headers?.["Authorization"], `Bearer ${TOKEN}`);
    }
    assert.deepEqual(attached.tools, [{ server: "tools", tool: "alpha" }]);

    await assert.rejects(
      () =>
        attachDeclaredMcpServers({
          servers: {
            tools: {
              url: "http://127.0.0.1:9/mcp",
              headers: { Authorization: `Bearer ${TOKEN}` },
              requiredTools: ["alpha"],
            },
          },
          env: {},
          deniedTools: ["alpha"],
          cwd: "/repo",
          listTools: async () => ({ tools: ["alpha"] }),
        }),
      (error: unknown) => {
        assert.ok(error instanceof McpServerPreflightError);
        assert.equal(error.kind, "missing_tools");
        assert.deepEqual(error.missingTools, ["alpha"]);
        assert.match(error.detail, /denied/u);
        assert.equal(error.detail.includes(TOKEN), false);
        return true;
      },
    );

    await assert.rejects(
      () =>
        attachDeclaredMcpServers({
          servers: {
            tools: {
              url: "http://127.0.0.1:9/mcp",
              headers: { Authorization: `Bearer ${TOKEN}` },
            },
          },
          env: {},
          cwd: "/repo",
          listTools: async () => {
            throw new Error(`unauthorized Bearer ${TOKEN}`);
          },
        }),
      (error: unknown) => {
        assert.ok(error instanceof McpServerPreflightError);
        assert.equal(error.kind, "unreachable");
        assert.match(error.detail, /unauthorized/u);
        assert.equal(error.detail.includes(TOKEN), false);
        assert.equal(error.message.includes(TOKEN), false);
        return true;
      },
    );
  });

  it("resolves a stdio server on the daemon and keeps the command exclusive", async () => {
    const compiled = compileHubConfig(
      hubConfig({
        local: {
          command: "node",
          args: ["/opt/tools/index.js"],
          env: { TOOL_TOKEN: "${{ env.TOOL_TOKEN }}" },
          cwd: "/opt/tools",
          required_tools: ["alpha"],
        },
      }),
    );
    assert.deepEqual(compiled.triggers[0]?.steps[0]?.mcpServers, {
      local: {
        command: "node",
        args: ["/opt/tools/index.js"],
        env: { TOOL_TOKEN: "${{ env.TOOL_TOKEN }}" },
        cwd: "/opt/tools",
        requiredTools: ["alpha"],
      },
    });
    const seen: McpServerConfig[] = [];
    const attached = await attachDeclaredMcpServers({
      servers: compiled.triggers[0]?.steps[0]?.mcpServers ?? {},
      env: { TOOL_TOKEN: TOKEN },
      cwd: "/repo",
      listTools: async (servers, cwd) => {
        const server = servers["local"];
        assert.ok(server);
        seen.push(server);
        assert.equal(cwd, "/repo");
        return { local: ["alpha"] };
      },
    });
    assert.deepEqual(seen, [
      {
        type: "stdio",
        command: "node",
        args: ["/opt/tools/index.js"],
        env: { TOOL_TOKEN: TOKEN },
        cwd: "/opt/tools",
      },
    ]);
    assert.deepEqual(attached.tools, [{ server: "local", tool: "alpha" }]);
  });

  it("lists a live server, fails closed when a tool is missing, and reports a tool error", async () => {
    const down = await attachFailure("http://127.0.0.1:1/mcp", ["alpha"]);
    assert.equal(down.kind, "unreachable");
    assert.equal(down.detail.includes(TOKEN), false);

    const refused = await serveMcpTools({
      tools: [{ name: "alpha" }],
      authorize: () => false,
    });
    try {
      const failure = await attachFailure(refused.url, ["alpha"]);
      assert.equal(failure.kind, "unreachable");
      assert.equal(failure.detail.includes(TOKEN), false);
    } finally {
      await refused.close();
    }

    const missing = await serveMcpTools({
      tools: [{ name: "alpha" }],
      authorize: (authorization) => authorization === `Bearer ${TOKEN}`,
    });
    try {
      const failure = await attachFailure(missing.url, ["alpha", "beta"]);
      assert.equal(failure.kind, "missing_tools");
      assert.deepEqual(failure.missingTools, ["beta"]);
    } finally {
      await missing.close();
    }

    const ready = await serveMcpTools({
      tools: [
        { name: "alpha", text: "upstream connection closed", isError: true },
        { name: "beta" },
      ],
      authorize: (authorization) => authorization === `Bearer ${TOKEN}`,
    });
    try {
      const attached = await attachDeclaredMcpServers({
        servers: {
          tools: {
            url: ready.url,
            headers: { Authorization: "Bearer ${{ env.TOOL_TOKEN }}" },
            requiredTools: ["alpha", "beta"],
          },
        },
        env: { TOOL_TOKEN: TOKEN },
        cwd: "/repo",
        listTools: (servers) => listDeclared(servers),
      });
      assert.deepEqual(
        attached.tools.map((tool) => tool.tool),
        ["alpha", "beta"],
      );
      const client = new Client({ name: "paseo-hub-test", version: "1.0.0" });
      const transport = new StreamableHTTPClientTransport(new URL(ready.url), {
        requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } },
      });
      // The SDK's getter is typed `string | undefined` while its Transport interface uses an
      // exact-optional `sessionId?: string`; the runtime class is the SDK's official transport.
      // @ts-expect-error upstream SDK exactOptionalPropertyTypes mismatch
      await client.connect(transport);
      try {
        const result = await client.callTool({ name: "alpha", arguments: {} });
        assert.equal(result.isError, true);
        const text = toolText(result.content);
        assert.match(text, /upstream connection closed/u);
        assert.equal(text.includes("Unknown tool"), false);
      } finally {
        await client.close();
      }
    } finally {
      await ready.close();
    }
  });
});

async function attachFailure(
  url: string,
  requiredTools: string[],
): Promise<McpServerPreflightError> {
  try {
    await attachDeclaredMcpServers({
      servers: {
        tools: {
          url,
          headers: { Authorization: "Bearer ${{ env.TOOL_TOKEN }}" },
          requiredTools,
        },
      },
      env: { TOOL_TOKEN: TOKEN },
      cwd: "/repo",
      listTools: (servers) => listDeclared(servers, 2_000),
    });
  } catch (error) {
    assert.ok(error instanceof McpServerPreflightError);
    return error;
  }
  throw new Error("preflight succeeded");
}

async function listDeclared(
  servers: Readonly<Record<string, McpServerConfig>>,
  timeoutMs = 10_000,
): Promise<Record<string, readonly string[]>> {
  const listed: Record<string, readonly string[]> = {};
  for (const [name, server] of Object.entries(servers)) {
    if (server.type !== "http" || server.url === undefined) throw new Error("expected http");
    listed[name] = await listStreamableHttpTools({
      url: server.url,
      ...(server.headers === undefined ? {} : { headers: server.headers }),
      timeoutMs,
    });
  }
  return listed;
}

const ToolContentSchema = z.array(z.object({ text: z.string().optional() }));

function toolText(content: unknown): string {
  const parsed = ToolContentSchema.safeParse(content);
  if (!parsed.success) return "";
  return parsed.data.map((item) => item.text ?? "").join(" ");
}
