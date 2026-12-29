import type { WebSocket } from "ws";
import { satisfiesEngine } from "../engine.ts";
import { installGame } from "../install/install.ts";
import { fetchRegistry, findEntry, type RegistryIndex } from "../install/source.ts";
import { coerceSetting, resolveSettings } from "../shared/settings.ts";
import type { GameResults } from "../sdk.ts";
import type {
  AdminOp,
  ClientMsg,
  PlayerInfo,
  RegistryListing,
  Role,
  ServerMsg,
} from "../shared/types.ts";
import { PROTOCOL_VERSION } from "../shared/types.ts";
import type { GameDef } from "./games.ts";
import { readGameBundle } from "./games.ts";
import { GameRunner } from "./runner.ts";
import { MemoryStorage, type GameStorage, type StorageRegistry } from "./storage.ts";
import type { Session } from "./session.ts";

interface Conn {
  ws: WebSocket;
  role: Role | null;
  playerId: string | null;
  debugAddr?: string;
  /**
   * The round whose seated roster this connection has been sent. `seated` is
   * frozen for a round, so it rides only the first game.state of each round
   * per connection; a reconnect is a new connection and gets it again.
   */
  rosterSentFor?: GameRunner;
}

/** One broadcast's game.state, serialized once and finished per connection. */
interface GameFrame {
  /** `{"type":"game.state","gameId":…,"serverNow":…` — no closing brace. */
  head: string;
  /** `,"seated":[…]`, spliced in only for a connection's first state of the round. */
  roster: string;
  pub: string;
  shared?: string;
}

export interface InstallHooks {
  gamesDir: string;
  dataDir: string;
  shellDir: string;
  /** Rebuild and swap after a successful install. */
  refresh: () => Promise<void>;
}

export interface HubOptions {
  allowShared: boolean;
  /** Absent means in-party installing is unavailable (e.g. in tests). */
  install?: InstallHooks;
  /** Backs ctx.storage. Absent means storage lives in memory for the round only. */
  storage?: StorageRegistry;
  /** ctx.pace for every round. Default 1. */
  pace?: number;
  /** Don't print round-start lines (tests). */
  quiet?: boolean;
}

/**
 * The hub owns all live connections and routes the WebSocket protocol between
 * clients, the session, and the active game runner.
 */
export class Hub {
  private conns = new Set<Conn>();
  runner: GameRunner | null = null;

  session: Session;
  defs: GameDef[];
  private builtServers: Map<string, string>;
  private opts: HubOptions;

  constructor(
    session: Session,
    defs: GameDef[],
    builtServers: Map<string, string>,
    opts: HubOptions,
  ) {
    this.session = session;
    this.defs = defs;
    this.builtServers = builtServers;
    this.opts = opts;
    session.onChange = () => this.broadcastSession();
  }

  private pendingReload: string | null = null;
  private registryCache: { index: RegistryIndex; at: number } | null = null;

  get sharedVisualPresent(): boolean {
    return [...this.conns].some((c) => c.role === "shared");
  }

  /** Swap in a freshly built catalog. The running round, if any, is untouched. */
  setGames(defs: GameDef[], builtServers: Map<string, string>): void {
    this.defs = defs;
    this.builtServers = builtServers;
    this.broadcastSession();
  }

  /**
   * Ask every client to reload. Held until the lobby: interrupting a round to
   * pick up a game nobody is playing yet is never worth it (decision 33).
   */
  requestReload(reason: string): void {
    if (this.session.phase !== "lobby") {
      this.pendingReload = reason;
      return;
    }
    this.pendingReload = null;
    this.broadcast({ type: "reload", reason });
  }

  private flushPendingReload(): void {
    if (this.pendingReload && this.session.phase === "lobby") {
      const reason = this.pendingReload;
      this.pendingReload = null;
      this.broadcast({ type: "reload", reason });
    }
  }

  catalog() {
    return this.defs.map((d) => d.manifest);
  }

  // ---- connection lifecycle ---------------------------------------------

  handleConnection(ws: WebSocket, debugAddr?: string): void {
    const conn: Conn = { ws, role: null, playerId: null, debugAddr };
    this.conns.add(conn);
    // Immediate snapshot so the connect screen knows about the party
    // (shared-visual availability, roster) before joining.
    this.send(conn, this.sessionMsg());
    ws.on("message", (data) => {
      let msg: ClientMsg;
      try {
        msg = JSON.parse(String(data));
      } catch {
        return;
      }
      try {
        this.handleMsg(conn, msg);
      } catch (err) {
        console.error("[lan-party] error handling message:", err);
        this.send(conn, { type: "error", message: "internal error" });
      }
    });
    ws.on("close", () => this.handleClose(conn));
    ws.on("error", () => ws.close());
  }

  private handleClose(conn: Conn): void {
    this.conns.delete(conn);
    if (conn.playerId) {
      const pid = conn.playerId;
      const stillConnected = [...this.conns].some((c) => c.playerId === pid);
      if (!stillConnected) {
        this.session.disconnect(pid);
        this.runner?.onPlayerDisconnect(pid);
      }
    }
    if (conn.role === "shared") this.broadcastSession();
  }

  // ---- message routing ---------------------------------------------------

  private handleMsg(conn: Conn, msg: ClientMsg): void {
    if (msg.type === "join") return this.handleJoin(conn, msg);
    // Logged before the join gate: the most useful client errors are the ones
    // that stop a device from joining in the first place.
    if (msg.type === "client.error") return this.logClientError(conn, msg);
    if (conn.role === "player" && conn.playerId) {
      const pid = conn.playerId;
      switch (msg.type) {
        case "lobby.rename":
          return this.session.rename(pid, String(msg.name ?? ""));
        case "lobby.vote": {
          const gameId = msg.gameId;
          if (gameId !== null && !this.defs.some((d) => d.manifest.id === gameId)) return;
          return this.session.vote(pid, gameId);
        }
        case "lobby.joinTeam":
          return this.session.assignTeam(pid, msg.teamId ?? null);
        case "lobby.admin":
          if (!this.session.isLead(pid)) return;
          return this.handleAdmin(conn, msg.admin);
        case "game.action":
          return this.runner?.onAction(pid, msg.action);
      }
    }
    if (conn.role === "shared" && msg.type === "lobby.admin") {
      return this.handleAdmin(conn, msg.admin);
    }
    // Browsing and installing follow the same permission as admin ops: the
    // shared visual, or the party lead when there isn't one (decision 12).
    if (msg.type === "registry.search" || msg.type === "registry.install") {
      if (!this.canAdmin(conn)) return;
      if (msg.type === "registry.search") return void this.handleSearch(conn, msg.query);
      return void this.handleInstall(conn, msg.id);
    }
  }

  private canAdmin(conn: Conn): boolean {
    if (conn.role === "shared") return true;
    return !!conn.playerId && this.session.isLead(conn.playerId);
  }

  private async handleSearch(conn: Conn, query?: string): Promise<void> {
    if (!this.opts.install) {
      return this.send(conn, {
        type: "registry.results",
        games: [],
        error: "Installing games is not available on this host.",
      });
    }
    try {
      const index = await this.registryIndex();
      const q = (query ?? "").trim().toLowerCase();
      const games: RegistryListing[] = index.games
        .filter((g) =>
          !q ? true : `${g.id} ${g.name ?? ""} ${g.description ?? ""}`.toLowerCase().includes(q),
        )
        .slice(0, 40)
        .map((g) => ({
          id: g.id,
          name: g.name ?? g.id,
          description: g.description ?? "",
          installed: this.defs.some((d) => d.manifest.id === g.id),
          compatible: satisfiesEngine(g.engine),
        }));
      this.send(conn, { type: "registry.results", games });
    } catch (err) {
      this.send(conn, {
        type: "registry.results",
        games: [],
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** Cached briefly: a room of people tapping search shouldn't hammer the index. */
  private async registryIndex(): Promise<RegistryIndex> {
    const now = Date.now();
    if (this.registryCache && now - this.registryCache.at < 5 * 60_000) {
      return this.registryCache.index;
    }
    const index = await fetchRegistry();
    this.registryCache = { index, at: now };
    return index;
  }

  private async handleInstall(conn: Conn, id: string): Promise<void> {
    const hooks = this.opts.install;
    if (!hooks) {
      return this.send(conn, {
        type: "registry.status",
        id,
        state: "error",
        message: "Installing games is not available on this host.",
      });
    }
    this.broadcast({ type: "registry.status", id, state: "installing" });
    try {
      // Registry ids only. Arbitrary URLs are deliberately not installable from
      // the room: --trust is a decision for whoever owns the machine.
      const entry = findEntry(await this.registryIndex(), id);
      await installGame(entry.id, {
        gamesDir: hooks.gamesDir,
        dataDir: hooks.dataDir,
        shellDir: hooks.shellDir,
      });
      await hooks.refresh();
      this.broadcast({ type: "registry.status", id, state: "installed" });
    } catch (err) {
      this.broadcast({
        type: "registry.status",
        id,
        state: "error",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private handleJoin(conn: Conn, msg: Extract<ClientMsg, { type: "join" }>): void {
    if (msg.role === "shared") {
      if (!this.opts.allowShared) {
        return this.send(conn, {
          type: "error",
          message: "Shared visual is disabled on this party.",
          code: "shared-unavailable",
        });
      }
      if (this.sharedVisualPresent) {
        return this.send(conn, {
          type: "error",
          message: "A shared visual is already connected.",
          code: "shared-unavailable",
        });
      }
      conn.role = "shared";
      conn.playerId = null;
      conn.rosterSentFor = undefined;
      this.send(conn, { type: "joined", self: null, role: "shared", protocol: PROTOCOL_VERSION });
      this.broadcastSession();
      this.sendGameState(conn);
      return;
    }
    const token = String(msg.token ?? "").slice(0, 64);
    if (!token) {
      return this.send(conn, { type: "error", message: "Missing token." });
    }
    conn.role = "player";
    conn.playerId = token;
    conn.rosterSentFor = undefined;
    const player = this.session.connect(token, msg.name, conn.debugAddr);
    this.send(conn, { type: "joined", self: player, role: "player", protocol: PROTOCOL_VERSION });
    this.broadcastSession();
    if (this.runner) {
      this.runner.onPlayerReconnect(player.id);
      this.sendGameState(conn);
    }
  }

  /** Surface a guest device's error on the host terminal, tagged with who sent it. */
  private logClientError(
    conn: Conn,
    msg: Extract<ClientMsg, { type: "client.error" }>,
  ): void {
    const player = conn.playerId ? this.session.toState().players.find((p) => p.id === conn.playerId) : null;
    const who = player?.name ?? conn.role ?? "unjoined";
    const where = conn.debugAddr ? ` @ ${conn.debugAddr}` : "";
    // Untrusted input from the client: clamp before it reaches the terminal.
    const context = String(msg.context ?? "?").slice(0, 80);
    const message = String(msg.message ?? "").slice(0, 500);
    const stack = msg.stack ? String(msg.stack).slice(0, 2000) : null;
    console.error(`[lan-party] client error (${who}${where}) [${context}]: ${message}`);
    if (stack) console.error(stack);
  }

  private handleAdmin(conn: Conn, op: AdminOp): void {
    switch (op.op) {
      case "kick": {
        const pid = op.playerId;
        this.runner?.onPlayerDisconnect(pid);
        this.session.kick(pid);
        for (const c of this.conns) {
          if (c.playerId === pid) {
            this.send(c, {
              type: "error",
              message: "You were removed from the party.",
              code: "kicked",
            });
            c.playerId = null;
            c.ws.close();
          }
        }
        return;
      }
      case "adjustPoints":
        return this.session.adjustPoints(op.playerId, Number(op.delta));
      case "createTeam":
        this.session.createTeam(op.name);
        return;
      case "removeTeam":
        return this.session.removeTeam(op.teamId);
      case "renameTeam":
        return this.session.renameTeam(op.teamId, String(op.name ?? ""));
      case "assignTeam":
        return this.session.assignTeam(op.playerId, op.teamId);
      case "autoBalance":
        return this.session.autoBalance(Number(op.teamCount) || 2);
      case "startGame":
        void this.startGame(op.gameId, conn);
        return;
      case "setSetting": {
        // Settings are locked once a round starts: changing the rules under a
        // game in flight is never what anyone meant.
        if (this.session.phase !== "lobby") return;
        const def = this.defs.find((d) => d.manifest.id === op.gameId);
        const spec = def?.manifest.settings?.find((s) => s.key === op.key);
        if (!spec) return;
        const value = coerceSetting(spec, op.value);
        if (value === null) return;
        return this.session.setSetting(op.gameId, op.key, value);
      }
      case "resetSettings":
        if (this.session.phase !== "lobby") return;
        return this.session.resetSettings(op.gameId);
      case "endGame":
        this.runner?.end({ pointsByPlayer: {}, summary: "Ended by admin." });
        return;
    }
  }

  // ---- game lifecycle ----------------------------------------------------

  async startGame(gameId: string, byConn?: Conn): Promise<void> {
    const fail = (message: string) => {
      if (byConn) this.send(byConn, { type: "error", message });
    };
    if (this.session.phase !== "lobby") return fail("A game is already running.");
    const def = this.defs.find((d) => d.manifest.id === gameId);
    const built = this.builtServers.get(gameId);
    if (!def || !built) return fail(`Unknown game "${gameId}".`);

    const connected = this.session
      .toState()
      .players.filter((p) => p.connected)
      .sort((a, b) => a.joinedAt - b.joinedAt);
    if (connected.length < def.manifest.minPlayers) {
      return fail(`${def.manifest.name} needs at least ${def.manifest.minPlayers} players.`);
    }
    // Seat by join order up to maxPlayers; the rest sit this round out.
    const seated: PlayerInfo[] = connected
      .slice(0, def.manifest.maxPlayers)
      .map((p) => ({ id: p.id, name: p.name, teamId: p.teamId }));

    let teams = this.session.teams;
    if (def.manifest.teams === "none") {
      teams = [];
    } else {
      teams = teams.filter((t) => seated.some((p) => p.teamId === t.id));
    }
    if (def.manifest.teams === "required") {
      if (teams.length < 2 || seated.some((p) => !p.teamId)) {
        return fail(`${def.manifest.name} needs everyone on a team (at least 2 teams).`);
      }
    }

    let runner: GameRunner;
    try {
      const settings = resolveSettings(def.manifest.settings, this.session.settings[gameId]);
      runner = new GameRunner(
        def,
        seated,
        teams,
        settings,
        {
          broadcast: () => this.broadcastGameState(),
          onEnd: (results) => this.finishGame(results),
          wantsShared: () => this.sharedVisualPresent,
        },
        {
          bundle: readGameBundle(built),
          pace: this.opts.pace,
          storage: this.storageFor(gameId),
        },
      );
      this.runner = runner;
      // Logged before start: if createGame throws, the seed is what reproduces it.
      if (!this.opts.quiet) {
        console.log(`[lan-party] round of ${gameId} starting — seed ${runner.seed}`);
      }
      runner.start();
    } catch (err) {
      console.error(`[lan-party] failed to start "${gameId}":`, err);
      this.runner = null;
      return fail(`Failed to start ${def.manifest.name}.`);
    }
    this.session.phase = "in-game";
    this.session.activeGameId = gameId;
    this.session.changed();
    this.broadcastGameState();
  }

  private memoryStores = new Map<string, MemoryStorage>();

  /** ctx.storage for a game: on disk when the host has a data dir, else in memory. */
  private storageFor(gameId: string): GameStorage {
    if (this.opts.storage) return this.opts.storage.for(gameId);
    let s = this.memoryStores.get(gameId);
    if (!s) this.memoryStores.set(gameId, (s = new MemoryStorage()));
    return s;
  }

  /** Host shutdown: end the round's timers and write any pending game storage. */
  shutdown(): void {
    this.runner?.stop();
    this.opts.storage?.flushAll();
  }

  private finishGame(results: GameResults): void {
    const runner = this.runner;
    if (!runner) return;
    this.runner = null;
    runner.stop();
    // Let the finished round go: connections only held it to know the roster was sent.
    for (const c of this.conns) c.rosterSentFor = undefined;
    this.session.phase = "lobby";
    this.session.activeGameId = null;
    const entry = {
      gameId: runner.def.manifest.id,
      gameName: runner.def.manifest.name,
      endedAt: Date.now(),
      pointsByPlayer: results.pointsByPlayer ?? {},
      summary: results.summary,
    };
    this.session.recordResult(entry);
    this.broadcast({ type: "game.over", results: entry });
    // Back in the lobby: now is the moment a queued reload is harmless.
    this.flushPendingReload();
  }

  // ---- broadcasting ------------------------------------------------------

  private send(conn: Conn, msg: ServerMsg): void {
    if (conn.ws.readyState === conn.ws.OPEN) {
      conn.ws.send(JSON.stringify(msg));
    }
  }

  private broadcast(msg: ServerMsg): void {
    const raw = JSON.stringify(msg);
    for (const c of this.conns) {
      if (c.ws.readyState === c.ws.OPEN) c.ws.send(raw);
    }
  }

  private sessionMsg(): ServerMsg {
    return {
      type: "session",
      session: this.session.toState(),
      catalog: this.catalog(),
      sharedVisualPresent: this.sharedVisualPresent,
      sharedVisualAllowed: this.opts.allowShared,
      serverNow: Date.now(),
    };
  }

  broadcastSession(): void {
    this.broadcast(this.sessionMsg());
  }

  /**
   * Public (and shared) state is read from the game and serialized ONCE per
   * broadcast, then spliced into each connection's message; only the
   * per-player `you` overlay is read per player. A contract guarantee games
   * may rely on (PRD-1 §5), not just an optimisation.
   */
  broadcastGameState(): void {
    const runner = this.runner;
    if (!runner) return;
    const frame = this.gameFrame(runner);
    for (const c of this.conns) this.sendFrame(c, runner, frame);
  }

  private sendGameState(conn: Conn): void {
    const runner = this.runner;
    if (!runner || !conn.role) return;
    this.sendFrame(conn, runner, this.gameFrame(runner));
  }

  private gameFrame(runner: GameRunner): GameFrame {
    const snap = runner.snapshot();
    const head =
      `{"type":"game.state","gameId":${JSON.stringify(runner.def.manifest.id)}` +
      `,"serverNow":${Date.now()}`;
    return { head, roster: `,"seated":${runner.seatedJson}`, pub: snap.pub, shared: snap.shared };
  }

  private sendFrame(conn: Conn, runner: GameRunner, frame: GameFrame): void {
    if (!conn.role || conn.ws.readyState !== conn.ws.OPEN) return;
    let head = frame.head;
    if (conn.rosterSentFor !== runner) {
      head += frame.roster;
      conn.rosterSentFor = runner;
    }
    let raw: string;
    if (conn.role === "shared") {
      raw = `${head},"state":${frame.shared ?? frame.pub}}`;
    } else if (conn.playerId && runner.isSeated(conn.playerId)) {
      const you = runner.playerState(conn.playerId);
      raw = `${head},"state":${frame.pub}${you === undefined ? "" : `,"you":${you}`}}`;
    } else {
      // Not seated this round: public state only (the shell shows a wait screen).
      raw = `${head},"state":${frame.pub}}`;
    }
    conn.ws.send(raw);
  }
}
