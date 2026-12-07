import { readFileSync } from "node:fs";
import type { GameContext, GameServer } from "lan-party/sdk";

/**
 * Rejected fixture: imports a Node built-in. SDK v1 game servers can import
 * only their own files; the build must refuse this and name the import.
 */
export default function createGame(ctx: GameContext): GameServer {
  const words = readFileSync("/usr/share/dict/words", "utf8").split("\n");
  return {
    onAction() {},
    getPublicState() {
      return { word: words[ctx.players.length] };
    },
  };
}
