import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { createMemoryDatabase } from "../db/memory.js";
import type { LaunchMachineIntent } from "../dispatcher/launch-machine-intent.js";
import { createLogger } from "../logger.js";
import { readMcpPreflightReason } from "../mcp/schema.js";
import { listStreamableHttpTools, serveMcpTools } from "../test-utils/mcp-http.js";
import { FailureLogStream } from "../test-utils/failure-logs.js";
import { agentFailureNotice } from "../triggers/failure-notice.js";
import type { TriggerProvider } from "../triggers/index.js";
import type { AgentConnection } from "./agents/index.js";
import { createDaemonDispatchLifecycle, DaemonDispatchFailure } from "./lifecycle.js";
import type { DaemonConnection, DaemonCreateAgentOptions, McpServerConfig } from "./protocol.js";

const TOKEN = "mcp-preflight-token";
const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

describe("MCP preflight before the agent starts", () => {
  it("does not start when the server is down, and posts the cause", async () => {
    const fixture = await dispatchFixture();
    const reasons: string[] = [];
    const agents = recordingAgents();
    const lifecycle = lifecycleFor(fixture, agents.agents, reasons);
    try {
      await assert.rejects(
        () => lifecycle.dispatchLaunchMachineIntent(intent(fixture, "http://127.0.0.1:1/mcp")),
        (error: unknown) => {
          assert.ok(error instanceof DaemonDispatchFailure);
          assert.equal(readMcpPreflightReason(error.reason)?.kind, "unreachable");
          assert.equal(readMcpPreflightReason(error.reason)?.server, "tools");
          return true;
        },
      );
      assert.equal(agents.created.length, 0);
      assert.equal(agents.sends, 0);
      await expectNotice(reasons, /não respondeu/u);
      const diagnostic = preflightDiagnostic(fixture.stream);
      assert.equal(Reflect.get(diagnostic, "server"), "tools");
      assert.equal(typeof Reflect.get(diagnostic, "detail"), "string");
      assert.equal(fixture.stream.text().includes(TOKEN), false);
    } finally {
      await lifecycle.stop();
    }
  });

  it("does not start when a required tool is missing", async () => {
    const server = await serveMcpTools({
      tools: [{ name: "alpha" }],
      authorize: (authorization) => authorization === `Bearer ${TOKEN}`,
    });
    const fixture = await dispatchFixture();
    const reasons: string[] = [];
    const agents = recordingAgents();
    const lifecycle = lifecycleFor(fixture, agents.agents, reasons);
    try {
      await assert.rejects(
        () => lifecycle.dispatchLaunchMachineIntent(intent(fixture, server.url, ["alpha", "beta"])),
        (error: unknown) => {
          assert.ok(error instanceof DaemonDispatchFailure);
          const parsed = readMcpPreflightReason(error.reason);
          assert.equal(parsed?.kind, "missing_tools");
          assert.deepEqual(parsed?.missingTools, ["beta"]);
          return true;
        },
      );
      assert.equal(agents.created.length, 0);
      assert.equal(agents.sends, 0);
      await expectNotice(reasons, /faltam as ferramentas `beta`/u);
      const diagnostic = preflightDiagnostic(fixture.stream);
      assert.deepEqual(Reflect.get(diagnostic, "missingTools"), ["beta"]);
      assert.equal(fixture.stream.text().includes(TOKEN), false);
    } finally {
      await lifecycle.stop();
      await server.close();
    }
  });

  it("starts the session with the resolved server and its tools preapproved", async () => {
    const server = await serveMcpTools({
      tools: [{ name: "alpha" }, { name: "beta" }],
      authorize: (authorization) => authorization === `Bearer ${TOKEN}`,
    });
    const fixture = await dispatchFixture();
    const reasons: string[] = [];
    const agents = recordingAgents();
    const lifecycle = lifecycleFor(fixture, agents.agents, reasons);
    try {
      const result = await lifecycle.dispatchLaunchMachineIntent(
        intent(fixture, server.url, ["alpha"], ["beta"]),
      );
      assert.equal(agents.sends, 1);
      assert.equal(reasons.length, 0);
      const created = agents.created[0];
      assert.ok(created);
      const execution = await fixture.database.findAgentExecutionById(result.execution.id);
      assert.equal(execution?.status, "running");
      assert.ok(execution?.agentSessionId);
      const session = await fixture.database.findAgentSession(execution.agentSessionId);
      assertResolvedSession(created, session?.creationOptions.mcpServers?.["tools"]);
      assert.equal(fixture.stream.text().includes(TOKEN), false);
    } finally {
      await lifecycle.stop();
      await server.close();
    }
  });

  it("starts a stdio server with the resolved environment and does not call the model when a tool is missing", async () => {
    const fixture = await dispatchFixture();
    const reasons: string[] = [];
    const agents = recordingAgents();
    const seen: Array<{ servers: Record<string, McpServerConfig>; cwd: string }> = [];
    const lifecycle = lifecycleFor(fixture, agents.agents, reasons, async (servers, cwd) => {
      seen.push({ servers, cwd });
      return { local: ["alpha"] };
    });
    try {
      await assert.rejects(
        () => lifecycle.dispatchLaunchMachineIntent(stdioIntent(fixture, ["alpha", "beta"])),
        (error: unknown) => {
          assert.ok(error instanceof DaemonDispatchFailure);
          assert.deepEqual(readMcpPreflightReason(error.reason)?.missingTools, ["beta"]);
          return true;
        },
      );
      assert.equal(agents.created.length, 0);
      assert.equal(agents.sends, 0);
      assert.equal(seen.length, 1);
      assert.equal(seen[0]?.cwd, "/repo");
      assert.deepEqual(seen[0]?.servers["local"], {
        type: "stdio",
        command: "node",
        args: ["/opt/tools/index.js"],
        env: { TOOL_TOKEN: TOKEN },
        cwd: "/opt/tools",
      });
      await expectNotice(reasons, /faltam as ferramentas `beta`/u);
      assert.equal(fixture.stream.text().includes(TOKEN), false);
    } finally {
      await lifecycle.stop();
    }
  });

  it("does not start when the daemon cannot list tools", async () => {
    const fixture = await dispatchFixture();
    const reasons: string[] = [];
    const agents = recordingAgents();
    const lifecycle = lifecycleFor(fixture, agents.agents, reasons, undefined, false);
    try {
      await assert.rejects(
        () => lifecycle.dispatchLaunchMachineIntent(intent(fixture, "http://127.0.0.1:1/mcp")),
        (error: unknown) => {
          assert.ok(error instanceof DaemonDispatchFailure);
          assert.equal(readMcpPreflightReason(error.reason)?.kind, "unsupported");
          return true;
        },
      );
      assert.equal(agents.created.length, 0);
      assert.equal(agents.sends, 0);
      await expectNotice(reasons, /não confere o servidor de ferramentas `tools`/u);
    } finally {
      await lifecycle.stop();
    }
  });

  it("starts a trigger with no mcp servers on a daemon that cannot list tools", async () => {
    const fixture = await dispatchFixture();
    const reasons: string[] = [];
    const agents = recordingAgents();
    const lifecycle = lifecycleFor(
      fixture,
      agents.agents,
      reasons,
      async () => {
        throw new Error("daemon was asked to list tools");
      },
      false,
    );
    try {
      const result = await lifecycle.dispatchLaunchMachineIntent(
        intentWithoutDeclaredServers(fixture),
      );
      assert.equal(agents.created.length, 1);
      assert.equal(agents.sends, 1);
      assert.equal(reasons.length, 0);
      const created = agents.created[0];
      assert.ok(created);
      assert.deepEqual(Object.keys(created.mcpServers ?? {}), ["hub"]);
      const execution = await fixture.database.findAgentExecutionById(result.execution.id);
      assert.equal(execution?.status, "running");
    } finally {
      await lifecycle.stop();
    }
  });
});

function assertResolvedSession(
  created: DaemonCreateAgentOptions,
  stored: McpServerConfig | undefined,
): void {
  assert.equal(httpAuthorization(created.mcpServers?.["tools"]), `Bearer ${TOKEN}`);
  assert.notEqual(httpAuthorization(created.mcpServers?.["hub"]), `Bearer ${TOKEN}`);
  assert.equal(httpAuthorization(stored), `Bearer ${TOKEN}`);
  assert.equal(
    created.toolPolicy.preapproved.some(
      (grant) => grant.server === "tools" && grant.tool === "alpha",
    ),
    true,
  );
  assert.equal(
    created.toolPolicy.preapproved.some((grant) => grant.tool === "beta"),
    false,
  );
}

function httpAuthorization(server: McpServerConfig | undefined): string | undefined {
  assert.equal(server?.type, "http");
  if (server?.type !== "http") return undefined;
  return server.headers?.["Authorization"];
}

async function expectNotice(reasons: string[], pattern: RegExp): Promise<void> {
  assert.equal(reasons.length, 1);
  const notice = await agentFailureNotice(
    reasons[0] ?? "",
    "org-1",
    async () => {
      throw new Error("no billing");
    },
    { locale: "pt-BR" },
  );
  assert.match(notice, pattern);
  assert.equal(notice.includes(TOKEN), false);
}

function preflightDiagnostic(stream: FailureLogStream): object {
  const record = stream.records().find((entry) => entry["operation"] === "daemon.mcp.preflight");
  assert.ok(record);
  const diagnostic = record["diagnostic"];
  assert.ok(diagnostic !== null && typeof diagnostic === "object");
  return diagnostic;
}

function recordingAgents(): {
  agents: AgentConnection;
  created: DaemonCreateAgentOptions[];
  sends: number;
} {
  const created: DaemonCreateAgentOptions[] = [];
  const state = { sends: 0 };
  const agent = { id: "agent-mcp", workspaceId: "workspace-mcp", status: "idle" as const };
  const agents: AgentConnection = {
    create: async (_key, options) => {
      created.push(options);
      return agent;
    },
    get: async () => agent,
    send: async () => {
      state.sends += 1;
    },
    restore: async () => true,
    control: async () => {},
    watch: async () => () => {},
  };
  return {
    agents,
    created,
    get sends() {
      return state.sends;
    },
  };
}

function lifecycleFor(
  fixture: Awaited<ReturnType<typeof dispatchFixture>>,
  agents: AgentConnection,
  reasons: string[],
  preflight?: (
    servers: Record<string, McpServerConfig>,
    cwd: string,
  ) => Promise<Record<string, readonly string[]>>,
  supported = true,
) {
  const connection: DaemonConnection = {
    agents,
    getProviderSnapshot: async () => {
      throw new Error("unused");
    },
    refreshProviderSnapshot: async () => {},
    validateAgentConfiguration: async () => ({ valid: true }),
    deniedToolsSupported: true,
    mcpPreflightSupported: supported,
    preflightMcpServers:
      preflight ??
      (async (servers) => {
        const listed: Record<string, readonly string[]> = {};
        for (const [name, server] of Object.entries(servers)) {
          if (server.type !== "http") throw new Error("expected http");
          listed[name] = await listStreamableHttpTools({
            url: server.url,
            ...(server.headers === undefined ? {} : { headers: server.headers }),
            timeoutMs: 2_000,
          });
        }
        return listed;
      }),
  };
  const provider: TriggerProvider = {
    name: "slack",
    eventNames: ["slack.mention"],
    match: () => Promise.resolve([]),
    onAgentExecutionFailed: async (_context, _output, reason) => {
      reasons.push(reason);
    },
  };
  return createDaemonDispatchLifecycle({
    database: fixture.database,
    publicBaseUrl: "http://hub.test",
    completionTokenSecret: "test-secret",
    providers: [provider],
    connectionForDaemon: (daemonId) => (daemonId === fixture.daemonId ? connection : undefined),
    test: { logger: createLogger(fixture.stream) },
  });
}

function intentWithoutDeclaredServers(
  fixture: Awaited<ReturnType<typeof dispatchFixture>>,
): LaunchMachineIntent {
  const declared = intent(fixture, "http://127.0.0.1:1/mcp");
  return {
    kind: declared.kind,
    organizationId: declared.organizationId,
    projectId: declared.projectId,
    triggerRunId: declared.triggerRunId,
    triggerName: declared.triggerName,
    environmentName: declared.environmentName,
    environment: declared.environment,
    prompt: declared.prompt,
    agent: declared.agent,
    allowOutputs: declared.allowOutputs,
    autoArchive: declared.autoArchive,
    background: declared.background,
    triggerContext: declared.triggerContext,
    outputContext: declared.outputContext,
    configurationRevisionId: declared.configurationRevisionId,
    ...(declared.deadlineAt === undefined ? {} : { deadlineAt: declared.deadlineAt }),
    hubConfig: declared.hubConfig,
  };
}

function intent(
  fixture: Awaited<ReturnType<typeof dispatchFixture>>,
  url: string,
  requiredTools: string[] = ["alpha"],
  deniedTools?: string[],
): LaunchMachineIntent {
  return {
    kind: "launch_machine",
    organizationId: "org-1",
    projectId: fixture.projectId,
    triggerRunId: fixture.triggerRunId,
    triggerName: "tools",
    environmentName: "runner",
    environment: {
      kind: "daemon",
      daemonId: fixture.daemonId,
      authoredSlug: fixture.slug,
      cwd: "/repo",
    },
    prompt: "Do the work.",
    agent: { provider: "codex" },
    allowOutputs: [],
    ...(deniedTools === undefined ? {} : { deniedTools }),
    mcpServers: {
      tools: {
        url,
        headers: { Authorization: "Bearer ${{ env.TOOL_TOKEN }}" },
        requiredTools,
      },
    },
    mcpEnvFiles: [fixture.envFile],
    autoArchive: false,
    background: false,
    triggerContext: { provider: "slack" },
    outputContext: { provider: "slack" },
    configurationRevisionId: fixture.revisionId,
    deadlineAt: new Date(Date.now() + 60_000),
    hubConfig: {},
  };
}

function stdioIntent(
  fixture: Awaited<ReturnType<typeof dispatchFixture>>,
  requiredTools: string[],
): LaunchMachineIntent {
  return {
    ...intent(fixture, "http://127.0.0.1:9/mcp", requiredTools),
    mcpServers: {
      local: {
        command: "node",
        args: ["/opt/tools/index.js"],
        env: { TOOL_TOKEN: "${{ env.TOOL_TOKEN }}" },
        cwd: "/opt/tools",
        requiredTools,
      },
    },
  };
}

async function dispatchFixture() {
  const directory = mkdtempSync(join(tmpdir(), "hub-mcp-"));
  directories.push(directory);
  const envFile = join(directory, "tools.env");
  writeFileSync(envFile, `TOOL_TOKEN=${TOKEN}\n`);
  const database = createMemoryDatabase({ organizationIds: ["org-1"] });
  const project = await database.createProject({
    organizationId: "org-1",
    name: "Tools",
    slug: randomUUID(),
    createdByUserId: "user-1",
  });
  const revision = await database.insertProjectConfigurationRevision({
    projectId: project.id,
    sourceKind: "manual",
    sourceEvidence: { kind: "test" },
    normalizedConfiguration: { environments: [], triggers: [] },
    contentHash: "mcp-preflight",
    createdByUserId: "user-1",
  });
  await database.activateProjectConfigurationRevision(project.id, revision.id, []);
  const receipt = await database.persistManualEvent({
    organizationId: "org-1",
    projectId: project.id,
    deliveryId: randomUUID(),
    source: "manual.run",
    payload: {},
    receivedAt: new Date(),
  });
  if (receipt.status !== "accepted") throw new Error("manual event was not accepted");
  const created = await database.createAcceptedTriggerRun({
    organizationId: "org-1",
    projectId: project.id,
    configurationRevisionId: revision.id,
    providerEventReceiptId: receipt.event.providerEventReceiptId,
    configuredTriggerName: "tools",
    prompt: "Do the work.",
    inputs: {},
    triggerContext: { provider: "slack" },
    outputContext: { provider: "slack" },
    deadlineAt: new Date(Date.now() + 60_000),
    stepIds: ["work"],
  });
  await database.issueEnrollmentToken({
    id: `token-${randomUUID()}`,
    verifier: `verifier-${project.id}`,
    organizationId: "org-1",
    expiresAt: new Date("2026-08-29T22:00:00.000Z"),
    consumedAt: null,
  });
  const enrolled = await database.enrollDaemon({
    daemonId: `daemon-${project.id}`,
    idempotencyKey: `key-${project.id}`,
    suggestedSlug: "runner",
    tokenVerifier: `verifier-${project.id}`,
    serverId: `server-${project.id}`,
    daemonPublicKey: `key-${project.id}`,
    credentialVerifier: `credential-${project.id}`,
    permissions: ["hub.execute"],
    now: new Date("2026-08-29T21:00:00.000Z"),
  });
  if (enrolled === undefined || !("machineId" in enrolled))
    throw new Error("daemon was not enrolled");
  return {
    database,
    stream: new FailureLogStream(),
    projectId: project.id,
    revisionId: revision.id,
    triggerRunId: created.run.id,
    daemonId: enrolled.id,
    slug: enrolled.slug,
    envFile,
  };
}
