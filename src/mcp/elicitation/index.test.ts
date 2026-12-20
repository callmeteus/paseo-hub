import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentExecutionRecord } from "../../db/types.js";
import {
  DEFAULT_ELICITATION_TIMEOUT_SECONDS,
  abandonElicitation,
  bindElicitationCards,
  connectElicitationCards,
  elicitationApprovers,
  elicitationTimeoutSeconds,
  handleElicitationRequest,
  mayAnswer,
  readElicitationTarget,
  readRequester,
  requiredElicitationFields,
  resetElicitationCardsForTests,
  revealElicitationDetails,
  settleElicitationClick,
  splitElicitationMessage,
  type ElicitationCardInput,
} from "./index.js";

const slackTarget = {
  provider: "slack" as const,
  organizationId: "org-1",
  teamId: "T1",
  channelId: "C1",
  threadTs: "111.1",
  locale: "pt-BR",
};

function execution(overrides: Partial<AgentExecutionRecord> = {}): AgentExecutionRecord {
  // The fixture only fills the fields this service reads.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return {
    id: "exec-1",
    status: "running",
    launchIntent: {
      triggerName: "kevin-luckyops",
      mcpServers: {
        "luckymaker-prod": {
          command: "node",
          elicitation: { approvers: ["U1", "sre-devops"], timeoutSeconds: 600 },
        },
      },
    },
    triggerContext: {
      slack: {
        trigger_message: { author: { id: "U0AUTHOR", username: "gio" } },
      },
    },
    outputContext: slackTarget,
    ...overrides,
  } as unknown as AgentExecutionRecord;
}

function posterStub() {
  return {
    post: vi.fn(async (_input: ElicitationCardInput) => ({ messageTs: "900.1" })),
    update: vi.fn(async () => undefined),
    notice: vi.fn(async () => undefined),
  };
}

describe("elicitation policy", () => {
  it("defaults to the person whose message started the run", () => {
    expect(
      elicitationApprovers({
        launchIntent: { mcpServers: {} },
        server: "local",
        requester: { id: "U0AUTHOR" },
      }),
    ).toEqual({ entries: ["U0AUTHOR"] });
  });

  it("reads the approvers the trigger declared", () => {
    expect(
      elicitationApprovers({
        launchIntent: execution().launchIntent,
        server: "luckymaker-prod",
        requester: { id: "U0AUTHOR" },
      }),
    ).toEqual({ entries: ["U1", "sre-devops"] });
  });

  it("has nobody to allow when the run has no author", () => {
    const approvers = elicitationApprovers({
      launchIntent: {},
      server: "local",
      requester: undefined,
    });
    expect(approvers.entries).toEqual([]);
    expect(mayAnswer(approvers, { id: "U1" })).toBe(false);
  });

  it("matches an id, a username, or *", () => {
    expect(mayAnswer({ entries: ["U1"] }, { id: "U1" })).toBe(true);
    expect(mayAnswer({ entries: ["sre-devops"] }, { id: "U9", username: "sre-devops" })).toBe(true);
    expect(mayAnswer({ entries: ["*"] }, { id: "U9" })).toBe(true);
    expect(mayAnswer({ entries: ["U1"] }, { id: "U2", username: "other" })).toBe(false);
  });

  it("keeps the configured timeout under what the daemon will wait", () => {
    expect(
      elicitationTimeoutSeconds({
        launchIntent: execution().launchIntent,
        server: "luckymaker-prod",
        daemonTimeoutMs: 1_200_000,
      }),
    ).toBe(600);
    expect(
      elicitationTimeoutSeconds({
        launchIntent: {},
        server: "local",
        daemonTimeoutMs: 1_200_000,
      }),
    ).toBe(DEFAULT_ELICITATION_TIMEOUT_SECONDS);
    expect(
      elicitationTimeoutSeconds({
        launchIntent: execution().launchIntent,
        server: "luckymaker-prod",
        daemonTimeoutMs: 90_000,
      }),
    ).toBe(60);
  });

  it("names the fields a button cannot fill", () => {
    expect(
      requiredElicitationFields({
        type: "object",
        properties: { duration: { enum: ["8h"] } },
        required: ["duration"],
      }),
    ).toEqual(["duration"]);
    expect(requiredElicitationFields({ type: "object", properties: {} })).toEqual([]);
  });

  it("reads the conversation and the requester from the stored contexts", () => {
    expect(readElicitationTarget(slackTarget)).toEqual(slackTarget);
    expect(readElicitationTarget({ provider: "discord" })).toBeUndefined();
    expect(readRequester(execution().triggerContext)).toEqual({ id: "U0AUTHOR", username: "gio" });
    expect(
      readRequester({
        telegram: { trigger_message: { author: { id: "42", username: "gio" } } },
      }),
    ).toEqual({ id: "42", username: "gio" });
  });
});

describe("elicitation message split", () => {
  it("keeps the opening paragraph visible and folds the command", () => {
    const split = splitElicitationMessage(
      "Release the credit on account 42?\nThe withdrawable balance goes from 10 to 20.\n\nuptime\nHost: app-1",
    );
    expect(split.title).toBe("Release the credit on account 42?");
    expect(split.body).toBe("The withdrawable balance goes from 10 to 20.");
    expect(split.technical).toBe("uptime\nHost: app-1");
  });

  it("folds every line after the first when the message has no blank line", () => {
    const split = splitElicitationMessage("Run it?\nuptime\nHost: app-1");
    expect(split).toEqual({ title: "Run it?", body: "", technical: "uptime\nHost: app-1" });
  });
});

describe("elicitation cards", () => {
  afterEach(() => {
    vi.useRealTimers();
    resetElicitationCardsForTests();
  });

  /** A request the tests can vary one field at a time. */
  function request(overrides: Partial<Parameters<typeof handleElicitationRequest>[0]> = {}) {
    return {
      daemonId: "daemon-1",
      requestId: "req-1",
      agentId: "agent-1",
      server: "luckymaker-prod",
      tool: "lm_prod_ssh_exec",
      message: "Run `hostname` on prod-1?",
      requestedSchema: { type: "object", properties: {} },
      timeoutMs: 1_200_000,
      ...overrides,
    };
  }

  it("posts the card and accepts when the approver releases", async () => {
    const poster = posterStub();
    bindElicitationCards("slack", poster);
    connectElicitationCards({
      findAgentExecutionByDaemonAgent: async () => execution(),
    });

    const answer = handleElicitationRequest({
      daemonId: "daemon-1",
      requestId: "req-1",
      agentId: "agent-1",
      server: "luckymaker-prod",
      tool: "lm_prod_ssh_exec",
      message: "Run `hostname` on prod-1?",
      requestedSchema: { type: "object", properties: {} },
      timeoutMs: 1_200_000,
    });

    await vi.waitFor(() => expect(poster.post).toHaveBeenCalled());
    const posted = poster.post.mock.calls[0]![0];
    expect(posted.text).toContain("Run `hostname` on prod-1?");
    expect(posted.text).not.toContain("luckymaker-prod");
    expect(posted.text).not.toContain("lm_prod_ssh_exec");
    expect(posted.title).toBe("Run `hostname` on prod-1?");
    expect(posted.details).toContain("luckymaker-prod");
    expect(posted.details).toContain("lm_prod_ssh_exec");
    expect(posted.allowLabel).toBe("Liberar");
    expect(posted.declineLabel).toBe("Recusar");

    const settled = await settleElicitationClick({
      requestId: "req-1",
      decision: "allow",
      actor: { id: "U1" },
    });
    expect(settled?.line).toBe("<@U1> liberou");
    expect(settled?.title).toBe("Run `hostname` on prod-1?");
    await expect(answer).resolves.toEqual({ action: "accept", content: {} });
  });

  it("still accepts a click made long after the call used to be cut", async () => {
    const poster = posterStub();
    bindElicitationCards("slack", poster);
    connectElicitationCards({ findAgentExecutionByDaemonAgent: async () => execution() });

    const answer = handleElicitationRequest(
      request({ message: "Liberar R$ 51,12 na conta 310340?" }),
    );
    await vi.waitFor(() => expect(poster.post).toHaveBeenCalled());

    // The old client budget was sixty seconds; the person read the card first.
    vi.useFakeTimers();
    vi.advanceTimersByTime(90_000);
    const settled = await settleElicitationClick({
      requestId: "req-1",
      decision: "allow",
      actor: { id: "U1" },
    });
    vi.useRealTimers();

    expect(settled?.line).toBe("<@U1> liberou");
    await expect(answer).resolves.toEqual({ action: "accept", content: {} });
    expect(poster.update).not.toHaveBeenCalled();
  });

  it("joins the open card when the same request arrives again", async () => {
    const poster = posterStub();
    bindElicitationCards("slack", poster);
    connectElicitationCards({ findAgentExecutionByDaemonAgent: async () => execution() });

    const message = "Liberar R$ 51,12 na conta 310340? chave 9f2c";
    const first = handleElicitationRequest(request({ requestId: "req-a", message }));
    await vi.waitFor(() => expect(poster.post).toHaveBeenCalled());
    const second = handleElicitationRequest(request({ requestId: "req-b", message }));

    // Let the repeat reach the open card before anybody answers it.
    await new Promise((resolve) => setTimeout(resolve, 0));
    await settleElicitationClick({ requestId: "req-a", decision: "allow", actor: { id: "U1" } });

    expect(poster.post).toHaveBeenCalledTimes(1);
    await expect(first).resolves.toEqual({ action: "accept", content: {} });
    await expect(second).resolves.toEqual({ action: "accept", content: {} });
  });

  it("closes the card when the call behind it is gone", async () => {
    const poster = posterStub();
    bindElicitationCards("slack", poster);
    connectElicitationCards({ findAgentExecutionByDaemonAgent: async () => execution() });

    const answer = handleElicitationRequest(request({ message: "Liberar R$ 51,12?" }));
    await vi.waitFor(() => expect(poster.post).toHaveBeenCalled());

    abandonElicitation("req-1", "the tool call was cancelled");

    await expect(answer).resolves.toEqual({ action: "cancel" });
    expect(poster.update).toHaveBeenCalledWith(
      expect.objectContaining({
        messageTs: "900.1",
        line: "A chamada deste pedido terminou; nada foi executado",
      }),
    );
    const late = await settleElicitationClick({
      requestId: "req-1",
      decision: "allow",
      actor: { id: "U1" },
    });
    expect(late?.line).toBe("");
    expect(late?.notice).toBe(
      "Este pedido não está mais aberto: a chamada terminou ou expirou, e nada foi feito. Peça de novo na thread.",
    );
  });

  it("tells a late click that the request was already answered", async () => {
    const poster = posterStub();
    bindElicitationCards("slack", poster);
    connectElicitationCards({ findAgentExecutionByDaemonAgent: async () => execution() });

    const answer = handleElicitationRequest(request({ message: "Liberar R$ 51,12?" }));
    await vi.waitFor(() => expect(poster.post).toHaveBeenCalled());
    await settleElicitationClick({ requestId: "req-1", decision: "allow", actor: { id: "U1" } });
    await expect(answer).resolves.toEqual({ action: "accept", content: {} });

    const second = await settleElicitationClick({
      requestId: "req-1",
      decision: "decline",
      actor: { id: "U1" },
    });
    expect(second?.line).toBe("");
    expect(second?.notice).toBe("Este pedido já foi respondido.");
  });

  it("still knows nothing about a request it never saw", async () => {
    expect(
      await settleElicitationClick({ requestId: "never", decision: "allow", actor: { id: "U1" } }),
    ).toBeUndefined();
  });

  it("opens the technical block without answering the confirmation", async () => {
    const poster = posterStub();
    bindElicitationCards("slack", poster);
    connectElicitationCards({
      findAgentExecutionByDaemonAgent: async () => execution(),
    });
    const answer = handleElicitationRequest({
      daemonId: "daemon-1",
      requestId: "req-expand",
      agentId: "agent-1",
      server: "luckymaker-prod",
      tool: "remote_exec",
      message: "Restart the app?\n\nuptime",
      requestedSchema: {},
      timeoutMs: 1_200_000,
    });
    await vi.waitFor(() => expect(poster.post).toHaveBeenCalled());

    const opened = revealElicitationDetails("req-expand");
    expect(opened?.expanded).toBe(true);
    expect(opened?.details).toContain("uptime");
    expect(opened?.title).toBe("Restart the app?");
    expect(revealElicitationDetails("req-expand")?.expanded).toBe(false);

    await settleElicitationClick({
      requestId: "req-expand",
      decision: "allow",
      actor: { id: "U1" },
    });
    await expect(answer).resolves.toEqual({ action: "accept", content: {} });
  });

  it("declines when the approver refuses", async () => {
    const poster = posterStub();
    bindElicitationCards("slack", poster);
    connectElicitationCards({ findAgentExecutionByDaemonAgent: async () => execution() });

    const answer = handleElicitationRequest({
      daemonId: "daemon-1",
      requestId: "req-2",
      agentId: "agent-1",
      server: "luckymaker-prod",
      tool: null,
      message: "Run the migration?",
      requestedSchema: {},
      timeoutMs: 1_200_000,
    });
    await vi.waitFor(() => expect(poster.post).toHaveBeenCalled());
    // Without a tool the card still names the server, inside the technical block.
    expect(poster.post.mock.calls[0]![0].text).not.toContain("Ferramenta");
    expect(poster.post.mock.calls[0]![0].details).toContain("luckymaker-prod");
    expect(poster.post.mock.calls[0]![0].details).not.toContain("Ferramenta");

    await settleElicitationClick({ requestId: "req-2", decision: "decline", actor: { id: "U1" } });
    await expect(answer).resolves.toEqual({ action: "decline" });
  });

  it("refuses a click from someone the trigger did not allow", async () => {
    const poster = posterStub();
    bindElicitationCards("slack", poster);
    connectElicitationCards({ findAgentExecutionByDaemonAgent: async () => execution() });

    const answer = handleElicitationRequest({
      daemonId: "daemon-1",
      requestId: "req-3",
      agentId: "agent-1",
      server: "luckymaker-prod",
      tool: "lm_prod_exec",
      message: "Run it?",
      requestedSchema: {},
      timeoutMs: 1_200_000,
    });
    await vi.waitFor(() => expect(poster.post).toHaveBeenCalled());

    const refused = await settleElicitationClick({
      requestId: "req-3",
      decision: "allow",
      actor: { id: "U9", username: "stranger" },
    });
    expect(refused?.notice).toContain("Só U1, sre-devops pode responder");
    expect(refused?.line).toBe("");
    // Still waiting: the card was not settled by a stranger.
    const later = await settleElicitationClick({
      requestId: "req-3",
      decision: "allow",
      actor: { id: "U1" },
    });
    expect(later?.line).toBe("<@U1> liberou");
    await expect(answer).resolves.toEqual({ action: "accept", content: {} });
  });

  it("declines a request whose schema needs fields, and says why", async () => {
    const poster = posterStub();
    bindElicitationCards("slack", poster);
    connectElicitationCards({ findAgentExecutionByDaemonAgent: async () => execution() });

    const answer = await handleElicitationRequest({
      daemonId: "daemon-1",
      requestId: "req-4",
      agentId: "agent-1",
      server: "luckymaker-prod",
      tool: "lm_prod_ssh_grant",
      message: "Pick a grant duration",
      requestedSchema: { type: "object", properties: {}, required: ["duration"] },
      timeoutMs: 1_200_000,
    });
    expect(answer).toEqual({ action: "decline" });
    expect(poster.post.mock.calls[0]![0].text).toContain("duration");
    await expect(
      settleElicitationClick({ requestId: "req-4", decision: "allow", actor: { id: "U1" } }),
    ).resolves.toBeUndefined();
  });

  it("declines what nobody answers before the deadline", async () => {
    vi.useFakeTimers();
    try {
      const poster = posterStub();
      bindElicitationCards("slack", poster);
      connectElicitationCards({ findAgentExecutionByDaemonAgent: async () => execution() });

      const answer = handleElicitationRequest({
        daemonId: "daemon-1",
        requestId: "req-5",
        agentId: "agent-1",
        server: "luckymaker-prod",
        tool: "lm_prod_exec",
        message: "Run it?",
        requestedSchema: {},
        timeoutMs: 1_200_000,
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(poster.post).toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(600_000);
      await expect(answer).resolves.toEqual({ action: "decline" });
      expect(poster.update).toHaveBeenCalledWith(
        expect.objectContaining({ line: "Expirou sem resposta" }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("declines when the agent belongs to no execution", async () => {
    bindElicitationCards("slack", posterStub());
    connectElicitationCards({ findAgentExecutionByDaemonAgent: async () => undefined });
    await expect(
      handleElicitationRequest({
        daemonId: "daemon-1",
        requestId: "req-6",
        agentId: "unknown",
        server: "local",
        tool: null,
        message: "confirm",
        requestedSchema: {},
        timeoutMs: 60_000,
      }),
    ).resolves.toEqual({ action: "decline" });
  });

  it("declines in a conversation the Hub cannot draw in", async () => {
    bindElicitationCards("slack", posterStub());
    connectElicitationCards({
      findAgentExecutionByDaemonAgent: async () =>
        execution({ outputContext: { provider: "discord" } }),
    });
    await expect(
      handleElicitationRequest({
        daemonId: "daemon-1",
        requestId: "req-7",
        agentId: "agent-1",
        server: "local",
        tool: null,
        message: "confirm",
        requestedSchema: {},
        timeoutMs: 60_000,
      }),
    ).resolves.toEqual({ action: "decline" });
  });
});
