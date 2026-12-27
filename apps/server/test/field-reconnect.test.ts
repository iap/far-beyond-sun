import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { startServer, type RunningServer } from "../src/index";
import { InMemoryStore } from "../src/store";
import { PROTOCOL_VERSION, attack, type ServerMessage } from "@far-beyond-the-sun/engine";
import { hashSnapshot } from "../src/canonical";
import { replay } from "../src/replay";
import type { AreaContent, Room } from "../src/rooms";

// Capture the rooms startServer creates so a test can damage a player through
// the engine (the field's creatures are passive and never hit anyone).
const capturedRooms = vi.hoisted(() => [] as import("../src/rooms").Room[]);

vi.mock("../src/rooms", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/rooms")>();
  return {
    ...actual,
    createHub: () => {
      const room = actual.createHub();
      capturedRooms.push(room);
      return room;
    },
    createArea: (id: Parameters<typeof actual.createArea>[0], content: Parameters<typeof actual.createArea>[1]) => {
      const room = actual.createArea(id, content);
      capturedRooms.push(room);
      return room;
    },
  };
});

interface TestClient {
  ws: WebSocket;
  messages: ServerMessage[];
  welcome: Extract<ServerMessage, { t: "welcome" }>;
}

const content: AreaContent = {
  creatures: [{ kind: "mossling", hp: 25, speed: 60, xp: 25 }],
  spawns: [{ id: "c_1", kind: "mossling", x: 900, y: 900 }],
  respawnTicks: 10_000,
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn: () => boolean, timeoutMs = 10_000): Promise<void> {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > timeoutMs) throw new Error("timed out waiting for condition");
    await sleep(10);
  }
}

let server: RunningServer | undefined;
const sockets: WebSocket[] = [];

afterEach(async () => {
  for (const ws of sockets) ws.terminate();
  sockets.length = 0;
  if (server) {
    await server.close();
    server = undefined;
  }
  capturedRooms.length = 0;
});

function connect(port: number, token?: string): Promise<TestClient> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    sockets.push(ws);
    const messages: ServerMessage[] = [];
    ws.on("open", () => ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "hello", token })));
    ws.on("message", (data) => {
      const msg = JSON.parse(data.toString()) as ServerMessage;
      messages.push(msg);
      if (msg.t === "welcome") resolve({ ws, messages, welcome: msg });
    });
    ws.on("close", (code) => reject(new Error("socket closed before welcome (code " + code + ")")));
    ws.on("error", reject);
  });
}

function lastRoom(client: TestClient): Extract<ServerMessage, { t: "room" }> | undefined {
  for (let i = client.messages.length - 1; i >= 0; i--) {
    const m = client.messages[i];
    if (m.t === "room") return m;
  }
  return undefined;
}

async function enterArea(client: TestClient): Promise<void> {
  client.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "enter" }));
  await waitFor(() => lastRoom(client)?.room.kind === "area");
}

function areaRoom(): Room {
  const room = capturedRooms.find((r) => r.kind === "area");
  if (!room) throw new Error("area room was not captured");
  return room;
}

/** One engine melee hit from attacker onto victim, in range and off cooldown. */
function hit(room: Room, attackerId: string, victimId: string): void {
  const attacker = room.world.players.get(attackerId);
  const victim = room.world.players.get(victimId);
  if (!attacker || !victim) throw new Error("attack participants missing");
  // In melee range (70) but not overlapping (2 * PLAYER_RADIUS = 32), so body
  // separation never nudges either player. The victim is moved (not the
  // attacker): a disconnect saves the victim's state into the restore event,
  // so replay sees the same position while the attacker stays at its spawn.
  victim.x = attacker.x > 500 ? attacker.x - 50 : attacker.x + 50;
  victim.y = attacker.y;
  attacker.lastAttackTick = -1000;
  if (!attack(room.world, attackerId, victimId)) throw new Error("attack was refused");
}

async function closeSocket(ws: WebSocket): Promise<void> {
  if (ws.readyState === WebSocket.CLOSED) return;
  await new Promise<void>((resolve) => {
    ws.once("close", () => resolve());
    ws.close();
  });
}

describe("field disconnect and reconnect", () => {
  it("keeps a damaged player's hp (75/100) across disconnect and reconnect, and the log replays", async () => {
    server = await startServer({ port: 0, store: new InMemoryStore(), areaContent: content });
    const a = await connect(server.port);
    const b = await connect(server.port);
    const aId = a.welcome.session.playerId;
    const bId = b.welcome.session.playerId;
    const aToken = a.welcome.session.token;
    await enterArea(a);
    await enterArea(b);

    const room = areaRoom();
    hit(room, bId, aId); // 100 -> 75
    expect(room.world.players.get(aId)!.hp).toBe(75);
    const beforePos = { x: room.world.players.get(aId)!.x, y: room.world.players.get(aId)!.y };

    await closeSocket(a.ws);
    await waitFor(() => server!.commandLog("area-1")!.log.events.some((e) => e.type === "leave" && e.player === aId));
    const back = await connect(server.port, aToken);

    expect(back.welcome.session.roomId).toBe("area-1");
    const me = back.welcome.snapshot.players.find((p) => p.id === aId)!;
    expect(me.hp).toBe(75);
    expect(me.maxHp).toBe(100);
    expect(me.x).toBe(beforePos.x);
    expect(me.y).toBe(beforePos.y);

    // No later tick heals the restored player.
    await sleep(100);
    expect(room.world.players.get(aId)!.hp).toBe(75);

    const frozen = server.commandLog("area-1")!;
    expect(frozen.log.events.some((e) => e.type === "restore" && e.player === aId)).toBe(true);
    expect(replay(frozen.log, frozen.finalTick).finalHash).toBe(hashSnapshot(frozen.finalSnapshot));
  });

  it("keeps a downed player's hp 0 and position across disconnect and reconnect", async () => {
    server = await startServer({ port: 0, store: new InMemoryStore(), areaContent: content });
    const a = await connect(server.port);
    const b = await connect(server.port);
    const aId = a.welcome.session.playerId;
    const bId = b.welcome.session.playerId;
    const aToken = a.welcome.session.token;
    await enterArea(a);
    await enterArea(b);

    const room = areaRoom();
    for (let i = 0; i < 4; i++) hit(room, bId, aId); // 100 -> 0 and down
    const down = room.world.players.get(aId)!;
    expect(down.hp).toBe(0);
    expect(down.respawnAtTick).toBeDefined();
    down.respawnAtTick = room.world.tick + 1200; // keep the down window well past the round-trip
    const beforePos = { x: down.x, y: down.y };

    await closeSocket(a.ws);
    await waitFor(() => server!.commandLog("area-1")!.log.events.some((e) => e.type === "leave" && e.player === aId));
    const back = await connect(server.port, aToken);

    const me = back.welcome.snapshot.players.find((p) => p.id === aId)!;
    expect(me.hp).toBe(0);
    expect(me.x).toBe(beforePos.x);
    expect(me.y).toBe(beforePos.y);
    const restored = room.world.players.get(aId)!;
    expect(restored.hp).toBe(0);
    expect(restored.respawnAtTick).toBeDefined();
  });

  it("keeps a damaged player's hp on a live reconnect while the old socket is still open", async () => {
    server = await startServer({ port: 0, store: new InMemoryStore(), areaContent: content });
    const a = await connect(server.port);
    const b = await connect(server.port);
    const aId = a.welcome.session.playerId;
    const bId = b.welcome.session.playerId;
    const aToken = a.welcome.session.token;
    await enterArea(a);
    await enterArea(b);

    hit(areaRoom(), bId, aId); // 100 -> 75
    const second = await connect(server.port, aToken); // old socket left open
    const me = second.welcome.snapshot.players.find((p) => p.id === aId)!;
    expect(me.hp).toBe(75);
    expect(me.maxHp).toBe(100);
    await waitFor(() => a.messages.some((m) => m.t === "error" && m.code === "session_replaced"));
  });

  it("applies newer character stats on a field reconnect without healing", async () => {
    const store = new InMemoryStore();
    server = await startServer({ port: 0, store, areaContent: content });
    const a = await connect(server.port);
    const b = await connect(server.port);
    const aId = a.welcome.session.playerId;
    const bId = b.welcome.session.playerId;
    const aToken = a.welcome.session.token;
    await enterArea(a);
    await enterArea(b);
    hit(areaRoom(), bId, aId); // 100 -> 75

    // The character's power changed while the player was in the field: the
    // reconnect must carry the new ceiling/damage but keep the damage taken.
    store.saveCharacter({ ...a.welcome.character, level: 2, xp: 150, stats: { hp: 110, damage: 28, speed: 220 } });
    await closeSocket(a.ws);
    await waitFor(() => server!.commandLog("area-1")!.log.events.some((e) => e.type === "leave" && e.player === aId));
    const back = await connect(server.port, aToken);

    const me = back.welcome.snapshot.players.find((p) => p.id === aId)!;
    expect(me.maxHp).toBe(110);
    expect(me.hp).toBe(75);
    const powerEvent = server
      .commandLog("area-1")!
      .log.events.filter((e) => e.type === "power" && e.player === aId)
      .at(-1);
    expect(powerEvent).toMatchObject({ maxHp: 110, damage: 28, heal: false });
  });

  it("still gives a fresh hub connection full hp", async () => {
    server = await startServer({ port: 0, store: new InMemoryStore(), areaContent: content });
    const a = await connect(server.port);
    const me = a.welcome.snapshot.players.find((p) => p.id === a.welcome.session.playerId)!;
    expect(me.hp).toBe(100);
    expect(me.maxHp).toBe(100);
  });

  it("prunes the kept field state when its session is dropped by expiry or the sweeper", async () => {
    const store = new InMemoryStore();
    server = await startServer({ port: 0, store, areaContent: content, sessionTtlMs: 300, sweepIntervalMs: 20 });
    const a = await connect(server.port);
    const aId = a.welcome.session.playerId;
    await enterArea(a);
    await closeSocket(a.ws);
    await waitFor(() => areaRoom().departed.has(aId));

    // The session expires and the sweeper drops it: the kept state must go too,
    // so a reused id can never inherit another player's hp/position.
    await waitFor(() => store.listSessions().length === 0, 10_000);
    expect(areaRoom().departed.has(aId)).toBe(false);
  }, 15000);

  it("keeps a departed field player's state when a rotated-away grace row expires", async () => {
    const store = new InMemoryStore();
    server = await startServer({ port: 0, store, areaContent: content, tokenGraceMs: 200, sweepIntervalMs: 20 });
    const a = await connect(server.port);
    const firstToken = a.welcome.session.token;
    const aId = a.welcome.session.playerId;
    // Resuming rotates the token: the old row becomes a short grace row that
    // the sweeper drops after tokenGraceMs while the current session is valid.
    const b = await connect(server.port, firstToken);
    const currentToken = b.welcome.session.token;
    expect(currentToken).not.toBe(firstToken);
    const c = await connect(server.port);
    await enterArea(b);
    await enterArea(c);

    const room = areaRoom();
    hit(room, c.welcome.session.playerId, aId); // 100 -> 75
    expect(room.world.players.get(aId)!.hp).toBe(75);
    await closeSocket(b.ws);
    await waitFor(() => areaRoom().departed.has(aId));

    // Two rows remain (c's and a's current session): the grace row is gone.
    await waitFor(() => store.listSessions().length === 2, 10_000);
    expect(areaRoom().departed.has(aId)).toBe(true);

    const back = await connect(server.port, currentToken);
    const me = back.welcome.snapshot.players.find((p) => p.id === aId)!;
    expect(me.hp).toBe(75); // still damaged: the grace sweep did not heal the reconnect
    expect(me.maxHp).toBe(100);
  }, 20000);
});
