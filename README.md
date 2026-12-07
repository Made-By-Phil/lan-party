# LAN Party 🎉

An opinionated backbone for hosting quick local-multiplayer browser games on your LAN.
One computer hosts the party; everyone else joins from their phone or laptop browser —
no installs, no accounts. Games are drop-in folders of TypeScript.

```
npx lan-party
```

The host prints a LAN URL and QR code. Anyone on the same network opens it, types a
screen name, and they're in the lobby. A TV or spare laptop can join as the **shared
screen** — the room-wide display that shows leaderboards, runs admin controls, and
acts as the arena for games that want it.

## What the framework gives you

- **Lobby** with live voting on the next game, team assignment (self-pick, admin
  assign, auto-balance), and a cross-game points ledger that persists across host
  restarts (`.lan-party/session.json`; `--fresh` starts over).
- **Identity without accounts**: a token in each browser's localStorage. Refresh,
  switch rooms, drop off wifi — you resume your seat, name, team, and points.
- **Roles**: players, plus at most one shared visual. Admin lives on the shared
  visual; if there isn't one, the earliest-joined player is the "party lead" with the
  same controls (kick, adjust points, manage teams, start/end games).
- **Host-authoritative games**: all game state lives in the host process. Clients
  send actions and render state snapshots. Turn-based and real-time (tick loop up to
  60 Hz) both supported.
- **Zero-toolchain game authoring**: the host bundles game folders (esbuild) at
  startup. A game is a manifest + a server module + React views. No build step.

Deliberate non-goals: no security, no internet play, no persistence beyond the party.
It runs among trusted people in one room. See [docs/DESIGN.md](docs/DESIGN.md).

## Games

**lan-party ships with no games.** You install the ones you want, so a host is a
host and nothing else. The curated collection lives in
[lan-party-games](https://github.com/Made-By-Phil/lan-party-games):

```
npx lan-party add trivia       10 timed questions, speed scoring        1–16
npx lan-party add blackjack    5 hands against a dealer AI              1–7
npx lan-party add bomberman    real-time arena at 20 Hz — TV is the     2–8
                               board, phones are gamepads
```

You can also add games from a GitHub repo, a tarball URL, or a local folder — or
just unzip one into `games/` and a running party will pick it up. See
[Installing games](#installing-games).

More are planned — see [ROADMAP.md](ROADMAP.md) (single-player sessions, bots, the
next example game) and [BACKLOG.md](BACKLOG.md) for smaller deferred items.

## CLI

```
npx lan-party [options]
  --port <n>          Port (default 4700)
  --games-dir <path>  Extra games directory (default ./games if present).
                      Use this to point at a games folder somewhere else.
  --no-shared-visual  Never offer the shared-screen role on the connect screen
  --fresh             Ignore the saved session and start a new party
```

### Installing games

```
npx lan-party add trivia                    from the curated registry
npx lan-party add github:owner/repo --trust  a GitHub repo
npx lan-party add ./path/to/game             a local folder or archive
npx lan-party list                           what's installed
npx lan-party remove someone/trivia          uninstall
npx lan-party validate ./my-game             does it build, run, and let go?
```

Games install into `./games` and are validated before they land: the manifest and
engine range are checked, the game is built for the SDK v1 environment (no Node
built-ins, no `process`), and its server is run through the host's own runner to
confirm it survives junk input, replays deterministically, and leaves no timers
behind. A game that fails any of that is never placed.

**`--trust` is not a formality.** A game's `server.ts` runs in a `node:vm` context
that fixes its environment, but that is not a security boundary: treat it as running
on your machine with access to your files and network. Anything outside the curated
registry requires you to say so explicitly. Local paths don't — you could copy the folder into
`games/` yourself, which runs it just the same.

## Writing a game

**Read [docs/writing-a-game.md](docs/writing-a-game.md) first** — it is
self-contained and written so that a developer or an LLM with no other context about
this repo can produce a working game. (If you are an LLM that has been asked to build
a game on this framework: that guide, plus the curated games at
[lan-party-games](https://github.com/Made-By-Phil/lan-party-games) as reference
implementations, is everything you need.)

The short version — a game is a folder:

```
games/my-game/
  game.json    { id, name, description, minPlayers, maxPlayers,
                 teams: "none"|"optional"|"required", tickRate, displayMode,
                 engine: "^1.0.0" }
  server.ts    default-exports createGame(ctx) — authoritative rules on the host
  client.tsx   default-exports a React component — the player's device
  shared.tsx   optional — the shared screen (required for displayMode "shared-arena")
```

The server module receives actions (`onAction`), optionally a `tick(dt)` at
`tickRate` Hz, and exposes state via `getPublicState` / `getPlayerState` /
`getSharedState`. It reports scores with `ctx.end({ pointsByPlayer })`, which feeds
the party ledger. Clients get `{ state, you, send, players, teams,
sharedVisualPresent, now, ... }` and just render. Types come from `lan-party/sdk`;
the contract itself is [wit/lan-party.wit](wit/lan-party.wit). Upgrading a 0.x game:
[docs/migrating-to-v1.md](docs/migrating-to-v1.md).

Drop the folder into `games/` and a running host picks it up and reloads everyone —
no restart, and never mid-round. The
authoring contract is in [docs/writing-a-game.md](docs/writing-a-game.md); the
architecture is in [docs/DESIGN.md](docs/DESIGN.md).

## Development

```
npm install
npm run dev         # run the host from source (Node ≥ 22.8: raw .ts and the game sandbox both need it)
npm test            # vitest: session + protocol integration tests
npm run typecheck
npm run build       # bundle the CLI to dist/ for publishing
```

Design decisions are logged in [docs/decisions.md](docs/decisions.md).
