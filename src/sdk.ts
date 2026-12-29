// Public SDK surface for game authors. Import as `lan-party/sdk`.
// Everything here is types — games carry no runtime dependency on the framework.

import type {
  GameManifest,
  GameSettings,
  PlayerInfo,
  Role,
  TeamInfo,
} from "./shared/types.ts";

export type {
  BooleanSetting,
  DisplayMode,
  GameLicense,
  GameManifest,
  GamePublisher,
  GameSettings,
  PlayerInfo,
  NumberSetting,
  Role,
  SelectSetting,
  SettingSpec,
  SettingValue,
  TeamInfo,
  TeamsRequirement,
} from "./shared/types.ts";

// ---------------------------------------------------------------------------
// Server side (server.ts): the host evaluates the game's bundle in a fresh
// sandbox each round and calls its default export once. The returned
// GameServer is authoritative.
//
// The canonical contract is wit/lan-party.wit (package lan-party:game@1.0.0);
// these hand-written types are checked against it by tests/wit-drift.test.ts.
//
// The server environment is fixed. Standard globals exist but are backed by
// the host: Date.now()/new Date() (host clock), performance.now() (monotonic
// since round start), Math.random() (seeded per round, see ctx.seed),
// setTimeout/setInterval/clear* (owned by the round, cancelled when it ends)
// and console (printed on the host). The clocks are frozen for the duration of
// each call into the game. There is no process, require, fetch, WebSocket,
// Buffer, or Node built-in.
// ---------------------------------------------------------------------------

export interface GameResults {
  /** Points to add to the party ledger. Guideline: ~0–100 per round. */
  pointsByPlayer: Record<string, number>;
  summary?: string;
}

export interface GameContext {
  /**
   * Values for the settings your game.json declares, already validated and
   * clamped by the host — every declared key is present, so read them directly
   * (`ctx.settings.rounds as number`) without defaulting again.
   */
  settings: GameSettings;
  /** Roster seated for this round, frozen at start. */
  players: PlayerInfo[];
  /** Teams in play (empty when the round is teamless). */
  teams: TeamInfo[];
  /**
   * Ask the host to rebroadcast state. Needed only for timer-driven
   * changes — after onAction and tick the host rebroadcasts automatically.
   * With tickRate > 0 the broadcast goes out with the next tick.
   */
  update(): void;
  /** Finish the round. The instance is discarded afterwards. */
  end(results: GameResults): void;
  /**
   * Seed behind Math.random for this round. Printed in the host log at round
   * start, so a round can be replayed (`lan-party validate --seed <n>`).
   */
  seed: number;
  /**
   * Multiplier for spectacle pauses (reveals, results screens): 1 at a party,
   * small in tests. Never apply it to gameplay clocks a player races against.
   */
  pace: number;
  /** Small persistent per-game key-value store (high scores, custom packs). */
  storage: GameStorage;
}

/**
 * Per-game storage that survives rounds and host restarts (but not
 * `lan-party reset-game-data`). Synchronous. Values are JSON: what you get back
 * is a fresh parse of what you stored. 256 KB per game.
 */
export interface GameStorage {
  /** The stored JSON value, or undefined. */
  get(key: string): unknown;
  /** Store a JSON-serializable value. Throws when over quota. `undefined` deletes. */
  set(key: string, value: unknown): void;
  delete(key: string): void;
}

export interface GameServer {
  /** Payloads arrive exactly as the client sent them — validate everything. */
  onAction(playerId: string, action: any): void;
  /**
   * Called at manifest.tickRate when > 0, on a fixed schedule. dtMs is the
   * real time since the last tick: about 1000 / tickRate, more after a stall.
   */
  tick?(dtMs: number): void;
  onPlayerDisconnect?(playerId: string): void;
  onPlayerReconnect?(playerId: string): void;
  /**
   * Called when the round ends for any reason, including an admin force-end,
   * after the host has already cancelled every timer the game set. Optional:
   * use it for anything else that needs tidying, such as flushing ctx.storage
   * writes you were batching.
   */
  dispose?(): void;
  /** Broadcast to everyone. Must be JSON-serializable. */
  getPublicState(): any;
  /** Private overlay for one player (their hand, their role, ...). */
  getPlayerState?(playerId: string): any;
  /** Extra state merged over public state on the shared visual. */
  getSharedState?(): any;
}

export type CreateGame = (ctx: GameContext) => GameServer;

// ---------------------------------------------------------------------------
// Client side (client.tsx / shared.tsx): default-export a React component
// receiving GameClientProps. The shell owns the chrome; the game owns its
// viewport.
// ---------------------------------------------------------------------------

export interface GameClientApi {
  gameId: string;
  manifest: GameManifest;
  /** getPublicState() (+ getSharedState() merged in on the shared visual). */
  state: any;
  /** getPlayerState(self.id) — undefined on the shared visual. */
  you: any;
  /** You. Null on the shared visual. */
  self: PlayerInfo | null;
  /** Roster seated in this round. */
  players: PlayerInfo[];
  teams: TeamInfo[];
  /** Cumulative party points ledger (all games so far). */
  points: Record<string, number>;
  /** Send an action to the game server. No-op on the shared visual. */
  send(action: any): void;
  sharedVisualPresent: boolean;
  /** True for the party lead (earliest-joined connected player). */
  isLead: boolean;
  role: Role;
  /**
   * The host's clock (epoch ms) as seen from this device, corrected for the
   * device's clock skew. Render countdowns as `deadline - game.now()`.
   *
   * Guaranteed to be a stable reference for the life of the page: it needs no
   * `this`, can be passed down as a prop or stored, and is safe in effect deps.
   */
  now(): number;
}

export interface GameClientProps {
  game: GameClientApi;
}
