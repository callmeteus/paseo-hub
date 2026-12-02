import { z } from "zod";

const DURATION = /^([1-9][0-9]*)(ms|s|m|h)$/u;
const PERCENT = /^(\d+(?:\.\d+)?)%$/u;
const MAX_DURATION_MS = 24 * 60 * 60_000;

/**
 * How long before the hard deadline the agent is told to deliver.
 *
 * A ratio is a fraction of that execution's max runtime (`0.1` is 10%).
 * A duration is a fixed lead such as 10 minutes.
 */
export type RuntimeWarning =
  | { readonly kind: "ratio"; readonly ratio: number }
  | { readonly kind: "duration"; readonly ms: number };

/** Absent `runtime_warning` means 10% of the execution's max runtime. */
export const DEFAULT_RUNTIME_WARNING: RuntimeWarning = { kind: "ratio", ratio: 0.1 };

export const RUNTIME_WARNING_MESSAGE =
  "runtime_warning must be a duration such as 10m or a percentage such as 10%";

/**
 * Parses an authored `runtime_warning`.
 *
 * @param value - Duration (`10m`) or percentage (`10%`)
 * @returns The lead, or undefined when the text is not a warning
 */
export function parseRuntimeWarning(value: string): RuntimeWarning | undefined {
  const percent = PERCENT.exec(value);
  if (percent !== null) {
    const amount = Number(percent[1]);
    if (!Number.isFinite(amount) || amount <= 0 || amount > 100) return undefined;
    return { kind: "ratio", ratio: amount / 100 };
  }
  const duration = durationMs(value);
  if (duration === undefined) return undefined;
  return { kind: "duration", ms: duration };
}

/** Authored `runtime_warning` string. */
export const RuntimeWarningStringSchema = z
  .string()
  .refine((value) => parseRuntimeWarning(value) !== undefined, {
    message: RUNTIME_WARNING_MESSAGE,
  });

/** The warning stored on a compiled step. */
export const CompiledRuntimeWarningSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("ratio"), ratio: z.number().gt(0).lte(1) }).strict(),
  z
    .object({
      kind: z.literal("duration"),
      ms: z.number().int().positive().max(MAX_DURATION_MS),
    })
    .strict(),
]);

/**
 * Milliseconds from `now` until the warning should be sent.
 *
 * @param input - Clock, the execution window, and the authored warning
 * @returns The delay, `0` when the moment has passed but the deadline has not,
 *   or undefined when the lead does not fit inside the run
 */
export function runtimeWarningDelayMs(input: {
  now: number;
  startedAt: number;
  deadlineAt: number;
  warning?: RuntimeWarning | undefined;
}): number | undefined {
  const warning = input.warning ?? DEFAULT_RUNTIME_WARNING;
  // The start and the clock can disagree. The window is never larger than the
  // time from the earlier of the two, so a warning still fits before the deadline.
  const origin = Math.min(input.startedAt, input.now);
  const windowMs = input.deadlineAt - origin;
  if (windowMs <= 0) return undefined;
  const leadMs = warning.kind === "ratio" ? Math.floor(windowMs * warning.ratio) : warning.ms;
  if (leadMs <= 0 || leadMs >= windowMs) return undefined;
  const warnAt = input.deadlineAt - leadMs;
  return Math.max(0, warnAt - input.now);
}

function durationMs(value: string): number | undefined {
  const match = DURATION.exec(value);
  if (match === null) return undefined;
  const amount = Number(match[1]);
  const unit = match[2];
  let multiplier: number;
  if (unit === "ms") multiplier = 1;
  else if (unit === "s") multiplier = 1_000;
  else if (unit === "m") multiplier = 60_000;
  else multiplier = 3_600_000;
  const duration = amount * multiplier;
  if (!Number.isSafeInteger(duration) || duration > MAX_DURATION_MS) return undefined;
  return duration;
}
