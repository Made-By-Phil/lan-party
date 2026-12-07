# PRD-1: SDK v1, the capability contract

Status: **approved, in implementation** (2026-12-07) · Owner: Phil · Part of [next-evolution.md](../next-evolution.md)
(decisions 65–66)

## Summary

Turn the game server contract into a closed capability boundary. Game server code can use
only what the host provides, and the same contract can later be run by a sandboxed JS
engine or a Wasm runtime in a Rust host without games changing. v1 ships on the existing
Node host, so every game migrates once, early, while there are 17 of them and not 170.

## Why now

- Every later PRD depends on it. The sandbox (PRD-3), open taps (PRD-4) and paid
  content (PRD-7) all assume game code cannot reach the machine. Today it can: the server
  bundle is `import()`ed into the host process with `platform: "node"`
  (`src/server/games.ts`).
- The engine is `0.1.0` (`src/engine.ts`), so breaking changes are still cheap. Decision 32's
  `engine` range already lets a 1.x host refuse 0.x games cleanly.
- A survey of all 17 games in `lan-party-games` shows the migration is small. **No game imports
  anything but `lan-party/sdk` types.** All of them use `Date.now`, most use `Math.random` and
  `setTimeout`/`clearTimeout`, and two (`blackjack`, `go-fish`) read `process.env.LAN_PARTY_PACE`
  through `globalThis`. The contract has to cover exactly those things.

## Goals

1. Game server code runs with a **fixed, documented global environment** and no access to
   Node, the filesystem, the network, or the process.
2. The contract is **written once in WIT** and is the source of truth for the TS SDK types.
3. **Rounds are reproducible**: same seed + same inputs at the same times ⇒ same states.
4. The host owns every timer, so ending a round always fully releases the game, even if the
   game has no `dispose()`.
5. Fix the two protocol gaps in the ROADMAP: client clock skew, and an unversioned protocol.
6. Reserve manifest fields that later PRDs need (`runtime`, `publisher`, `license`).
7. Migrating an existing game takes minutes, and a cold-context agent can write a new v1 game
   from the guide alone (decision 27).

## Non-goals

- **Real isolation.** v1 runs games in a `node:vm` context. That pins down the
  environment, but it is **not a security boundary**, and `--trust` stays exactly as it is.
  Real isolation is PRD-3.
- The Rust host, the Wasm runner, multi-language games (PRD-3).
- Read-only binary assets for servers (games keep importing data files, which get bundled).
  Client asset delivery is PRD-6.
- Resource limits/budgets (PRD-2 defines them; PRD-3 enforces them).
- Delta/binary encoding, interpolation, WebRTC (PRD-6).

## Design

### 1. The game environment: standard globals, backed by the host

The key choice: **authors write ordinary TypeScript.** Inside the sandbox, the familiar
globals exist, but each one is wired to a host capability instead of the OS:

| Global in the game | Backed by | Behaviour |
|---|---|---|
| `Date.now()`, `new Date()` | host `now` | Host epoch-ms, the same clock as `serverNow` on the wire |
| `performance.now()` | host `monotonic` | Monotonic ms since round start |
| `Math.random()` | host `random` | Seeded per round (seed in `ctx.seed`) |
| `setTimeout`/`setInterval`/`clear*` | host timers | Owned by the round; all cancelled when it ends |
| `console.log/warn/error` | host `log` | Printed on the host as `[game scope/name] …` |
| `structuredClone`, `JSON`, `Map`, typed arrays, etc. | the JS engine | Pure language built-ins |

**Absent:** `process`, `require`, `import()` of anything outside the bundle, `fetch`,
`WebSocket`, `Buffer`, and any other way to do I/O. A game that touches
one fails at build or load time with a message that names the global.

Why globals instead of making everyone call `ctx.now()`/`ctx.random()`:
- Existing games keep working with **zero code changes** for clocks, RNG and timers. Only the
  `LAN_PARTY_PACE` hack has to go.
- LLM-written code uses `Date.now()` and `setTimeout` by reflex. Fighting that adds bugs;
  routing it gives the same guarantees.
- Each future runner provides the same globals from the same WIT imports. In QuickJS that's
  a few lines of prelude. A Wasm game in Rust gets them as plain imported functions.

### 2. `GameContext` v1: only what has no standard equivalent

```ts
interface GameContext {
  settings: GameSettings;          // unchanged
  players: PlayerInfo[];           // unchanged
  teams: TeamInfo[];               // unchanged
  update(): void;                  // unchanged
  end(results: GameResults): void; // unchanged

  /** Seed behind Math.random for this round. Logged, so a round can be replayed. */
  seed: number;
  /**
   * Multiplier for spectacle pauses (reveals, results screens). 1 in a party,
   * small in tests. Replaces reading LAN_PARTY_PACE. Never apply it to gameplay clocks.
   */
  pace: number;
  /** Small persistent per-game key-value store (high scores, custom packs). */
  storage: {
    get(key: string): unknown;          // JSON value or undefined
    set(key: string, value: unknown): void; // JSON-serializable; throws over quota
    delete(key: string): void;
  };
}
```

- `storage` is synchronous (simple for authors, and cheap to provide in an isolate). It
  is persisted per game id at `.lan-party/storage/<scope>/<name>.json`, with a quota of
  256 KB per game. It survives across rounds and host restarts, and `--fresh` does **not**
  wipe it (it is the game's data, not the party's).
- `GameServer` is unchanged. `dispose()` stays and is still called, but it's now optional
  for timers because the host clears them anyway.

### 3. The contract in WIT

`wit/lan-party.wit` becomes the canonical definition (package `lan-party:game@1.0.0`):

- `interface host` (imported by games): `now`, `monotonic`, `random`, `set-timer`,
  `clear-timer`, `log`, `update`, `end`, `storage-get/set/delete`.
- `interface game` (exported by games): `create(ctx-json)`, `on-action`, `tick`,
  `on-player-disconnect`, `on-player-reconnect`, `dispose`, `get-public-state`,
  `get-player-state`, `get-shared-state`, `on-timer(id)`.
- State and actions cross the boundary as **JSON strings**. That matches today's
  "must be JSON-serializable" rule, works for every language, and keeps WIT small. Binary
  state can be added later as an extra export.
- The TS SDK (`src/sdk.ts`) stays hand-written for ergonomics (`any` for state, the
  object-of-callbacks shape), with **a test that checks it against `jco types` output**
  from the WIT, so drift fails CI instead of reaching authors.

On Node, the "JS runner" is a thin adapter: it implements `host` with Node APIs and calls
the game's object directly. No Wasm is involved in v1. The WIT is the spec it must satisfy.

### 4. How the Node host runs a v1 game

- Build: the server bundle is built with `platform: "neutral"`, `format: "iife"`, and **no
  externals**. An import of `node:*` or of a bare package then fails the build with a
  readable error (`src/server/games.ts`).
- Load: evaluate the bundle in a fresh `vm.createContext()` per round. The context contains
  only the table in §1. This replaces `import()` of the built file, and it also fixes
  "the host can never fully let go of the game", because the context is dropped at round end.
- Timers: the runner (`src/server/runner.ts`) keeps a timer table per round. Callbacks are
  wrapped in the existing `guard()` and followed by a broadcast if state changed. `end()`
  and force-end clear the table before calling `dispose()`.
- The tick loop and broadcasting stay as they are, with one fix (below).

### 5. Wire protocol v1

- `joined` gains `protocol: 1`. A shell that receives a different major version shows
  "this page is out of date, reload" instead of misbehaving.
- `session` and `game.state` gain `serverNow` (host epoch-ms). The shell keeps a smoothed
  offset, and `GameClientApi` gains **`now()`**: the host's clock as seen from this device.
  Countdowns use `deadline - game.now()`. This fixes the ROADMAP clock-skew gap.
- **Broadcast once, not N times.** Today `sendGameState` calls `getPublicState()` and
  `JSON.stringify`s it per connection (`src/server/hub.ts`). v1 calls `getPublicState()` and
  `getSharedState()` once per broadcast, serializes each once, and splices in the per-player
  `you`. This becomes a **contract guarantee** ("public state is read once per broadcast"),
  which games can rely on and the Rust host must keep.

### 6. Manifest v1

- `engine` is **required** (`"^1.0.0"`), no longer just a warning.
- Reserved, validated if present, otherwise ignored by v1 hosts:
  - `runtime: "js" | "wasm"` (default `"js"`), used by PRD-3.
  - `publisher: { name: string, url?: string }`.
  - `license: { kind: "free" } | { kind: "paid", sku: string }`, used by PRD-7.
- Unknown top-level fields stay ignored. That's now a written rule, closing the ROADMAP
  "versioning/compat story" gap.

### 7. Validation

`lan-party validate` (`src/server/validate.ts`, `smoke-child.ts`) runs the game **in the
same vm environment as the host**, so there's no second code path. It adds three checks:
- **Forbidden globals**: build/load fails with the name of the global.
- **Determinism**: run the scripted smoke round twice with the same seed and the same action
  schedule on a fake clock. Every `getPublicState()` must match. This catches hidden
  nondeterminism now, before lockstep games (PRD-6) depend on it.
- **Release**: after `end`, no host timers remain (this replaces the "process didn't exit" timeout
  heuristic with a direct count, which is faster and gives a clearer reason).

### 8. Versioning and migration

- Engine goes `0.1.0 → 1.0.0`. **No legacy mode:** a 1.x host refuses `engine: ^0.x` games
  with the existing `engineMismatch` message. A legacy mode would keep the unsandboxed path
  alive indefinitely. The cost is tiny because every official game can migrate in one PR.
- Migration for an existing game: replace the `LAN_PARTY_PACE` read with `ctx.pace`, set
  `engine: "^1.0.0"`, and run `validate`. Optionally delete timer bookkeeping that existed
  only for `dispose()`. The guide gets a short "migrating from 0.x" section.
- `lan-party-games` CI moves to the 1.x host in the same release. Its e2e harness passes
  `pace` through the test API instead of an env var.

## Requirements

**Must**
- M1 Game servers run in a vm context with exactly the §1 environment. A forbidden global
  or Node import fails with a message that names it.
- M2 Host-owned timers are fully cleared on every end path (natural, admin force-end, host
  shutdown, hot reload).
- M3 `Math.random` seeded per round; `ctx.seed` exposed and printed in the host log at
  round start.
- M4 `ctx.pace`; `LAN_PARTY_PACE` env is read by the host only.
- M5 `serverNow` on the wire and `game.now()` in the client SDK; the shell keeps the offset.
- M6 `protocol: 1` in `joined`; version mismatch gives a reload prompt.
- M7 Public/shared state read and serialized once per broadcast.
- M8 `engine` required; `runtime`/`publisher`/`license` reserved and schema-checked.
- M9 `wit/lan-party.wit` exists, and a test fails if `src/sdk.ts` drifts from it.
- M10 `validate` uses the same runner and adds the determinism and release checks.
- M11 All 17 official games migrated and green in `lan-party-games` CI against the 1.0 host.
- M12 `docs/writing-a-game.md` and `docs/DESIGN.md` updated, plus a "migrating from 0.x"
  section.
- M13 `ctx.storage`: synchronous get/set/delete, JSON values, 256 KB quota per game,
  persisted per game id, debounced writes, flushed on round end and host shutdown.
- M14 Clock frozen per host→game call; `validate`'s determinism check relies on it.

**Should**
- S2 `lan-party validate --seed <n>` to reproduce a reported round.
- S3 `lan-party reset-game-data [<game>]` wipes stored game data; `--fresh` never does.

**Could**
- C1 Host logs a replay file (seed + timestamped actions) per round, opt-in, as groundwork
  for bug reports and lockstep.

## Success criteria

- Every official game passes `validate` (including determinism) on the 1.0 host.
- A cold-context agent given only the README builds a new game against v1, with an e2e
  test passing and zero reads of framework source. The same bar as decision 27.
- `grep` across official games for `process`, `globalThis.process` and `node:` returns
  nothing.
- After any number of rounds and force-ends in one host process, there are no live
  game timers (asserted in tests), and heap usage returns to baseline.

## Testing

- Extend the existing vitest suites: `tests/engine.test.ts` (1.0 ranges),
  `tests/strict-validation.test.ts` (forbidden globals, determinism, release),
  `tests/server.test.ts` (serverNow, protocol, single serialization), and
  `tests/hot-reload.test.ts` (timers cleared on reload).
- New `tests/sandbox.test.ts`: each forbidden global is unreachable; each provided global
  is host-backed (fake clock drives `Date.now` and timers; fixed seed fixes `Math.random`).
- New `tests/wit-drift.test.ts`: generated types vs `src/sdk.ts`.
- Fixtures `tests/fixtures/games/alpha|beta` migrated to v1. Add one fixture that uses
  `process` and one that imports `node:fs`, both of which must be rejected.

## Rollout

1. Land host changes behind the engine bump on a branch. Fixtures and tests go green.
2. Migrate `lan-party-games` in one PR against that branch; its CI is the integration gate.
3. Update the guide, then run the cold-context agent check. Fold any gaps back into the guide.
4. Release host 1.0.0 and games together, and set the registry index's engine ranges to `^1.0.0`.

## Decisions (resolved 2026-12-07)

1. **Host-backed standard globals** (§1) are the API. `ctx` carries only what has no
   standard equivalent.
2. **`ctx.storage` is in v1.** S1 is promoted to **M13**.
3. **Time freezes per callback.** `Date.now()`, `new Date()` and `performance.now()` return
   one value for the whole duration of a single host→game call (`createGame`, `onAction`,
   `tick`, a timer callback, `on-player-*`). One action sees one consistent "now", and
   replays are exact. Added as **M14**.
4. **Game storage survives `--fresh`.** It is the game's data, not the party's. Wiping it is
   an explicit `lan-party reset-game-data [<game>]` (**S3**).
