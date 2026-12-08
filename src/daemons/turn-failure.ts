/**
 * Who retries a turn that produced no token.
 *
 * The daemon owns the silent retries. It emits `turn_retrying` while it tries
 * again, and the final `turn_failed` sets `retryOwned`. The Hub must not submit
 * that prompt a second time.
 *
 * A daemon that does not know this retry omits `retryOwned` and fails on the
 * first miss. The Hub may submit the stored launch prompt once, and only for
 * this failure. Any other `turn_failed` does not fail the run: the idle deadline
 * refreshes, and a later turn or the authenticated completion can still finish it.
 */

export function daemonOwnsTurnRetry(event: { retryOwned?: boolean | undefined }): boolean {
  return event.retryOwned === true;
}

export function isSilentFirstResponseFailure(event: {
  code?: string | undefined;
  error: string;
}): boolean {
  return (
    event.code === "first_response_timeout" || event.error.startsWith("No model response within ")
  );
}
