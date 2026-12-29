import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ENGINE_VERSION, satisfiesEngine } from "../src/engine.ts";
import { manifestVersion } from "../src/shared/types.ts";
import { loadGameDef } from "../src/server/games.ts";
import { packageRoot } from "../src/server/paths.ts";

describe("ENGINE_VERSION", () => {
  it("stays in lockstep with package.json", () => {
    const pkg = JSON.parse(readFileSync(join(packageRoot(), "package.json"), "utf8"));
    expect(ENGINE_VERSION).toBe(pkg.version);
  });

  it("is declared by the fixture games", () => {
    const root = packageRoot();
    for (const id of ["alpha", "beta"]) {
      const m = JSON.parse(readFileSync(join(root, "tests/fixtures/games", id, "game.json"), "utf8"));
      expect(m.engine, `${id} must declare an engine range`).toBeTruthy();
      expect(satisfiesEngine(m.engine), `${id} must accept the current engine`).toBe(true);
    }
  });
});

describe("engine 1.0", () => {
  it("is 1.0.0: SDK v1", () => {
    expect(ENGINE_VERSION).toBe("1.0.0");
  });

  it("accepts v1 ranges and refuses 0.x games — there is no legacy mode", () => {
    expect(satisfiesEngine("^1.0.0")).toBe(true);
    expect(satisfiesEngine("~1.0.0")).toBe(true);
    expect(satisfiesEngine("1.x")).toBe(true);
    expect(satisfiesEngine(">=1.0.0")).toBe(true);
    expect(satisfiesEngine("^0.1.0")).toBe(false);
    expect(satisfiesEngine("0.1.x")).toBe(false);
    expect(satisfiesEngine("^2.0.0")).toBe(false);
    // A later 1.x host still runs a game written for 1.0.
    expect(satisfiesEngine("^1.0.0", "1.7.2")).toBe(true);
    expect(satisfiesEngine("^1.0.0", "2.0.0")).toBe(false);
  });
});

describe("manifest v1", () => {
  const dirs: string[] = [];
  afterAll(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });
  const load = (extra: Record<string, unknown>, drop: string[] = []) => {
    const dir = mkdtempSync(join(tmpdir(), "lp-manifest-"));
    dirs.push(dir);
    const m: Record<string, unknown> = { id: "t/m", name: "M", engine: "^1.0.0", ...extra };
    for (const k of drop) delete m[k];
    writeFileSync(join(dir, "game.json"), JSON.stringify(m));
    writeFileSync(join(dir, "server.ts"), "export default () => ({});");
    writeFileSync(join(dir, "client.tsx"), "export default () => null;");
    return loadGameDef(dir).manifest;
  };

  it("requires engine", () => {
    expect(() => load({}, ["engine"])).toThrow(/needs an "engine" range/);
    expect(() => load({ engine: "  " })).toThrow(/needs an "engine" range/);
  });

  it("accepts and keeps the reserved fields when they are well-formed", () => {
    const m = load({
      runtime: "js",
      publisher: { name: "Phil", url: "https://example.com" },
      license: { kind: "paid", sku: "chess-pro" },
    });
    expect(m.runtime).toBe("js");
    expect(m.publisher).toEqual({ name: "Phil", url: "https://example.com" });
    expect(m.license).toEqual({ kind: "paid", sku: "chess-pro" });
    expect(load({ license: { kind: "free" } }).license).toEqual({ kind: "free" });
  });

  it("schema-checks the reserved fields when present", () => {
    expect(() => load({ runtime: "python" })).toThrow(/"runtime" must be "js" or "wasm"/);
    expect(() => load({ runtime: "wasm" })).toThrow(/need a newer host/);
    expect(() => load({ publisher: "Phil" })).toThrow(/"publisher" must be/);
    expect(() => load({ publisher: { name: "Phil", url: "ftp://x" } })).toThrow(/publisher\.url/);
    expect(() => load({ license: { kind: "paid" } })).toThrow(/"license" must be/);
    expect(() => load({ license: "MIT" })).toThrow(/"license" must be/);
  });

  it("accepts a semver version, and treats an absent one as 0.0.0-local", () => {
    for (const v of ["0.1.0", "1.2.3", "10.20.30", "2.0.0-beta.1", "1.0.0-rc-1", "1.0.0-0.3.7"]) {
      expect(load({ version: v }).version).toBe(v);
    }
    const bare = load({});
    expect(bare.version).toBeUndefined();
    expect(manifestVersion(bare)).toBe("0.0.0-local");
    expect(manifestVersion(load({ version: "1.4.0" }))).toBe("1.4.0");
  });

  it("refuses a version that is not semver, saying what it wants", () => {
    for (const v of ["1", "1.2", "v1.2.3", "01.2.3", "1.2.3-", "1.2.3+build.5", "1.2.3-beta..1", "1.2.3-01", " 1.2.3", ""]) {
      expect(() => load({ version: v }), v).toThrow(/"version" must be a semver string like "1\.2\.0"/);
    }
    expect(() => load({ version: 1 })).toThrow(/got 1$/);
    expect(() => load({ version: null })).toThrow(/got null$/);
  });

  it("ignores unknown top-level fields", () => {
    const m = load({ futureThing: { anything: true } });
    expect((m as unknown as Record<string, unknown>).futureThing).toBeUndefined();
    expect(m.runtime).toBeUndefined();
  });
});

describe("satisfiesEngine", () => {
  it("treats an unstated range as compatible", () => {
    expect(satisfiesEngine(undefined)).toBe(true);
    expect(satisfiesEngine("")).toBe(true);
    expect(satisfiesEngine("*")).toBe(true);
  });

  it("applies npm 0.x caret rules — a minor bump breaks 0.x games", () => {
    // The case that matters today: while the engine is 0.x, every minor bump is
    // allowed to break games, so ^0.1.0 must NOT accept 0.2.0.
    expect(satisfiesEngine("^0.1.0", "0.1.0")).toBe(true);
    expect(satisfiesEngine("^0.1.0", "0.1.9")).toBe(true);
    expect(satisfiesEngine("^0.1.0", "0.2.0")).toBe(false);
    expect(satisfiesEngine("^0.1.2", "0.1.1")).toBe(false);
    expect(satisfiesEngine("^0.0.3", "0.0.4")).toBe(false);
  });

  it("applies normal caret rules once past 1.0", () => {
    expect(satisfiesEngine("^1.2.0", "1.2.0")).toBe(true);
    expect(satisfiesEngine("^1.2.0", "1.9.9")).toBe(true);
    expect(satisfiesEngine("^1.2.0", "2.0.0")).toBe(false);
    expect(satisfiesEngine("^1.2.0", "1.1.9")).toBe(false);
  });

  it("handles tilde, comparators, wildcards and exact pins", () => {
    expect(satisfiesEngine("~1.2.0", "1.2.9")).toBe(true);
    expect(satisfiesEngine("~1.2.0", "1.3.0")).toBe(false);
    expect(satisfiesEngine(">=0.1.0", "3.0.0")).toBe(true);
    expect(satisfiesEngine("<0.2.0", "0.1.5")).toBe(true);
    expect(satisfiesEngine("1.x", "1.7.3")).toBe(true);
    expect(satisfiesEngine("1.x", "2.0.0")).toBe(false);
    expect(satisfiesEngine("1.2.x", "1.2.8")).toBe(true);
    expect(satisfiesEngine("1.2.x", "1.3.0")).toBe(false);
    expect(satisfiesEngine("0.1.0", "0.1.0")).toBe(true);
    expect(satisfiesEngine("0.1.0", "0.1.1")).toBe(false);
  });

  it("rejects ranges it cannot parse rather than guessing", () => {
    expect(satisfiesEngine("not-a-version")).toBe(false);
    expect(satisfiesEngine(">=1.0.0 <2.0.0")).toBe(false); // compound: unsupported
  });

  it("treats a two-part version as x.y.0", () => {
    expect(satisfiesEngine("^0.1", "0.1.4")).toBe(true);
  });
});
