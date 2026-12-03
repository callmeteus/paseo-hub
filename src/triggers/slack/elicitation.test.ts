import assert from "node:assert/strict";
import { describe, it } from "vitest";
import {
  slackElicitationAction,
  slackElicitationBlocks,
  slackElicitationPoster,
  slackSettledBlocks,
} from "./elicitation.js";
import type { SlackBotClient } from "./client.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const slackTarget = {
  provider: "slack" as const,
  organizationId: "org-1",
  teamId: "T1",
  channelId: "C1",
  threadTs: "111.1",
};

describe("Slack elicitation cards", () => {
  it("puts the confirmation and two buttons in one card", () => {
    const blocks = slackElicitationBlocks({
      text: "Run `hostname` on prod-1?\n\nTool server: prod",
      allowLabel: "Liberar",
      declineLabel: "Recusar",
      requestId: "req-1",
    });
    assert.deepEqual(
      blocks.map((block) => block["type"]),
      ["section", "actions"],
    );
    const actions = blocks[1];
    assert.ok(isRecord(actions));
    const elements = actions["elements"];
    assert.ok(Array.isArray(elements));
    assert.deepEqual(
      elements.map((element) => {
        assert.ok(isRecord(element));
        return [element["action_id"], element["text"], element["value"]];
      }),
      [
        ["paseo_elicit_allow", { type: "plain_text", text: "Liberar" }, "req-1"],
        ["paseo_elicit_decline", { type: "plain_text", text: "Recusar" }, "req-1"],
      ],
    );
  });

  it("reads a click back to its request and decision", () => {
    assert.deepEqual(slackElicitationAction({ action_id: "paseo_elicit_allow", value: "req-1" }), {
      requestId: "req-1",
      decision: "allow",
    });
    assert.deepEqual(
      slackElicitationAction({ action_id: "paseo_elicit_decline", value: "req-1" }),
      { requestId: "req-1", decision: "decline" },
    );
    assert.equal(slackElicitationAction({ action_id: "paseo_choice_0", value: "ship" }), undefined);
    assert.equal(slackElicitationAction({ action_id: "paseo_elicit_allow" }), undefined);
  });

  it("replaces the buttons with the outcome line", () => {
    const blocks = slackSettledBlocks("Run it?", "<@U1> liberou");
    assert.deepEqual(
      blocks.map((block) => block["type"]),
      ["section", "context"],
    );
    assert.match(JSON.stringify(blocks), /<@U1> liberou/);
    assert.doesNotMatch(JSON.stringify(blocks), /paseo_elicit_/);
  });

  it("posts with the thread and returns the message id to edit later", async () => {
    const calls: Array<Record<string, unknown>> = [];
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const client = {
      sendMessage: (input: Record<string, unknown>) => {
        calls.push(input);
        return Promise.resolve({ ok: true, ts: "900.1" });
      },
    } as unknown as SlackBotClient;

    const posted = await slackElicitationPoster(client).post({
      target: slackTarget,
      text: "Run it?",
      allowLabel: "Liberar",
      declineLabel: "Recusar",
      requestId: "req-1",
    });

    assert.deepEqual(posted, { messageTs: "900.1" });
    assert.equal(calls[0]?.["channelId"], "C1");
    assert.equal(calls[0]?.["threadTs"], "111.1");
  });

  it("answers a click with no card when the update fails, instead of throwing", async () => {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const poster = slackElicitationPoster({
      updateMessage: () => Promise.resolve({ ok: false, error: "cant_update_message" }),
    } as unknown as SlackBotClient);
    await poster.update({
      target: slackTarget,
      messageTs: "900.1",
      text: "Run it?",
      line: "<@U1> liberou",
    });
  });
});
