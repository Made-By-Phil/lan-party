import { useSyncExternalStore } from "react";
import {
  PROTOCOL_VERSION,
  type ClientMsg,
  type GameManifest,
  type Player,
  type PlayerInfo,
  type RegistryListing,
  type Role,
  type ServerMsg,
  type SessionState,
} from "../src/shared/types.ts";
import { ClockOffset } from "./clock.ts";

export interface ActiveGame {
  gameId: string;
  state: any;
  you?: any;
  seated: PlayerInfo[];
}

export interface ClientState {
  connected: boolean;
  everConnected: boolean;
  joined: boolean;
  role: Role | null;
  self: Player | null;
  session: SessionState | null;
  catalog: GameManifest[];
  sharedVisualPresent: boolean;
  sharedVisualAllowed: boolean;
  game: ActiveGame | null;
  toast: string | null;
  registry: RegistryState;
  /** The host speaks a different protocol major: this page must be reloaded. */
  outdated: boolean;
}

export interface RegistryState {
  open: boolean;
  loading: boolean;
  query: string;
  games: RegistryListing[];
  error: string | null;
  /** gameId -> what the install is currently doing. */
  status: Record<string, { state: "installing" | "installed" | "error"; message?: string }>;
}

const initial: ClientState = {
  connected: false,
  everConnected: false,
  joined: false,
  role: null,
  self: null,
  session: null,
  catalog: [],
  sharedVisualPresent: false,
  sharedVisualAllowed: true,
  game: null,
  toast: null,
  registry: { open: false, loading: false, query: "", games: [], error: null, status: {} },
  outdated: false,
};

const LS = {
  token: "lan-party:token",
  name: "lan-party:name",
  role: "lan-party:role",
};

// crypto.randomUUID() is secure-context only, and the whole point of this app is
// joining over http://<lan-ip>, which is not a secure context. getRandomValues is
// available everywhere, so build the UUID from it.
function randomToken(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  b[6] = (b[6]! & 0x0f) | 0x40; // version 4
  b[8] = (b[8]! & 0x3f) | 0x80; // variant 10x
  const hex = [...b].map((n) => n.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// Identity: a random token minted on first visit, kept in localStorage.
export function getToken(): string {
  let t = localStorage.getItem(LS.token);
  if (!t) {
    t = randomToken();
    localStorage.setItem(LS.token, t);
  }
  return t;
}

export function getSavedIdentity(): { name: string | null; role: Role | null } {
  const role = localStorage.getItem(LS.role);
  return {
    name: localStorage.getItem(LS.name),
    role: role === "player" || role === "shared" ? role : null,
  };
}

class Store {
  state: ClientState = initial;
  private listeners = new Set<() => void>();
  private ws: WebSocket | null = null;
  private retryMs = 500;
  private joinIntent: { name?: string; role: Role } | null = null;
  private toastTimer: ReturnType<typeof setTimeout> | null = null;
  private clock = new ClockOffset();

  /** The host's clock (epoch ms), corrected for this device's skew. */
  serverNow = (): number => this.clock.now();

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  getSnapshot = () => this.state;

  private set(partial: Partial<ClientState>) {
    this.state = { ...this.state, ...partial };
    for (const fn of this.listeners) fn();
  }

  connect(): void {
    const proto = location.protocol === "https:" ? "wss" : "ws";
    const ws = new WebSocket(`${proto}://${location.host}/ws`);
    this.ws = ws;
    ws.onopen = () => {
      this.retryMs = 500;
      this.set({ connected: true, everConnected: true });
      if (this.joinIntent) this.trySendJoin(this.joinIntent);
    };
    ws.onmessage = (ev) => {
      let msg: ServerMsg;
      try {
        msg = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      this.handle(msg);
    };
    ws.onclose = () => {
      if (this.ws !== ws || this.state.outdated) return;
      this.set({ connected: false, joined: false });
      setTimeout(() => this.connect(), this.retryMs);
      this.retryMs = Math.min(5000, this.retryMs * 2);
    };
    ws.onerror = () => ws.close();
  }

  private handle(msg: ServerMsg): void {
    if (this.state.outdated) return;
    if ((msg.type === "session" || msg.type === "game.state") && typeof msg.serverNow === "number") {
      this.clock.sample(msg.serverNow);
    }
    switch (msg.type) {
      case "joined":
        if (msg.protocol !== PROTOCOL_VERSION) {
          // A page served by an older or newer host would misread messages.
          // Stop and ask for a reload rather than misbehave.
          this.joinIntent = null;
          this.set({ outdated: true, joined: false });
          this.ws?.close();
          return;
        }
        this.set({ joined: true, role: msg.role, self: msg.self });
        if (this.joinIntent) {
          localStorage.setItem(LS.role, msg.role);
          if (this.joinIntent.name) localStorage.setItem(LS.name, this.joinIntent.name);
        }
        break;
      case "session": {
        const self = msg.session.players.find((p) => p.id === this.state.self?.id) ?? this.state.self;
        this.set({
          session: msg.session,
          catalog: msg.catalog,
          sharedVisualPresent: msg.sharedVisualPresent,
          sharedVisualAllowed: msg.sharedVisualAllowed,
          self,
        });
        if (msg.session.phase === "lobby" && this.state.game) this.set({ game: null });
        break;
      }
      case "game.state": {
        // The host sends the roster once per round per connection; later
        // states omit it. The cached game is cleared on game.over and on the
        // return to the lobby, so a cached roster never outlives its round.
        const seated = msg.seated ?? this.state.game?.seated;
        if (!seated) {
          this.reportError("game.state", new Error("game.state without a roster for a new round"));
        }
        this.set({
          game: {
            gameId: msg.gameId,
            state: msg.state,
            you: msg.you,
            seated: seated ?? [],
          },
        });
        break;
      }
      case "game.over":
        this.set({ game: null });
        break;
      case "registry.results":
        this.setRegistry({
          loading: false,
          games: msg.games,
          error: msg.error ?? null,
        });
        break;
      case "registry.status": {
        const status = { ...this.state.registry.status, [msg.id]: { state: msg.state, message: msg.message } };
        this.setRegistry({ status });
        // Mark it installed in the list we're already showing, so the button
        // settles even before the rebuild lands.
        if (msg.state === "installed") {
          this.setRegistry({
            games: this.state.registry.games.map((g) =>
              g.id === msg.id ? { ...g, installed: true } : g,
            ),
          });
        }
        if (msg.state === "error" && msg.message) this.showToast(msg.message);
        break;
      }
      case "reload":
        // The host rebuilt the bundle. Identity lives in localStorage, so a
        // reload drops everyone straight back into their seat.
        location.reload();
        break;
      case "error":
        if (msg.code === "kicked") {
          this.joinIntent = null;
          localStorage.removeItem(LS.role);
          this.set({ joined: false, self: null });
        } else if (msg.code === "shared-unavailable") {
          // Stored shared role no longer valid — fall back to the connect screen.
          if (this.joinIntent?.role === "shared") this.joinIntent = null;
          localStorage.removeItem(LS.role);
          this.set({ joined: false });
        }
        this.showToast(msg.message);
        break;
    }
  }

  join(intent: { name?: string; role: Role }): void {
    this.joinIntent = intent;
    this.trySendJoin(intent);
  }

  /**
   * Joining is the one path where a thrown error is invisible: it happens before
   * any screen transition, so a failure just looks like a dead button. Always
   * surface it — to the guest as a toast, to the host as a console error.
   */
  private trySendJoin(intent: { name?: string; role: Role }): void {
    try {
      this.send({
        type: "join",
        token: getToken(),
        name: intent.name,
        role: intent.role,
      });
    } catch (err) {
      // Don't retry a throwing join on every reconnect.
      this.joinIntent = null;
      this.reportError("join", err);
      this.showToast("Couldn't join the party. The host console has the details.");
    }
  }

  /** Log locally, forward to the host terminal, and never throw while doing so. */
  reportError(context: string, err: unknown): void {
    const e = err instanceof Error ? err : new Error(String(err));
    console.error(`[lan-party] ${context}:`, e);
    try {
      this.send({ type: "client.error", context, message: e.message, stack: e.stack });
    } catch {
      // Reporting must never mask the original failure.
    }
  }

  /** Forget the saved identity and return to the connect screen. */
  leave(): void {
    this.joinIntent = null;
    localStorage.removeItem(LS.role);
    this.set({ joined: false, role: null, self: null, game: null });
    this.ws?.close();
  }

  send(msg: ClientMsg): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  private setRegistry(partial: Partial<RegistryState>): void {
    this.set({ registry: { ...this.state.registry, ...partial } });
  }

  openRegistry(open: boolean): void {
    this.setRegistry({ open });
    if (open && this.state.registry.games.length === 0) this.searchRegistry("");
  }

  searchRegistry(query: string): void {
    this.setRegistry({ query, loading: true, error: null });
    this.send({ type: "registry.search", query });
  }

  installFromRegistry(id: string): void {
    this.setRegistry({ status: { ...this.state.registry.status, [id]: { state: "installing" } } });
    this.send({ type: "registry.install", id });
  }

  showToast(message: string): void {
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.set({ toast: message });
    this.toastTimer = setTimeout(() => this.set({ toast: null }), 4000);
  }
}

export const store = new Store();

export function useClient(): ClientState {
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}
