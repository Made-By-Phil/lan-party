# Migrating a game to SDK v1 (engine 1.0.0)

A checklist for moving a 0.x game, and in particular each of the 17 games in
`lan-party-games`, onto a 1.x host. Apply it to one game at a time and finish with
`validate`. Background: [PRD-1](prd/01-sdk-v1-contract.md) and the
[server environment](writing-a-game.md#the-server-environment) section of the guide.

There is **no legacy mode**. A 1.x host refuses a game whose `engine` range does not
include `1.0.0`, and refuses a game that has no `engine` at all.

## What changed for a game

| | 0.x | v1 |
|---|---|---|
| Where `server.ts` runs | `import()`ed into the host process (full Node) | a fresh `node:vm` context per round, bundled as one IIFE |
| `process`, `require`, `Buffer`, `fetch`, `WebSocket`, `setImmediate`, `__dirname` | available | **absent**: a static reference fails the build, naming it |
| `import "node:*"` / Node built-ins / npm packages | resolved at runtime | **build error**, naming the import |
| `Date.now()`, `new Date()`, `performance.now()` | wall clock | host clock, **frozen for the duration of each call** into the game |
| `Math.random()` | unseeded | seeded per round (`ctx.seed`) |
| `setTimeout`/`setInterval` | Node timers the game had to clear in `dispose()` | owned by the round; the host cancels all of them when it ends |
| `LAN_PARTY_PACE` | read by games through `globalThis.process.env` | read by the host; games get `ctx.pace` |
| `ctx` | `settings, players, teams, update, end` | adds `seed`, `pace`, `storage` |
| `GameClientApi` | — | adds `now()`: the host clock from this device |
| `game.json` `engine` | optional, `^0.1.0` | **required**, `^1.0.0` |

## Checklist, per game

Run these from the game's folder (`games/<name>/`).

### 1. Manifest

- [ ] In `game.json`, set `"engine": "^1.0.0"`. Every game needs this.
- [ ] Optionally add `"version": "1.0.0"` (semver). Without it the game counts as
      `0.0.0-local`; a tap will require it later.
- [ ] Do **not** add `runtime`, `publisher` or `license` unless asked: they are
      reserved, schema-checked when present, and unused by a 1.x host.

### 2. Remove everything the sandbox does not have

- [ ] Search the server side (everything `server.ts` / `server/index.ts` imports,
      including shared helper files):

      grep -rnE "process|globalThis\.process|require\(|Buffer|node:|from \"(fs|path|os|crypto|util|events)\"|setImmediate|__dirname|__filename|fetch\(|WebSocket|XMLHttpRequest" --include=*.ts --include=*.tsx .

      Expected hits after migration: none in server code. (`process` inside a word or a
      string is harmless; the build only rejects a free identifier.)
- [ ] Also check for browser/Node globals that are **not** in the v1 environment and
      would be `undefined` at runtime: `TextEncoder`, `TextDecoder`, `URL`,
      `URLSearchParams`, `atob`, `btoa`, `crypto`, `queueMicrotask`, `window`,
      `document`. None were found in the 2026-12 survey; if one appears, replace it
      with plain code.

### 3. `LAN_PARTY_PACE` → `ctx.pace` (known: `blackjack`, `go-fish`)

Both games have a `timer.ts` that reads `globalThis.process.env.LAN_PARTY_PACE` to
scale spectacle pauses. That read now fails the build.

- [ ] Delete the env read from `timer.ts`.
- [ ] Make the pace an input instead. Preferred: pass it explicitly, e.g. change
      `paced(ms)` to `paced(ms, pace)` (or have `createGame` build a helper
      `const paced = (ms: number) => ms * ctx.pace;`) and thread it to every caller.
      Acceptable alternative: a module-level `let pace = 1; export function setPace(p)`
      in `timer.ts`, called first thing in `createGame(ctx)` with `ctx.pace`. This is
      safe in v1 because the bundle is re-evaluated in a fresh context every round, but
      remember that unit tests import the module once per test file, so reset it in
      tests that care.
- [ ] Keep the meaning identical: `pace` multiplies **spectacle** pauses (reveals,
      results screens, dealer "thinking"), never a deadline a player races against.
- [ ] Any other game found doing the same thing (grep `LAN_PARTY_PACE`): same fix.

### 4. Timers and `dispose()` (optional cleanup)

- [ ] Nothing is required: existing `clearTimeout` calls in `dispose()` still work.
- [ ] Optionally delete bookkeeping that existed **only** so `dispose()` could clear
      timers (arrays of handles, `disposed` flags checked inside callbacks). Keep any
      code that cancels a phase timer when the phase ends early: that is game logic,
      and the host does not do it for you.
- [ ] Keep calling `ctx.update()` after timer-driven changes. (The host now also
      broadcasts when a timer callback changes *public* state, but private
      `getPlayerState` changes are invisible to that check.)

### 5. Clients: countdowns on `game.now()`

- [ ] In `client.tsx` / `shared.tsx` (and their imports), replace `Date.now()` used to
      render a countdown against a server deadline with `game.now()`:
      `deadline - game.now()`. Pass `game.now` down to child components that need it.
      This is what fixes phones whose clocks are seconds off the host's.
- [ ] `Date.now()` used for purely local effects (animation start times) can stay.

### 6. Tests in the game

- [ ] Unit tests that call `createGame(ctx)` with a hand-built context must add the new
      required members, or they fail `tsc`:

      ```ts
      const store = new Map<string, unknown>();
      const ctx: GameContext = {
        settings, players, teams, update() {}, end() {},
        seed: 1,
        pace: 0, // or 1
        storage: {
          get: (k) => structuredClone(store.get(k)),
          set: (k, v) => void (v === undefined ? store.delete(k) : store.set(k, structuredClone(v))),
          delete: (k) => void store.delete(k),
        },
      };
      ```
- [ ] Client tests that build a `GameClientApi` by hand must add `now: () => Date.now()`
      (or a fixed clock).
- [ ] Unit tests run in plain Node, not the sandbox, so `vi.useFakeTimers()` and
      `vi.spyOn(Math, "random")` keep working there.

### 7. Validate

- [ ] `npx tsc --noEmit` clean.
- [ ] `lan-party validate games/<name>` passes. New in v1, beyond the 0.x checks:
      - **forbidden globals/imports**: fails at build, naming the global or import;
      - **determinism**: the scripted round is played twice with the same seed on a fake
        clock; the public states must match step for step;
      - **release**: no host timer may be left after the round ends (direct count; this
        replaces the old "did not exit within 5000ms" timeout).
      The output prints the seed; `--seed <n>` reproduces a failure.

## Things that behave differently (check if a game depends on them)

- **`ctx.end(results)` crosses as JSON.** `NaN`/`Infinity` points become `null`,
  `undefined` entries disappear. Make sure points are finite numbers.
- **Actions, settings, players and teams are JSON copies made inside the sandbox.**
  They were already parsed JSON, so this only matters to a game that mutated
  `ctx.settings` or `ctx.players` and expected the host to see it (it never did).
- **`ctx.update()` inside `onAction` no longer broadcasts mid-call.** The host
  broadcasts once after the call returns, as it always did after actions.
- **Real-time games (`tickRate > 0`) broadcast once per tick, not after every action.**
  Actions, timer callbacks and `ctx.update()` mark state dirty; the next tick sends it.
  An action's effect reaches clients up to one tick interval later. Event-driven games
  (`tickRate: 0`) still broadcast after every action (decision 84).
- **Ticks keep time.** Tick *n* is due at round start + *n* × interval, so a 60 Hz game
  gets 60 ticks a second instead of ~55, and `dtMs` is the real elapsed time. After a
  stall of more than 3 intervals the backlog is skipped, not replayed (decision 85).
- **`getPublicState()` is called once per broadcast** (it used to be called once per
  connection). A getter with side effects (counters, lazy init) now runs fewer times.
- **Time is frozen within one call.** Code that loops "until `Date.now()` passes X"
  inside a single callback would spin forever; none is known in the official games.
- **`console.*` output** is printed on the host as `[game scope/name] …`.
- **Module-level state resets every round** (fresh context per round). A game that
  relied on a module-level cache surviving from one round to the next must move that
  into `ctx.storage` (if it should persist) or accept the reset.

## Repo-level steps for `lan-party-games`

- [ ] Point the host dependency (and CI) at the 1.x host (branch `feat/sdk-v1` until
      it is released).
- [ ] The e2e harness must stop setting `LAN_PARTY_PACE` in the environment and pass
      `pace` to `startServer({ ..., pace: 0.01 })` instead. (The env var is still read
      by the host when `pace` is not given, so this is about making it explicit.)
- [ ] Test clients that type `ServerMsg`: `joined` now carries `protocol: 1`;
      `session` and `game.state` carry `serverNow`.
- [ ] Set every registry index entry's `engine` to `^1.0.0` when releasing.
- [ ] Success check across the repo, server code only:
      `grep -rnE "\bprocess\b|globalThis\.process|node:" games/*/server* games/*/*.ts`
      returns nothing that the build would reject, and every game passes `validate`.
