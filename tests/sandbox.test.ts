// The v1 game environment (PRD-1 §1, §4): every forbidden global is out of
// reach, every provided global is backed by the host, and a round lets go of
// everything when it ends.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import type { GameResults } from "../src/sdk.ts";
import { buildServerBundle, readGameBundle, type GameDef } from "../src/server/games.ts";
import { GameRunner, type RoundOptions } from "../src/server/runner.ts";
import { FORBIDDEN_GLOBALS, liveGameTimers } from "../src/server/sandbox.ts";
import { FakeScheduler, realScheduler } from "../src/server/scheduler.ts";
import {
  FileStorage,
  MemoryStorage,
  resetGameData,
  STORAGE_QUOTA_BYTES,
  storageFile,
} from "../src/server/storage.ts";

const dir = mkdtempSync(join(tmpdir(), "lp-sandbox-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;

/** Build server source (one file, or several) exactly as the host does. */
async function bundle(files: string | Record<string, string>): Promise<string> {
  const src = join(dir, `g${++n}`);
  const all = typeof files === "string" ? { "server.ts": files } : files;
  for (const [rel, body] of Object.entries(all)) {
    mkdirSync(join(src, rel, ".."), { recursive: true });
    writeFileSync(join(src, rel), body);
  }
  const entry = existsSync(join(src, "server.ts")) ? join(src, "server.ts") : join(src, "server/index.ts");
  const out = join(dir, "build", `g${n}.server.js`);
  await buildServerBundle(entry, out);
  return out;
}

const def = (tickRate = 0): GameDef =>
  ({
    manifest: {
      id: "test/sandbox",
      name: "Sandbox",
      description: "",
      minPlayers: 1,
      maxPlayers: 4,
      teams: "none",
      tickRate,
      displayMode: "device",
      engine: "^1.0.0",
    },
  }) as unknown as GameDef;

interface Round {
  runner: GameRunner;
  clock: FakeScheduler;
  errors: { where: string; err: unknown }[];
  logs: string[];
  broadcasts: number;
  ended: GameResults | null;
  state(): any;
}

const live: GameRunner[] = [];
afterEach(() => {
  for (const r of live.splice(0)) r.stop();
});

async function round(
  src: string | Record<string, string>,
  opts: Partial<RoundOptions> & { tickRate?: number; settings?: Record<string, any> } = {},
): Promise<Round> {
  const built = await bundle(src);
  const clock = (opts.scheduler as FakeScheduler) ?? new FakeScheduler();
  const r: Round = {
    runner: null as unknown as GameRunner,
    clock,
    errors: [],
    logs: [],
    broadcasts: 0,
    ended: null,
    state: () => r.runner.publicState(),
  };
  r.runner = new GameRunner(
    def(opts.tickRate),
    [
      { id: "p1", name: "Ana", teamId: null },
      { id: "p2", name: "Ben", teamId: null },
    ],
    [],
    opts.settings ?? {},
    {
      broadcast: () => r.broadcasts++,
      onEnd: (results) => (r.ended = results),
    },
    {
      bundle: readGameBundle(built),
      seed: opts.seed ?? 42,
      pace: opts.pace,
      storage: opts.storage ?? new MemoryStorage(),
      scheduler: clock,
      onError: (where, err) => r.errors.push({ where, err }),
      log: (level, line) => r.logs.push(`${level}: ${line}`),
    },
  );
  live.push(r.runner);
  r.runner.start();
  return r;
}

const wrap = (body: string) => `export default function create(ctx: any) {
  ${body}
}`;

describe("forbidden globals", () => {
  for (const name of FORBIDDEN_GLOBALS) {
    it(`a static reference to \`${name}\` fails the build, by name`, async () => {
      await expect(
        bundle(wrap(`const x = typeof ${name}; return { onAction() {}, getPublicState() { return { x }; } };`)),
      ).rejects.toThrow(new RegExp(`\`${name}\` is not available to game servers`));
    });

    it(`\`${name}\` reached dynamically throws an error naming it`, async () => {
      const r = await round(
        wrap(`
          const name = ${JSON.stringify(name.split(""))}.join("");
          let msg = "reachable";
          try { (globalThis as any)[name]; } catch (e: any) { msg = e.message; }
          return { onAction() {}, getPublicState() { return { msg }; } };`),
      );
      expect(r.state().msg).toContain(`\`${name}\` is not available to game servers`);
    });
  }

  it("also catches globalThis.process, the 0.x LAN_PARTY_PACE idiom", async () => {
    await expect(
      bundle(wrap(`const p = (globalThis as any).process.env.LAN_PARTY_PACE; return { onAction() {}, getPublicState() { return { p }; } };`)),
    ).rejects.toThrow(/`process` is not available/);
  });

  it("leaves a local variable that happens to share a forbidden name alone", async () => {
    const r = await round(
      wrap(`const process = (s: string) => s.toUpperCase(); const fetch = 3;
            return { onAction() {}, getPublicState() { return { v: process("ok"), fetch }; } };`),
    );
    expect(r.state()).toEqual({ v: "OK", fetch: 3 });
  });

  it("rejects Node built-ins and packages at build time, naming the import", async () => {
    await expect(bundle(`import fs from "node:fs";\n${wrap("return fs as any;")}`)).rejects.toThrow(
      /imports "node:fs" — Node built-ins are not available/,
    );
    await expect(bundle(`import os from "os";\n${wrap("return os as any;")}`)).rejects.toThrow(
      /imports "os" — Node built-ins/,
    );
    await expect(bundle(`import _ from "lodash";\n${wrap("return _ as any;")}`)).rejects.toThrow(
      /imports "lodash" — game servers can import only their own files/,
    );
    await expect(
      bundle(`import { Thumbstick } from "lan-party/sdk/controls";\n${wrap("return Thumbstick as any;")}`),
    ).rejects.toThrow(/client-only/);
  });

  it("refuses a dynamic import() of anything outside the bundle", async () => {
    const r = await round(
      wrap(`let msg = "loaded";
            const spec = ["node", "fs"].join(":");
            import(spec).catch((e: any) => { msg = e.message; });
            return { onAction() {}, getPublicState() { return { msg }; } };`),
    );
    await new Promise((res) => setTimeout(res, 10));
    // Node's own wording (a custom one needs --experimental-vm-modules); what
    // matters is that nothing was loaded.
    expect(r.state().msg).not.toBe("loaded");
    expect(r.state().msg).toMatch(/dynamic import/i);
  });

  it("has no Node or browser I/O globals at all", async () => {
    const r = await round(
      wrap(`const seen: string[] = [];
            for (const k of ["require", "process", "Buffer", "fetch", "WebSocket", "global", "window", "document", "navigator", "crypto", "TextEncoder", "URL"]) {
              try { if ((globalThis as any)[k] !== undefined) seen.push(k); } catch { /* forbidden: throws */ }
            }
            return { onAction() {}, getPublicState() { return { seen }; } };`),
    );
    expect(r.state().seen).toEqual([]);
  });
});

describe("host-backed globals", () => {
  it("Date.now, new Date and performance.now follow the host clock", async () => {
    const clock = new FakeScheduler(1_000_000);
    const r = await round(
      wrap(`let seen: any = null;
            return {
              onAction() { seen = { now: Date.now(), date: new Date().getTime(), perf: performance.now() }; },
              getPublicState() { return { seen }; },
            };`),
      { scheduler: clock },
    );
    clock.advance(1500);
    r.runner.onAction("p1", {});
    expect(r.state().seen).toEqual({ now: 1_001_500, date: 1_001_500, perf: 1500 });
  });

  it("keeps Date usable: instanceof, parsing, UTC, and calling it without new", async () => {
    const r = await round(
      wrap(`const d = new Date(Date.UTC(2020, 0, 2));
            const ok = d instanceof Date && Date.parse("2020-01-02T00:00:00Z") === d.getTime()
              && typeof Date() === "string" && d.constructor === Date;
            return { onAction() {}, getPublicState() { return { ok, iso: d.toISOString() }; } };`),
    );
    expect(r.state()).toEqual({ ok: true, iso: "2020-01-02T00:00:00.000Z" });
  });

  it("freezes time for the whole of one host->game call (M14)", async () => {
    const r = await round(
      wrap(`let a = 0, b = 0, c = 0;
            return {
              onAction() {
                a = Date.now();
                const until = performance.now();
                for (let i = 0; i < 2e7; i++) {} // burn real time; game time must not move
                b = Date.now();
                c = performance.now() - until;
              },
              getPublicState() { return { same: a === b, drift: c }; },
            };`),
      // Wall clock here: freezing must hold even when real time passes.
      { scheduler: realScheduler },
    );
    r.runner.onAction("p1", {});
    expect(r.state()).toEqual({ same: true, drift: 0 });
  });

  it("Math.random is seeded per round: same seed, same numbers; other seed, others", async () => {
    const src = wrap(`const xs = [Math.random(), Math.random(), Math.random()];
                      return { onAction() {}, getPublicState() { return { xs, seed: ctx.seed }; } };`);
    const a = (await round(src, { seed: 7 })).state();
    const b = (await round(src, { seed: 7 })).state();
    const c = (await round(src, { seed: 8 })).state();
    expect(a.seed).toBe(7);
    expect(a.xs).toEqual(b.xs);
    expect(a.xs).not.toEqual(c.xs);
    for (const x of a.xs) expect(x >= 0 && x < 1).toBe(true);
  });

  it("timers run on the host clock and fire their callbacks with arguments", async () => {
    const r = await round(
      wrap(`const log: string[] = [];
            setTimeout((x: string) => log.push("once:" + x), 1000, "a");
            const iv = setInterval(() => { log.push("tick"); if (log.length >= 4) clearInterval(iv); }, 300);
            const gone = setTimeout(() => log.push("never"), 500);
            clearTimeout(gone);
            return { onAction() {}, getPublicState() { return { log }; } };`),
    );
    r.clock.advance(2000);
    // Interval at 300/600/900/1200 (cleared once the log holds 4+), timeout at 1000.
    expect(r.state().log).toEqual(["tick", "tick", "tick", "once:a", "tick"]);
    expect(r.runner.liveTimers).toBe(0);
  });

  it("broadcasts after a timer changes public state, even without ctx.update()", async () => {
    const r = await round(
      wrap(`let phase = "a";
            setTimeout(() => { phase = "b"; }, 100);
            setInterval(() => {}, 50); // fires, changes nothing
            return { onAction() {}, getPublicState() { return { phase }; } };`),
    );
    r.state(); // establish the last-sent snapshot
    const before = r.broadcasts;
    r.clock.advance(100);
    expect(r.state().phase).toBe("b");
    expect(r.broadcasts - before).toBe(1);
  });

  it("console is tagged and goes to the host", async () => {
    const r = await round(
      wrap(`console.log("hello", { a: 1 }); console.warn("careful");
            return { onAction() {}, getPublicState() { return {}; } };`),
    );
    expect(r.logs).toEqual(["log: hello { a: 1 }", "warn: careful"]);
  });

  it("structuredClone exists and deep-copies", async () => {
    const r = await round(
      wrap(`const a = { m: new Map([[1, { x: [1, 2] }]]), d: new Date(5) };
            const b = structuredClone(a);
            const ok = b !== a && b.m.get(1).x[1] === 2 && b.m.get(1) !== a.m.get(1) && b.d.getTime() === 5;
            return { onAction() {}, getPublicState() { return { ok }; } };`),
    );
    expect(r.state().ok).toBe(true);
  });

  it("hands the game actions and settings built in its own realm", async () => {
    // Objects created by the host would fail `instanceof Array` in the game.
    const r = await round(
      wrap(`let seen: any = null;
            const s = ctx.settings.list;
            return {
              onAction(_id: string, a: any) {
                seen = { arr: a.items instanceof Array, obj: a instanceof Object,
                         settings: s instanceof Array, players: ctx.players instanceof Array };
              },
              getPublicState() { return { seen }; },
            };`),
      { settings: { list: [1, 2] } },
    );
    r.runner.onAction("p1", { items: [1, 2, 3] });
    expect(r.state().seen).toEqual({ arr: true, obj: true, settings: true, players: true });
  });

  it("exposes ctx.pace from the host", async () => {
    const src = wrap(`return { onAction() {}, getPublicState() { return { pace: ctx.pace }; } };`);
    expect((await round(src, { pace: 0.05 })).state().pace).toBe(0.05);
    expect((await round(src)).state().pace).toBe(1);
  });
});

describe("broadcast cadence", () => {
  const COUNTER = wrap(`let n = 0; let ticks = 0;
    setInterval(() => { n += 100; }, 40);
    return {
      onAction(_id: string, a: any) { if (a?.type === "add") n++; if (a?.type === "update") ctx.update(); },
      tick() { ticks++; },
      getPublicState() { return { n, ticks }; },
    };`);

  it("event-driven games broadcast after every accepted action", async () => {
    const r = await round(COUNTER);
    const b = r.broadcasts;
    for (let i = 0; i < 5; i++) r.runner.onAction("p1", { type: "add" });
    expect(r.broadcasts - b).toBe(5);
  });

  it("real-time games send actions, ctx.update() and timers with the next tick: one broadcast per tick", async () => {
    const r = await round(COUNTER, { tickRate: 10 });
    const b = r.broadcasts;
    for (let i = 0; i < 5; i++) r.runner.onAction("p1", { type: "add" });
    r.runner.onAction("p2", { type: "update" });
    r.clock.advance(50); // a timer callback at 40, no tick yet
    expect(r.broadcasts - b).toBe(0);
    expect(r.runner.pendingBroadcast).toBe(true);
    r.clock.advance(50); // another timer at 80, then the tick at 100
    expect(r.broadcasts - b).toBe(1);
    expect(r.runner.pendingBroadcast).toBe(false);
    expect(r.state()).toEqual({ n: 205, ticks: 1 });
    r.clock.advance(900);
    expect(r.broadcasts - b).toBe(10);
  });

  it("actions from unseated players do not mark state dirty", async () => {
    const r = await round(COUNTER, { tickRate: 10 });
    r.runner.onAction("stranger", { type: "add" });
    expect(r.runner.pendingBroadcast).toBe(false);
  });
});

describe("tick schedule", () => {
  const DTS = wrap(`const dts: number[] = []; const at: number[] = [];
    return { onAction() {}, tick(dt: number) { dts.push(dt); at.push(performance.now()); },
             getPublicState() { return { dts, at }; } };`);

  it("ticks on the fake clock at exactly the declared rate, with dt = the interval", async () => {
    const r = await round(DTS, { tickRate: 60 });
    for (let i = 0; i < 60; i++) r.clock.advance(1000 / 60);
    const { dts } = r.state();
    expect(dts).toHaveLength(60);
    // Within the fake clock's float precision (it runs on epoch milliseconds).
    for (const dt of dts) expect(dt).toBeCloseTo(1000 / 60, 3);
    expect(r.runner.tickStats).toEqual({ run: 60, skipped: 0 });
  });

  it("does not drift when the clock moves in uneven steps", async () => {
    const r = await round(DTS, { tickRate: 30 });
    let total = 0;
    for (let i = 0; i < 100; i++) {
      const step = i % 3 === 0 ? 7 : 13;
      total += step;
      r.clock.advance(step);
    }
    // Every tick due by now, at 33.3 ms intervals, and on its grid point.
    expect(total).toBe(1096);
    const { at } = r.state() as { at: number[] };
    expect(at.length).toBe(Math.floor(total / (1000 / 30)));
    at.forEach((t, i) => expect(t).toBeCloseTo((i + 1) * (1000 / 30), 3));
  });

  it("skips a long stall instead of bursting, and counts the dropped ticks", async () => {
    const r = await round(DTS, { tickRate: 10 });
    r.clock.advance(300); // ticks at 100, 200, 300
    expect(r.runner.tickStats).toEqual({ run: 3, skipped: 0 });

    // The fake clock fires every timer on the way during advance(), so emulate
    // a stalled event loop by moving its time without running timers.
    (r.clock as unknown as { t: number }).t += 2050; // now 2350 ms: ticks 4..23 overdue
    r.clock.advance(0);
    // One tick stands for the whole stall, not a burst of twenty.
    expect(r.runner.tickStats).toEqual({ run: 4, skipped: 19 });
    expect(r.state().dts[3]).toBeCloseTo(2350 - 300, 3); // its dt covers the gap
    r.clock.advance(100); // back on the grid: next tick at 2400
    expect(r.runner.tickStats).toEqual({ run: 5, skipped: 19 });
    expect(r.state().at[4]).toBeCloseTo(2400, 3);
  });

  it("keeps time on the real clock: a 60 Hz game gets 58-61 ticks in its first second", async () => {
    const r = await round(DTS, { tickRate: 60, scheduler: realScheduler as unknown as FakeScheduler });
    await new Promise((res) => setTimeout(res, 1150));
    r.runner.stop();
    const { at, dts } = r.state() as { at: number[]; dts: number[] };
    // Counted by the host clock each tick saw, not by when this test woke up,
    // so a late test timer cannot inflate the count.
    const inFirstSecond = at.filter((t) => t <= 1000).length;
    expect(inFirstSecond).toBeGreaterThanOrEqual(58);
    expect(inFirstSecond).toBeLessThanOrEqual(61);
    // The rate is where re-arming relative to "now" shows: every tick's
    // lateness adds up (about 17 ms per tick on a quiet Mac). Anchored to
    // start + n × interval, lateness does not accumulate. A least-squares
    // slope of tick time against tick number shrugs off one late tick.
    const n = at.length;
    const mi = (n - 1) / 2;
    const mt = at.reduce((a, b) => a + b, 0) / n;
    let num = 0;
    let den = 0;
    at.forEach((t, i) => {
      num += (i - mi) * (t - mt);
      den += (i - mi) ** 2;
    });
    const interval = num / den;
    expect(interval).toBeGreaterThan(16.4);
    expect(interval).toBeLessThan(16.85);
    expect(dts.length).toBe(at.length);
  });
});

describe("release (M2)", () => {
  const TIMERS = wrap(`setInterval(() => {}, 10); setTimeout(() => {}, 60_000);
                       return { onAction(_id: string, a: any) { if (a?.type === "end") ctx.end({ pointsByPlayer: {} }); },
                                tick() {}, getPublicState() { return {}; },
                                dispose() { setTimeout(() => {}, 5); } };`);

  it("clears every timer, including ones set in dispose(), on a natural end", async () => {
    const r = await round(TIMERS, { tickRate: 10 });
    expect(r.runner.liveTimers).toBe(3); // two game timers + the tick loop
    r.runner.onAction("p1", { type: "end" });
    expect(r.ended).not.toBeNull();
    expect(r.runner.liveTimers).toBe(0);
    expect(r.clock.size).toBe(0);
  });

  it("clears them on a force-end", async () => {
    const r = await round(TIMERS, { tickRate: 10 });
    r.runner.end({ pointsByPlayer: {}, summary: "Ended by admin." });
    expect(r.runner.liveTimers).toBe(0);
    expect(r.clock.size).toBe(0);
  });

  it("clears them on shutdown (stop without end)", async () => {
    const r = await round(TIMERS);
    r.runner.stop();
    expect(r.runner.liveTimers).toBe(0);
    expect(r.clock.size).toBe(0);
  });

  it("leaves no live game timers across many rounds in one process", async () => {
    for (let i = 0; i < 5; i++) {
      const r = await round(TIMERS, { tickRate: 20 });
      r.clock.advance(100);
      if (i % 2) r.runner.end({ pointsByPlayer: {} });
      else r.runner.stop();
    }
    expect(liveGameTimers()).toBe(0);
  });

  it("ignores ctx.update/ctx.end and timers after the round is over", async () => {
    const r = await round(
      wrap(`let late: any;
            return { onAction() {}, getPublicState() { return {}; },
                     dispose() { late = () => { setTimeout(() => {}, 1); ctx.update(); ctx.end({ pointsByPlayer: {} }); }; },
                     onPlayerDisconnect() { late?.(); } };`),
    );
    r.runner.end({ pointsByPlayer: {} });
    const b = r.broadcasts;
    r.runner.onPlayerDisconnect("p1");
    expect(r.broadcasts).toBe(b);
    expect(r.runner.liveTimers).toBe(0);
  });
});

describe("folder games", () => {
  it("bundle their own modules and data files", async () => {
    const r = await round({
      "server/index.ts": `import { pick } from "./rules.ts";
        import words from "../data/words.json";
        export default function create(ctx: any) {
          return { onAction() {}, getPublicState() { return { word: pick(words) }; } };
        }`,
      "server/rules.ts": `export const pick = (ws: string[]) => ws[Math.floor(Math.random() * ws.length)];`,
      "data/words.json": `["apple", "pear", "plum"]`,
    });
    expect(["apple", "pear", "plum"]).toContain(r.state().word);
  });
});

describe("ctx.storage (M13)", () => {
  const STORE = wrap(`
    const runs = ((ctx.storage.get("runs") as number) ?? 0) + 1;
    ctx.storage.set("runs", runs);
    ctx.storage.set("best", { score: runs * 10, by: "Ana" });
    let err = "";
    return {
      onAction(_id: string, a: any) {
        try { ctx.storage.set("big", "x".repeat(a.size)); err = ""; } catch (e: any) { err = e.message; }
        if (a.drop) ctx.storage.delete("best");
      },
      getPublicState() { return { runs, best: ctx.storage.get("best"), missing: ctx.storage.get("nope"), err }; },
    };`);

  it("is synchronous, JSON-valued and survives across rounds", async () => {
    const storage = new MemoryStorage();
    expect((await round(STORE, { storage })).state()).toMatchObject({
      runs: 1,
      best: { score: 10, by: "Ana" },
    });
    const second = (await round(STORE, { storage })).state();
    expect(second.runs).toBe(2);
    expect(second.missing).toBeUndefined();
  });

  it("enforces the 256 KB quota with an error the game can catch", async () => {
    const r = await round(STORE);
    r.runner.onAction("p1", { size: STORAGE_QUOTA_BYTES });
    expect(r.state().err).toMatch(/ctx\.storage is full/);
    r.runner.onAction("p1", { size: 1000 });
    expect(r.state().err).toBe("");
    expect(r.errors).toEqual([]);
  });

  it("persists to .lan-party/storage/<scope>/<name>.json, flushed when the round ends", async () => {
    const root = join(dir, "storage-root");
    const file = storageFile(root, "test/sandbox");
    expect(file).toBe(join(root, "test", "sandbox.json"));
    const r = await round(STORE, { storage: new FileStorage(file) });
    r.runner.onAction("p1", { size: 3, drop: true });
    expect(existsSync(file)).toBe(false); // debounced: nothing written yet
    r.runner.end({ pointsByPlayer: {} });
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ runs: 1, big: "xxx" });
    // A host restart reads it back.
    expect((await round(STORE, { storage: new FileStorage(file) })).state().runs).toBe(2);
  });

  it("reset-game-data wipes one game, or all of them", () => {
    const root = join(dir, "reset-root");
    for (const id of ["a/trivia", "b/trivia", "a/chess"]) {
      const s = new FileStorage(storageFile(root, id));
      s.set("k", "1");
      s.flush();
    }
    expect(() => resetGameData(root, "trivia")).toThrow(/matches a\/trivia, b\/trivia/);
    expect(resetGameData(root, "a/trivia")).toEqual(["a/trivia"]);
    expect(resetGameData(root, "chess")).toEqual(["a/chess"]);
    expect(resetGameData(root)).toEqual(["b/trivia"]);
    expect(resetGameData(join(dir, "nowhere"))).toEqual([]);
  });
});
