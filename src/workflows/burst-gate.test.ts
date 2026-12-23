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

  it("starts another burst run for a new wave once quiet has passed since the burst start", () => {
    const time = clock("2026-12-23T04:46:20.000Z");
    const gate = new BurstGate(time.now);
    const storm: BurstConfig = { threshold: 5, windowMs: 120_000, quietMs: 900_000 };
    const decide = () => gate.decide("org:alert", storm);

    for (let index = 0; index < 4; index += 1) {
      assert.deepEqual(decide(), { kind: "normal" });
      time.advance(10_000);
    }
    assert.deepEqual(decide(), {
      kind: "start",
      burst: { events: 5, since: "2026-12-23T04:46:20.000Z" },
    });

    time.advance(6 * 60_000); // 04:53:00
    assert.deepEqual(decide(), { kind: "suppressed" });

    time.advance(9 * 60_000); // 05:02:00
    for (let index = 0; index < 20; index += 1) {
      if (index === 4) {
        assert.deepEqual(decide(), {
          kind: "start",
          burst: { events: 5, since: "2026-12-23T05:02:00.000Z" },
        });
      } else {
        assert.deepEqual(decide(), { kind: "suppressed" });
      }
      time.advance(5_000);
    }

    time.advance(11 * 60_000 + 20_000); // 05:15:00
    assert.deepEqual(decide(), { kind: "suppressed" });

    time.advance(7 * 60_000); // 05:22:00
    for (let index = 0; index < 20; index += 1) {
      if (index === 4) {
        assert.deepEqual(decide(), {
          kind: "start",
          burst: { events: 5, since: "2026-12-23T05:22:00.000Z" },
        });
      } else {
        assert.deepEqual(decide(), { kind: "suppressed" });
      }
      time.advance(5_000);
    }
  });

  it("keeps a wave suppressed when it arrives less than quiet after the burst start", () => {
    const time = clock();
    const gate = new BurstGate(time.now);
    const storm: BurstConfig = { threshold: 5, windowMs: 120_000, quietMs: 900_000 };

    for (let index = 0; index < 4; index += 1) {
      assert.deepEqual(gate.decide("org:alert", storm), { kind: "normal" });
    }
    assert.equal(gate.decide("org:alert", storm).kind, "start");

    time.advance(10 * 60_000);
    for (let index = 0; index < 20; index += 1) {
      assert.deepEqual(gate.decide("org:alert", storm), { kind: "suppressed" });
    }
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
