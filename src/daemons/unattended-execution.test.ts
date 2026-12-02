import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { message } from "../i18n/messages.js";
import { executionProviderOptions, promptDeliveredToAgent } from "./unattended-execution.js";

describe("unattended executions", () => {
  it("denies OpenCode's question tool unless the trigger allows it", () => {
    assert.deepEqual(executionProviderOptions({ provider: "opencode" }), {
      permission: { question: "deny" },
    });
    assert.deepEqual(
      executionProviderOptions({
        provider: "opencode",
        options: { permission: { question: "allow" } },
      }),
      { permission: { question: "allow" } },
    );
    assert.deepEqual(
      executionProviderOptions({ provider: "opencode", options: { permission: "allow" } }),
      { permission: "allow" },
    );
    assert.equal(
      executionProviderOptions({ provider: "opencode", allowQuestions: true }),
      undefined,
    );
    assert.deepEqual(
      executionProviderOptions({
        provider: "opencode",
        allowQuestions: true,
        options: { permission: { question: "deny" } },
      }),
      { permission: { question: "deny" } },
    );
  });

  it("removes Claude's question tool and leaves other providers' options alone", () => {
    assert.deepEqual(
      executionProviderOptions({
        provider: "claude",
        options: { disallowedTools: ["WebFetch"], effort: "high" },
      }),
      { disallowedTools: ["WebFetch", "AskUserQuestion"], effort: "high" },
    );
    assert.deepEqual(
      executionProviderOptions({
        provider: "claude",
        options: { effort: "high" },
        deniedTools: ["Bash"],
      }),
      { disallowedTools: ["Bash", "AskUserQuestion"], effort: "high" },
    );
    const codex = {
      sandbox_workspace_write: { writable_roots: ["/tmp"], network_access: false },
    };
    assert.deepEqual(executionProviderOptions({ provider: "codex", options: codex }), codex);
  });

  it("tells the agent to ask in the origin conversation and end the turn", () => {
    const delivered = promptDeliveredToAgent({ prompt: "Reply pong." });
    assert.match(delivered, /Hub reply tool/u);
    assert.match(delivered, /end your turn/u);
    assert.equal(delivered.endsWith("Reply pong."), true);
    assert.equal(
      promptDeliveredToAgent({
        prompt: "Reply pong.",
        providerOptions: { permission: { question: "allow" } },
      }),
      "Reply pong.",
    );
    assert.match(
      promptDeliveredToAgent({ prompt: "Reply pong.", provider: "codex" }),
      /Hub reply tool/u,
    );
    assert.equal(
      promptDeliveredToAgent({ prompt: "Reply pong.", allowQuestions: true }),
      "Reply pong.",
    );
    const continued = promptDeliveredToAgent({
      prompt: "Reply pong.",
      executionId: "exec-1",
      hasContinuation: true,
      continuationKey: "conversation",
    });
    assert.match(continued, /resumes this same agent/u);
    assert.match(continued, /Hub execution: exec-1/u);
    assert.notEqual(
      message("en", "agent.question.unattended"),
      message("pt-BR", "agent.question.unattended"),
    );
    assert.match(message("pt-BR", "agent.question.unattended"), /ferramenta de resposta do Hub/u);
  });
});
