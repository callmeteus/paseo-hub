import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { BurstGate, type BurstConfig } from "./burst-gate.js";

const config: BurstConfig = { threshold: 3, windowMs: 10_000, quietMs: 30_000 };

function clock(start = "2026-12-23T12:00:00.000Z") {
  let current = new Date(start).getTime();
  return {
    now: () => new Date(current),
    advance: (ms: number) => {
      current += ms;
    },
  };
}

describe("burst gate", () => {
  it("stays normal below the threshold and starts when the threshold is reached", () => {
    const time = clock();
    const gate = new BurstGate(time.now);

    assert.deepEqual(gate.decide("org:alert", config), { kind: "normal" });
    time.advance(1_000);
    assert.deepEqual(gate.decide("org:alert", config), { kind: "normal" });
    time.advance(1_000);
    assert.deepEqual(gate.decide("org:alert", config), {
      kind: "start",
      burst: { events: 3, since: "2026-12-23T12:00:00.000Z" },
    });
  });

  it("suppresses events inside quiet and extends the quiet window", () => {
    const time = clock();
    const gate = new BurstGate(time.now);

    gate.decide("org:alert", config);
    gate.decide("org:alert", config);
    gate.decide("org:alert", config);

    time.advance(25_000);
    assert.deepEqual(gate.decide("org:alert", config), { kind: "suppressed" });
    time.advance(25_000);
    assert.deepEqual(gate.decide("org:alert", config), { kind: "suppressed" });
  });

  it("starts a fresh window after more than quiet has passed", () => {
    const time = clock();
    const gate = new BurstGate(time.now);

    gate.decide("org:alert", config);
    gate.decide("org:alert", config);
    gate.decide("org:alert", config);
    time.advance(30_000);
    assert.deepEqual(gate.decide("org:alert", config), { kind: "suppressed" });
    time.advance(30_001);
    assert.deepEqual(gate.decide("org:alert", config), { kind: "normal" });
    time.advance(1_000);
    assert.deepEqual(gate.decide("org:alert", config), { kind: "normal" });
    time.advance(1_000);
    assert.deepEqual(gate.decide("org:alert", config), {
      kind: "start",
      burst: { events: 3, since: "2026-12-23T12:01:00.001Z" },
    });
  });

  it("drops timestamps older than the window", () => {
    const time = clock();
    const gate = new BurstGate(time.now);

    assert.deepEqual(gate.decide("org:alert", config), { kind: "normal" });
    assert.deepEqual(gate.decide("org:alert", config), { kind: "normal" });
    time.advance(10_001);
    assert.deepEqual(gate.decide("org:alert", config), { kind: "normal" });
  });

  it("keeps separate keys independent", () => {
    const time = clock();
    const gate = new BurstGate(time.now);

    gate.decide("org-one:alert", config);
    gate.decide("org-one:alert", config);
    gate.decide("org-one:alert", config);
    time.advance(1_000);

    assert.deepEqual(gate.decide("org-one:alert", config), { kind: "suppressed" });
    assert.deepEqual(gate.decide("org-two:alert", config), { kind: "normal" });
    assert.deepEqual(gate.decide("org-two:other", config), { kind: "normal" });
  });
});
