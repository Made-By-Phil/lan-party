import type { GameContext, GameServer } from "lan-party/sdk";

/**
 * Minimal well-behaved v1 game that echoes what the host handed it: settings,
 * seed and pace. It also counts its rounds in ctx.storage, and holds a timer
 * it never clears, which the host must release when the round ends.
 */
export default function createGame(ctx: GameContext): GameServer {
  let clicks = 0;
  const round = ((ctx.storage.get("rounds") as number | undefined) ?? 0) + 1;
  ctx.storage.set("rounds", round);
  let beats = 0;
  setInterval(() => {
    beats++;
  }, 1000);
  return {
    onAction(_playerId, action) {
      if (action && typeof action === "object" && (action as { type?: unknown }).type === "click") {
        clicks++;
        ctx.update();
      }
    },
    getPublicState() {
      return {
        label: "beta",
        clicks,
        settings: ctx.settings,
        seed: ctx.seed,
        pace: ctx.pace,
        round,
        beats,
      };
    },
  };
}
