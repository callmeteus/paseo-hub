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

const card = {
  title: "Run hostname on prod-1?",
  body: "The service comes back up.",
  details: "uptime\n\nTool server: prod\nTool: remote_exec",
  detailsLabel: "Technical details",
  showDetailsLabel: "Technical details",
  hideDetailsLabel: "Hide details",
  allowLabel: "Liberar",
  declineLabel: "Recusar",
  requestId: "req-1",
};

describe("Slack elicitation cards", () => {
  it("shows the lay summary and keeps the command behind a button", () => {
    const blocks = slackElicitationBlocks(card);
    assert.deepEqual(
      blocks.map((block) => block["type"]),
      ["section", "actions"],
    );
    assert.match(JSON.stringify(blocks[0]), /\*Run hostname on prod-1\?\*/);
    assert.match(JSON.stringify(blocks[0]), /The service comes back up/);
    assert.doesNotMatch(JSON.stringify(blocks[0]), /remote_exec/);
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
        ["paseo_elicit_details", { type: "plain_text", text: "Technical details" }, "req-1"],
      ],
    );
  });

  it("opens the command when the details button was pressed", () => {
    const blocks = slackElicitationBlocks({ ...card, expanded: true });
    assert.equal(blocks[1]?.["type"], "section");
    assert.match(JSON.stringify(blocks[1]), /remote_exec/);
    assert.match(JSON.stringify(blocks[2]), /paseo_elicit_details/);
    assert.match(JSON.stringify(blocks[2]), /Hide details/);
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
    assert.deepEqual(
      slackElicitationAction({ action_id: "paseo_elicit_details", value: "req-1" }),
      { requestId: "req-1", decision: "details" },
    );
    assert.equal(slackElicitationAction({ action_id: "paseo_choice_0", value: "ship" }), undefined);
    assert.equal(slackElicitationAction({ action_id: "paseo_elicit_allow" }), undefined);
  });

  it("replaces the buttons with the outcome line", () => {
    const blocks = slackSettledBlocks(
      { title: "Run it?", body: "The service comes back up." },
      "<@U1> liberou",
    );
    assert.match(JSON.stringify(blocks), /The service comes back up/);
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
      ...card,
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
      title: "Run it?",
      body: "",
      line: "<@U1> liberou",
    });
  });
});
