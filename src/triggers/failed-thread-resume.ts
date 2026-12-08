import type { AcceptedTriggerRunRecord, TriggerRunRecord } from "../db/types.js";
import type { JsonPrimitive } from "../config/compiler.js";

/**
 * When a person may reopen a thread whose last run died.
 *
 * All of these have to be true:
 * - the message is from a person, not a bot and not an edit (`message_changed` and other subtypes)
 * - `file_share` still counts, because that is a person sending a file
 * - the text is not blank
 * - the latest run stored for this conversation was accepted and ended `failed` or `timed_out`
 * - that run's trigger still exists on the current configuration
 *
 * A bot message never qualifies, including the card the app itself posted in the thread.
 * A thread whose latest run is still running does not open a second case.
 * The reply does not have to mention the bot and does not have to match the trigger text.
 */

export function isHumanThreadResume(signal: {
  fromBot?: boolean | undefined;
  subtype?: string | undefined;
  text: string;
}): boolean {
  if (signal.fromBot === true) return false;
  if (signal.subtype !== undefined && signal.subtype !== "file_share") return false;
  return signal.text.trim().length > 0;
}

export function isResumableFailedRun(
  run: TriggerRunRecord | undefined,
): run is AcceptedTriggerRunRecord {
  if (run === undefined || run.outcome !== "accepted") return false;
  if (run.status === "running" || run.status === "succeeded") return false;
  return run.status === "failed" || run.status === "timed_out";
}

/** Inputs copied onto the resumed run. A nested value is left behind. */
export function reusableRunInputs(
  value: unknown,
): Readonly<Record<string, JsonPrimitive>> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const inputs: Record<string, JsonPrimitive> = {};
  for (const [key, item] of Object.entries(value)) {
    const primitive = jsonPrimitive(item);
    if (primitive === undefined) return undefined;
    inputs[key] = primitive;
  }
  return inputs;
}

function jsonPrimitive(item: unknown): JsonPrimitive | undefined {
  if (
    item === null ||
    typeof item === "string" ||
    typeof item === "number" ||
    typeof item === "boolean"
  ) {
    return item;
  }
  return undefined;
}
