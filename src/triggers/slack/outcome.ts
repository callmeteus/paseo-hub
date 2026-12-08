import type { JsonValue } from "../../config/compiler.js";
import type { TriggerProviderReactionState } from "../index.js";
import { SlackAgentOutcomeSchema, type SlackAgentOutcome } from "./agent-block.js";

/**
 * Key the declared outcome takes inside the execution's reaction state.
 *
 * The reaction state is the JSON the provider hands back and forth across the
 * execution boundaries, so this is where the outcome survives until the closing
 * reaction is due.
 */
const OUTCOME_KEY = "outcome";

/**
 * The reaction state that records one declared outcome.
 *
 * @param outcome - Outcome the agent declared
 * @returns State the execution keeps until the closing reaction runs
 */
export function outcomeReactionState(outcome: SlackAgentOutcome): JsonValue {
  return { [OUTCOME_KEY]: outcome };
}

/**
 * The outcome an execution declared, when it declared one.
 *
 * A state written by another provider, a malformed value, or no state at all all
 * read as no declaration, which the closing reaction treats as `pending`.
 *
 * @param reactionState - State carried by the execution
 * @returns The declared outcome, or undefined when nothing was declared
 */
export function declaredOutcome(
  reactionState: TriggerProviderReactionState | undefined,
): SlackAgentOutcome | undefined {
  if (typeof reactionState !== "object" || reactionState === null) return undefined;
  if (Array.isArray(reactionState)) return undefined;
  const parsed = SlackAgentOutcomeSchema.safeParse(Reflect.get(reactionState, OUTCOME_KEY));
  return parsed.success ? parsed.data : undefined;
}

/**
 * The outcome a closing reaction stands for.
 *
 * A failed execution is `failed` whatever it declared before it died, and an
 * execution that declared nothing is `pending`. Neither ever reaches `resolved`
 * by default, which is what keeps a check mark from appearing on unfinished work.
 *
 * @param phase - Which boundary is closing the run
 * @param reactionState - State carried by the execution
 * @returns Outcome whose reaction the trigger configured
 */
export function closingOutcome(
  phase: "finish" | "failure",
  reactionState: TriggerProviderReactionState | undefined,
): SlackAgentOutcome {
  if (phase === "failure") return "failed";
  return declaredOutcome(reactionState) ?? "pending";
}
