export interface BurstConfig {
  threshold: number;
  windowMs: number;
  quietMs: number;
}

/** Marker stored on the run that started a burst. */
export interface TriggerRunBurst {
  events: number;
  since: string;
}

export type BurstDecision =
  | { kind: "normal" }
  | { kind: "start"; burst: TriggerRunBurst }
  | { kind: "suppressed" };

interface BurstState {
  timestamps: number[];
  burstLastEventAt: number | null;
  burstStartedAt: number | null;
}

/**
 * Detects an event storm per trigger key and suppresses the rest of it.
 *
 * The state is in memory and decisions are synchronous, so concurrent events
 * for one key are ordered exactly as if they arrived one after another.
 */
export class BurstGate {
  private readonly states = new Map<string, BurstState>();

  constructor(private readonly now: () => Date = () => new Date()) {}

  decide(key: string, config: BurstConfig): BurstDecision {
    const now = this.now().getTime();
    let state = this.states.get(key);
    if (state === undefined) {
      state = { timestamps: [], burstLastEventAt: null, burstStartedAt: null };
      this.states.set(key, state);
    }
    if (state.burstLastEventAt !== null && now - state.burstLastEventAt > config.quietMs) {
      state.burstLastEventAt = null;
      state.burstStartedAt = null;
      state.timestamps = [];
    }
    const cutoff = now - config.windowMs;
    state.timestamps = state.timestamps.filter((timestamp) => timestamp >= cutoff);
    state.timestamps.push(now);
    if (state.burstLastEventAt === null) {
      if (state.timestamps.length < config.threshold) return { kind: "normal" };
      return this.startBurst(state, now);
    }
    state.burstLastEventAt = now;
    if (
      state.timestamps.length >= config.threshold &&
      now - state.burstStartedAt! >= config.quietMs
    ) {
      return this.startBurst(state, now);
    }
    return { kind: "suppressed" };
  }

  private startBurst(state: BurstState, now: number): BurstDecision {
    const events = state.timestamps.length;
    const since = new Date(state.timestamps[0]!).toISOString();
    state.timestamps = [];
    state.burstStartedAt = now;
    state.burstLastEventAt = now;
    return { kind: "start", burst: { events, since } };
  }
}
