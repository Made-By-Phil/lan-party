// The clock and timer source behind a game round.
//
// Every clock read and every timer a game makes goes through a Scheduler, so
// the same game code can run against wall-clock time at a party and against a
// fake clock in `validate`, where determinism is checked by replaying a round.

export interface Scheduler {
  /** Epoch milliseconds. */
  now(): number;
  /** Monotonic milliseconds from an arbitrary origin. */
  monotonic(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

/** Wall-clock time and Node timers. What a real party runs on. */
export const realScheduler: Scheduler = {
  now: () => Date.now(),
  monotonic: () => performance.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

interface Pending {
  seq: number;
  due: number;
  fn: () => void;
}

/**
 * A manual clock: time moves only when `advance()` is called, and timers fire
 * in due order (ties in the order they were set). Two runs that make the same
 * calls see exactly the same times.
 */
export class FakeScheduler implements Scheduler {
  private t: number;
  private readonly origin: number;
  private seq = 0;
  private pending = new Map<number, Pending>();

  constructor(startEpochMs = 1_750_000_000_000) {
    this.t = startEpochMs;
    this.origin = startEpochMs;
  }

  now(): number {
    return this.t;
  }

  monotonic(): number {
    return this.t - this.origin;
  }

  setTimeout(fn: () => void, ms: number): unknown {
    const seq = ++this.seq;
    const delay = Number.isFinite(ms) && ms > 0 ? ms : 0;
    this.pending.set(seq, { seq, due: this.t + delay, fn });
    return seq;
  }

  clearTimeout(handle: unknown): void {
    this.pending.delete(handle as number);
  }

  /** Timers still armed. */
  get size(): number {
    return this.pending.size;
  }

  /** Move time forward by `ms`, firing every timer that falls due on the way. */
  advance(ms: number): void {
    const target = this.t + Math.max(0, ms);
    for (;;) {
      let next: Pending | null = null;
      for (const p of this.pending.values()) {
        if (p.due > target) continue;
        if (!next || p.due < next.due || (p.due === next.due && p.seq < next.seq)) next = p;
      }
      if (!next) break;
      this.pending.delete(next.seq);
      this.t = Math.max(this.t, next.due);
      next.fn();
    }
    this.t = target;
  }
}
