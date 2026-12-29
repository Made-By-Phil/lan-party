# LAN Party — Design

LAN Party is an opinionated backbone for building and playing quick local-multiplayer
games. One computer hosts a party; everyone else joins from their phone or laptop
browser over the local network. Games are drop-in folders. The framework provides the
lobby, identity, teams, cross-game points, voting, and a "shared visual" (the smart TV
in the room); games provide rules and UI.

This document is the source of truth for architecture. The game contract itself is
defined in [`wit/lan-party.wit`](../wit/lan-party.wit) (SDK v1, package
`lan-party:game@1.0.0`); `src/sdk.ts` is its hand-written TypeScript view, checked
against it by `tests/wit-drift.test.ts`. Decisions and their rationale live in
[decisions.md](./decisions.md).

## Goals and non-goals

**Goals**
- Zero-friction join: open `http://<host-ip>:<port>` on any browser, type a name, play.
- Zero-friction game authoring: a game is a folder of TypeScript source. No build step,
  no per-game dependencies, no boilerplate beyond one manifest + three files.
- Support the full spectrum from turn-based (Blackjack) to real-time (Bomberman).
- Quick rounds. A game session should be minutes, not hours.

**Non-goals (deliberate limitations)**
- No security. No auth, no TLS. Game servers run in a `node:vm` context that fixes
  their environment (SDK v1), but that is **not a security boundary**: `--trust` still
  means "this code runs on my machine". Real isolation is PRD-3.
- No internet play, no matchmaking, no persistence beyond the party session file and
  each game's own small `ctx.storage`.
- No replacing complex games. The SDK optimizes for small state machines and small
  real-time sims, not MMOs.

## System overview

```
┌────────────── Host computer ──────────────┐
│  lan-party CLI (Node)                     │
│  ├─ HTTP server: serves shell + bundles   │
│  ├─ WebSocket server: all realtime comms  │
│  ├─ Session: players, teams, points,      │
│  │   votes, phase (lobby | in-game)       │
│  ├─ Game loader: discovers games/,        │
│  │   bundles them (esbuild), runs the     │
│  │   active game's server in a fresh vm   │
│  │   context per round                    │
│  ├─ Session file: .lan-party/session.json │
│  └─ Game storage: .lan-party/storage/     │
└───────────────────────────────────────────┘
        ▲ ws                ▲ ws
   ┌────┴─────┐        ┌────┴───────────┐
   │ Players  │        │ Shared visual  │
   │ (phones, │        │ (the room TV)  │
   │ laptops) │        │ 0 or 1 per     │
   │ 1..N     │        │ party          │
   └──────────┘        └────────────────┘
```

- **The host is authoritative.** All game state lives in the host process. Clients send
  actions; the host broadcasts state snapshots. Clients render state, nothing more.
- **Roles.** A connection is either a `player` or the `shared` visual. On first
  connection, if no shared visual is designated (and `--no-shared-visual` wasn't
  passed), the connect screen offers both roles. At most one shared visual at a time.
- **Identity.** Each browser generates a random token stored in `localStorage` on first
  join. Token → player. Reconnects (page refresh, wifi blip, IP change) resume the same
  seat. The client's IP is recorded as a debug label only.
- **Admin.** The shared visual has admin controls (kick, adjust points, manage teams,
  start/end games). Because a party may have no shared visual, the earliest-joined
  connected player is the **party lead** and gets the same controls on their device.
- **Persistence.** The session (players, teams, points ledger, game history) is
  debounce-written to `.lan-party/session.json` in the working directory. Restarting
  the host resumes the party; clients auto-reconnect. In-flight game rounds are lost —
  rounds are short by design. `--fresh` starts a new session.
- **Game storage** (`ctx.storage`) is the game's data, not the party's: it lives in
  `.lan-party/storage/<scope>/<name>.json`, survives `--fresh`, and is wiped only by
  `lan-party reset-game-data [<id>]`.

## The stack

- **Node ≥ 20, TypeScript everywhere** — server, SDK, shell, and games.
- **React** for all client UI (shell and games).
- **esbuild at host startup** is the only bundler. The host builds one client bundle
  containing the shell plus every discovered game's client code (single React instance,
  no dynamic-import machinery). It also bundles each game's server to
  `.lan-party/build/` as a self-contained IIFE (`platform: "neutral"`, no externals),
  which each round evaluates in a fresh `node:vm` context (see
  [The server environment](#the-server-environment)). Adding or changing a game folder
  triggers a rebuild; clients reload between rounds. Builds take well under a second.
- **`ws`** for WebSockets. JSON messages. Full-state snapshots, no diffing — LAN
  bandwidth makes this a non-problem at party scale, and it keeps games trivial to
  write.
- Dependencies are deliberately minimal: `ws`, `esbuild`, `react`, `react-dom`,
  `qrcode-terminal`.

## CLI

```
npx lan-party [options]
  --port <n>          Port (default 4700)
  --games-dir <path>  Games directory (default ./games)
  --no-shared-visual  Never offer the shared-visual role on the connect screen
  --fresh             Ignore any saved session file and start a new party
                      (game storage is kept)

lan-party validate <path> [--seed <n>] [--quick] [--skip-smoke]
lan-party reset-game-data [<id>]
```

`LAN_PARTY_PACE` (read by the host only) scales games' spectacle pauses through
`ctx.pace`.

On start it prints the LAN URL (e.g. `http://192.168.1.23:4700`) and a QR code for it.

## Session model

```ts
Player   { id, name, connected, isLead, teamId | null, debugAddr }
Team     { id, name, color }
Session  { phase: 'lobby' | 'in-game', players, teams, points: Record<playerId, number>,
           votes: Record<playerId, gameId>, history: GameResult[], activeGameId | null }
```

- **Points** are a per-player ledger accumulated across games. Team scores are always
  derived (sum of members), never stored.
- **Voting**: in the lobby, each player may vote for one catalog game. Votes are
  tallied live; admin/lead starts a game (voting informs, doesn't auto-start).
- **Teams**: players self-select in the lobby; admin can also assign, shuffle, and
  auto-balance. Games declare `teams: "none" | "optional" | "required"` and the lobby
  enforces it at start time.
- **Late joiners** during a game land in a waiting screen and join the lobby when the
  round ends. Disconnected players keep their seat, points, and team.

## Game SDK

A game is a folder inside the games directory:

```
games/my-game/
  game.json     manifest
  server.ts     authoritative game logic (runs on the host in a vm context; trusted)
  client.tsx    player-device UI (React)
  shared.tsx    optional shared-visual UI (React)
  *             anything else the game wants to import (data files, helpers)
```

### game.json

```jsonc
{
  "id": "my-game",            // unique, matches folder name by convention
  "name": "My Game",
  "description": "One line shown in the catalog.",
  "minPlayers": 1,
  "maxPlayers": 8,
  "teams": "none",            // "none" | "optional" | "required"
  "tickRate": 0,              // Hz; 0 = event-driven (turn-based), >0 = host calls tick()
  "displayMode": "device",    // see below
  "engine": "^1.0.0",         // required: SDK contract range
  "version": "1.0.0"          // optional: the game's own semver
}
```

- `engine` is **required** since v1. A host refuses a game whose range excludes its
  `ENGINE_VERSION` (a 1.x host refuses `^0.x`: there is no legacy mode).
- `version` is optional: semver `MAJOR.MINOR.PATCH` with an optional prerelease,
  schema-checked when present (a malformed value fails `validate` and install). Absent
  means `0.0.0-local`. The install lockfile (`.lan-party/installed.json`) records the
  effective version. Taps will require it (PRD-4); a 1.x host does not.
- Reserved fields, schema-checked when present and otherwise ignored by a 1.x host:
  `runtime: "js" | "wasm"` (a 1.x host runs `"js"` only), `publisher: { name, url? }`,
  `license: { kind: "free" } | { kind: "paid", sku }`.
- Unknown top-level fields are ignored, so a newer game stays loadable on an older 1.x
  host.

**`displayMode` is a per-game choice** — the framework never mandates where a game
renders:
- `"device"` — gameplay renders on each player's device; a `shared.tsx`, if present,
  shows ambient info (scores, table state).
- `"shared-arena"` — the shared visual is the primary display (`shared.tsx` required);
  player devices render controllers. If the party has no shared visual, the player view
  should degrade to render the arena itself (the SDK exposes
  `sharedVisualPresent` so the client can adapt).
- `"adaptive"` — the game decides at runtime using `sharedVisualPresent`.

### server.ts contract

```ts
import type { GameServer, GameContext } from "lan-party/sdk";

export default function createGame(ctx: GameContext): GameServer {
  // build initial state from ctx.players / ctx.teams
  return {
    onAction(playerId, action) { ... },   // validate! clients are just suggestions
    tick(dtMs) { ... },                   // only called if manifest.tickRate > 0
    onPlayerDisconnect(playerId) { ... }, // optional
    onPlayerReconnect(playerId) { ... },  // optional
    dispose() { ... },                    // optional: timers are already cancelled
    getPublicState() { return ... },      // broadcast to everyone
    getPlayerState(playerId) { return ... }, // optional: private per-player overlay
    getSharedState() { return ... },      // optional: richer state for the shared visual
  };
}
```

`GameContext` provides:
- `players: PlayerInfo[]` — the seated roster (id, name, teamId) frozen at start.
- `teams: TeamInfo[]` — teams in play (empty when teamless).
- `update()` — ask the host to rebroadcast state (for timer-driven changes; after
  `onAction` and `tick` the host rebroadcasts automatically). With `tickRate > 0` the
  broadcast goes out with the next tick (see [Broadcast cadence](#websocket-protocol-shell--host)).
- `end(results)` — finish the game: `{ pointsByPlayer: Record<playerId, number>,
  summary?: string }`. The lobby adds points into the party ledger and returns everyone
  to the lobby. Guideline: award on a ~0–100 scale per round so games feel comparable.
- `settings` — values for the knobs `game.json` declares, validated and clamped.
- `seed` — the seed behind `Math.random` this round, printed in the host log at round
  start so a round can be reproduced (`lan-party validate --seed <n>`).
- `pace` — multiplier for spectacle pauses: 1 at a party, small in test harnesses.
- `storage` — `get/set/delete`, synchronous, JSON values, 256 KB per game.

Rules the host enforces: state must be JSON-serializable; `onAction` payloads arrive
exactly as the client sent them (validate everything); after `end()` the instance is
discarded.

### The server environment

Each round evaluates the game's bundle in a **fresh `node:vm` context** that holds only
JavaScript's own built-ins plus a few standard globals wired to the host
(`src/server/sandbox.ts`):

| Global | Backed by (WIT `host`) | Behaviour |
|---|---|---|
| `Date.now()`, `new Date()` | `now` | host epoch-ms, the clock behind `serverNow` |
| `performance.now()` | `monotonic` | ms since the round started |
| `Math.random()` | `random` | seeded per round (`ctx.seed`) |
| `setTimeout`/`setInterval`/`clear*` | `set-timer`/`clear-timer` | owned by the round |
| `console.*` | `log` | printed as `[game scope/name] …` |
| `structuredClone` | (in-context) | deep copy |

- **Time is frozen per host→game call.** Every call into the game (`createGame`,
  `onAction`, `tick`, a timer callback, `onPlayer*`, the state getters) sees one
  `Date.now()`/`performance.now()` for its whole duration. Same seed + same inputs at
  the same times ⇒ same states.
- **The host owns every timer.** The runner keeps a per-round table; all of them, and
  the tick loop, are cancelled on every end path (natural end, admin force-end, host
  shutdown, the round ending after a hot reload) **before** `dispose()` is called, and
  anything `dispose()` arms is cancelled too. After a timer callback the host
  broadcasts if the game called `ctx.update()` or its public state changed (in a
  real-time game, with the next tick).
- **Ticks keep time.** With `tickRate > 0`, tick *n* is armed for round start + *n* ×
  interval, not "interval after the last one", so timer lateness does not accumulate
  (a re-armed 60 Hz loop really ran at ~55 Hz). `tick(dtMs)` gets the real elapsed
  time since the previous tick. If the loop falls more than 3 intervals behind
  (`MAX_TICK_LAG`), the tick that runs stands for the whole gap and the backlog is
  dropped rather than fired in a burst; the runner counts ticks run and skipped
  (`GameRunner.tickStats`) for the PRD-2 probe. On `validate`'s fake clock the
  schedule is exact.
- **Absent:** `process`, `require`, `module`, `Buffer`, `global`, `fetch`,
  `WebSocket`, `XMLHttpRequest`, `setImmediate` and the like. A static reference
  fails the build with the global's name; a computed one throws an error naming it.
  Imports of Node built-ins or packages fail the build naming the import; a game may
  import only its own files (code, JSON, text) and `lan-party/sdk` types.
- Everything crossing the boundary is a primitive or JSON text, as in the WIT. Actions,
  settings and the roster are parsed inside the context, so a game never sees objects
  from the host's realm.
- `lan-party validate` runs the game through this same runner on a fake clock: junk
  input, a stretch of game time, a **determinism** replay (two runs, same seed, same
  schedule, identical public states) and a **release** check (no host timer left after
  the round ends).
- This fixes the environment; it does **not** contain hostile code. See non-goals.

### client.tsx / shared.tsx contract

```tsx
import type { GameClientProps } from "lan-party/sdk";

export default function MyGameClient({ game }: GameClientProps) {
  const { state, you, self, players, teams, send, sharedVisualPresent, isLead, now } = game;
  // state  = getPublicState() (+ getSharedState() merged in on the shared visual)
  // you    = getPlayerState(self.id)  (undefined on the shared visual)
  // send(action) → server onAction   (no-op on the shared visual)
  // now()  = the host's clock from this device: countdowns are deadline - now()
  return <button onClick={() => send({ type: "hit" })}>Hit</button>;
}
```

Both files default-export a React component. The shell owns the chrome (header,
connection status, leave button); the game owns everything inside its viewport.

## WebSocket protocol (shell ⇄ host)

One endpoint, JSON messages, `{ type, ... }`.

Client → host: `join {token, name, role}`, `lobby.rename`, `lobby.vote {gameId}`,
`lobby.joinTeam {teamId}`, `lobby.admin {op, ...}` (lead/shared only: kick,
adjustPoints, teams CRUD, autoBalance, startGame, endGame), `game.action {action}`.

Host → client: `joined {self, role, protocol}`,
`session {session, catalog, sharedVisualPresent, sharedVisualAllowed, serverNow}`
(broadcast on any lobby/roster change), `game.state {gameId, state, you?, seated?,
serverNow}`, `game.over {results}`, `reload`, `registry.*`, `error {message, code?}`.

- **Versioned.** `joined.protocol` is the protocol major (`PROTOCOL_VERSION`, now 1). A
  shell built for a different major stops and shows "this page is out of date, reload".
- **Clock.** `serverNow` is host epoch-ms at send time. The shell keeps a smoothed
  offset (the least-delayed recent sample, eased; resynced on a device clock jump) and
  exposes the host's clock to games as `game.now()`.
- **Broadcast once.** A broadcast reads `getPublicState()` (and, with a shared visual,
  `getSharedState()`) once, serializes each once, and splices the per-player `you` in
  per connection. "Public state is read once per broadcast" is a contract guarantee
  that games may rely on and any future host must keep.
- **Roster once per round.** `seated` (the round's frozen roster) is sent only in a
  connection's first `game.state` of each round; later states omit it, and the shell
  keeps the one it has until `game.over` or the return to the lobby. A reconnect is a
  new connection, so its first state carries the roster again. Re-sending it was about
  500 of a 747-byte lockstep `game.state`. Games are unaffected: they still get the
  roster as `ctx.players` on the server and `players` on the client.
- **Broadcast cadence.** Event-driven games (`tickRate: 0`) broadcast immediately
  after every accepted action, `onPlayer*` call, `ctx.update()`, or timer that visibly
  changed public state. Real-time games (`tickRate > 0`) broadcast **once per tick**:
  actions, `ctx.update()` and timer callbacks only mark state dirty, and the next tick's
  broadcast carries it. The trade-off is latency: an action's effect reaches clients up
  to one tick interval later (17 ms at 60 Hz, 50 ms at 20 Hz), in exchange for a
  message rate that is bounded by `tickRate` instead of by how fast players press keys
  (a 30 Hz game was sending ~125 state messages a second per client). The round's first
  state, and the state sent to a connection that joins mid-round, still go out
  immediately.

The shell handles reconnection with exponential backoff and re-`join`s with its stored
token.

## Bundled games

| Game | Type | displayMode | Showcases |
|---|---|---|---|
| Blackjack | turn-based | device | private per-player state, turn order, dealer AI |
| Trivia | timed rounds | adaptive | timers, simultaneous answers, speed scoring |
| Boom Grid | real-time 20 Hz | shared-arena | tick loop, phone-as-gamepad, arena on TV |

Further game ideas are tracked in [BACKLOG.md](../BACKLOG.md).

## Repository layout

```
src/
  cli.ts             argument parsing → startServer()
  server/            http, ws, session, game loader/builder, qr,
                     sandbox (the v1 vm environment), runner, scheduler, storage
  shared/types.ts    protocol + SDK types (imported by server, shell, and games)
  sdk.ts             public SDK surface re-exported for game authors
wit/lan-party.wit    the canonical game contract (SDK v1)
shell/               React apps: player.tsx, shared.tsx, connection + game host views
games/               installed games (empty on a fresh install)
docs/                DESIGN.md, decisions.md, writing-a-game.md, migrating-to-v1.md
```
