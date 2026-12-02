import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { AgentSessions } from "./index.js";
import { createMemoryDatabase } from "../db/memory.js";
import { OutputExecutorRegistry, replyOutputTool } from "../execution-capabilities/outputs.js";
import { createExecutionCapabilityServer } from "../execution-capabilities/server.js";
import type { AgentConnection, AgentSnapshot } from "../daemons/agents/index.js";
import type { LaunchMachineIntent } from "../dispatcher/launch-machine-intent.js";
import { promptDeliveredToAgent } from "../daemons/unattended-execution.js";
import type { DaemonCreateAgentOptions } from "../daemons/protocol.js";

class TestAgents implements AgentConnection {
  readonly agents = new Map<string, AgentSnapshot>();
  readonly deliveries: { agentId: string; text: string }[] = [];
  readonly creates: DaemonCreateAgentOptions[] = [];
  readonly messages = new Set<string>();
  archives = 0;
  restorations = 0;
  async create(_key: string, options: DaemonCreateAgentOptions) {
    this.creates.push(options);
    const agent = { id: randomUUID(), workspaceId: randomUUID(), status: "idle" as const };
    this.agents.set(agent.id, agent);
    return agent;
  }
  async get(id: string) {
    const agent = this.agents.get(id);
    if (!agent) throw new Error("missing");
    return agent;
  }
  async send(agentId: string, messageId: string, text: string) {
    if (this.messages.has(messageId)) return;
    this.messages.add(messageId);
    this.deliveries.push({ agentId, text });
  }
  async watch() {
    return () => {};
  }
  async restore(workspaceId: string) {
    this.restorations++;
    for (const [id, agent] of this.agents)
      if (agent.workspaceId === workspaceId) this.agents.set(id, { ...agent, archivedAt: null });
    return true;
  }
  async control(agentId: string, _workspaceId: string, action: "interrupt" | "archive") {
    if (action === "archive") {
      this.archives++;
      this.agents.set(agentId, {
        ...(await this.get(agentId)),
        archivedAt: new Date().toISOString(),
      });
    }
  }
}

async function fixture(now = Date.now) {
  const database = createMemoryDatabase();
  const connection = new TestAgents();
  const outputs = new OutputExecutorRegistry();
  const replies: { executionId: string; context: unknown }[] = [];
  outputs.register({
    type: "test.reply",
    tool: replyOutputTool,
    execute: async (input) => {
      replies.push({ executionId: input.agentExecutionId, context: input.outputContext });
    },
  });
  const sessions = new AgentSessions(database, "secret", "https://hub.test", outputs, now);
  const capabilities = createExecutionCapabilityServer({
    database,
    outputs,
    completionTokenSecret: "secret",
    completeExecution: async ({ executionId }) =>
      (await database.transitionAgentExecution(executionId, "succeeded")).execution,
  });
  async function arrival(
    key: string | null | false = "conversation",
    target = "daemon",
    env: Record<string, string> = {},
    prompt = "hello",
    overrides: Partial<LaunchMachineIntent> = {},
  ) {
    const executionId = randomUUID();
    const intent: LaunchMachineIntent = {
      kind: "launch_machine",
      organizationId: "org",
      projectId: "project",
      triggerRunId: randomUUID(),
      triggerName: "answer",
      environmentName: "target",
      environment: { kind: "daemon", daemonId: target, authoredSlug: target, cwd: "/repo" },
      agent: { provider: "codex" },
      prompt,
      env,
      allowOutputs: [{ type: "test.reply", max: 1 }],
      autoArchive: true,
      background: false,
      triggerContext: {},
      outputContext: { arrival: executionId },
      configurationRevisionId: randomUUID(),
      hubConfig: {},
      ...(key === false ? {} : { continuation: { key, compatibility: { target } } }),
      ...overrides,
    };
    await database.insertAgentExecution({
      id: executionId,
      organizationId: "org",
      projectId: "project",
      machineId: null,
      triggerContext: {},
      outputContext: intent.outputContext,
      configurationRevisionId: intent.configurationRevisionId,
      launchIntent: intent,
      ...(intent.deadlineAt === undefined ? {} : { deadlineAt: intent.deadlineAt }),
    });
    return {
      executionId,
      dispatch: () =>
        sessions.dispatch({
          executionId,
          intent,
          connection,
          onEvent: () => {},
          createOptions: async () => ({
            provider: "codex",
            cwd: "/repo",
            env: intent.github === undefined ? {} : { GH_TOKEN: "scoped-github-token" },
            toolPolicy: { preapproved: [] },
          }),
        }),
    };
  }
  async function execution(id: string) {
    const item = await database.findAgentExecutionById(id);
    if (!item) throw new Error("missing execution");
    return item;
  }
  async function call(
    executionId: string,
    name: string,
    args: Record<string, unknown>,
    ownerId = executionId,
  ) {
    const owner = await execution(ownerId);
    const session = await database.findAgentSession(owner.agentSessionId!);
    const mcp = session!.creationOptions.mcpServers!["hub"]!;
    if (mcp.type !== "http") throw new Error("hub mcp server is http");
    const response = await capabilities.handleSession(
      new Request(mcp.url, {
        method: "POST",
        headers: {
          ...mcp.headers,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: { ...args, executionId } },
        }),
      }),
      session!.id,
    );
    const result: unknown = await response.json();
    return result;
  }
  return { database, connection, sessions, replies, arrival, execution, call };
}

test("the Hub MCP is present even without a continuation policy", async () => {
  const f = await fixture();
  const arrival = await f.arrival(false);
  await arrival.dispatch();
  const execution = await f.execution(arrival.executionId);
  const session = await f.database.findAgentSession(execution.agentSessionId!);
  const mcp = session!.creationOptions.mcpServers?.["hub"] as
    | { type?: string; url?: string }
    | undefined;
  expect(mcp?.type ?? "http").toBe("http");
  expect(mcp?.url).toContain(`/agent-sessions/${session!.id}/mcp`);
});

test("same-key arrivals share an agent; an earlier completion cannot archive newer work", async () => {
  const f = await fixture();
  const first = await f.arrival();
  const second = await f.arrival();
  const [a, b] = await Promise.all([first.dispatch(), second.dispatch()]);
  expect(a.agentId).toBe(b.agentId);
  expect(f.connection.creates).toHaveLength(1);
  expect(f.connection.deliveries).toHaveLength(2);
  await f.database.transitionAgentExecution(first.executionId, "succeeded");
  await f.sessions.control(await f.execution(first.executionId), f.connection, "archive");
  expect(f.connection.archives).toBe(0);
  await f.database.transitionAgentExecution(second.executionId, "succeeded");
  await f.sessions.control(await f.execution(second.executionId), f.connection, "archive");
  expect(f.connection.archives).toBe(1);
  const third = await f.arrival();
  expect(await third.dispatch()).toMatchObject({ agentId: a.agentId, action: "restored" });
  expect(f.connection.restorations).toBe(1);
});

test("a continuation whose agent the daemon no longer knows starts a new agent", async () => {
  const f = await fixture();
  const first = await f.arrival();
  const created = await first.dispatch();
  // The daemon answers a deleted agent with a hard error instead of an empty snapshot.
  const originalGet = f.connection.get.bind(f.connection);
  f.connection.get = async (id: string) => {
    if (id === created.agentId)
      throw new Error("Continuation agent was deleted; use a new key or choose a new agent");
    return originalGet(id);
  };
  const second = await f.arrival();
  const again = await second.dispatch();
  expect(again.agentId).not.toBe(created.agentId);
  expect(again.action).toBe("created");
});

test("a retry after a released agent creates with a key of its own", async () => {
  const f = await fixture();
  const first = await f.arrival();
  const created = await first.dispatch();
  const originalGet = f.connection.get.bind(f.connection);
  f.connection.get = async (id: string) => {
    if (id === created.agentId)
      throw new Error("Continuation agent was deleted; use a new key or choose a new agent");
    return originalGet(id);
  };
  const originalCreate = f.connection.create.bind(f.connection);
  const keys: string[] = [];
  f.connection.create = async (key: string, options: DaemonCreateAgentOptions) => {
    keys.push(key);
    return originalCreate(key, options);
  };
  const second = await f.arrival();
  const again = await second.dispatch();
  expect(again.action).toBe("created");
  expect(keys).toHaveLength(1);
  // The retry must not reuse the session id, whose completed creation the daemon still remembers.
  expect(keys[0]).toMatch(/:1$/u);
});

test("a new agent for an existing session follows the current model and router", async () => {
  const f = await fixture();
  const first = await f.arrival("conversation", "daemon", {}, "hello", {
    agent: { provider: "opencode", model: "opencode/old-model" },
  });
  const created = await first.dispatch();
  expect(f.connection.creates.at(-1)?.model).toBe("opencode/old-model");
  const originalGet = f.connection.get.bind(f.connection);
  f.connection.get = async (id: string) => {
    if (id === created.agentId)
      throw new Error("Continuation agent was deleted; use a new key or choose a new agent");
    return originalGet(id);
  };
  const second = await f.arrival("conversation", "daemon", {}, "hello", {
    agent: { provider: "opencode", model: "e7-router/coding-auto", router: "agent-model-fallback" },
  });
  const again = await second.dispatch();
  expect(again.action).toBe("created");
  const options = f.connection.creates.at(-1);
  expect(options?.model).toBe("e7-router/coding-auto");
  expect(options?.modelRouterId).toBe("agent-model-fallback");
});

test("session tools keep each arrival's destination and reject stale or foreign execution IDs", async () => {
  const f = await fixture();
  const first = await f.arrival();
  const second = await f.arrival();
  await first.dispatch();
  await second.dispatch();
  expect(await f.call(first.executionId, "reply", { content: "first" })).toMatchObject({
    result: { content: [{ type: "text", text: "Output sent" }] },
  });
  expect(await f.call(first.executionId, "finish_execution", {})).toMatchObject({
    result: { content: [{ type: "text", text: "Execution finished" }] },
  });
  expect(await f.call(first.executionId, "reply", { content: "stale" })).toMatchObject({
    result: { isError: true },
  });
  expect(await f.call(second.executionId, "reply", { content: "second" })).toMatchObject({
    result: { content: [{ type: "text", text: "Output sent" }] },
  });
  expect(f.replies).toEqual([
    { executionId: first.executionId, context: { arrival: first.executionId } },
    { executionId: second.executionId, context: { arrival: second.executionId } },
  ]);
  const foreign = await f.arrival("another");
  await foreign.dispatch();
  expect(
    await f.call(foreign.executionId, "finish_execution", {}, second.executionId),
  ).toMatchObject({ result: { isError: true } });
});

test("a tool change on the same daemon starts a new agent instead of sticking the thread", async () => {
  const f = await fixture();
  const first = await f.arrival("conversation", "daemon");
  const original = await first.dispatch();
  const changed = await f.arrival("conversation", "daemon", {}, "follow-up", {
    continuation: { key: "conversation", compatibility: { target: "daemon", tools: "react" } },
  });
  const next = await changed.dispatch();
  expect(next.agentId).not.toBe(original.agentId);
  expect(next.action).toBe("created");
  expect(f.connection.creates).toHaveLength(2);
  const firstExecution = await f.execution(first.executionId);
  const retired = await f.database.findAgentSession(firstExecution.agentSessionId ?? "");
  expect(retired?.continuationKey).toBeNull();
  const current = await f.database.findAgentSessionByKey("project", "conversation");
  expect(current?.id).not.toBe(retired?.id);
  expect(current?.agentId).toBe(next.agentId);
});

test("restoreArchived: false replaces an archived agent instead of restoring it", async () => {
  const f = await fixture();
  const first = await f.arrival("conversation", "daemon", {}, "first");
  const original = await first.dispatch();
  await f.database.transitionAgentExecution(first.executionId, "succeeded");
  await f.sessions.control(await f.execution(first.executionId), f.connection, "archive");
  expect(f.connection.archives).toBe(1);

  const second = await f.arrival("conversation", "daemon", {}, "second", {
    continuation: {
      key: "conversation",
      compatibility: { target: "daemon" },
      restoreArchived: false,
    },
  });
  const next = await second.dispatch();
  expect(next.action).toBe("created");
  expect(next.agentId).not.toBe(original.agentId);
  expect(f.connection.restorations).toBe(0);
  expect(f.connection.creates).toHaveLength(2);
  const retired = await f.database.findAgentSession(
    (await f.execution(first.executionId)).agentSessionId ?? "",
  );
  expect(retired?.continuationKey).toBeNull();
});

test("a tool change without continuation replaces that execution's agent once", async () => {
  const f = await fixture();
  const first = await f.arrival(false);
  const original = await first.dispatch();
  const stored = await f.execution(first.executionId);
  const intent = stored.launchIntent;
  if (intent === null) throw new Error("missing intent");
  let preparations = 0;
  const next = await f.sessions.dispatch({
    executionId: first.executionId,
    intent: { ...intent, allowOutputs: [] },
    connection: f.connection,
    onEvent: () => {},
    createOptions: async () => {
      preparations += 1;
      if (preparations > 2) throw new Error("dispatch loop");
      return {
        provider: "codex",
        cwd: "/repo",
        env: {},
        toolPolicy: { preapproved: [] },
      };
    },
  });
  expect(next.agentId).not.toBe(original.agentId);
  expect(next.action).toBe("created");
  expect(preparations).toBe(0);
  expect(f.connection.creates).toHaveLength(2);
});

test("re-dispatch of an attached execution replaces an incompatible session once", async () => {
  const f = await fixture();
  const first = await f.arrival("conversation", "daemon");
  const original = await first.dispatch();
  const stored = await f.execution(first.executionId);
  const intent = stored.launchIntent;
  if (intent === null) throw new Error("missing intent");
  let preparations = 0;
  const next = await f.sessions.dispatch({
    executionId: first.executionId,
    intent: {
      ...intent,
      continuation: { key: "conversation", compatibility: { target: "daemon", tools: "react" } },
    },
    connection: f.connection,
    onEvent: () => {},
    createOptions: async () => {
      preparations += 1;
      if (preparations > 2) throw new Error("dispatch loop");
      return {
        provider: "codex",
        cwd: "/repo",
        env: {},
        toolPolicy: { preapproved: [] },
      };
    },
  });
  expect(next.agentId).not.toBe(original.agentId);
  expect(next.action).toBe("created");
  expect(preparations).toBe(1);
  expect(f.connection.creates).toHaveLength(2);
});

test("new-agent policy isolates arrivals and incompatible targets are replaced", async () => {
  const f = await fixture();
  const a = await f.arrival(null);
  const b = await f.arrival(null);
  expect((await a.dispatch()).agentId).not.toBe((await b.dispatch()).agentId);
  const first = await f.arrival();
  const original = await first.dispatch();
  const changed = await f.arrival("conversation", "different-daemon");
  const replacement = await changed.dispatch();
  expect(replacement.agentId).not.toBe(original.agentId);
  expect(replacement.action).toBe("created");
  expect(f.connection.creates).toHaveLength(4);
});

test("ordinary launches use agent sessions and preserve long prompts without enabling continuation", async () => {
  const f = await fixture();
  const prompt = "Investigate this request.\n" + "Full request context. ".repeat(1_000);
  const first = await f.arrival(false, "daemon", {}, prompt);
  const second = await f.arrival(false, "daemon", {}, prompt);
  const a = await first.dispatch();
  const replay = await first.dispatch();
  const b = await second.dispatch();
  expect(replay.agentId).toBe(a.agentId);
  expect(b.agentId).not.toBe(a.agentId);
  expect(f.connection.creates).toHaveLength(2);
  expect(f.connection.deliveries).toEqual([
    { agentId: a.agentId, text: promptDeliveredToAgent({ prompt, provider: "codex" }) },
    { agentId: b.agentId, text: promptDeliveredToAgent({ prompt, provider: "codex" }) },
  ]);
});

test("steering keeps the active agent's scoped credentials instead of requiring a new agent", async () => {
  const f = await fixture();
  const env = { TOKEN: "${{ paseo.connections.support.token }}" };
  const github = {
    connection: "getpaseo-github",
    repositories: ["getpaseo/paseo"],
    permissions: { contents: "write" as const },
    durationMs: 60 * 60 * 1000,
  };
  const first = await f.arrival("conversation", "daemon", env, "first request", { github });
  const original = await first.dispatch();
  const next = await f.arrival("conversation", "daemon", env, "follow-up", { github });
  expect(await next.dispatch()).toMatchObject({ agentId: original.agentId, action: "continued" });
  expect(f.connection.creates).toHaveLength(1);
  expect(f.connection.creates[0]?.env).toEqual({ GH_TOKEN: "scoped-github-token" });
  expect(f.connection.deliveries).toHaveLength(2);
});

test("steering cannot extend the active agent's original max-runtime deadline", async () => {
  const f = await fixture();
  const deadlineAt = new Date("2030-01-01T01:00:00Z");
  const first = await f.arrival("conversation", "daemon", {}, "first request", { deadlineAt });
  await first.dispatch();
  const next = await f.arrival("conversation", "daemon", {}, "follow-up", {
    deadlineAt: new Date("2030-01-01T01:30:00Z"),
  });
  await next.dispatch();
  expect((await f.execution(first.executionId)).deadlineAt).toEqual(deadlineAt);
  expect((await f.execution(next.executionId)).deadlineAt).toEqual(deadlineAt);
});

test("a completed credentialed task gets a fresh agent and isolates the previous agent's tools", async () => {
  const f = await fixture();
  const github = {
    connection: "getpaseo-github",
    repositories: ["getpaseo/paseo"],
    permissions: { contents: "write" as const },
    durationMs: 60 * 60 * 1000,
  };
  const first = await f.arrival("conversation", "daemon", {}, "first", { github });
  const original = await first.dispatch();
  await f.database.transitionAgentExecution(first.executionId, "succeeded");
  await f.sessions.releaseAuthority(await f.execution(first.executionId), async () => {});
  const next = await f.arrival("conversation", "daemon", {}, "next task", { github });
  const fresh = await next.dispatch();
  expect(fresh.agentId).not.toBe(original.agentId);
  expect(f.connection.creates).toHaveLength(2);
  expect(await f.call(next.executionId, "finish_execution", {}, first.executionId)).toMatchObject({
    result: { isError: true },
  });
});

test("a ping cannot send more work after the inherited deadline while timeout cleanup is pending", async () => {
  let now = Date.parse("2030-01-01T00:00:00Z");
  const f = await fixture(() => now);
  const first = await f.arrival("conversation", "daemon", {}, "first", {
    deadlineAt: new Date(now + 1000),
  });
  await first.dispatch();
  now += 1000;
  const next = await f.arrival("conversation", "daemon", {}, "too late", {
    deadlineAt: new Date(now + 1000),
  });
  await expect(next.dispatch()).rejects.toThrow("execution_deadline_exceeded");
  expect(f.connection.deliveries).toHaveLength(1);
});

test("a rotated Hub secret starts a fresh agent instead of reusing a stale MCP bearer", async () => {
  const f = await fixture();
  const first = await f.arrival("conversation", "daemon", {}, "before rotation");
  const original = await first.dispatch();
  const stored = await f.execution(first.executionId);
  const oldSessionId = stored.agentSessionId!;
  const oldHash = (await f.database.findAgentSession(oldSessionId))!.capabilityTokenHash;

  // The Hub restarted with a new auth secret; the continuation survived in the
  // database, but its MCP token can no longer be verified against that secret.
  const rotated = new AgentSessions(
    f.database,
    "rotated-secret",
    "https://hub.test",
    new OutputExecutorRegistry(),
    Date.now,
  );
  const second = await f.arrival("conversation", "daemon", {}, "after rotation");
  const next = await rotated.dispatch({
    executionId: second.executionId,
    intent: (await f.execution(second.executionId)).launchIntent!,
    connection: f.connection,
    onEvent: () => {},
    createOptions: async () => ({
      provider: "codex",
      cwd: "/repo",
      env: {},
      toolPolicy: { preapproved: [] },
    }),
  });

  expect(next.action).toBe("created");
  expect(next.agentId).not.toBe(original.agentId);
  expect((await f.database.findAgentSession(oldSessionId))!.continuationKey).toBeNull();
  expect((await f.database.findAgentSession(oldSessionId))!.capabilityTokenHash).toBe(oldHash);
  const current = await f.database.findAgentSessionByKey("project", "conversation");
  expect(current?.id).not.toBe(oldSessionId);
});
