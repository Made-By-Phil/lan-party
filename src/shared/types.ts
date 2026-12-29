// Shared vocabulary for the host server, the shell, and games.
// This file must stay dependency-free and JSON-serializable throughout.

export type Role = "player" | "shared";

export interface PlayerInfo {
  id: string;
  name: string;
  teamId: string | null;
}

export interface Player extends PlayerInfo {
  connected: boolean;
  isLead: boolean;
  joinedAt: number;
  /** Last seen remote address. Debug label only — identity is the token. */
  debugAddr?: string;
}

export interface TeamInfo {
  id: string;
  name: string;
  color: string;
}

export interface GameResultEntry {
  gameId: string;
  gameName: string;
  endedAt: number;
  pointsByPlayer: Record<string, number>;
  summary?: string;
}

export type SessionPhase = "lobby" | "in-game";

export interface SessionState {
  phase: SessionPhase;
  players: Player[];
  teams: TeamInfo[];
  /** Cumulative party points ledger, per player. Team scores are always derived. */
  points: Record<string, number>;
  /** playerId -> gameId currently voted for. */
  votes: Record<string, string>;
  history: GameResultEntry[];
  activeGameId: string | null;
  /** gameId -> chosen values. Visible to everyone: you should know what you're voting for. */
  settings: Record<string, GameSettings>;
}

/** A curated-registry game as offered to the lobby browser. */
export interface RegistryListing {
  id: string;
  name: string;
  description: string;
  /** Already present in this party's catalog. */
  installed: boolean;
  /** Its engine range accepts this host. */
  compatible: boolean;
}

// ---------------------------------------------------------------------------
// Game settings: declared as data in game.json, never as code. The manifest
// already reaches every client in the catalog, so the shell renders a generic
// form with no game-side UI, and the host validates values without running
// game code.
// ---------------------------------------------------------------------------

export type SettingValue = number | boolean | string;

interface SettingBase {
  key: string;
  label: string;
  /** One line under the control. */
  help?: string;
}

export interface NumberSetting extends SettingBase {
  type: "number";
  default: number;
  min?: number;
  max?: number;
  step?: number;
}

export interface BooleanSetting extends SettingBase {
  type: "boolean";
  default: boolean;
}

export interface SelectSetting extends SettingBase {
  type: "select";
  default: string;
  options: { value: string; label: string }[];
}

export type SettingSpec = NumberSetting | BooleanSetting | SelectSetting;

/** Resolved values for one game: every declared key, always present. */
export type GameSettings = Record<string, SettingValue>;

export type TeamsRequirement = "none" | "optional" | "required";
export type DisplayMode = "device" | "shared-arena" | "adaptive";

export interface GameManifest {
  id: string;
  name: string;
  description: string;
  minPlayers: number;
  maxPlayers: number;
  teams: TeamsRequirement;
  /** Hz. 0 = event-driven (no tick loop). */
  tickRate: number;
  displayMode: DisplayMode;
  /**
   * Engine compatibility range, e.g. "^1.0.0". Required: a host refuses a game
   * that omits it or whose range excludes the host's ENGINE_VERSION.
   */
  engine: string;
  /** Knobs the party can set before a round. Rendered generically by the shell. */
  settings?: SettingSpec[];
  /**
   * The game's own version, semver `MAJOR.MINOR.PATCH` with an optional
   * prerelease (`1.2.0`, `2.0.0-beta.1`). Optional; absent means
   * `0.0.0-local` (see `manifestVersion`). Taps will require it (PRD-4).
   */
  version?: string;
  /**
   * Reserved (PRD-3). How the server runs. Default "js". Validated when
   * present; a 1.x host runs "js" only.
   */
  runtime?: "js" | "wasm";
  /** Reserved. Who publishes the game. Validated when present, otherwise unused. */
  publisher?: GamePublisher;
  /** Reserved (PRD-7). Validated when present, otherwise unused by a 1.x host. */
  license?: GameLicense;
}

/** The effective version of a game whose game.json declares none. */
export const LOCAL_VERSION = "0.0.0-local";

/** A manifest's declared version, or `0.0.0-local` when it has none. */
export const manifestVersion = (m: Pick<GameManifest, "version">): string => m.version ?? LOCAL_VERSION;

export interface GamePublisher {
  name: string;
  /** http(s) only. */
  url?: string;
}

export type GameLicense = { kind: "free" } | { kind: "paid"; sku: string };

// ---------------------------------------------------------------------------
// WebSocket protocol
// ---------------------------------------------------------------------------

/**
 * Wire protocol major version, sent in `joined`. A shell built for a
 * different major asks to be reloaded instead of misreading messages.
 */
export const PROTOCOL_VERSION = 1;

export type AdminOp =
  | { op: "kick"; playerId: string }
  | { op: "adjustPoints"; playerId: string; delta: number }
  | { op: "createTeam"; name?: string }
  | { op: "removeTeam"; teamId: string }
  | { op: "renameTeam"; teamId: string; name: string }
  | { op: "assignTeam"; playerId: string; teamId: string | null }
  | { op: "autoBalance"; teamCount: number }
  | { op: "startGame"; gameId: string }
  | { op: "setSetting"; gameId: string; key: string; value: SettingValue }
  | { op: "resetSettings"; gameId: string }
  | { op: "endGame" };

export type ClientMsg =
  | { type: "join"; token: string; name?: string; role: Role }
  | { type: "lobby.rename"; name: string }
  | { type: "lobby.vote"; gameId: string | null }
  | { type: "lobby.joinTeam"; teamId: string | null }
  | { type: "lobby.admin"; admin: AdminOp }
  /** Browse the curated registry from the party (lead or shared visual only). */
  | { type: "registry.search"; query?: string }
  | { type: "registry.install"; id: string }
  | { type: "game.action"; action: unknown }
  /**
   * Client-side failure forwarded to the host console. Guests are on phones with
   * no reachable devtools, so the host terminal is the only place to see these.
   */
  | { type: "client.error"; context: string; message: string; stack?: string };

export type ServerMsg =
  | { type: "joined"; self: Player | null; role: Role; protocol: number }
  | {
      type: "session";
      session: SessionState;
      catalog: GameManifest[];
      sharedVisualPresent: boolean;
      sharedVisualAllowed: boolean;
      /** Host epoch-ms when sent. The shell derives its clock offset from it. */
      serverNow: number;
    }
  | {
      type: "game.state";
      gameId: string;
      /** Public state; on the shared visual, shared state is merged over it. */
      state: unknown;
      /** Private per-player overlay (players only). */
      you?: unknown;
      /**
       * Roster seated in this round (may be fewer than the party). Frozen for
       * the round, so sent only in a connection's first game.state of each
       * round (a reconnect is a new connection and gets it again). Absent
       * means "unchanged": keep the one already received.
       */
      seated?: PlayerInfo[];
      /** Host epoch-ms when sent, the same clock as the game's Date.now(). */
      serverNow: number;
    }
  | { type: "game.over"; results: GameResultEntry }
  /** The game bundle changed; reload to pick it up. Never sent mid-round. */
  | { type: "reload"; reason?: string }
  | { type: "registry.results"; games: RegistryListing[]; error?: string }
  | {
      type: "registry.status";
      id: string;
      state: "installing" | "installed" | "error";
      message?: string;
    }
  | { type: "error"; message: string; code?: "kicked" | "shared-unavailable" };
