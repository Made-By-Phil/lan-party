import { spawn } from "node:child_process";
import { join } from "node:path";
import type { GameManifest } from "../shared/types.ts";
import { resolveSettings } from "../shared/settings.ts";
import { packageRoot } from "./paths.ts";

export interface SmokeResult {
  ok: boolean;
  /** Present when ok is false. One-line-ish, safe to print to a terminal. */
  reason?: string;
  /** Largest JSON public state seen, in bytes. */
  snapshotBytes?: number;
}

/**
 * Every client receives the whole public state on every tick, so at 20 Hz a
 * 9 KB snapshot is 180 KB/s per device — and a party has a phone per person
 * plus a TV. Above this, the game should move TV-only data into
 * getSharedState() or stop sending the whole world every frame.
 */
export const SNAPSHOT_BUDGET_BYTES = 2048;

/** Bytes per second this snapshot costs one client at the game's tick rate. */
export const perClientBytesPerSecond = (bytes: number, tickRate: number): number =>
  bytes * Math.max(1, tickRate);

const OK = "__LP_SMOKE_OK__";

/**
 * The determinism check's comparison: the first step at which two runs of the
 * same scripted round produced different public state, or -1 if none did.
 */
export function firstDivergence(a: readonly string[], b: readonly string[]): number {
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return i;
  return -1;
}

/**
 * Run a built game server in a child process and check it behaves.
 *
 * The child runs the game through the host's own GameRunner and sandbox, on a
 * fake clock (smoke-child.ts). It is a separate process only so that a game
 * that spins forever can be killed by the timeout below instead of hanging
 * validate. Whether the game lets go of the host is no longer inferred from
 * the child failing to exit: the release check counts live host timers
 * directly.
 */
export async function smokeTestGame(
  builtServerPath: string,
  manifest: GameManifest,
  timeoutMs = 5000,
  settings?: Record<string, unknown>,
  seed = 1,
): Promise<SmokeResult> {
  const child = spawn(
    process.execPath,
    [
      join(packageRoot(), "src/server/smoke-child.ts"),
      builtServerPath,
      JSON.stringify({
        id: manifest.id,
        minPlayers: manifest.minPlayers,
        tickRate: manifest.tickRate,
        settings: settings ?? resolveSettings(manifest.settings, undefined),
        seed,
      }),
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );

  let out = "";
  let err = "";
  child.stdout.on("data", (d) => (out += String(d)));
  child.stderr.on("data", (d) => (err += String(d)));

  return await new Promise<SmokeResult>((resolve) => {
    let settled = false;
    const done = (result: SmokeResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      done({
        ok: false,
        reason: `did not finish within ${timeoutMs}ms — infinite loop or blocked tick`,
      });
    }, timeoutMs);

    child.on("error", (e) => done({ ok: false, reason: `could not run smoke test: ${e.message}` }));
    child.on("exit", (code) => {
      if (code === 0 && out.includes(OK)) {
        let snapshotBytes: number | undefined;
        try {
          snapshotBytes = JSON.parse(out.slice(out.indexOf(OK) + OK.length)).snapshotBytes;
        } catch {
          // Older child or truncated output — size is a warning, not a gate.
        }
        return done({ ok: true, snapshotBytes });
      }
      const reason = err.trim() || `smoke test exited with code ${code}`;
      done({ ok: false, reason: reason.split("\n").slice(0, 4).join(" ") });
    });
  });
}
