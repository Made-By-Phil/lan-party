import type { GameContext, GameServer } from "lan-party/sdk";

/**
 * Minimal well-behaved v1 game: validates input, ends on demand. `reads`
 * counts getPublicState() calls, so tests can see that the host reads public
 * state once per broadcast rather than once per connection.
 */
export default function createGame(ctx: GameContext): GameServer {
  let clicks = 0;
  let reads = 0;
  return {
    onAction(_playerId, action) {
      if (action && typeof action === "object" && (action as { type?: unknown }).type === "click") {
        clicks++;
        ctx.update();
      }
    },
    getPublicState() {
      reads++;
      return { label: "alpha", clicks, reads };
    },
  };
}
