import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentExecutionRecord } from "../../db/types.js";
import { logger } from "../../logger.js";
import {
  APPROVER_PLUGIN_CACHE_TTL_MS,
  registerApproverPlugin,
  resetApproverPluginsForTests,
  setApproverPluginClockForTests,
} from "../../approvers/plugins.js";
import {
  bindElicitationCards,
  connectElicitationCards,
  handleElicitationRequest,
  mayAnswer,
  resetElicitationCardsForTests,
  revealElicitationDetails,
  settleElicitationClick,
  type ElicitationCardInput,
} from "./index.js";

const slackTarget = {
  provider: "slack" as const,
  organizationId: "org-1",
  teamId: "T1",
  channelId: "C1",
  threadTs: "111.1",
  locale: "en",
};

function execution(approvers: readonly string[]): AgentExecutionRecord {
  // The fixture only fills the fields this service reads.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return {
    id: "exec-plugin",
    status: "running",
    launchIntent: {
      triggerName: "confirm",
      mcpServers: {
        tools: {
          url: "https://tools.example/mcp",
          elicitation: { approvers: [...approvers] },
        },
      },
    },
    triggerContext: {
      slack: { trigger_message: { author: { id: "U0AUTHOR" } } },
    },
    outputContext: slackTarget,
  } as unknown as AgentExecutionRecord;
}

function posterStub() {
  return {
    post: vi.fn(async (_input: ElicitationCardInput) => ({ messageTs: "900.1" })),
    update: vi.fn(async () => undefined),
    notice: vi.fn(async () => undefined),
  };
}

async function postCard(requestId: string, approvers: readonly string[]) {
  const poster = posterStub();
  bindElicitationCards("slack", poster);
  connectElicitationCards({
    findAgentExecutionByDaemonAgent: async () => execution(approvers),
  });
  const answer = handleElicitationRequest({
    daemonId: "daemon-1",
    requestId,
    agentId: "agent-1",
    server: "tools",
    tool: "write",
    message: "Release it?",
    requestedSchema: {},
    timeoutMs: 1_200_000,
  });
  await vi.waitFor(() => expect(poster.post).toHaveBeenCalled());
  // Return the promise beside a plain object. An async function that returns
  // the promise itself would wait for the click this helper has not sent yet.
  return { answer };
}

describe("approver plugins on a confirmation card", () => {
  afterEach(() => {
    resetElicitationCardsForTests();
    resetApproverPluginsForTests();
    vi.restoreAllMocks();
  });

  it("does not treat a plugin entry as an id or a username", () => {
    expect(
      mayAnswer(
        { entries: ["example-group:admins"] },
        { id: "U1", username: "example-group:admins" },
      ),
    ).toBe(false);
    expect(mayAnswer({ entries: ["*", "example-group:admins"] }, { id: "U9" })).toBe(true);
  });

  it("accepts a click when the plugin returns that platform id", async () => {
    registerApproverPlugin("example-group", {
      resolve: async (argument, context) =>
        argument === "admins" && context.provider === "slack" ? ["U1"] : [],
    });
    const { answer } = await postCard("req-allow", ["example-group:admins"]);
    const settled = await settleElicitationClick({
      requestId: "req-allow",
      decision: "allow",
      actor: { id: "U1" },
    });
    expect(settled?.line).toContain("released");
    await expect(answer).resolves.toEqual({ action: "accept", content: {} });
  });

  it("refuses a click when the plugin returns other ids, and leaves the card open", async () => {
    const warn = vi.spyOn(logger, "warn");
    registerApproverPlugin("example-group", {
      resolve: async () => ["U2"],
    });
    const { answer } = await postCard("req-deny", ["example-group:admins"]);
    const refused = await settleElicitationClick({
      requestId: "req-deny",
      decision: "allow",
      actor: { id: "U1" },
    });
    expect(refused?.line).toBe("");
    expect(refused?.notice).toContain("example-group:admins");
    expect(revealElicitationDetails("req-deny")).toBeDefined();
    expect(warn).not.toHaveBeenCalled();
    const later = await settleElicitationClick({
      requestId: "req-deny",
      decision: "allow",
      actor: { id: "U2" },
    });
    expect(later?.line).toContain("released");
    await expect(answer).resolves.toEqual({ action: "accept", content: {} });
  });

  it("refuses a click when the plugin is not registered, and says why in the log", async () => {
    const warn = vi.spyOn(logger, "warn");
    const { answer } = await postCard("req-unknown", ["example-group:admins"]);
    const refused = await settleElicitationClick({
      requestId: "req-unknown",
      decision: "allow",
      actor: { id: "U1" },
    });
    expect(refused?.line).toBe("");
    expect(revealElicitationDetails("req-unknown")).toBeDefined();
    expect(answer).toBeInstanceOf(Promise);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: "mcp.elicitation.approver",
        plugin: "example-group",
        argument: "admins",
        provider: "slack",
        reason: "approver plugin example-group is not registered",
      }),
      expect.any(String),
    );
  });

  it("refuses a click when the plugin throws, and says why in the log", async () => {
    const warn = vi.spyOn(logger, "warn");
    registerApproverPlugin("example-group", {
      resolve: async () => {
        throw new Error("directory unavailable");
      },
    });
    await postCard("req-throw", ["example-group:admins"]);
    const refused = await settleElicitationClick({
      requestId: "req-throw",
      decision: "allow",
      actor: { id: "U1" },
    });
    expect(refused?.line).toBe("");
    expect(revealElicitationDetails("req-throw")).toBeDefined();
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: "mcp.elicitation.approver",
        plugin: "example-group",
        reason: "directory unavailable",
      }),
      expect.any(String),
    );
  });

  it("reuses a successful plugin answer until the short cache expires", async () => {
    let calls = 0;
    let time = 1_000;
    setApproverPluginClockForTests(() => time);
    registerApproverPlugin("example-group", {
      resolve: async () => {
        calls += 1;
        return ["U1"];
      },
    });
    const first = await postCard("req-cache-1", ["example-group:admins"]);
    await settleElicitationClick({
      requestId: "req-cache-1",
      decision: "allow",
      actor: { id: "U1" },
    });
    await expect(first.answer).resolves.toEqual({ action: "accept", content: {} });

    const second = await postCard("req-cache-2", ["example-group:admins"]);
    await settleElicitationClick({
      requestId: "req-cache-2",
      decision: "allow",
      actor: { id: "U1" },
    });
    await expect(second.answer).resolves.toEqual({ action: "accept", content: {} });
    expect(calls).toBe(1);

    time += APPROVER_PLUGIN_CACHE_TTL_MS;
    const third = await postCard("req-cache-3", ["example-group:admins"]);
    await settleElicitationClick({
      requestId: "req-cache-3",
      decision: "allow",
      actor: { id: "U1" },
    });
    await expect(third.answer).resolves.toEqual({ action: "accept", content: {} });
    expect(calls).toBe(2);
  });
});
