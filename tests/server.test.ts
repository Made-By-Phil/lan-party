import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startServer, type RunningServer } from "../src/server/index.ts";
import { packageRoot } from "../src/server/paths.ts";
import type { ClientMsg, ServerMsg } from "../src/shared/types.ts";

/** Tiny ws test client that records every server message. */
class TestClient {
  ws!: WebSocket;
  msgs: ServerMsg[] = [];

  async connect(port: number): Promise<this> {
    this.ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    this.ws.on("message", (d) => this.msgs.push(JSON.parse(String(d))));
    await new Promise((res, rej) => {
      this.ws.on("open", res);
      this.ws.on("error", rej);
    });
    return this;
  }

  send(msg: ClientMsg): void {
    this.ws.send(JSON.stringify(msg));
  }

  /** Wait until a message matching pred arrives (scans history too). */
  async expectMsg(pred: (m: ServerMsg) => boolean, timeoutMs = 3000): Promise<ServerMsg> {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      const hit = this.msgs.find(pred);
      if (hit) return hit;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`timed out waiting for message; got: ${this.msgs.map((m) => m.type).join(",")}`);
  }

  lastSession(): Extract<ServerMsg, { type: "session" }> | undefined {
    return [...this.msgs].reverse().find((m) => m.type === "session") as any;
  }

  close(): void {
    this.ws.close();
  }
}

let server: RunningServer;
let dir: string;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "lp-server-test-"));
  server = await startServer({
    port: 0,
    gamesDir: join(packageRoot(), "tests/fixtures/games"),
    allowShared: true,
    fresh: true,
    cwd: dir,
    quiet: true,
  });
});

afterAll(async () => {
  await server.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("protocol", () => {
  it("sends a session snapshot before join, tracks joins and lead", async () => {
    const a = await new TestClient().connect(server.port);
    await a.expectMsg((m) => m.type === "session");

    a.send({ type: "join", token: "tok-a", name: "Ana", role: "player" });
    const joined = (await a.expectMsg((m) => m.type === "joined")) as any;
    expect(joined.self.name).toBe("Ana");
    expect(joined.self.isLead).toBe(true);

    const b = await new TestClient().connect(server.port);
    b.send({ type: "join", token: "tok-b", name: "Ben", role: "player" });
    await b.expectMsg((m) => m.type === "joined");
    const snap = (await a.expectMsg(
      (m) => m.type === "session" && m.session.players.length === 2,
    )) as any;
    expect(snap.session.players.map((p: any) => p.name).sort()).toEqual(["Ana", "Ben"]);
    a.close();
    b.close();
  });

  it("allows exactly one shared visual", async () => {
    const tv = await new TestClient().connect(server.port);
    tv.send({ type: "join", token: "ignored", name: undefined, role: "shared" });
    const ok = (await tv.expectMsg((m) => m.type === "joined")) as any;
    expect(ok.role).toBe("shared");
    expect(ok.self).toBeNull();

    const tv2 = await new TestClient().connect(server.port);
    tv2.send({ type: "join", token: "ignored2", role: "shared" });
    const err = (await tv2.expectMsg((m) => m.type === "error")) as any;
    expect(err.code).toBe("shared-unavailable");

    tv.close();
    // Slot frees up after the first tv disconnects.
    const tv3 = await new TestClient().connect(server.port);
    await tv3.expectMsg((m) => m.type === "session" && !m.sharedVisualPresent);
    tv3.send({ type: "join", token: "ignored3", role: "shared" });
    await tv3.expectMsg((m) => m.type === "joined");
    tv3.close();
    tv2.close();
  });

  it("ignores admin ops from non-lead players and honors them from the lead", async () => {
    const a = await new TestClient().connect(server.port);
    a.send({ type: "join", token: "tok-a", role: "player" });
    await a.expectMsg((m) => m.type === "joined");
    const b = await new TestClient().connect(server.port);
    b.send({ type: "join", token: "tok-b", role: "player" });
    await b.expectMsg((m) => m.type === "joined");

    // Ben (not lead) tries to create a team — nothing happens.
    b.send({ type: "lobby.admin", admin: { op: "createTeam", name: "Cheaters" } });
    await new Promise((r) => setTimeout(r, 200));
    expect(b.lastSession()!.session.teams).toHaveLength(0);

    // Ana (lead) creates one.
    a.send({ type: "lobby.admin", admin: { op: "createTeam", name: "Reds" } });
    const snap = (await a.expectMsg(
      (m) => m.type === "session" && m.session.teams.length === 1,
    )) as any;
    expect(snap.session.teams[0].name).toBe("Reds");

    // Ben can join the team himself.
    const teamId = snap.session.teams[0].id;
    b.send({ type: "lobby.joinTeam", teamId });
    await b.expectMsg(
      (m) =>
        m.type === "session" &&
        m.session.players.some((p) => p.id === "tok-b" && p.teamId === teamId),
    );
    a.close();
    b.close();
  });

  it("kicked players get a coded error and are removed", async () => {
    const a = await new TestClient().connect(server.port);
    a.send({ type: "join", token: "tok-a", role: "player" });
    await a.expectMsg((m) => m.type === "joined");
    const c = await new TestClient().connect(server.port);
    c.send({ type: "join", token: "tok-c", name: "Cy", role: "player" });
    await c.expectMsg((m) => m.type === "joined");

    a.send({ type: "lobby.admin", admin: { op: "kick", playerId: "tok-c" } });
    const err = (await c.expectMsg((m) => m.type === "error")) as any;
    expect(err.code).toBe("kicked");
    await a.expectMsg(
      (m) => m.type === "session" && !m.session.players.some((p) => p.id === "tok-c"),
    );
    a.close();
    c.close();
  });

  it("discovers games from the games dir", async () => {
    const a = await new TestClient().connect(server.port);
    const snap = (await a.expectMsg((m) => m.type === "session")) as any;
    const ids = snap.catalog.map((m: any) => m.id).sort();
    expect(ids).toEqual(["test/alpha", "test/beta"]);
    a.close();
  });

  it("runs a game lifecycle: start, state broadcasts, admin force-end", async () => {
    const a = await new TestClient().connect(server.port);
    a.send({ type: "join", token: "tok-a", name: "Ana", role: "player" });
    await a.expectMsg((m) => m.type === "joined");

    a.send({ type: "lobby.admin", admin: { op: "startGame", gameId: "test/alpha" } });
    const state = (await a.expectMsg((m) => m.type === "game.state")) as any;
    expect(state.gameId).toBe("test/alpha");
    expect(state.seated.some((p: any) => p.id === "tok-a")).toBe(true);
    await a.expectMsg((m) => m.type === "session" && m.session.phase === "in-game");

    // Starting another game while one is running fails.
    a.send({ type: "lobby.admin", admin: { op: "startGame", gameId: "test/beta" } });
    await a.expectMsg((m) => m.type === "error");

    a.send({ type: "lobby.admin", admin: { op: "endGame" } });
    const over = (await a.expectMsg((m) => m.type === "game.over")) as any;
    expect(over.results.gameId).toBe("test/alpha");
    await a.expectMsg((m) => m.type === "session" && m.session.phase === "lobby");
    const snap = a.lastSession()!;
    expect(snap.session.history.length).toBeGreaterThan(0);
    a.close();
  });

  it("rejects votes for unknown games", async () => {
    const a = await new TestClient().connect(server.port);
    a.send({ type: "join", token: "tok-a", role: "player" });
    await a.expectMsg((m) => m.type === "joined");
    a.send({ type: "lobby.vote", gameId: "not-a-game" });
    await new Promise((r) => setTimeout(r, 200));
    expect(a.lastSession()!.session.votes["tok-a"]).toBeUndefined();
    a.close();
  });
});

describe("wire protocol v1", () => {
  it("announces protocol 1 on join and stamps session snapshots with serverNow", async () => {
    const a = await new TestClient().connect(server.port);
    const before = Date.now();
    a.send({ type: "join", token: "tok-proto", name: "Pat", role: "player" });
    const joined = (await a.expectMsg((m) => m.type === "joined")) as any;
    expect(joined.protocol).toBe(1);
    const session = (await a.expectMsg((m) => m.type === "session")) as any;
    expect(typeof session.serverNow).toBe("number");
    expect(Math.abs(session.serverNow - before)).toBeLessThan(5000);
    a.close();
  });

  it("reads public state once per broadcast and sends every client the same snapshot", async () => {
    const players = await Promise.all(
      ["p1", "p2", "p3"].map(async (t) => {
        const c = await new TestClient().connect(server.port);
        c.send({ type: "join", token: `tok-${t}`, name: t, role: "player" });
        await c.expectMsg((m) => m.type === "joined");
        return c;
      }),
    );
    const tv = await new TestClient().connect(server.port);
    tv.send({ type: "join", token: "tv", role: "shared" });
    await tv.expectMsg((m) => m.type === "joined");
    const all = [...players, tv];

    players[0]!.send({ type: "lobby.admin", admin: { op: "startGame", gameId: "test/alpha" } });
    for (const c of all) await c.expectMsg((m) => m.type === "game.state");

    players[1]!.send({ type: "game.action", action: { type: "click" } });
    const after = await Promise.all(
      all.map(
        (c) =>
          c.expectMsg((m) => m.type === "game.state" && (m.state as any).clicks === 1) as Promise<any>,
      ),
    );
    // alpha counts its getPublicState() calls: one read served all four.
    const reads = new Set(after.map((m) => m.state.reads));
    expect(reads.size).toBe(1);
    for (const m of after) expect(typeof m.serverNow).toBe("number");

    players[0]!.send({ type: "lobby.admin", admin: { op: "endGame" } });
    await players[0]!.expectMsg((m) => m.type === "game.over");
    for (const c of all) c.close();
  });

  it("sends the seated roster once per round per connection, and again after a reconnect", async () => {
    const isState = (m: ServerMsg) => m.type === "game.state";
    const a = await new TestClient().connect(server.port);
    a.send({ type: "join", token: "tok-roster-a", name: "Ana", role: "player" });
    await a.expectMsg((m) => m.type === "joined");
    const b = await new TestClient().connect(server.port);
    b.send({ type: "join", token: "tok-roster-b", name: "Ben", role: "player" });
    await b.expectMsg((m) => m.type === "joined");

    a.send({ type: "lobby.admin", admin: { op: "startGame", gameId: "test/alpha" } });
    await a.expectMsg(isState);
    for (let i = 1; i <= 3; i++) {
      b.send({ type: "game.action", action: { type: "click" } });
      for (const c of [a, b]) {
        await c.expectMsg((m) => isState(m) && (m.state as any).clicks === i);
      }
    }
    for (const c of [a, b]) {
      const states = c.msgs.filter(isState) as any[];
      expect(states.length).toBeGreaterThanOrEqual(4);
      expect(states[0].seated.map((p: any) => p.id).sort()).toEqual(["tok-roster-a", "tok-roster-b"]);
      for (const s of states.slice(1)) expect(s).not.toHaveProperty("seated");
    }

    // A reconnect is a new connection: its first state carries the roster again.
    b.close();
    const b2 = await new TestClient().connect(server.port);
    b2.send({ type: "join", token: "tok-roster-b", name: "Ben", role: "player" });
    const first = (await b2.expectMsg(isState)) as any;
    expect(first.seated.map((p: any) => p.id)).toContain("tok-roster-b");
    b2.send({ type: "game.action", action: { type: "click" } });
    const next = (await b2.expectMsg((m) => isState(m) && (m.state as any).clicks === 4)) as any;
    expect(next).not.toHaveProperty("seated");

    // A new round: the roster again, once.
    a.send({ type: "lobby.admin", admin: { op: "endGame" } });
    await a.expectMsg((m) => m.type === "game.over");
    a.msgs = [];
    a.send({ type: "lobby.admin", admin: { op: "startGame", gameId: "test/alpha" } });
    const round2 = (await a.expectMsg(isState)) as any;
    expect(round2.seated).toHaveLength(2);
    a.send({ type: "lobby.admin", admin: { op: "endGame" } });
    await a.expectMsg((m) => m.type === "game.over");
    a.close();
    b2.close();
  });

  it("releases every game timer when a round ends", async () => {
    const { liveGameTimers } = await import("../src/server/sandbox.ts");
    const a = await new TestClient().connect(server.port);
    a.send({ type: "join", token: "tok-a", name: "Ana", role: "player" });
    await a.expectMsg((m) => m.type === "joined");
    // beta keeps an interval it never clears.
    a.send({ type: "lobby.admin", admin: { op: "startGame", gameId: "test/beta" } });
    await a.expectMsg((m) => m.type === "game.state");
    expect(liveGameTimers()).toBeGreaterThan(0);
    a.send({ type: "lobby.admin", admin: { op: "endGame" } });
    await a.expectMsg((m) => m.type === "game.over");
    expect(liveGameTimers()).toBe(0);
    a.close();
  });
});

describe("client error reporting", () => {
  it("logs a client error to the host console, even before joining", async () => {
    const errs: string[] = [];
    const orig = console.error;
    console.error = (...a: unknown[]) => errs.push(a.join(" "));
    try {
      const a = await new TestClient().connect(server.port);
      await a.expectMsg((m) => m.type === "session");
      // Unjoined connection: this is exactly the case that used to be invisible.
      a.send({
        type: "client.error",
        context: "join",
        message: "crypto.randomUUID is not a function",
        stack: "TypeError: boom\n  at getToken",
      });
      await new Promise((r) => setTimeout(r, 200));
      a.close();
    } finally {
      console.error = orig;
    }
    const line = errs.find((e) => e.includes("client error"));
    expect(line).toBeDefined();
    expect(line).toContain("[join]");
    expect(line).toContain("crypto.randomUUID is not a function");
    expect(errs.some((e) => e.includes("at getToken"))).toBe(true);
  });

  it("clamps oversized client error payloads", async () => {
    const errs: string[] = [];
    const orig = console.error;
    console.error = (...a: unknown[]) => errs.push(a.join(" "));
    try {
      const a = await new TestClient().connect(server.port);
      await a.expectMsg((m) => m.type === "session");
      a.send({ type: "client.error", context: "x".repeat(500), message: "y".repeat(5000) });
      await new Promise((r) => setTimeout(r, 200));
      a.close();
    } finally {
      console.error = orig;
    }
    const line = errs.find((e) => e.includes("client error"))!;
    expect(line.length).toBeLessThan(700);
  });
});
