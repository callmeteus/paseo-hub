import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { parseRuntimeWarning, runtimeWarningDelayMs } from "./runtime-warning.js";

describe("runtime warning", () => {
  it("parses a duration and a percentage", () => {
    assert.deepEqual(parseRuntimeWarning("10m"), { kind: "duration", ms: 600_000 });
    assert.deepEqual(parseRuntimeWarning("10%"), { kind: "ratio", ratio: 0.1 });
    assert.equal(parseRuntimeWarning("soon"), undefined);
    assert.equal(parseRuntimeWarning("0%"), undefined);
  });

  it("warns after 90% of the window by default", () => {
    assert.equal(runtimeWarningDelayMs({ now: 0, startedAt: 0, deadlineAt: 10_000 }), 9_000);
  });

  it("uses a fixed lead when the trigger asks for one", () => {
    assert.equal(
      runtimeWarningDelayMs({
        now: 0,
        startedAt: 0,
        deadlineAt: 3_600_000,
        warning: { kind: "duration", ms: 600_000 },
      }),
      3_000_000,
    );
  });

  it("skips a lead that does not fit before the deadline", () => {
    assert.equal(
      runtimeWarningDelayMs({
        now: 0,
        startedAt: 0,
        deadlineAt: 60_000,
        warning: { kind: "duration", ms: 600_000 },
      }),
      undefined,
    );
    assert.equal(runtimeWarningDelayMs({ now: 5, startedAt: 5, deadlineAt: 5 }), undefined);
  });

  it("sends immediately once the warning moment has passed", () => {
    assert.equal(runtimeWarningDelayMs({ now: 9_500, startedAt: 0, deadlineAt: 10_000 }), 0);
  });

  it("measures from the clock when the recorded start is later", () => {
    assert.equal(runtimeWarningDelayMs({ now: 0, startedAt: 50_000, deadlineAt: 10_000 }), 9_000);
  });
});
