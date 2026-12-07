# LAN Party: the next evolution

Brainstorm agreed 2026-12-07, ahead of the PRDs. Nothing here is built yet. Decisions are
logged as 65–70 in [decisions.md](decisions.md).

## Context

LAN Party today is a Node CLI (`npx lan-party`) that serves a React shell over localhost/LAN.
Games are folders of TS (`game.json` + `server.ts` + `client.tsx` + optional `shared.tsx`),
bundled by esbuild on the host. Game server code runs **unsandboxed in the host process**
(decisions 8, 31), and `--trust` is the only guard for non-curated sources. State is
host-authoritative, broadcast as full JSON snapshots per tick (`src/server/runner.ts`,
`src/server/hub.ts`). Distribution is one curated monorepo plus ad-hoc sources (decisions 29–30).

Feedback suggests five directions: (1) SDK v1 with a sandboxed runtime, (2) performance and a
possible Rust core, (3) Homebrew-style "taps" for game sources, (4) bring-your-own-computer
play for heavier games, (5) paid, gated content (one-time purchase preferred).

Its output is a sequenced set of PRDs, not code.

## The core insight: one keystone unlocks the other four

What a game "can do" on a host OS is the same short list everywhere: **clock, randomness,
timers, input, rendering, audio, files (saves and assets), network**. In LAN Party the split
is already favorable:

- **The client half already runs in a sandbox:** the browser. Rendering, input, audio,
  WebGPU, Gamepad API and pointer lock all come free and safely.
- **The server half is the only unsandboxed part**, and a game's rules need almost none of
  the OS: clock, RNG, timers, maybe a small KV store and read-only assets. No fs, no network,
  no process access.

So **SDK v1 = a capability boundary**: game server code may touch *only* what `ctx` hands it.
Once that's true:
- sandboxing is mechanical (run the code in an isolate that has nothing but `ctx`)
- the host can be rewritten in any language without breaking games (the contract is the ABI)
- taps become safe to add, because installing is no longer `curl | bash` (it retires decision 31's trust prompt for sandboxed games)
- paid content gets a clean place to live (entitlement checks happen in the host, outside the game)

## 1. SDK v1: contract and sandbox

**Contract changes (v1, breaking, so all at once):**
- `ctx.now()`, `ctx.random()` (seedable, which makes replays and tests deterministic), `ctx.setTimeout/clearTimeout`
  (host-owned, so force-end cleans them up; fixes the ROADMAP `onDestroy` leak), `ctx.storage`
  (per-game KV), `ctx.assets` (read-only), `ctx.log`.
- `destroy?()` lifecycle; `serverNow` in every state message (fixes clock skew).
- Server modules may not import Node built-ins; `validate` enforces it (`src/server/validate.ts`).
- Versioned wire protocol + `engine: ">=1 <2"` (decision 32 already gives us the hook).
- Optional state encoding hints (see §4 netcode) without forcing them on simple games.

**Sandbox options for the server half:**

| Option | Isolation | Pi-friendly | Keeps TS authoring | Notes |
|---|---|---|---|---|
| Node `worker_threads` + no-import rule | weak | yes | yes | Cheap stepping stone only; not a security boundary |
| V8 isolate (`isolated-vm` in Node, or `deno_core`/`rusty_v8` in Rust) | strong | OK (Pi 4/5) | yes | JIT-fast; heavier binary |
| QuickJS (via `rquickjs` or as Wasm/Javy) | strong | excellent | yes | ~10–30× slower than V8; fine for turn-based and 20 Hz sims |
| Wasm component (wasmtime) | strongest, capability-native | excellent | no (needs Rust/AssemblyScript/etc.) | Opens other languages; alone it would break the "LLM writes TS" thesis |

**Decision: TS *and* other languages; neither is forced.** Casual authors (and LLMs)
stay on TS; people who want to tune performance can bring Rust, C, Zig, etc.

**Recommended shape: one contract, two runners.**
- The **contract is defined once in WIT** (the Wasm component-model interface language):
  `game-server` exports (`on-action`, `tick`, `get-public-state`, …) and `host` imports
  (`now`, `random`, `set-timeout`, `storage`, `assets`, `log`, `update`, `end`).
- **TS bindings are generated from it** (`lan-party/sdk` types), so TS and Wasm games can't drift.
- **Runner A, JS isolate** (embedded QuickJS via `rquickjs`, or V8): runs TS games directly.
  This keeps zero-toolchain authoring.
- **Runner B, wasmtime**: runs compiled Wasm components from any language.
- Both runners sit behind one host-side `GameRuntime` trait and share the same resource
  limits (see §2 "good neighbor").
- (Alternative considered: compile TS to a component via `componentize-js`, giving one runner.
  It's simpler architecturally, but adds a toolchain step and ~MBs per instance. Worth a spike,
  not the default.)

**Bonus that matters for the AoE2-class case:** a Wasm game module is platform-independent
and can run **both on the host and in the browser**. That enables deterministic lockstep RTS,
where every client runs the same sim and the host mostly relays inputs. That is the only
practical way hundreds of units scale.

## 2. Performance and the Rust host

For today's games, **the host CPU is not the bottleneck**. 8 players × 20 Hz ×
a few KB of JSON is trivial even for Node on a Pi 4. The likely real limits, in order:
1. **Per-client JSON serialization** each tick (`getPlayerState` makes it N serializations).
   Fix in-place: serialize public state once, send private overlays separately, binary/delta
   encoding opt-in.
2. **Wi-Fi jitter**, not CPU: snapshots with no interpolation feel choppy. This is a
   client-side netcode problem (§4).
3. **Phone-side React re-rendering** at tick rate: a client concern, solved with
   canvas and interpolation helpers in `lan-party/sdk/controls`-style kits.
4. esbuild is already native Go, so bundling isn't a bottleneck. On a Pi it can be skipped
   entirely if taps ship **prebuilt bundles** built in tap CI.

Those are fixable in place, but they aren't the whole story.

**Decision: Rust is the direction.** One choice captures several benefits: a single
binary, headroom for heavy games (an AoE2-class RTS *will* hit CPU limits), and a
cleaner resource profile. It is also the natural home for an embedded sandbox
(`rquickjs`/`deno_core`/wasmtime) and mDNS. "Platform-independent" in practice means one binary per target
(macOS arm64/x64, Linux arm64/x64, Windows) from one cross-compile pipeline. The Wasm game
modules are what's truly platform-independent.

**New principle: LAN Party is a good neighbor.** The host is *not* a dedicated machine. It may be
someone's work laptop running other things. That gives concrete, testable budgets:
- ~0% CPU and a small RAM footprint when idle in the lobby (no busy loops; event-driven).
- Per-game resource limits enforced by the runtime: memory cap, a CPU budget per tick
  (wasmtime epoch interruption / fuel; QuickJS interrupt handler + memory limit), and a
  tick-overrun policy (warn → drop tick rate → end round) instead of starving the machine.
- No work proportional to players when nothing changes (skip broadcasts of unchanged state).
- Background-friendly: lower process priority option; bundles cached, not rebuilt each boot.

**Plan:**
- Step 1: build a **load harness** (headless bot clients over WS, reusing the bots design in
  ROADMAP) and run Boom Grid + a synthetic 60 Hz game on a Pi 4/5 and a Pi Zero 2 W. Record
  CPU/RAM/p99 broadcast latency.
  These numbers become the baseline the Rust host must beat and the source of the
  good-neighbor budgets. They also give the Node host a regression suite.
- Step 2: **Rust host**: session, hub/WS, both game runners, static serving of the React shell
  (embedded in the binary), mDNS, installer/taps. The shell stays React; the v1 WIT contract
  is what keeps games unaffected by the swap. Migrate behind the existing integration tests
  (they speak the WS protocol, so they can run against either host).
- TS bundling in the Rust host: use `oxc`/`swc` for TS→JS transpile of local dev games;
  tap-installed games arrive prebuilt.

## 3. Taps (Homebrew model)

Builds directly on the existing pluggable-resolver installer (`src/install/source.ts`,
`install.ts`) and decision 29's generated `games.json` index.
- `lan-party tap add owner/repo`, `tap list`, `tap remove`. A tap = a repo with a `games.json`
  index; `Made-By-Phil/lan-party-games` is the built-in `official` tap.
- Namespaced ids: `add trivia` resolves against official first; `add phil/trivia` is explicit.
- Tap index entries carry: version, commit SHA, engine range, **prebuilt bundle URL + hash**,
  optional signature (ed25519 per tap), and optional `license`/price fields reserved for §5.
- Hot reload already exists (atomic swap); taps add `lan-party update` / `outdated`.
- Trust: sandboxed games install from any tap without `--trust`; anything requesting
  unsandboxed/"native" capabilities still needs it.

## 4. Bring your own computer (BYOC)

(Naming note: "hot seat" usually means passing one device around. What's described is the
classic LAN-party BYOC model. Worth picking the term before the PRD.)

Three tiers, increasing cost:
1. **Laptop as a first-class browser client** (mostly works today). Add device-capability
   manifest hints (`input: ["touch","keyboard-mouse","gamepad"]`, `minViewport`, `needsWebGPU`),
   and lobby badges like "best on a laptop". Browsers can do pointer lock, Gamepad API, WebGPU
   and WebAudio, which covers top-down shooters, RTS-lite and racing.
2. **Real-time netcode kit in the SDK.** CS/AoE-feel games need it: client-side interpolation
   buffer (biggest win), optional client prediction + server reconciliation, delta/binary
   snapshots, and optionally **WebRTC DataChannels** (unreliable, no head-of-line blocking)
   brokered by the host. RTS-style games may prefer lockstep (deterministic sim + input
   broadcast), which pairs well with the seedable `ctx.random`.
3. **Native client (the app on each laptop).** Defer. It's a large cost (packaging, updates,
   per-OS) for a small gain over tier 1+2. Revisit only if a flagship game demonstrably can't
   run in the browser.

Also: **asset delivery** (MBs of sprites/audio) served from the host + service-worker caching,
so the second session loads instantly.

Clarify expectations: this lets us build *games in the spirit of* CS/AoE purpose-made for
LAN Party, not run those titles.

## 5. Paid / gated content

Fits the LAN party model best as **"host owns, guests play"** (the Jackbox model): only the
person running the host buys; everyone in the room plays free. This keeps the
"no accounts for players" principle intact.
- Accounts only for **publishers** and **buyers-who-host**, never for joiners.
- Payments via a merchant of record (Paddle / Lemon Squeezy / Stripe with Tax) so we don't
  own VAT and sales-tax compliance.
- Purchase yields a **signed offline license token** (ed25519, tied to the buyer, not the machine)
  that the host verifies locally. You need internet to buy, not to play.
- License format includes optional `expires`, so a subscription can exist later without a
  format change. Launch with one-time only.
- Honest limitation: TS source is copyable; this is "keep honest people honest" licensing
  (itch.io-style), not DRM. Prebuilt, minified bundles from taps raise the bar slightly.
- Do now (cheap, hard to retrofit, like decision 32): reserve `license`/`publisher` fields in
  `game.json` and the tap index. Build the store last.

## Decisions taken in this brainstorm (2026-12-07)

- Rust host is the direction; motivated by single binary + performance headroom + resource stewardship.
- "Good neighbor" resource budgets are a first-class requirement (host machine is shared).
- Multi-language games: one WIT contract; TS via JS isolate, others via Wasm components.
- BYOC v1 = browser clients + an SDK netcode kit; no native client.
- Paid content = host owns, guests play; one-time purchase first, `expires` reserved.

## Proposed sequencing → PRDs

1. **[PRD-1 SDK v1 contract](prd/01-sdk-v1-contract.md)**: WIT definition, generated TS bindings, ctx capabilities,
   destroy, serverNow, protocol version, no Node imports, reserved license fields.
   Implemented first on the *existing Node host*, so games migrate once and early.
2. **PRD-2 Load harness + good-neighbor budgets**: bot clients, Pi + laptop baselines, the
   numbers the Rust host must meet.
3. **PRD-3 Rust host + sandboxed runners**: QuickJS/V8 runner for TS, wasmtime for
   components, resource limits, embedded shell, protocol-compatible with existing tests.
4. **PRD-4 Taps**: multi-source index, prebuilt bundles, signatures, update/outdated.
5. **PRD-5 Always-on host**: service/daemon, mDNS `lanparty.local`, web admin, auto-update.
6. **PRD-6 BYOC + netcode kit**: capability hints, interpolation, prediction, WebRTC option,
   lockstep support (Wasm sim in browser), asset caching.
7. **PRD-7 Paid content**: publisher accounts, MoR checkout, offline license tokens.

## How we'll know the PRDs are done right

- Each PRD lists the decisions it adds to `docs/decisions.md` and the ROADMAP gaps it closes.
- PRD-3 (Rust host) doesn't start until PRD-2's harness numbers from a real Pi and a laptop are recorded.
- PRD-1 is validated the same way as the current guide (decision 27): a cold-context agent
  builds a game against v1 docs only.
