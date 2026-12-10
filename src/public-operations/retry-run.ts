import type { Database } from "../db/types.js";
import type { TriggerHandler } from "../triggers/index.js";
import type { PublicOperationCapabilities, RetryRunInput, RetryRunResult } from "./types.js";

/** The three database calls a retry needs. */
export interface RetryRunStore {
  findProviderEventReceiptByDeliveryId: Database["findProviderEventReceiptByDeliveryId"];
  /** Only the outcome and status of each run matter to the guard. */
  findTriggerRunsByProviderEventReceiptId(
    providerEventReceiptId: string,
  ): Promise<readonly { outcome: string; status: string }[]>;
  acceptSlackEvent: Database["acceptSlackEvent"];
}

/** Sources a Slack run starts from. Anything else has no stored thread to start over from. */
const REPLAYABLE_SOURCES: ReadonlySet<string> = new Set(["slack.message", "slack.mention"]);

/**
 * Starts a run over from the Slack event that began it.
 *
 * The stored event is accepted again under a new delivery id, so the receipt store does not
 * treat it as a duplicate, and the dispatcher routes it like a message that has just arrived:
 * it re-reads the thread, matches the triggers that are active now, and opens a new execution.
 * Nothing is posted to Slack from here, and no run, receipt or execution of the original is
 * changed.
 *
 * It refuses a run that is still going, because two executions on one thread would answer each
 * other, and a run that already succeeded unless the caller says `force`.
 *
 * @param database - Receipt and run store
 * @param dispatch - The handler every trigger source hands accepted events to
 * @param now - Clock, for the new delivery id
 * @returns The `retryRun` capability for the public operations
 */
export function createRetryRun(
  database: RetryRunStore,
  dispatch: TriggerHandler,
  now: () => Date = () => new Date(),
): NonNullable<PublicOperationCapabilities["retryRun"]> {
  return async function retryRun(
    input: { organizationId: string } & RetryRunInput,
  ): Promise<RetryRunResult> {
    const receipt = await database.findProviderEventReceiptByDeliveryId(
      input.deliveryId,
      input.organizationId,
    );
    if (receipt === undefined) return { status: "receipt_not_found" };
    if (
      receipt.provider !== "slack" ||
      !REPLAYABLE_SOURCES.has(receipt.source) ||
      receipt.resourceId === null
    ) {
      return { status: "unsupported_event" };
    }
    const runs = await database.findTriggerRunsByProviderEventReceiptId(receipt.id);
    if (runs.some((run) => run.outcome === "accepted" && run.status === "running")) {
      return { status: "run_in_progress" };
    }
    if (
      input.force !== true &&
      runs.some((run) => run.outcome === "accepted" && run.status === "succeeded")
    ) {
      return { status: "already_succeeded" };
    }

    const retryDeliveryId = `${input.deliveryId}-retry-${String(now().getTime())}`;
    const acceptance = await database.acceptSlackEvent({
      teamId: receipt.resourceId,
      deliveryId: retryDeliveryId,
      signatureHash: null,
      providerApplicationId: receipt.providerApplicationId,
      providerConfigurationVersion: receipt.providerConfigurationVersion,
      source: receipt.source,
      payload: receipt.payload,
      receivedAt: now(),
    });
    if (acceptance.status === "dropped") {
      return { status: "retry_dropped", reason: acceptance.reason };
    }
    if (acceptance.status === "duplicate") {
      return { status: "run_in_progress" };
    }
    await Promise.all(acceptance.events.map((event) => dispatch(event)));
    return {
      status: "retried",
      deliveryId: input.deliveryId,
      retryDeliveryId,
      providerEventReceiptId: acceptance.receiptId,
    };
  };
}
