import assert from "node:assert/strict";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { HubE2E } from "./harness/index.js";
import { prebuildPaseoArtifacts, resolvePaseoWorktree } from "./harness/source-paseo.js";
import { SLACK_E2E_CHANNEL_ID, SLACK_E2E_OPERATOR_ID } from "./harness/slack-fixture.js";

/**
 * One Hub execution whose MCP server asks for operator confirmation.
 *
 * The daemon must forward that request instead of leaving a question card on a
 * daemon nobody watches, and the person must release it from the thread that
 * started the run.
 */
const enabled = process.env["RUN_HUB_E2E"] === "1";

describe.skipIf(!enabled)("Hub MCP elicitation", () => {
  let harness: HubE2E;

  beforeAll(async () => {
    await prebuildPaseoArtifacts(resolvePaseoWorktree());
  }, 600_000);

  beforeEach(async () => {
    harness = await HubE2E.start();
    await harness.connect();
    await harness.daemonIsConnected();
  }, 120_000);

  afterEach(async () => {
    const shutdown = await harness?.stop();
    assert.ok((shutdown?.durationMs ?? 0) < 10_000);
    assert.deepEqual(shutdown?.leakedProcesses ?? [], []);
  }, 120_000);

  it("posts the confirmation in the thread and continues the call after a release", async () => {
    await harness.installMcpElicitationConfiguration();
    await harness.dispatchTestTrigger("elicit-allow", undefined, "e2e.slack");

    const card = await harness.waitForElicitationCard();
    expect(card.text).toContain("Run `hostname` on prod-1?");
    expect(card.text).toContain("local");
    expect(card.text).toContain("confirm");

    const executionId = await harness.executionForTestTriggerDelivery("elicit-allow");
    await harness.clickElicitationCard({
      channelId: SLACK_E2E_CHANNEL_ID,
      messageTs: card.messageTs,
      requestId: card.requestId,
      decision: "allow",
    });

    const result = await harness.waitForElicitationResult(executionId);
    expect(result["isError"]).toBe(false);
    expect(JSON.parse(String(result["text"]))).toMatchObject({ action: "accept" });

    // The buttons are gone and the line names who released it.
    const update = (await harness.slackCardEvents()).find(
      (record) => record["type"] === "slack_update" && record["messageTs"] === card.messageTs,
    );
    expect(update).toBeDefined();
    expect(JSON.stringify(update?.["blocks"])).toContain(`${SLACK_E2E_OPERATOR_ID}> liberou`);
    expect(JSON.stringify(update?.["blocks"])).not.toContain("paseo_elicit_allow");

    const completed = await harness.waitForExecutionStatus(executionId, "succeeded");
    expect(completed.status).toBe("succeeded");
  }, 180_000);

  it("declines the call when the person refuses", async () => {
    await harness.installMcpElicitationConfiguration();
    await harness.dispatchTestTrigger("elicit-decline", undefined, "e2e.slack");

    const card = await harness.waitForElicitationCard();
    const executionId = await harness.executionForTestTriggerDelivery("elicit-decline");
    await harness.clickElicitationCard({
      channelId: SLACK_E2E_CHANNEL_ID,
      messageTs: card.messageTs,
      requestId: card.requestId,
      decision: "decline",
    });

    const result = await harness.waitForElicitationResult(executionId);
    expect(JSON.parse(String(result["text"]))).toMatchObject({ action: "decline" });
    const update = (await harness.slackCardEvents()).find(
      (record) => record["type"] === "slack_update" && record["messageTs"] === card.messageTs,
    );
    expect(JSON.stringify(update?.["blocks"])).toContain("recusou");
  }, 180_000);

  it("leaves the buttons alone when someone else clicks", async () => {
    await harness.installMcpElicitationConfiguration();
    await harness.dispatchTestTrigger("elicit-stranger", undefined, "e2e.slack");

    const card = await harness.waitForElicitationCard();
    const executionId = await harness.executionForTestTriggerDelivery("elicit-stranger");
    await harness.clickElicitationCard({
      channelId: SLACK_E2E_CHANNEL_ID,
      messageTs: card.messageTs,
      requestId: card.requestId,
      decision: "allow",
      userId: "USOMEONEELSE",
    });

    // The card is untouched and the call is still blocked on the person.
    const cards = await harness.slackCardEvents();
    expect(cards.some((record) => record["type"] === "slack_update")).toBe(false);
    const notice = cards.find((record) => record["type"] === "slack_ephemeral");
    expect(String(notice?.["text"])).toContain("phase-five-operator");

    await harness.clickElicitationCard({
      channelId: SLACK_E2E_CHANNEL_ID,
      messageTs: card.messageTs,
      requestId: card.requestId,
      decision: "allow",
    });
    const result = await harness.waitForElicitationResult(executionId);
    expect(JSON.parse(String(result["text"]))).toMatchObject({ action: "accept" });
  }, 180_000);
});
