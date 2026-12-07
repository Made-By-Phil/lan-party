import type { GameContext, GameServer } from "lan-party/sdk";

/**
 * Rejected fixture: reads LAN_PARTY_PACE the 0.x way. SDK v1 game servers have
 * no `process`; the build must refuse this and name the global.
 */
export default function createGame(ctx: GameContext): GameServer {
  const pace = Number((globalThis as any).process?.env?.LAN_PARTY_PACE ?? 1);
  return {
    onAction() {},
    getPublicState() {
      return { pace, players: ctx.players.length };
    },
  };
}
