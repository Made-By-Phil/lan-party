import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { buildServerBundle } from "../src/server/games.ts";
import { smokeTestGame } from "../src/server/validate.ts";
import type { GameManifest } from "../src/shared/types.ts";

const dir = mkdtempSync(join(tmpdir(), "lp-smoke-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const manifest = (over: Partial<GameManifest> = {}): GameManifest => ({
  id: "t/t",
  name: "T",
  description: "",
  minPlayers: 1,
  maxPlayers: 4,
  teams: "none",
  tickRate: 20,
  displayMode: "device",
  engine: "^1.0.0",
  ...over,
});

/** Build a server source the way the host does, and return the bundle path. */
async function game(name: string, body: string): Promise<string> {
  const src = join(dir, name);
  mkdirSync(src, { recursive: true });
  writeFileSync(join(src, "server.ts"), body);
  const out = join(dir, "build", `${name}.server.js`);
  await buildServerBundle(join(src, "server.ts"), out);
  return out;
}

const CLEAN = `
export default function create(ctx: any) {
  let n = 0;
  return {
    onAction(id: string, action: any) { if (action && action.type === "go") n++; },
    tick(dt: number) { n += dt; },
    getPublicState() { return { n }; },
  };
}`;

describe("smokeTestGame", () => {
  it("passes a well-behaved game", async () => {
    const r = await smokeTestGame(await game("clean", CLEAN), manifest());
    expect(r.ok).toBe(true);
    expect(r.reason).toBeUndefined();
    // The child also reports what a snapshot costs on the wire.
    expect(r.snapshotBytes).toBeGreaterThan(0);
  });

  it("passes a game that leaks a timer — the host releases it (release check)", async () => {
    const leaky = await game(
      "leaky",
      `export default function create(ctx: any) {
         setInterval(() => {}, 50); // never cleared: the host owns it
         return { onAction() {}, getPublicState() { return {}; } };
       }`,
    );
    const r = await smokeTestGame(leaky, manifest({ tickRate: 0 }), 3000);
    expect(r.ok, r.reason).toBe(true);
  });

  it("passes a game that sets a timer in dispose() — released too", async () => {
    const sneaky = await game(
      "sneaky",
      `export default function create(ctx: any) {
         return {
           onAction() {}, getPublicState() { return {}; },
           dispose() { setTimeout(() => {}, 10_000); },
         };
       }`,
    );
    const r = await smokeTestGame(sneaky, manifest({ tickRate: 0 }), 3000);
    expect(r.ok, r.reason).toBe(true);
  });

  it("rejects a game that blocks forever in a tick", async () => {
    const spin = await game(
      "spin",
      `export default function create(ctx: any) {
         return { onAction() {}, tick() { while (true) {} }, getPublicState() { return {}; } };
       }`,
    );
    const r = await smokeTestGame(spin, manifest(), 1500);
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/did not finish/);
  });

  it("rejects a game that throws on junk input", async () => {
    const brittle = await game(
      "brittle",
      `export default function create(ctx: any) {
         return {
           onAction(id: string, action: any) { return action.type.toUpperCase(); }, // explodes on null
           getPublicState() { return {}; },
         };
       }`,
    );
    const r = await smokeTestGame(brittle, manifest());
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/onAction threw/);
  });

  it("rejects state that cannot cross the wire", async () => {
    const circular = await game(
      "circular",
      `export default function create(ctx: any) {
         const s: any = {}; s.self = s;
         return { onAction() {}, getPublicState() { return s; } };
       }`,
    );
    const r = await smokeTestGame(circular, manifest());
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/not JSON-serializable/);
  });

  it("rejects a game that throws while ticking", async () => {
    const boom = await game(
      "boom",
      `export default function create(ctx: any) {
         return { onAction() {}, tick() { throw new Error("bang"); }, getPublicState() { return {}; } };
       }`,
    );
    const r = await smokeTestGame(boom, manifest());
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/tick threw: bang/);
  });

  it("rejects a game whose timer callback throws", async () => {
    const r = await smokeTestGame(
      await game(
        "timerboom",
        `export default function create(ctx: any) {
           setTimeout(() => { throw new Error("late bang"); }, 500);
           return { onAction() {}, getPublicState() { return {}; } };
         }`,
      ),
      manifest({ tickRate: 0 }),
    );
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/timer callback threw: late bang/);
  });

  it("rejects a module with no createGame export", async () => {
    const r = await smokeTestGame(await game("empty", `export const nope = 1;`), manifest());
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/default-export/);
  });

  it("names a forbidden global reached dynamically at runtime", async () => {
    // The build catches static references; this one is computed, so only the
    // sandbox can catch it — and it still names the global.
    const sneaky = await game(
      "dynamic",
      `export default function create(ctx: any) {
         const name = ["pro", "cess"].join("");
         (globalThis as any)[name].exit(3);
         return { onAction() {}, getPublicState() { return {}; } };
       }`,
    );
    const r = await smokeTestGame(sneaky, manifest());
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/`process` is not available to game servers/);
  });
});
