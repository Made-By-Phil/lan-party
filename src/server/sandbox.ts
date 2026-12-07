// The v1 game environment (PRD-1 §1, §4): one fresh `node:vm` context per
// round, holding only JavaScript's own built-ins plus a handful of standard
// globals that are wired to the host instead of the OS.
//
// This is the Node implementation of `wit/lan-party.wit`. The `host` interface
// is the object of functions handed to the prelude below; the `game` interface
// is the adapter the prelude returns. Everything that crosses between them is
// a primitive or a JSON string, exactly as the WIT says, so a QuickJS or Wasm
// runner can implement the same thing later without games noticing.
//
// It pins down the environment. It is NOT a security boundary: code in a vm
// context can still reach the host through well-known escapes. Real isolation
// is PRD-3.

import { formatWithOptions } from "node:util";
import vm from "node:vm";
import type { GameStorage } from "./storage.ts";
import { realScheduler, type Scheduler } from "./scheduler.ts";

/**
 * Globals a game server must not touch. Each is defined in the context as a
 * getter that throws an error naming it, and the build rejects a static
 * reference to any of them before the game ever runs (games.ts).
 */
export const FORBIDDEN_GLOBALS = [
  "process",
  "require",
  "module",
  "Buffer",
  "global",
  "__dirname",
  "__filename",
  "fetch",
  "WebSocket",
  "XMLHttpRequest",
  "EventSource",
  "setImmediate",
  "clearImmediate",
] as const;

/** Why a forbidden global is unavailable, phrased for the game author. */
export function forbiddenMessage(name: string): string {
  const hint =
    name === "process"
      ? " Read ctx.pace instead of LAN_PARTY_PACE, and keep data in ctx.storage."
      : name === "fetch" || name === "WebSocket" || name === "XMLHttpRequest" || name === "EventSource"
        ? " Game servers have no network access."
        : "";
  return `\`${name}\` is not available to game servers (lan-party SDK v1).${hint}`;
}

/**
 * The standard globals the host backs, and which `host` import in the WIT each
 * one is built on. Checked against the WIT by tests/wit-drift.test.ts.
 */
export const HOST_BACKED_GLOBALS: Record<string, string> = {
  "Date.now": "now",
  "new Date": "now",
  "performance.now": "monotonic",
  "Math.random": "random",
  setTimeout: "set-timer",
  setInterval: "set-timer",
  clearTimeout: "clear-timer",
  clearInterval: "clear-timer",
  console: "log",
};

/** Method names of the in-context adapter: the WIT `game` exports, camelCased. */
export const GAME_EXPORTS = [
  "create",
  "onAction",
  "tick",
  "onPlayerDisconnect",
  "onPlayerReconnect",
  "dispose",
  "getPublicState",
  "getPlayerState",
  "getSharedState",
  "onTimer",
] as const;

/** Live host timers across every sandbox in this process. Tests assert on it. */
let liveTimers = 0;
export const liveGameTimers = (): number => liveTimers;

/** The `host` interface as the prelude sees it. Every value is a primitive. */
interface HostImports {
  now(): number;
  monotonic(): number;
  random(): number;
  setTimer(delayMs: number, repeat: boolean): number;
  clearTimer(id: number): void;
  log(level: string, args: unknown[]): void;
  update(): void;
  end(resultsJson: string): void;
  storageGet(key: string): string | undefined;
  /** Returns an error message instead of throwing, so the game sees its own realm's Error. */
  storageSet(key: string, json: string): string | null;
  storageDelete(key: string): void;
  forbidden(name: string): string;
}

/** The `game` interface, implemented inside the context. */
interface GameAdapter {
  create(mod: unknown, ctxJson: string): string;
  onAction(playerId: string, actionJson: string | undefined): void;
  tick(dtMs: number): void;
  onPlayerDisconnect(playerId: string): void;
  onPlayerReconnect(playerId: string): void;
  dispose(): void;
  getPublicState(): string;
  getPlayerState(playerId: string): string | undefined;
  getSharedState(): string | undefined;
  onTimer(id: number): void;
  /** Public state and (optionally) public ⊕ shared, from ONE getPublicState() read. */
  snapshot(withShared: boolean): [string, string | undefined];
  clearTimers(): void;
}

/** Runs inside the context. Plain JS: it is evaluated, not type-stripped. */
const PRELUDE = String.raw`(function (host) {
  "use strict";
  const g = globalThis;
  const define = (obj, key, value) =>
    Object.defineProperty(obj, key, { value, writable: true, configurable: true, enumerable: false });

  // ---- clocks: host-backed, frozen for the duration of one host->game call
  const RealDate = Date;
  function HostDate(...args) {
    if (!new.target) return new RealDate(host.now()).toString();
    return Reflect.construct(RealDate, args.length === 0 ? [host.now()] : args, new.target);
  }
  Object.setPrototypeOf(HostDate, RealDate);
  HostDate.prototype = RealDate.prototype;
  define(RealDate.prototype, "constructor", HostDate);
  define(HostDate, "now", function now() { return host.now(); });
  define(HostDate, "parse", RealDate.parse);
  define(HostDate, "UTC", RealDate.UTC);
  Object.defineProperty(HostDate, "name", { value: "Date" });
  define(g, "Date", HostDate);
  define(g, "performance", Object.freeze({ now: function now() { return host.monotonic(); } }));

  // ---- randomness: seeded per round by the host
  define(Math, "random", function random() { return host.random(); });

  // ---- timers: the host owns them; the callbacks stay in here
  const callbacks = new Map();
  const arm = (repeat) => function (fn, ms, ...args) {
    if (typeof fn !== "function") throw new TypeError((repeat ? "setInterval" : "setTimeout") + " needs a function");
    const id = host.setTimer(Number(ms) || 0, repeat);
    callbacks.set(id, { fn, args, repeat });
    return id;
  };
  const disarm = function (id) {
    if (callbacks.delete(id)) host.clearTimer(id);
  };
  define(g, "setTimeout", arm(false));
  define(g, "setInterval", arm(true));
  define(g, "clearTimeout", disarm);
  define(g, "clearInterval", disarm);

  // ---- console: printed on the host, tagged with the game
  const log = (level) => function (...args) { host.log(level, args); };
  define(g, "console", Object.freeze({
    log: log("log"), info: log("info"), debug: log("debug"), warn: log("warn"),
    error: log("error"), trace: log("debug"),
  }));

  // ---- structuredClone: not a JS built-in, so it is provided here
  function clone(v, seen) {
    if (v === null || typeof v !== "object") {
      if (typeof v === "function" || typeof v === "symbol") {
        throw new TypeError("structuredClone: " + typeof v + " could not be cloned");
      }
      return v;
    }
    if (seen.has(v)) return seen.get(v);
    let out;
    if (Array.isArray(v)) {
      out = new Array(v.length); seen.set(v, out);
      for (let i = 0; i < v.length; i++) if (i in v) out[i] = clone(v[i], seen);
      return out;
    }
    if (v instanceof RealDate) { out = new RealDate(v.getTime()); seen.set(v, out); return out; }
    if (v instanceof RegExp) { out = new RegExp(v.source, v.flags); seen.set(v, out); return out; }
    if (v instanceof Map) { out = new Map(); seen.set(v, out); for (const [k, x] of v) out.set(clone(k, seen), clone(x, seen)); return out; }
    if (v instanceof Set) { out = new Set(); seen.set(v, out); for (const x of v) out.add(clone(x, seen)); return out; }
    if (v instanceof ArrayBuffer) { out = v.slice(0); seen.set(v, out); return out; }
    if (ArrayBuffer.isView(v)) { out = new v.constructor(v); seen.set(v, out); return out; }
    if (v instanceof Error) { out = new v.constructor(v.message); seen.set(v, out); return out; }
    out = {}; seen.set(v, out);
    for (const k of Object.keys(v)) out[k] = clone(v[k], seen);
    return out;
  }
  define(g, "structuredClone", function structuredClone(v) { return clone(v, new Map()); });

  // ---- everything that would reach the machine: absent, and says so
  for (const name of ${JSON.stringify(FORBIDDEN_GLOBALS)}) {
    Object.defineProperty(g, name, {
      configurable: false,
      enumerable: false,
      get() { throw new Error(host.forbidden(name)); },
    });
  }

  // ---- the game interface
  let game = null;
  const has = (name) => !!game && typeof game[name] === "function";
  const json = (where, v) => {
    try {
      return JSON.stringify(v);
    } catch (err) {
      throw new TypeError(where + "() is not JSON-serializable: " + (err && err.message));
    }
  };
  const readPublic = () => {
    const v = game.getPublicState();
    return v === undefined ? {} : v;
  };
  return {
    create(mod, ctxJson) {
      const createGame = mod && typeof mod === "object" ? mod.default : undefined;
      if (typeof createGame !== "function") {
        throw new TypeError("the server module must default-export a createGame(ctx) function");
      }
      const data = JSON.parse(ctxJson);
      const storage = Object.freeze({
        get(key) {
          const s = host.storageGet(String(key));
          return s === undefined ? undefined : JSON.parse(s);
        },
        set(key, value) {
          if (value === undefined) { host.storageDelete(String(key)); return; }
          const s = JSON.stringify(value);
          if (s === undefined) throw new TypeError("ctx.storage values must be JSON-serializable");
          const err = host.storageSet(String(key), s);
          if (err) throw new Error(err);
        },
        delete(key) { host.storageDelete(String(key)); },
      });
      const ctx = {
        settings: data.settings,
        players: data.players,
        teams: data.teams,
        seed: data.seed,
        pace: data.pace,
        storage,
        update() { host.update(); },
        end(results) { host.end(JSON.stringify(results === undefined ? {} : results)); },
      };
      game = createGame(ctx);
      if (!game || typeof game !== "object" || typeof game.onAction !== "function" || typeof game.getPublicState !== "function") {
        game = null;
        throw new TypeError("createGame(ctx) must return an object with onAction() and getPublicState()");
      }
      return JSON.stringify({ tick: has("tick") });
    },
    onAction(playerId, actionJson) {
      game.onAction(playerId, actionJson === undefined ? undefined : JSON.parse(actionJson));
    },
    tick(dtMs) { if (has("tick")) game.tick(dtMs); },
    onPlayerDisconnect(playerId) { if (has("onPlayerDisconnect")) game.onPlayerDisconnect(playerId); },
    onPlayerReconnect(playerId) { if (has("onPlayerReconnect")) game.onPlayerReconnect(playerId); },
    dispose() { if (has("dispose")) game.dispose(); },
    getPublicState() { return json("getPublicState", readPublic()); },
    getPlayerState(playerId) {
      if (!has("getPlayerState")) return undefined;
      const v = game.getPlayerState(playerId);
      return v === undefined ? undefined : json("getPlayerState", v);
    },
    getSharedState() {
      if (!has("getSharedState")) return undefined;
      const v = game.getSharedState();
      return v === undefined ? undefined : json("getSharedState", v);
    },
    onTimer(id) {
      const t = callbacks.get(id);
      if (!t) return;
      if (!t.repeat) callbacks.delete(id);
      t.fn(...t.args);
    },
    snapshot(withShared) {
      const pub = readPublic();
      const pubJson = json("getPublicState", pub);
      if (!withShared) return [pubJson, undefined];
      const extra = has("getSharedState") ? game.getSharedState() : undefined;
      if (extra && typeof extra === "object" && pub && typeof pub === "object") {
        return [pubJson, json("getSharedState", Object.assign({}, pub, extra))];
      }
      return [pubJson, pubJson];
    },
    clearTimers() { callbacks.clear(); },
  };
})`;

/** Small, fast, well-distributed 32-bit PRNG. Same seed, same sequence. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A fresh round seed. */
export const randomSeed = (): number => Math.floor(Math.random() * 0x1_0000_0000) >>> 0;

export interface SandboxOptions {
  /** `scope/name`, used to tag the game's console output. */
  label: string;
  seed: number;
  scheduler?: Scheduler;
  storage?: GameStorage;
  /** A timer the game set has fired. The runner calls back into fireTimer(). */
  onTimer(id: number): void;
  /** The game called ctx.update(). */
  onUpdate(): void;
  /** The game called ctx.end(). */
  onEnd(resultsJson: string): void;
  /** Where the game's console output goes. Defaults to the host console. */
  log?(level: string, line: string): void;
}

export interface GameContextData {
  settings: unknown;
  players: unknown;
  teams: unknown;
  seed: number;
  pace: number;
}

interface HostTimer {
  handle: unknown;
  ms: number;
  repeat: boolean;
}

/**
 * One round's game environment. Construct it, `load()` the bundle, `create()`
 * the game, call into it with the methods below, and `close()` it when the
 * round ends: that cancels every timer the game still holds.
 */
export class GameSandbox {
  private readonly opts: SandboxOptions;
  private readonly scheduler: Scheduler;
  private readonly context: vm.Context;
  private readonly adapter: GameAdapter;
  private readonly rng: () => number;
  private readonly origin: number;
  private readonly timers = new Map<number, HostTimer>();
  private nextTimer = 1;
  private depth = 0;
  private frozenNow = 0;
  private frozenMono = 0;
  private module: unknown = null;
  closed = false;

  constructor(opts: SandboxOptions) {
    this.opts = opts;
    this.scheduler = opts.scheduler ?? realScheduler;
    this.rng = mulberry32(opts.seed);
    this.origin = this.scheduler.monotonic();
    // DONT_CONTEXTIFY (Node 22.8+) gives the context an ordinary global object.
    // A contextified one routes property access through interceptors that skip
    // accessors, so the throwing getters for forbidden globals would read as
    // plain `undefined` instead of naming the global.
    // Older Nodes lack it; they fall back to a contextified global, where a
    // forbidden global reads as undefined (the build still rejects it by name).
    const plainGlobal = (vm.constants as unknown as { DONT_CONTEXTIFY?: unknown }).DONT_CONTEXTIFY;
    this.context = vm.createContext((plainGlobal ?? {}) as vm.Context, {
      name: `lan-party game ${opts.label}`,
    });
    const install = vm.runInContext(PRELUDE, this.context, {
      filename: "lan-party:prelude",
    }) as (host: HostImports) => GameAdapter;
    this.adapter = install(this.hostImports());
    // GAME_EXPORTS is what the WIT drift test checks; make it true here.
    for (const name of GAME_EXPORTS) {
      if (typeof (this.adapter as unknown as Record<string, unknown>)[name] !== "function") {
        throw new Error(`sandbox adapter is missing the WIT export "${name}"`);
      }
    }
  }

  private hostImports(): HostImports {
    return {
      now: () => (this.depth > 0 ? this.frozenNow : this.scheduler.now()),
      monotonic: () => (this.depth > 0 ? this.frozenMono : this.scheduler.monotonic() - this.origin),
      random: () => this.rng(),
      setTimer: (ms, repeat) => this.setTimer(ms, repeat),
      clearTimer: (id) => this.clearTimer(id),
      log: (level, args) => this.log(level, args),
      update: () => {
        if (!this.closed) this.opts.onUpdate();
      },
      end: (json) => {
        if (!this.closed) this.opts.onEnd(json);
      },
      storageGet: (key) => this.opts.storage?.get(key),
      storageSet: (key, json) => {
        if (!this.opts.storage) return null;
        try {
          this.opts.storage.set(key, json);
          return null;
        } catch (err) {
          return err instanceof Error ? err.message : String(err);
        }
      },
      storageDelete: (key) => this.opts.storage?.delete(key),
      forbidden: (name) => forbiddenMessage(name),
    };
  }

  /**
   * Run one host->game call. The game's clocks are frozen at the moment the
   * outermost call began (decision 3 / M14), so one action sees one "now",
   * however long the callback takes, and a replay sees the same times.
   */
  call<T>(fn: () => T): T {
    if (this.depth++ === 0) {
      this.frozenNow = this.scheduler.now();
      this.frozenMono = this.scheduler.monotonic() - this.origin;
    }
    try {
      return fn();
    } finally {
      this.depth--;
    }
  }

  /** Evaluate the built bundle (an IIFE assigning `__lpGame`). */
  load(code: string, filename: string): void {
    this.call(() => {
      // No importModuleDynamically: with no loader, Node rejects any import()
      // that survived bundling (a computed specifier), so nothing outside the
      // bundle can be loaded. A custom message would need
      // --experimental-vm-modules, so the rejection keeps Node's wording.
      const script = new vm.Script(code, { filename });
      script.runInContext(this.context);
    });
    this.module = (this.context as Record<string, unknown>).__lpGame;
  }

  /** Call the game's createGame(ctx). Throws whatever it throws. */
  create(data: GameContextData): { tick: boolean } {
    const caps = this.call(() => this.adapter.create(this.module, JSON.stringify(data)));
    return JSON.parse(caps) as { tick: boolean };
  }

  onAction(playerId: string, action: unknown): void {
    // JSON in, so the game gets objects built by its own realm's intrinsics.
    const json = action === undefined ? undefined : JSON.stringify(action);
    this.call(() => this.adapter.onAction(playerId, json));
  }

  tick(dtMs: number): void {
    this.call(() => this.adapter.tick(dtMs));
  }

  onPlayerDisconnect(playerId: string): void {
    this.call(() => this.adapter.onPlayerDisconnect(playerId));
  }

  onPlayerReconnect(playerId: string): void {
    this.call(() => this.adapter.onPlayerReconnect(playerId));
  }

  dispose(): void {
    this.call(() => this.adapter.dispose());
  }

  getPublicState(): string {
    return this.call(() => this.adapter.getPublicState());
  }

  getPlayerState(playerId: string): string | undefined {
    return this.call(() => this.adapter.getPlayerState(playerId));
  }

  getSharedState(): string | undefined {
    return this.call(() => this.adapter.getSharedState());
  }

  snapshot(withShared: boolean): { pub: string; shared?: string } {
    const [pub, shared] = this.call(() => this.adapter.snapshot(withShared));
    return shared === undefined ? { pub } : { pub, shared };
  }

  fireTimer(id: number): void {
    this.call(() => this.adapter.onTimer(id));
  }

  /** Timers the game currently holds on the host. */
  get timerCount(): number {
    return this.timers.size;
  }

  /** Cancel every timer the game holds. Safe to call repeatedly. */
  clearTimers(): void {
    for (const t of this.timers.values()) {
      this.scheduler.clearTimeout(t.handle);
      liveTimers--;
    }
    this.timers.clear();
    try {
      this.adapter.clearTimers();
    } catch {
      // The adapter is ours; this cannot throw, but release must never fail.
    }
  }

  /** End of round: no timer survives, and nothing new can be armed. */
  close(): void {
    this.clearTimers();
    this.closed = true;
    this.opts.storage?.flush();
  }

  private setTimer(ms: number, repeat: boolean): number {
    const id = this.nextTimer++;
    if (this.closed) return id; // armed after the round ended: never fires
    const delay = Math.max(repeat ? 1 : 0, Number.isFinite(ms) ? ms : 0);
    const timer: HostTimer = { handle: null, ms: delay, repeat };
    this.timers.set(id, timer);
    liveTimers++;
    this.arm(id, timer);
    return id;
  }

  private arm(id: number, timer: HostTimer): void {
    timer.handle = this.scheduler.setTimeout(() => {
      if (this.closed || this.timers.get(id) !== timer) return;
      if (timer.repeat) {
        this.arm(id, timer);
      } else {
        this.timers.delete(id);
        liveTimers--;
      }
      this.opts.onTimer(id);
    }, timer.ms);
  }

  private clearTimer(id: number): void {
    const t = this.timers.get(id);
    if (!t) return;
    this.scheduler.clearTimeout(t.handle);
    this.timers.delete(id);
    liveTimers--;
  }

  private log(level: string, args: unknown[]): void {
    const line = formatWithOptions({ colors: false, depth: 4 }, ...args);
    if (this.opts.log) return this.opts.log(level, line);
    const out = level === "error" ? console.error : level === "warn" ? console.warn : console.log;
    out(`[game ${this.opts.label}] ${line}`);
  }
}
