import type { GameResults } from "../sdk.ts";
import type { GameSettings, PlayerInfo, TeamInfo } from "../shared/types.ts";
import type { GameDef } from "./games.ts";
import { GameSandbox, randomSeed } from "./sandbox.ts";
import { realScheduler, type Scheduler } from "./scheduler.ts";
import type { GameStorage } from "./storage.ts";

/**
 * How many tick intervals the loop may fall behind before it stops trying to
 * catch up. Up to this many overdue ticks run back to back (keeping the
 * average rate); beyond it the backlog is dropped and counted.
 */
export const MAX_TICK_LAG = 3;

export interface RunnerCallbacks {
  /**
   * Rebroadcast game state to all connected clients. Event-driven games
   * (tickRate 0) call this after every accepted action and visible change;
   * real-time games call it once per tick.
   */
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
  /** Monotonic time the tick schedule is anchored to: tick n is due at start + n × interval. */
  private tickStart = 0;
  /** Index of the next tick due. */
  private tickIndex = 0;
  private lastTick = 0;
  private ticksRun = 0;
  private ticksSkipped = 0;
  /**
   * Real-time games only: state changed since the last broadcast, which the
   * next tick will send. Set by accepted actions, ctx.update() and timers.
   */
  private dirty = false;
  private stopped = false;
  /** ctx.update() was called during the current host->game call. */
  private updateRequested = false;
  /** JSON of the seated roster, frozen for the round. */
  readonly seatedJson: string;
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
    this.seatedJson = JSON.stringify(seated);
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
      this.tickStart = this.lastTick = this.scheduler.monotonic();
      this.tickIndex = 1;
      this.armTick();
    }
  }

  /** A real-time game: broadcasts ride the tick loop instead of following every event. */
  get realtime(): boolean {
    return this.tickMs > 0;
  }

  /**
   * Tick counters for the load probe (PRD-2): ticks run, and ticks dropped
   * because the host fell more than MAX_TICK_LAG intervals behind.
   */
  get tickStats(): { run: number; skipped: number } {
    return { run: this.ticksRun, skipped: this.ticksSkipped };
  }

  /**
   * Arm the next tick against its absolute due time, start + n × interval.
   * Re-arming relative to "now" lets every timer's lateness pile up: a 60 Hz
   * setInterval really ran at about 55 Hz. Anchored, a late tick only makes
   * the next delay shorter.
   */
  private armTick(): void {
    const due = this.tickStart + this.tickIndex * this.tickMs;
    const delay = Math.max(0, due - this.scheduler.monotonic());
    this.tickHandle = this.scheduler.setTimeout(() => {
      this.tickHandle = null;
      if (this.ended) return;
      this.tick();
      if (this.ended) return;
      this.tickIndex++;
      // Fell far behind (a stalled event loop, a long GC, a laptop lid): the
      // tick that just ran stands for the whole gap (its dt covers it), and
      // the backlog is dropped and counted instead of fired in a burst.
      const latest = Math.floor((this.scheduler.monotonic() - this.tickStart) / this.tickMs);
      const overdue = latest - this.tickIndex + 1;
      if (overdue > MAX_TICK_LAG) {
        this.ticksSkipped += overdue;
        this.tickIndex = latest + 1;
      }
      this.armTick();
    }, delay);
  }

  private tick(): void {
    const now = this.scheduler.monotonic();
    const dt = now - this.lastTick;
    this.lastTick = now;
    this.ticksRun++;
    this.mutate("tick", (s) => s.tick(dt));
    if (this.ended) return;
    // Every tick broadcasts, which also sends whatever actions, timers and
    // ctx.update() marked dirty since the last one.
    this.updateRequested = false;
    this.dirty = false;
    this.cb.broadcast();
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
   * clients even when the game forgot ctx.update(). In a real-time game the
   * next tick sends it instead.
   */
  private onTimer(id: number): void {
    if (this.ended) return;
    if (this.realtime) {
      // The tick broadcasts unconditionally, so no need to serialize here to
      // see whether anything changed.
      this.mutate("timer callback", (s) => s.fireTimer(id));
      if (!this.ended) this.flush(true);
      return;
    }
    const before = this.lastPub;
    this.mutate("timer callback", (s) => s.fireTimer(id));
    if (this.ended) return;
    if (this.updateRequested) return this.flush(true);
    if (this.snapshot().pub !== before) this.cb.broadcast();
  }

  /**
   * After a host->game call: broadcast if required (always after actions; or
   * when the game called ctx.update()), and reset the request flag.
   *
   * Real-time games (tickRate > 0) never broadcast here. The call marks state
   * dirty and the next tick sends one broadcast for everything since the
   * last: a 30 Hz game with four players pressing keys used to send ~125
   * state messages a second to every client. The cost is latency: an
   * action's effect reaches clients up to one tick interval later.
   */
  private flush(always: boolean): void {
    const asked = this.updateRequested;
    this.updateRequested = false;
    if (!always && !asked) return;
    if (this.realtime) this.dirty = true;
    else this.cb.broadcast();
  }

  /** State changed since the last broadcast and is waiting for the next tick (real-time games). */
  get pendingBroadcast(): boolean {
    return this.dirty;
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
