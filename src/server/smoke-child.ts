// Smoke-test harness, run as a child process by validate.ts.
//
// It runs the game through the very GameRunner and sandbox the host uses, on a
// fake clock, so "passes validate" and "runs at a party" share one code path.
// A child process still matters for one thing the sandbox cannot do: a game
// that spins forever is killed by the parent's timeout instead of hanging it.
//
// Checks, in order: the bundle loads in the v1 environment; createGame and
// every callback survive junk input and a stretch of game time at the given
// settings; state is JSON-serializable; the round is deterministic (the whole
// script is played twice with the same seed and must produce identical public
// states); and once the round ends, no host timer remains (release).

import { readFileSync } from "node:fs";
import type { GameDef } from "./games.ts";
import { GameRunner } from "./runner.ts";
import { liveGameTimers } from "./sandbox.ts";
import { FakeScheduler } from "./scheduler.ts";
import { MemoryStorage } from "./storage.ts";
import { firstDivergence } from "./validate.ts";

const OK = "__LP_SMOKE_OK__";

const [, , bundlePath, configJson] = process.argv;

interface SmokeConfig {
  id?: string;
  minPlayers?: number;
  tickRate?: number;
  settings?: Record<string, string | number | boolean>;
  seed: number;
}

const cfg = JSON.parse(configJson ?? "{}") as SmokeConfig;

class SmokeFailure extends Error {}

function fail(reason: string): never {
  process.stderr.write(reason.split("\n").slice(0, 6).join("\n"), () => process.exit(1));
  // Unwind the round; the write callback ends the process.
  throw new SmokeFailure(reason);
}

const players = Array.from({ length: Math.max(1, cfg.minPlayers ?? 1) }, (_, i) => ({
  id: `smoke-${i}`,
  name: `Smoke ${i}`,
  teamId: null,
}));

const def = {
  manifest: {
    id: cfg.id ?? "validate/game",
    name: "validate",
    description: "",
    minPlayers: players.length,
    maxPlayers: players.length,
    teams: "none",
    tickRate: cfg.tickRate ?? 0,
    displayMode: "device",
    engine: "*",
  },
} as unknown as GameDef;

const code = readFileSync(bundlePath!, "utf8");

/** Hostile input: the SDK tells authors to validate everything. */
const JUNK: unknown[] = [null, undefined, 0, "", [], { type: " " }, { type: "move", dir: {} }];

/** Game time covered by the scripted round, in steps. */
const STEPS = 40;
const stepMs = (cfg.tickRate ?? 0) > 0 ? 1000 / cfg.tickRate! : 250;

interface Played {
  /** Public state after every step: the determinism fingerprint. */
  states: string[];
  snapshotBytes: number;
}

const errText = (err: unknown): string =>
  err && typeof err === "object" && "message" in err ? String((err as Error).message) : String(err);

/** Play the scripted round once, on a fresh fake clock. Fails on any game error. */
function play(): Played {
  const clock = new FakeScheduler();
  let firstError: { where: string; err: unknown } | null = null;
  let ended = false;
  const runner = new GameRunner(
    def,
    players,
    [],
    cfg.settings ?? {},
    {
      broadcast() {},
      onEnd: () => {
        ended = true;
      },
      wantsShared: () => true,
    },
    {
      bundle: { code, filename: bundlePath! },
      seed: cfg.seed,
      pace: 1,
      storage: new MemoryStorage(),
      scheduler: clock,
      onError: (where, err) => {
        firstError ??= { where, err };
      },
      log: () => {},
    },
  );

  const check = (what?: string): void => {
    if (!firstError) return;
    const { where, err } = firstError;
    fail(`${what ?? `${where} threw`}: ${errText(err)}`);
  };

  try {
    runner.start();
  } catch (err) {
    const msg = errText(err);
    fail(
      /default-export|must return an object|not available to game servers/.test(msg)
        ? msg
        : `createGame threw: ${msg}`,
    );
  }

  const states: string[] = [];
  let snapshotBytes = 0;
  const record = (): void => {
    const pub = runner.snapshot().pub;
    check();
    states.push(pub);
    snapshotBytes = Math.max(snapshotBytes, Buffer.byteLength(pub));
    runner.playerState(players[0]!.id);
    check();
  };
  record();

  for (const action of JUNK) {
    if (ended) break;
    runner.onAction(players[0]!.id, action);
    check(`onAction threw on junk input ${JSON.stringify(action) ?? "undefined"}`);
    record();
  }

  // A stretch of game time: enough ticks and timers to reach most games' first
  // phase change, not enough to play a whole round.
  for (let i = 0; i < STEPS && !ended; i++) {
    clock.advance(stepMs);
    check();
    record();
  }

  if (!ended) {
    runner.onPlayerDisconnect(players[0]!.id);
    check();
    for (let i = 0; i < 4 && !ended; i++) {
      clock.advance(stepMs);
      check();
      record();
    }
  }

  // Force-end, exactly as an admin would. Then nothing may still be armed.
  runner.end({ pointsByPlayer: {}, summary: "validate" });
  check();
  const left = Math.max(runner.liveTimers + clock.size, liveGameTimers());
  if (left > 0) {
    fail(`release check failed: ${left} host timer(s) still armed after the round ended`);
  }
  return { states, snapshotBytes };
}

try {
  const a = play();
  const b = play();
  const step = firstDivergence(a.states, b.states);
  if (step >= 0) {
    fail(
      `not deterministic: public state differs between two identical runs at step ${step} (seed ${cfg.seed}). ` +
        "Something reads time or randomness the host does not control.",
    );
  }
  process.stdout.write(`${OK}${JSON.stringify({ snapshotBytes: a.snapshotBytes })}`, () =>
    process.exit(0),
  );
} catch (err) {
  if (!(err instanceof SmokeFailure)) fail(`smoke test crashed: ${(err as Error)?.stack ?? err}`);
}
