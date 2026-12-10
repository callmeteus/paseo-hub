import { setTimeout as delay } from "node:timers/promises";
import { reportFailure, type FailureContext } from "./failures/index.js";
import { logger } from "./logger.js";

/** Waits before the first retries; after the last entry the steady interval applies. */
export const STARTUP_RETRY_DELAYS_MS: readonly number[] = [5_000, 15_000, 30_000, 60_000];
/** Interval between retries once the backoff steps are used up. */
export const STARTUP_RETRY_STEADY_INTERVAL_MS = 5 * 60_000;

const TRANSIENT_CODES = new Set([
  "ETIMEDOUT",
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "EPIPE",
  "ENOTFOUND",
  "EAI_AGAIN",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
  // Failure reasons the provider verifiers and clients already use.
  "network",
  "timeout",
  "upstreamUnavailable",
  "rateLimited",
]);

/**
 * Whether a startup activation failure is worth retrying without an operator.
 *
 * Transport errors (timeouts, resets, DNS), rate limits and 5xx answers pass. A rejected
 * credential (401, 403), a missing resource or a bad declaration does not: retrying cannot fix
 * those, and hammering a provider with a wrong token risks locking the bot out.
 *
 * Walks the `cause` chain and aggregate errors, because `fetch` hides the socket error
 * (`ETIMEDOUT`) one or two levels below the `TypeError` it throws.
 *
 * @param error - The failure an activation reported
 * @returns True when a later attempt may succeed on its own
 */
export function isTransientStartupError(error: unknown): boolean {
  const seen = new Set<unknown>();
  const visit = (value: unknown): boolean => {
    if (typeof value !== "object" || value === null || seen.has(value)) return false;
    seen.add(value);
    const status: unknown = Reflect.get(value, "status") ?? Reflect.get(value, "safeStatus");
    if (typeof status === "number") {
      // An explicit HTTP answer decides: 5xx and 429 retry, every other status is final.
      return status >= 500 || status === 429;
    }
    for (const key of ["code", "reason"]) {
      const code: unknown = Reflect.get(value, key);
      if (typeof code === "string" && TRANSIENT_CODES.has(code)) return true;
    }
    const name: unknown = Reflect.get(value, "name");
    if (name === "AbortError" || name === "TimeoutError") return true;
    const errors: unknown = Reflect.get(value, "errors");
    if (Array.isArray(errors) && errors.some(visit)) return true;
    return visit(Reflect.get(value, "cause"));
  };
  return visit(error);
}

export interface StartupRetryOptions<F extends { error: unknown }> {
  /** Failures from the first boot attempt. Non-transient ones are ignored here: the caller reports them. */
  failures: readonly F[];
  /** Stable identity of a failure across attempts, e.g. the provider or provider + resource. */
  key: (failure: F) => string;
  /** Log context for a failure; `operation` is the base name, `.retry` is appended. */
  context: (failure: F) => FailureContext;
  /** Runs the activation again for these failures only and returns the ones that still fail. */
  retry: (failures: readonly F[]) => Promise<readonly F[]>;
  /** Replaced by tests so no real time passes. */
  sleep?: (ms: number) => Promise<void>;
  delaysMs?: readonly number[];
  steadyIntervalMs?: number;
}

export interface StartupRetryHandle {
  /** Stops waiting and attempting; safe to call twice. */
  stop(): void;
  /** Settles when every failure recovered, turned permanent, or the handle was stopped. */
  readonly done: Promise<void>;
}

/**
 * Retries transient startup activation failures in the background with backoff.
 *
 * The Hub keeps serving while it retries: nothing here throws into the boot path, and the
 * loop ends on its own when every failure recovered or turned into a permanent one. Each
 * attempt is logged through `reportFailure`, and a recovery is logged as info.
 *
 * @param options - First failures, how to retry them and how to log them
 * @returns A handle to stop the loop when the Hub shuts down
 */
export function retryTransientStartupFailures<F extends { error: unknown }>(
  options: StartupRetryOptions<F>,
): StartupRetryHandle {
  const shutdown = new AbortController();
  // `ref: false` keeps a pending retry from holding a shutting-down process alive, and the
  // signal wakes the wait immediately on stop.
  const sleep =
    options.sleep ??
    ((ms: number) =>
      delay(ms, undefined, { signal: shutdown.signal, ref: false }).catch(() => undefined));
  const delays = options.delaysMs ?? STARTUP_RETRY_DELAYS_MS;
  const steady = options.steadyIntervalMs ?? STARTUP_RETRY_STEADY_INTERVAL_MS;

  const run = async (): Promise<void> => {
    let pending = options.failures.filter((failure) => isTransientStartupError(failure.error));
    for (let attempt = 1; pending.length > 0 && !shutdown.signal.aborted; attempt += 1) {
      const waitMs = delays[attempt - 1] ?? steady;
      for (const failure of pending) {
        logger.warn(
          { ...options.context(failure), attempt, retryInMs: waitMs },
          "startup activation failed with a transient error; retrying without a restart",
        );
      }
      await sleep(waitMs);
      if (shutdown.signal.aborted) return;
      let remaining: readonly F[];
      try {
        remaining = await options.retry(pending);
      } catch (error) {
        // The retry callback itself broke. Report it once and keep the old failures pending.
        reportFailure(error, {
          operation: "startup_retry.attempt",
          component: "startup_retry",
        });
        continue;
      }
      const stillFailing = new Set(remaining.map(options.key));
      for (const failure of pending) {
        if (!stillFailing.has(options.key(failure))) {
          logger.info(
            { ...options.context(failure), attempt },
            "startup activation recovered after retry",
          );
        }
      }
      const next: F[] = [];
      for (const failure of remaining) {
        const context = options.context(failure);
        reportFailure(failure.error, {
          ...context,
          operation: `${context.operation}.retry`,
        });
        // A credential error that appears mid-retry is final: it is logged above and dropped.
        if (isTransientStartupError(failure.error)) next.push(failure);
      }
      pending = next;
    }
  };

  const done = run().catch((error: unknown) => {
    reportFailure(error, {
      operation: "startup_retry.loop",
      component: "startup_retry",
    });
  });
  return {
    stop() {
      shutdown.abort();
    },
    done,
  };
}
