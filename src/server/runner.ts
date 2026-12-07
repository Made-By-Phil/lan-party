import type { GameResults } from "../sdk.ts";
import type { GameSettings, PlayerInfo, TeamInfo } from "../shared/types.ts";
import type { GameDef } from "./games.ts";
import { GameSandbox, randomSeed } from "./sandbox.ts";
import { realScheduler, type Scheduler } from "./scheduler.ts";
import type { GameStorage } from "./storage.ts";

export interface RunnerCallbacks {
  /** Rebroadcast game state to all connected clients. */
  broadcast(): void;
  /** The round finished (game called ctx.end, or admin force-ended it). */
  onEnd(results: GameResults): void;
  /** Is a shared visual connected, so snapshots need shared state too? */
  wantsShared?(): boolean;
}

/** A built server bundle, read once when the round starts. */
export interface GameBundle {
  code: string;
  filename: string;
}

export interface RoundOptions {
  bundle: GameBundle;
  /** Seed behind Math.random. Random when absent; always exposed as ctx.seed. */
  seed?: number;
  /** ctx.pace. The host reads LAN_PARTY_PACE; games never do. */
  pace?: number;
  storage?: GameStorage;
  /** Clock and timers. Wall-clock by default; validate uses a fake one. */
  scheduler?: Scheduler;
  /** Game code threw. Default: log it and carry on (games crash; parties don't). */
  onError?(where: string, err: unknown): void;
  /** Where the game's console output goes. Default: the host console. */
  log?(level: string, line: string): void;
}

/** One broadcast's worth of serialized state. */
export interface Snapshot {
  /** JSON of getPublicState(). */
  pub: string;
  /** JSON of public ⊕ getSharedState(), when asked for. */
  shared?: string;
}

/**
 * Owns one in-flight game round: the sandbox the game runs in, its tick loop,
 * and the guard rails around game code (games are trusted but still crash).
 *
 * Every timer of the round belongs to the host: the tick loop here, and the
 * game's own setTimeout/setInterval in the sandbox. Ending the round by any
 * path cancels all of them before dispose() is called.
 */
export class GameRunner {
  ended = false;
  readonly seed: number;
  readonly pace: number;

  def: GameDef;
  seated: PlayerInfo[];
  teams: TeamInfo[];
  settings: GameSettings;
  private cb: RunnerCallbacks;
  private opts: RoundOptions;
  private scheduler: Scheduler;
  private sandbox: GameSandbox | null = null;
  private tickHandle: unknown = null;
  private tickMs = 0;
  private lastTick = 0;
  private stopped = false;
  /** ctx.update() was called during the current host->game call. */
  private updateRequested = false;
  /** Serialized state, valid until the game next runs mutating code. */
  private cached: Snapshot | null = null;
  private lastPub: string | null = null;

  constructor(
    def: GameDef,
    seated: PlayerInfo[],
    teams: TeamInfo[],
    settings: GameSettings,
    cb: RunnerCallbacks,
    opts: RoundOptions,
  ) {
    this.def = def;
    this.seated = seated;
    this.teams = teams;
    this.settings = settings;
    this.cb = cb;
    this.opts = opts;
    this.scheduler = opts.scheduler ?? realScheduler;
    this.seed = (opts.seed ?? randomSeed()) >>> 0;
    this.pace = opts.pace !== undefined && Number.isFinite(opts.pace) && opts.pace >= 0 ? opts.pace : 1;
  }

  /**
   * Evaluate the bundle in a fresh context and call createGame. Throws if the
   * bundle or createGame does: a round that cannot start is not a round.
   */
  start(): void {
    const sandbox = new GameSandbox({
      label: this.def.manifest.id,
      seed: this.seed,
      scheduler: this.scheduler,
      storage: this.opts.storage,
      onTimer: (id) => this.onTimer(id),
      onUpdate: () => {
        this.updateRequested = true;
      },
      onEnd: (json) => {
        let results: GameResults;
        try {
          results = JSON.parse(json) as GameResults;
        } catch {
          results = { pointsByPlayer: {} };
        }
        this.end(results);
      },
      log: this.opts.log,
    });
    this.sandbox = sandbox;
    try {
      sandbox.load(this.opts.bundle.code, this.opts.bundle.filename);
      sandbox.create({
        settings: this.settings,
        players: this.seated,
        teams: this.teams,
        seed: this.seed,
        pace: this.pace,
      });
    } catch (err) {
      this.ended = true;
      this.stop();
      throw err;
    }
    this.updateRequested = false;
    const hz = this.def.manifest.tickRate;
    if (hz > 0 && !this.ended) {
      this.tickMs = 1000 / hz;
      this.lastTick = this.scheduler.monotonic();
      this.armTick();
    }
  }

  private armTick(): void {
    this.tickHandle = this.scheduler.setTimeout(() => {
      this.tickHandle = null;
      if (this.ended) return;
      this.armTick();
      this.tick();
    }, this.tickMs);
  }

  private tick(): void {
    const now = this.scheduler.monotonic();
    const dt = now - this.lastTick;
    this.lastTick = now;
    this.mutate("tick", (s) => s.tick(dt));
    if (!this.ended) this.flush(true);
  }

  isSeated(playerId: string): boolean {
    return this.seated.some((p) => p.id === playerId);
  }

  onAction(playerId: string, action: unknown): void {
    if (this.ended || !this.isSeated(playerId)) return;
    this.mutate("onAction", (s) => s.onAction(playerId, action));
    if (!this.ended) this.flush(true);
  }

  onPlayerDisconnect(playerId: string): void {
    if (this.ended || !this.isSeated(playerId)) return;
    this.mutate("onPlayerDisconnect", (s) => s.onPlayerDisconnect(playerId));
    if (!this.ended) this.flush(true);
  }

  onPlayerReconnect(playerId: string): void {
    if (this.ended || !this.isSeated(playerId)) return;
    this.mutate("onPlayerReconnect", (s) => s.onPlayerReconnect(playerId));
    // The reconnecting client is sent state by the hub; others only need it
    // if the game asked.
    if (!this.ended) this.flush(false);
  }

  /**
   * A game timer fired. Broadcast if the game asked to (ctx.update) or if its
   * public state visibly changed — so a timer-driven phase change reaches
   * clients even when the game forgot ctx.update().
   */
  private onTimer(id: number): void {
    if (this.ended) return;
    const before = this.lastPub;
    this.mutate("timer callback", (s) => s.fireTimer(id));
    if (this.ended) return;
    if (this.updateRequested) return this.flush(true);
    if (this.snapshot().pub !== before) this.cb.broadcast();
  }

  /** Broadcast if required (always after actions and ticks), and reset the request flag. */
  private flush(always: boolean): void {
    const asked = this.updateRequested;
    this.updateRequested = false;
    if (always || asked) this.cb.broadcast();
  }

  /** Run game code that may change state. Invalidates the cached snapshot. */
  private mutate(where: string, fn: (s: GameSandbox) => void): void {
    const s = this.sandbox;
    if (!s || s.closed) return;
    this.cached = null;
    this.guard(where, () => fn(s));
    this.cached = null;
  }

  /**
   * Public (and, with a shared visual, shared) state serialized once. The hub
   * calls this once per broadcast and sends the same text to every client:
   * "public state is read once per broadcast" is a contract guarantee.
   */
  snapshot(): Snapshot {
    const wantShared = this.cb.wantsShared?.() ?? false;
    if (this.cached && (!wantShared || this.cached.shared !== undefined)) return this.cached;
    const s = this.sandbox;
    const snap =
      (s && this.guard("getPublicState", () => s.snapshot(wantShared))) ||
      { pub: this.lastPub ?? "{}", shared: wantShared ? (this.lastPub ?? "{}") : undefined };
    this.cached = snap;
    this.lastPub = snap.pub;
    return snap;
  }

  /** JSON of getPlayerState(playerId), or undefined. */
  playerState(playerId: string): string | undefined {
    const s = this.sandbox;
    if (!s) return undefined;
    return this.guard("getPlayerState", () => s.getPlayerState(playerId));
  }

  /** Parsed public state. Convenience for tests and tools; broadcasts use snapshot(). */
  publicState(): unknown {
    return JSON.parse(this.snapshot().pub);
  }

  /** Host timers this round still holds: the game's plus the tick loop. */
  get liveTimers(): number {
    return (this.sandbox?.timerCount ?? 0) + (this.tickHandle !== null ? 1 : 0);
  }

  end(results: GameResults): void {
    if (this.ended) return;
    this.ended = true;
    this.stop();
    this.cb.onEnd(results);
  }

  /**
   * Release the round: cancel the tick loop and every game timer, then let the
   * game dispose. Idempotent. Timers set during dispose() are cancelled too.
   */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.ended = true;
    if (this.tickHandle !== null) this.scheduler.clearTimeout(this.tickHandle);
    this.tickHandle = null;
    const s = this.sandbox;
    if (!s) return;
    s.clearTimers();
    this.guard("dispose", () => s.dispose());
    s.close();
  }

  /** Run game code without letting a game bug take the party down. */
  private guard<T>(where: string, fn: () => T): T | undefined {
    try {
      return fn();
    } catch (err) {
      if (this.opts.onError) this.opts.onError(where, err);
      else console.error(`[lan-party] game "${this.def.manifest.id}" threw in ${where}:`, err);
      return undefined;
    }
  }
}
