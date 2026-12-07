import { describe, expect, it } from "vitest";
import { ClockOffset } from "../shell/clock.ts";

describe("ClockOffset (game.now)", () => {
  it("is the device clock until the first sample", () => {
    const c = new ClockOffset();
    expect(c.now(1000)).toBe(1000);
  });

  it("corrects a device clock that runs behind the host", () => {
    const c = new ClockOffset();
    c.sample(10_000, 7_000); // device is 3 s slow (plus zero latency)
    expect(c.now(7_500)).toBe(10_500);
  });

  it("prefers the least-delayed sample and ignores a laggy one", () => {
    const c = new ClockOffset();
    c.sample(10_000, 9_000); // offset +1000
    for (let i = 0; i < 10; i++) c.sample(10_000 + i * 100, 9_000 + i * 100 + 400); // 400 ms in flight
    // Latency only ever makes a sample look smaller; the max survives.
    expect(c.value).toBe(1000);
  });

  it("eases toward a better estimate instead of jumping", () => {
    const c = new ClockOffset();
    c.sample(10_000, 9_200); // +800 (200 ms latency)
    c.sample(11_000, 10_000); // +1000: a faster message arrived
    expect(c.value).toBeGreaterThan(800);
    expect(c.value).toBeLessThan(1000);
    for (let i = 0; i < 20; i++) c.sample(12_000 + i, 11_000 + i);
    expect(Math.round(c.value)).toBe(1000);
  });

  it("resyncs at once when the device clock jumps", () => {
    const c = new ClockOffset();
    c.sample(10_000, 9_000);
    c.sample(20_000, 60_000); // device clock changed by ~40 s
    expect(c.value).toBe(-40_000);
  });
});
