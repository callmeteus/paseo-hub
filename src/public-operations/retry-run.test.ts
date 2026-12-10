import assert from "node:assert/strict";
import { describe, it } from "vitest";
import type {
  DurableProviderEvent,
  ProviderEventAcceptance,
  ProviderEventReceiptRecord,
} from "../db/types.js";
import { createRetryRun, type RetryRunStore } from "./retry-run.js";

const ORGANIZATION = "org-1";
/** SUP-0053: the triage message that ended with no answer when its session was lost. */
const SUP_0053 = "slack-C0BA6DKUQJJ-1796925040.541809";
const NOW = new Date("2026-12-10T19:30:00.000Z");

function receipt(overrides: Partial<ProviderEventReceiptRecord> = {}): ProviderEventReceiptRecord {
  return {
    id: "receipt-1",
    organizationId: ORGANIZATION,
    provider: "slack",
    connectionId: null,
    resourceId: "T0959U3JJTB",
    deliveryId: SUP_0053,
    signatureHash: "original-signature",
    providerApplicationId: "A-app",
    providerConfigurationVersion: 7,
    source: "slack.message",
    repo: null,
    payload: { channelId: "C0BA6DKUQJJ", messageTs: "1796925040.541809", text: "SUP-0053" },
    receivedAt: new Date("2026-12-10T17:50:40.000Z"),
    droppedReason: null,
    acceptedRoutes: null,
    ...overrides,
  };
}

function run(status: "running" | "succeeded" | "failed") {
  return { outcome: "accepted", status };
}

function durableEvent(providerEventReceiptId: string): DurableProviderEvent {
  return {
    providerEventReceiptId,
    organizationId: ORGANIZATION,
    projectId: "project-1",
    configurationRevisionId: "revision-1",
    deliveryId: `${SUP_0053}-retry`,
    source: "slack.message",
    payload: {},
    receivedAt: NOW,
    connectionId: null,
    resourceId: "T0959U3JJTB",
  };
}

function fixture(options: {
  stored?: ProviderEventReceiptRecord | undefined;
  runs?: { outcome: string; status: string }[];
  acceptance?: ProviderEventAcceptance;
}) {
  const accepted: Parameters<RetryRunStore["acceptSlackEvent"]>[0][] = [];
  const dispatched: DurableProviderEvent[] = [];
  const store: RetryRunStore = {
    findProviderEventReceiptByDeliveryId: (_id, organizationId) =>
      Promise.resolve(organizationId === ORGANIZATION ? options.stored : undefined),
    findTriggerRunsByProviderEventReceiptId: () => Promise.resolve(options.runs ?? []),
    acceptSlackEvent: (input) => {
      accepted.push(input);
      return Promise.resolve(
        options.acceptance ?? {
          status: "accepted",
          receiptId: "receipt-2",
          events: [durableEvent("receipt-2")],
        },
      );
    },
  };
  const retry = createRetryRun(
    store,
    (event) => {
      dispatched.push(event);
      return Promise.resolve();
    },
    () => NOW,
  );
  return { retry, accepted, dispatched };
}

describe("retryRun", () => {
  it("accepts the stored event again under a new delivery and dispatches it", async () => {
    const { retry, accepted, dispatched } = fixture({ stored: receipt(), runs: [run("failed")] });

    const result = await retry({ organizationId: ORGANIZATION, deliveryId: SUP_0053 });

    assert.deepEqual(result, {
      status: "retried",
      deliveryId: SUP_0053,
      retryDeliveryId: `${SUP_0053}-retry-${String(NOW.getTime())}`,
      providerEventReceiptId: "receipt-2",
    });
    assert.equal(accepted.length, 1);
    assert.equal(accepted[0]?.teamId, "T0959U3JJTB");
    assert.equal(accepted[0]?.source, "slack.message");
    assert.equal(accepted[0]?.signatureHash, null);
    assert.deepEqual(accepted[0]?.payload, receipt().payload);
    assert.equal(dispatched.length, 1);
  });

  it("refuses a run that is still going, so two executions never share a thread", async () => {
    const { retry, accepted, dispatched } = fixture({
      stored: receipt(),
      runs: [run("failed"), run("running")],
    });
    const result = await retry({ organizationId: ORGANIZATION, deliveryId: SUP_0053 });
    assert.deepEqual(result, { status: "run_in_progress" });
    assert.equal(accepted.length + dispatched.length, 0);
  });

  it("refuses a run that already succeeded unless the caller forces it", async () => {
    const { retry, accepted } = fixture({ stored: receipt(), runs: [run("succeeded")] });
    assert.deepEqual(await retry({ organizationId: ORGANIZATION, deliveryId: SUP_0053 }), {
      status: "already_succeeded",
    });
    assert.equal(accepted.length, 0);
    const forced = await retry({ organizationId: ORGANIZATION, deliveryId: SUP_0053, force: true });
    assert.equal(forced.status, "retried");
    assert.equal(accepted.length, 1);
  });

  it("does not find an event of another organization", async () => {
    const { retry } = fixture({ stored: receipt() });
    assert.deepEqual(await retry({ organizationId: "org-2", deliveryId: SUP_0053 }), {
      status: "receipt_not_found",
    });
  });

  it("only replays a Slack message or mention", async () => {
    for (const stored of [
      receipt({ provider: "github" }),
      receipt({ source: "slack.thread_signal" }),
      receipt({ resourceId: null }),
    ]) {
      const { retry } = fixture({ stored });
      assert.deepEqual(await retry({ organizationId: ORGANIZATION, deliveryId: SUP_0053 }), {
        status: "unsupported_event",
      });
    }
  });

  it("reports a replay the triggers dropped, and a duplicate as still running", async () => {
    const dropped = fixture({
      stored: receipt(),
      acceptance: { status: "dropped", receiptId: "receipt-3", reason: "no_trigger_for_source" },
    });
    assert.deepEqual(await dropped.retry({ organizationId: ORGANIZATION, deliveryId: SUP_0053 }), {
      status: "retry_dropped",
      reason: "no_trigger_for_source",
    });
    const duplicate = fixture({
      stored: receipt(),
      acceptance: { status: "duplicate", receiptId: "receipt-2" },
    });
    assert.deepEqual(
      await duplicate.retry({ organizationId: ORGANIZATION, deliveryId: SUP_0053 }),
      { status: "run_in_progress" },
    );
  });
});
