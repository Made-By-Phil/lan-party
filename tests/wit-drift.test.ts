// wit/lan-party.wit is the canonical game contract; src/sdk.ts is the
// hand-written TypeScript view of it, and src/server/sandbox.ts is the Node
// runner that implements it. This test fails when any of the three drifts.
//
// The WIT is parsed here directly rather than through `jco types`: jco and its
// Wasm toolchain are ~340 MB, too heavy for a dev dependency of a small host.
// `npm run wit:types` runs jco on demand to regenerate reference typings.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { ENGINE_VERSION } from "../src/engine.ts";
import { packageRoot } from "../src/server/paths.ts";
import { GAME_EXPORTS, HOST_BACKED_GLOBALS } from "../src/server/sandbox.ts";

const root = packageRoot();

// ---------------------------------------------------------------------------
// A minimal WIT reader: packages, interfaces, funcs, records and enums.
// ---------------------------------------------------------------------------

interface WitFunc {
  name: string;
  params: { name: string; type: string }[];
  result: string | null;
}

interface WitInterface {
  funcs: Map<string, WitFunc>;
  records: Map<string, { name: string; type: string }[]>;
  enums: Map<string, string[]>;
}

function body(src: string, open: number): string {
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}" && --depth === 0) return src.slice(open + 1, i);
  }
  throw new Error("unbalanced braces in WIT");
}

function parseWit(text: string): { pkg: string; interfaces: Map<string, WitInterface>; worlds: Map<string, string> } {
  const src = text.replace(/\/\/[^\n]*/g, "");
  const pkg = /package\s+([^;]+);/.exec(src)?.[1]?.trim() ?? "";
  const interfaces = new Map<string, WitInterface>();
  for (const m of src.matchAll(/interface\s+([\w-]+)\s*\{/g)) {
    const inner = body(src, m.index! + m[0].length - 1);
    const iface: WitInterface = { funcs: new Map(), records: new Map(), enums: new Map() };
    for (const r of inner.matchAll(/record\s+([\w-]+)\s*\{([^}]*)\}/g)) {
      const fields = r[2]!
        .split(",")
        .map((f) => f.trim())
        .filter(Boolean)
        .map((f) => {
          const [name, type] = f.split(":").map((s) => s.trim());
          return { name: name!, type: type! };
        });
      iface.records.set(r[1]!, fields);
    }
    for (const e of inner.matchAll(/enum\s+([\w-]+)\s*\{([^}]*)\}/g)) {
      iface.enums.set(e[1]!, e[2]!.split(",").map((s) => s.trim()).filter(Boolean));
    }
    for (const f of inner.matchAll(/([\w-]+)\s*:\s*func\s*\(([^)]*)\)\s*(?:->\s*([^;]+))?;/g)) {
      const params = f[2]!
        .split(",")
        .map((p) => p.trim())
        .filter(Boolean)
        .map((p) => {
          const [name, type] = p.split(":").map((s) => s.trim());
          return { name: name!, type: type! };
        });
      iface.funcs.set(f[1]!, { name: f[1]!, params, result: f[3]?.trim() ?? null });
    }
    interfaces.set(m[1]!, iface);
  }
  const worlds = new Map<string, string>();
  for (const m of src.matchAll(/world\s+([\w-]+)\s*\{/g)) worlds.set(m[1]!, body(src, m.index! + m[0].length - 1));
  return { pkg, interfaces, worlds };
}

const camel = (s: string): string => s.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
/** WIT names a JSON-carrying string `x-json`; the TS side calls it `x`. */
const tsName = (witName: string): string => camel(witName.replace(/-json$/, ""));

// ---------------------------------------------------------------------------
// The TypeScript side, read with the compiler so comments and layout don't matter.
// ---------------------------------------------------------------------------

interface TsMember {
  optional: boolean;
  method: boolean;
  params: string[];
}

function tsInterfaces(file: string): Map<string, Map<string, TsMember>> {
  const sf = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.ES2022, true);
  const out = new Map<string, Map<string, TsMember>>();
  sf.forEachChild((node) => {
    if (!ts.isInterfaceDeclaration(node)) return;
    const members = new Map<string, TsMember>();
    for (const m of node.members) {
      if (!m.name || !ts.isIdentifier(m.name)) continue;
      const method = ts.isMethodSignature(m);
      members.set(m.name.text, {
        optional: !!m.questionToken,
        method,
        params: method ? m.parameters.map((p) => p.name.getText(sf)) : [],
      });
    }
    out.set(node.name.text, members);
  });
  return out;
}

const wit = parseWit(readFileSync(join(root, "wit/lan-party.wit"), "utf8"));
const sdk = tsInterfaces(join(root, "src/sdk.ts"));
const shared = tsInterfaces(join(root, "src/shared/types.ts"));
const host = wit.interfaces.get("host")!;
const game = wit.interfaces.get("game")!;
const types = wit.interfaces.get("types")!;

describe("wit/lan-party.wit", () => {
  it("is the lan-party:game package at the engine's major version", () => {
    const m = /^lan-party:game@(\d+)\.(\d+)\.(\d+)$/.exec(wit.pkg);
    expect(m, `package line: ${wit.pkg}`).not.toBeNull();
    expect(m![1]).toBe(ENGINE_VERSION.split(".")[0]);
  });

  it("declares the host, game and types interfaces and a world joining them", () => {
    expect(host && game && types).toBeTruthy();
    const world = wit.worlds.get("lan-party-game") ?? "";
    expect(world).toMatch(/import\s+host\s*;/);
    expect(world).toMatch(/export\s+game\s*;/);
  });

  it("has the host imports PRD-1 §3 lists", () => {
    expect([...host.funcs.keys()].sort()).toEqual(
      [
        "now", "monotonic", "random", "set-timer", "clear-timer", "log",
        "update", "end", "storage-get", "storage-set", "storage-delete",
      ].sort(),
    );
  });
});

describe("src/sdk.ts against the WIT", () => {
  const server = sdk.get("GameServer")!;
  const ctx = sdk.get("GameContext")!;
  const storage = sdk.get("GameStorage")!;

  // Game exports that are not GameServer members, and why.
  const NOT_ON_GAME_SERVER: Record<string, string> = {
    create: "the default-exported CreateGame itself",
    "on-timer": "timers are standard globals; the runner dispatches callbacks",
  };

  it("GameServer has a member for every game export, and nothing else", () => {
    const fromWit = [...game.funcs.keys()].filter((f) => !(f in NOT_ON_GAME_SERVER)).map(camel).sort();
    expect([...server.keys()].sort()).toEqual(fromWit);
  });

  it("GameServer method parameters match the WIT", () => {
    for (const f of game.funcs.values()) {
      if (f.name in NOT_ON_GAME_SERVER) continue;
      const m = server.get(camel(f.name))!;
      expect(m.params.map((p) => p.replace(/^_/, "")), f.name).toEqual(f.params.map((p) => tsName(p.name)));
    }
  });

  it("only onAction and getPublicState are required, as the runner assumes", () => {
    const required = [...server].filter(([, m]) => !m.optional).map(([k]) => k).sort();
    expect(required).toEqual(["getPublicState", "onAction"]);
  });

  it("GameContext data members are the game-context record", () => {
    const record = types.records.get("game-context")!.map((f) => tsName(f.name)).sort();
    const data = [...ctx].filter(([, m]) => !m.method).map(([k]) => k).filter((k) => k !== "storage").sort();
    expect(data).toEqual(record);
  });

  it("GameContext methods and storage map onto host imports", () => {
    const methods = [...ctx].filter(([, m]) => m.method).map(([k]) => k).sort();
    expect(methods).toEqual(["end", "update"]);
    for (const k of methods) expect(host.funcs.has(k), `host.${k}`).toBe(true);
    expect(ctx.has("storage")).toBe(true);
    expect([...storage.keys()].sort()).toEqual(
      [...host.funcs.keys()].filter((f) => f.startsWith("storage-")).map((f) => f.slice(8)).sort(),
    );
  });

  it("every other host import is backed by a standard global in the sandbox", () => {
    const viaCtx = new Set(["update", "end", "storage-get", "storage-set", "storage-delete"]);
    const viaGlobals = new Set(Object.values(HOST_BACKED_GLOBALS));
    for (const f of host.funcs.keys()) {
      if (viaCtx.has(f)) continue;
      expect(viaGlobals.has(f), `host.${f} has no global backing it`).toBe(true);
    }
    for (const f of viaGlobals) expect(host.funcs.has(f), `global backed by unknown host.${f}`).toBe(true);
  });

  it("player-info, team-info and game-results match the TypeScript types", () => {
    const fields = (r: string) => types.records.get(r)!.map((f) => tsName(f.name)).sort();
    expect([...shared.get("PlayerInfo")!.keys()].sort()).toEqual(fields("player-info"));
    expect([...shared.get("TeamInfo")!.keys()].sort()).toEqual(fields("team-info"));
    expect([...sdk.get("GameResults")!.keys()].sort()).toEqual(fields("game-results"));
  });
});

describe("the Node runner against the WIT", () => {
  it("implements exactly the game exports", () => {
    expect([...GAME_EXPORTS].sort()).toEqual([...game.funcs.keys()].map(camel).sort());
  });

  it("console levels are the WIT log-level enum", () => {
    const prelude = readFileSync(join(root, "src/server/sandbox.ts"), "utf8");
    for (const level of host.enums.get("log-level")!) {
      expect(prelude, `console level "${level}"`).toContain(`log("${level}")`);
    }
  });
});
