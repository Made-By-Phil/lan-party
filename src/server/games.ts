import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { basename, dirname, isAbsolute, join } from "node:path";
import * as esbuild from "esbuild";
import { engineMismatch, satisfiesEngine } from "../engine.ts";
import { validateSettingSpecs } from "../shared/settings.ts";
import type { GameLicense, GameManifest, GamePublisher } from "../shared/types.ts";
import { packageRoot } from "./paths.ts";
import type { GameBundle } from "./runner.ts";
import { FORBIDDEN_GLOBALS, forbiddenMessage } from "./sandbox.ts";

export interface GameDef {
  manifest: GameManifest;
  dir: string;
  serverEntry: string;
  clientEntry: string;
  sharedEntry: string | null;
}

const SDK_PATH = join(packageRoot(), "src/sdk.ts");
const CONTROLS_PATH = join(packageRoot(), "src/controls.tsx");

/**
 * Validate a single game folder. Throws with a human-readable reason — used by
 * discovery (which downgrades it to a warning) and by the installer (which
 * refuses the install and shows it to the user).
 */
export function loadGameDef(dir: string, folderName?: string): GameDef {
  const manifestPath = join(dir, "game.json");
  if (!existsSync(manifestPath)) throw new Error("no game.json");
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (err) {
    throw new Error(`game.json is not valid JSON: ${(err as Error).message}`);
  }
  const manifest = validateManifest(raw, folderName ?? basename(dir));
  const serverEntry = findEntry(dir, "server", ["ts", "tsx"]);
  const clientEntry = findEntry(dir, "client", ["tsx", "ts"]);
  if (!serverEntry || !clientEntry) {
    throw new Error(
      "missing server.ts or client.tsx (a server/ or client/ folder with index.ts works too)",
    );
  }
  const sharedEntry = findEntry(dir, "shared", ["tsx", "ts"]);
  if (manifest.displayMode === "shared-arena" && !sharedEntry) {
    throw new Error('displayMode "shared-arena" requires a shared.tsx or shared/index.tsx');
  }
  return { manifest, dir, serverEntry, clientEntry, sharedEntry };
}

/**
 * Scan a games directory: every subfolder with a game.json is a candidate.
 * Invalid games are skipped with a warning, never fatal — one broken download
 * shouldn't take the party down.
 */
export function discoverGames(gamesDir: string): GameDef[] {
  if (!existsSync(gamesDir)) return [];
  const defs: GameDef[] = [];
  for (const entry of readdirSync(gamesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = join(gamesDir, entry.name);
    if (!existsSync(join(dir, "game.json"))) continue;
    try {
      defs.push(loadGameDef(dir, entry.name));
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      console.warn(`[lan-party] skipping game "${entry.name}": ${why}`);
    }
  }
  return defs;
}

/**
 * Resolve one of a game's entry points, accepting either a flat file
 * (`client.tsx`) or a folder (`client/index.tsx`). Games grow: bots, helpers,
 * per-module tests. A game should be able to become a directory without the
 * framework caring.
 *
 * Both forms present is an author mistake, not a precedence question — one of
 * the two files is dead code and the author cannot tell which.
 */
function findEntry(dir: string, base: string, exts: string[]): string | null {
  const hits: string[] = [];
  for (const ext of exts) {
    for (const rel of [`${base}.${ext}`, join(base, `index.${ext}`)]) {
      const p = join(dir, rel);
      if (existsSync(p) && statSync(p).isFile()) hits.push(p);
    }
  }
  if (hits.length > 1) {
    const names = hits.map((h) => h.slice(dir.length + 1)).join(" and ");
    throw new Error(`${names} both exist — keep one`);
  }
  return hits[0] ?? null;
}

const SEGMENT = /^[a-z0-9][a-z0-9-]*$/;

/**
 * Game ids are namespaced `scope/name` (decision 36) so two unrelated authors
 * can both ship a "trivia" without colliding.
 *
 * A bare id is scoped to `local/`, which keeps dropping an unpublished folder
 * into games/ frictionless while still guaranteeing every id is namespaced —
 * so a local sketch can never shadow an installed game by accident.
 */
export function normalizeGameId(raw: unknown, folder: string): string {
  const input = (typeof raw === "string" && raw.trim() ? raw.trim() : folder).toLowerCase();
  const parts = input.split("/");
  if (parts.length === 1) parts.unshift("local");
  if (parts.length !== 2 || !parts.every((p) => SEGMENT.test(p))) {
    throw new Error(
      `invalid id "${input}" — use "scope/name" with lowercase letters, digits and dashes`,
    );
  }
  return parts.join("/");
}

function validateManifest(raw: any, folder: string): GameManifest {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("game.json must be a JSON object");
  }
  // SDK v1: the range is required. A game that does not say which contract it
  // was written against cannot be refused cleanly when the contract changes.
  const engine = typeof raw.engine === "string" && raw.engine.trim() ? raw.engine.trim() : undefined;
  if (!engine) throw new Error('game.json needs an "engine" range, e.g. "engine": "^1.0.0"');
  if (!satisfiesEngine(engine)) throw new Error(engineMismatch(engine));
  const id = normalizeGameId(raw.id, folder);
  const num = (v: unknown, fallback: number) =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : fallback;
  const teams = ["none", "optional", "required"].includes(raw.teams)
    ? raw.teams
    : "none";
  const displayMode = ["device", "shared-arena", "adaptive"].includes(raw.displayMode)
    ? raw.displayMode
    : "device";
  if (typeof raw.name !== "string" || !raw.name.trim()) {
    throw new Error("game.json needs a name");
  }
  const manifest: GameManifest = {
    id,
    name: raw.name.trim(),
    description: typeof raw.description === "string" ? raw.description : "",
    minPlayers: Math.max(1, num(raw.minPlayers, 1)),
    maxPlayers: Math.max(1, num(raw.maxPlayers, 16)),
    teams,
    tickRate: Math.min(60, num(raw.tickRate, 0)),
    displayMode,
    engine,
    settings: validateSettingSpecs(raw.settings),
  };
  if (raw.version !== undefined) manifest.version = validateVersion(raw.version);
  // Reserved for later PRDs. Checked when present so a typo fails now rather
  // than on the host that starts reading them; otherwise ignored by v1.
  if (raw.runtime !== undefined) manifest.runtime = validateRuntime(raw.runtime);
  if (raw.publisher !== undefined) manifest.publisher = validatePublisher(raw.publisher);
  if (raw.license !== undefined) manifest.license = validateLicense(raw.license);
  // Any other top-level field is ignored: unknown fields are how a newer game
  // stays loadable on an older 1.x host.
  return manifest;
}

/** MAJOR.MINOR.PATCH, no leading zeros, with an optional semver prerelease. No build metadata. */
const NUM = "(?:0|[1-9]\\d*)";
const PRE_ID = "(?:0|[1-9]\\d*|\\d*[a-zA-Z-][0-9a-zA-Z-]*)";
const SEMVER = new RegExp(`^${NUM}\\.${NUM}\\.${NUM}(?:-${PRE_ID}(?:\\.${PRE_ID})*)?$`);

function validateVersion(v: unknown): string {
  if (typeof v !== "string" || !SEMVER.test(v)) {
    const shown = typeof v === "string" ? `"${v}"` : JSON.stringify(v);
    throw new Error(
      `"version" must be a semver string like "1.2.0" or "1.2.0-beta.1" (MAJOR.MINOR.PATCH, optional prerelease) — got ${shown}`,
    );
  }
  return v;
}

function validateRuntime(v: unknown): "js" | "wasm" {
  if (v !== "js" && v !== "wasm") throw new Error('"runtime" must be "js" or "wasm"');
  if (v === "wasm") {
    throw new Error('"runtime": "wasm" games need a newer host — this one runs "js" games only');
  }
  return v;
}

function validatePublisher(v: unknown): GamePublisher {
  const p = v as { name?: unknown; url?: unknown } | null;
  if (!p || typeof p !== "object" || Array.isArray(p) || typeof p.name !== "string" || !p.name.trim()) {
    throw new Error('"publisher" must be { "name": string, "url"?: string }');
  }
  const out: GamePublisher = { name: p.name.trim() };
  if (p.url !== undefined) {
    let ok = false;
    try {
      ok = typeof p.url === "string" && /^https?:$/.test(new URL(p.url).protocol);
    } catch {
      ok = false;
    }
    if (!ok) throw new Error('"publisher.url" must be an http(s) URL');
    out.url = p.url as string;
  }
  return out;
}

function validateLicense(v: unknown): GameLicense {
  const l = v as { kind?: unknown; sku?: unknown } | null;
  if (l && typeof l === "object" && !Array.isArray(l)) {
    if (l.kind === "free") return { kind: "free" };
    if (l.kind === "paid" && typeof l.sku === "string" && l.sku.trim()) {
      return { kind: "paid", sku: l.sku.trim() };
    }
  }
  throw new Error('"license" must be { "kind": "free" } or { "kind": "paid", "sku": string }');
}

/**
 * Merge bundled and user games into one catalog; on id collision the user's
 * game wins (lets people fork/override a bundled game by dropping in a folder).
 */
export function mergeCatalogs(bundled: GameDef[], user: GameDef[]): GameDef[] {
  const byId = new Map<string, GameDef>();
  for (const d of [...bundled, ...user]) byId.set(d.manifest.id, d);
  return [...byId.values()];
}

// ---------------------------------------------------------------------------
// Building. One esbuild pass per game server (a self-contained IIFE that the
// host evaluates in a fresh vm context every round),
// one pass for the client app: shell + every game's client/shared components
// in a single bundle sharing a single React instance.
// ---------------------------------------------------------------------------

const COMMON: esbuild.BuildOptions = {
  bundle: true,
  format: "esm",
  jsx: "automatic",
  sourcemap: "linked",
  logLevel: "silent",
  alias: { "lan-party/sdk": SDK_PATH, "lan-party/sdk/controls": CONTROLS_PATH },
  // Game folders live anywhere (--games-dir) and have no node_modules of their
  // own; resolve react etc. from the framework's install.
  nodePaths: [join(packageRoot(), "node_modules")],
};

export interface BuildFailure {
  id: string;
  name: string;
  reason: string;
}

export interface BuildReport {
  /** Games that compiled cleanly and are safe to serve. */
  ok: GameDef[];
  /** Games dropped from this party, and why. */
  failed: BuildFailure[];
  /** id -> built server module path, for the surviving games only. */
  builtServers: Map<string, string>;
}

/** File name is derived from the id, which may be namespaced (`author/game`). */
const serverOutfile = (buildDir: string, id: string): string =>
  join(buildDir, `${id.replace(/[^a-z0-9._-]/gi, "_")}.server.js`);

/** The global the IIFE bundle assigns its exports to; the sandbox reads it. */
export const BUNDLE_GLOBAL = "__lpGame";

const BUILTINS = new Set(builtinModules);
const FORBIDDEN_MARK = "__lp_forbidden__";

/**
 * Game servers may import their own files (code, JSON, text) and, as types
 * only, `lan-party/sdk`. Nothing else: no Node built-ins and no packages,
 * because the v1 environment has neither (PRD-1 §4).
 */
const serverImports: esbuild.Plugin = {
  name: "lan-party-server-imports",
  setup(build) {
    build.onResolve({ filter: /.*/ }, (args) => {
      const p = args.path;
      if (args.kind === "entry-point" || p.startsWith(".") || isAbsolute(p)) return undefined;
      if (p === "lan-party/sdk") return { path: SDK_PATH };
      if (p === "lan-party/sdk/controls") {
        return { errors: [{ text: `"${p}" is client-only — game servers cannot import it` }] };
      }
      if (p.startsWith("node:") || BUILTINS.has(p)) {
        return {
          errors: [
            { text: `imports "${p}" — Node built-ins are not available to game servers (lan-party SDK v1)` },
          ],
        };
      }
      return {
        errors: [
          { text: `imports "${p}" — game servers can import only their own files and "lan-party/sdk" types` },
        ],
      };
    });
  },
};

/**
 * Every static reference to a forbidden global is rewritten to a marker, so a
 * game that mentions `process` (or `globalThis.process`) fails the build with
 * the name, even on a code path no test ever reaches. Local variables of the
 * same name are untouched: esbuild only substitutes free identifiers.
 */
const forbiddenDefines: Record<string, string> = Object.fromEntries(
  FORBIDDEN_GLOBALS.flatMap((name) =>
    [name, `globalThis.${name}`, `self.${name}`, `window.${name}`].map((k) => [
      k,
      `${FORBIDDEN_MARK}${name}`,
    ]),
  ),
);
const FORBIDDEN_USE = new RegExp(`${FORBIDDEN_MARK}(\\w+)`, "g");

async function buildOneServer(def: GameDef, buildDir: string): Promise<string> {
  const outfile = serverOutfile(buildDir, def.manifest.id);
  await buildServerBundle(def.serverEntry, outfile);
  return outfile;
}

/**
 * Build a game server for the v1 environment: one self-contained IIFE with no
 * externals, evaluated in a vm context each round. Throws a readable error
 * naming any forbidden import or global.
 */
export async function buildServerBundle(entry: string, outfile: string): Promise<void> {
  const result = await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    format: "iife",
    globalName: BUNDLE_GLOBAL,
    platform: "neutral",
    target: "es2022",
    // Neutral resolves no package.json fields; there are no packages anyway.
    mainFields: [],
    sourcemap: "linked",
    logLevel: "silent",
    plugins: [serverImports],
    define: forbiddenDefines,
    outfile,
    write: false,
    metafile: true,
  });
  const js = result.outputFiles.find((f) => f.path.endsWith(".js"));
  if (!js) throw new Error("server build produced no output");
  const used = [...new Set([...js.text.matchAll(FORBIDDEN_USE)].map((m) => m[1]!))];
  if (used.length > 0) {
    // The marker is exact; which file it came from is only a hint for the
    // author, so a plain word search over the inputs is good enough.
    const where = (name: string): string => {
      const files = Object.keys(result.metafile.inputs).filter((f) => {
        try {
          return new RegExp(`\\b${name}\\b`).test(readFileSync(f, "utf8"));
        } catch {
          return false;
        }
      });
      return files.length ? ` (in ${files.join(", ")})` : "";
    };
    throw new Error(used.map((name) => forbiddenMessage(name) + where(name)).join(" "));
  }
  mkdirSync(dirname(outfile), { recursive: true });
  for (const f of result.outputFiles) writeFileSync(f.path, f.contents);
}

/** Read a built server for one round. Each round evaluates it in a fresh context. */
export function readGameBundle(builtFile: string): GameBundle {
  return { code: readFileSync(builtFile, "utf8"), filename: builtFile };
}

/** Compile one game's client (and shared) alone, to see whether it is the bad apple. */
async function probeClient(
  def: GameDef,
  shellDir: string,
  buildDir: string,
): Promise<void> {
  const imports = [`import ${JSON.stringify(def.clientEntry)};`];
  if (def.sharedEntry) imports.push(`import ${JSON.stringify(def.sharedEntry)};`);
  await esbuild.build({
    ...COMMON,
    stdin: {
      contents: imports.join("\n"),
      resolveDir: shellDir,
      sourcefile: "probe.tsx",
      loader: "tsx",
    },
    platform: "browser",
    // Nothing is written, but esbuild still needs an output path configured to
    // resolve CSS and asset imports, and the inherited linked source map needs
    // somewhere to point.
    outdir: join(buildDir, ".probe"),
    sourcemap: false,
    write: false,
  });
}

const reasonOf = (err: unknown): string =>
  String((err as { message?: string })?.message ?? err)
    .split("\n")
    .filter((l) => l.trim())
    .slice(0, 3)
    .join(" ");

/**
 * Build every game, isolating failures. A game whose server or client fails to
 * compile is dropped from the catalog with a warning rather than taking the
 * whole party down (decision 28) — the host must survive one bad download.
 */
export async function buildGames(
  defs: GameDef[],
  shellDir: string,
  buildDir: string,
): Promise<BuildReport> {
  mkdirSync(buildDir, { recursive: true });
  const failed: BuildFailure[] = [];
  const builtServers = new Map<string, string>();
  const drop = (def: GameDef, reason: string) =>
    failed.push({ id: def.manifest.id, name: def.manifest.name, reason });

  let survivors: GameDef[] = [];
  for (const def of defs) {
    try {
      builtServers.set(def.manifest.id, await buildOneServer(def, buildDir));
      survivors.push(def);
    } catch (err) {
      drop(def, reasonOf(err));
    }
  }

  // Fast path: one combined bundle, as before. Only when that fails do we pay
  // for per-game probing to find which game is at fault.
  try {
    await bundleClient(survivors, shellDir, buildDir);
  } catch (combinedErr) {
    const good: GameDef[] = [];
    for (const def of survivors) {
      try {
        await probeClient(def, shellDir, buildDir);
        good.push(def);
      } catch (err) {
        drop(def, reasonOf(err));
        builtServers.delete(def.manifest.id);
      }
    }
    // Every game compiles alone, so the fault is in the shell or the entry
    // glue — that is our bug, not a bad download, and must be loud.
    if (good.length === survivors.length) throw combinedErr;
    survivors = good;
    await bundleClient(survivors, shellDir, buildDir);
  }

  return { ok: survivors, failed, builtServers };
}

async function bundleClient(
  defs: GameDef[],
  shellDir: string,
  buildDir: string,
): Promise<void> {
  mkdirSync(buildDir, { recursive: true });
  const imports: string[] = [
    `import { boot } from ${JSON.stringify(join(shellDir, "boot.tsx"))};`,
  ];
  const entries: string[] = [];
  defs.forEach((def, i) => {
    imports.push(`import c${i} from ${JSON.stringify(def.clientEntry)};`);
    imports.push(`import m${i} from ${JSON.stringify(join(def.dir, "game.json"))};`);
    if (def.sharedEntry) {
      imports.push(`import s${i} from ${JSON.stringify(def.sharedEntry)};`);
    }
    entries.push(
      `{ manifest: m${i}, Client: c${i}, Shared: ${def.sharedEntry ? `s${i}` : "null"} }`,
    );
  });
  const entry = `${imports.join("\n")}\nboot([${entries.join(", ")}]);\n`;
  await esbuild.build({
    ...COMMON,
    stdin: {
      contents: entry,
      resolveDir: shellDir,
      sourcefile: "app-entry.tsx",
      loader: "tsx",
    },
    platform: "browser",
    minify: true,
    define: { "process.env.NODE_ENV": '"production"' },
    outfile: join(buildDir, "app.js"),
  });
}
