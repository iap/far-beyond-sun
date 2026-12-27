import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { startServer, type RunningServer } from "../src/index";
import {
  PROTOCOL_VERSION,
  TICK_HZ,
  addPlayer,
  attack,
  createRoom,
  removePlayer,
  restorePlayer,
  setDirection,
  setPlayerPower,
  snapshot,
  spawnEnemy,
  stepRoom,
  type ServerMessage,
} from "@far-beyond-the-sun/engine";
import { hashSnapshot } from "../src/canonical";
import { createCommandLog, record, rotateCommandLog, SIM_TAG } from "../src/command-log";
import { replay } from "../src/replay";
import { createArea, createHub, joinRoom, maybeRotateRoomLog, stepArea, type AreaContent } from "../src/rooms";

interface TestClient {
  ws: WebSocket;
  messages: ServerMessage[];
  welcome: Extract<ServerMessage, { t: "welcome" }>;
}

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
    ws.on("error", reject);
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn: () => boolean, timeoutMs = 3000): Promise<void> {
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
});

describe("command-log replay", () => {
  it("reproduces every broadcast snapshot and the final state, across a disconnect and resume", async () => {
    server = await startServer({ port: 0 });
    const a = await connect(server.port);
    const b = await connect(server.port);

    let seqA = 0;
    let seqB = 0;
    const sendA = () => a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "input", seq: ++seqA, dx: 1, dy: 0 }));
    const sendB = (ws: WebSocket) => ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "input", seq: ++seqB, dx: 0, dy: 1 }));

    for (let i = 0; i < 8; i++) {
      sendA();
      sendB(b.ws);
      await sleep(10);
    }

    // Disconnect B, wait until the server recorded the leave, then resume with its token.
    const token = b.welcome.session.token;
    await new Promise<void>((resolve) => {
      b.ws.once("close", () => resolve());
      b.ws.close();
    });
    await waitFor(() => server!.commandLog()!.log.events.some((e) => e.type === "leave"));
    const b2 = await connect(server.port, token);

    for (let i = 0; i < 8; i++) {
      sendA();
      sendB(b2.ws);
      await sleep(10);
    }
    await sleep(100); // let the last broadcasts land before freezing the log

    const frozen = server.commandLog()!;
    const result = replay(frozen.log, frozen.finalTick);

    const broadcasts = new Map<number, string>();
    for (const client of [a, b2]) {
      for (const m of client.messages) {
        if (m.t !== "snapshot" || m.tick > frozen.finalTick) continue;
        const hash = hashSnapshot({ tick: m.tick, players: m.players, enemies: m.enemies });
        const prev = broadcasts.get(m.tick);
        if (prev === undefined) broadcasts.set(m.tick, hash);
        else expect(hash).toBe(prev); // both clients saw the same state
      }
    }

    expect(broadcasts.size).toBeGreaterThan(0);
    for (const [tick, hash] of broadcasts) {
      expect(result.broadcastHashes.get(tick)).toBe(hash);
    }
    expect(result.finalHash).toBe(hashSnapshot(frozen.finalSnapshot));
    expect(replay(frozen.log, frozen.finalTick).finalHash).toBe(result.finalHash); // replay is pure
  });

  it("replays every hub broadcast across entering the field and returning", async () => {
    server = await startServer({ port: 0 });
    const a = await connect(server.port);
    const b = await connect(server.port);

    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "group", with: b.welcome.session.playerId }));
    await waitFor(() => b.messages.some((m) => m.t === "room" && m.room.invites.length === 1));
    b.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "group_accept", from: a.welcome.session.playerId }));
    await waitFor(() => a.messages.some((m) => m.t === "room" && m.room.groups.length === 1));

    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "enter" }));
    const lastRoomKind = (client: TestClient) => [...client.messages].reverse().find((m) => m.t === "room")?.room.kind;
    await waitFor(() => lastRoomKind(a) === "area" && lastRoomKind(b) === "area", 5000);
    await sleep(100); // let the area broadcasts land
    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "return" }));
    await waitFor(() => lastRoomKind(a) === "hub", 5000);
    await sleep(100); // let the last hub broadcasts land before freezing the log

    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "chat", text: "audit me" }));
    await sleep(50);

    const frozen = server.commandLog("hub-1")!;
    const result = replay(frozen.log, frozen.finalTick);

    // Social commands are recorded for audit (not world-replayed).
    const hubTypes = frozen.log.events.map((e) => e.type);
    expect(hubTypes).toContain("chat");
    expect(hubTypes).toContain("group");
    expect(hubTypes).toContain("group_accept");
    expect(hubTypes).toContain("enter");

    // The field persists (it is never deleted) and its own log replays every
    // broadcast: the creatures' wander is part of the shared deterministic step.
    const areaLog = server.commandLog("area-1")!;
    expect(areaLog).toBeDefined();
    expect(areaLog.log.events.find((e) => e.type === "activity_created")).toMatchObject({ activity: "area" });
    const areaReplay = replay(areaLog.log, areaLog.finalTick);
    expect(areaReplay.finalHash).toBe(hashSnapshot(areaLog.finalSnapshot));

    const broadcastsByRoom = (roomId: string): Map<number, string> => {
      const broadcasts = new Map<number, string>();
      for (const client of [a, b]) {
        let current: string | undefined;
        for (const m of client.messages) {
          if (m.t === "room") current = m.room.id;
          else if (m.t === "snapshot" && current === roomId && m.tick <= frozen.finalTick) {
            broadcasts.set(m.tick, hashSnapshot({ tick: m.tick, players: m.players, enemies: m.enemies }));
          }
        }
      }
      return broadcasts;
    };
    const hubBroadcasts = broadcastsByRoom("hub-1");
    expect(hubBroadcasts.size).toBeGreaterThan(0);
    for (const [tick, hash] of hubBroadcasts) expect(result.broadcastHashes.get(tick)).toBe(hash);
    const areaBroadcasts = broadcastsByRoom("area-1");
    expect(areaBroadcasts.size).toBeGreaterThan(0);
    for (const [tick, hash] of areaBroadcasts) expect(areaReplay.broadcastHashes.get(tick)).toBe(hash);
  });

  it("refuses stale, mismatched or pre-checkpoint logs", () => {
    const log = createCommandLog();
    record(log, { tick: 0, type: "join", player: "p_1" });

    expect(() => replay({ ...log, simVersion: "mmorpg-room-sim-0" }, 1)).toThrow(/stale/);
    expect(() => replay({ ...log, tickHz: 30 }, 1)).toThrow(/tick rate/);
    expect(() => replay({ ...log, v: 99 as typeof log.v }, 1)).toThrow(/version/);
    expect(() => replay({ ...log, events: [{ index: 0, tick: -1, type: "join", player: "p_1" }] }, 1)).toThrow(/before its checkpoint/);
    expect(() => replay(log, -1)).toThrow(/non-negative integer/);
  });

  it("rotates past its bound and still replays exactly from the checkpoint", () => {
    const world = createRoom();
    const log = createCommandLog(SIM_TAG, TICK_HZ, 3);

    // Below the bound, rotation is a no-op.
    addPlayer(world, "p_1");
    record(log, { tick: 0, type: "join", player: "p_1" });
    expect(rotateCommandLog(log, world)).toBe(false);
    expect(log.rotations).toBe(0);

    addPlayer(world, "p_2");
    record(log, { tick: 0, type: "join", player: "p_2" });
    setDirection(world, "p_1", 1, 0);
    record(log, { tick: 0, type: "input", player: "p_1", seq: 1, dx: 1, dy: 0 });
    stepRoom(world); // tick 1: p_1 has moved, dir (1, 0) is live state
    spawnEnemy(world, "e_1", "drone", { x: 520, y: 480 }); // an enemy the checkpoint must carry
    setDirection(world, "p_2", 0, 1);
    record(log, { tick: 1, type: "input", player: "p_2", seq: 1, dx: 0, dy: 1 });
    expect(log.events.length).toBe(4); // past the soft bound until the tick boundary
    stepRoom(world); // tick 2

    expect(rotateCommandLog(log, world)).toBe(true);
    expect(log.rotations).toBe(1);
    expect(log.base.tick).toBe(2);
    expect(log.base.nextSlot).toBe(2);
    expect(log.base.players).toHaveLength(2);
    expect(log.base.enemies).toHaveLength(1);
    expect(log.events).toHaveLength(0); // every pre-checkpoint event folded into the base

    // After rotation: a new join must spawn from the preserved nextSlot, and
    // movement must continue from the checkpointed directions.
    addPlayer(world, "p_3");
    record(log, { tick: 2, type: "join", player: "p_3" });
    setDirection(world, "p_3", -1, 0);
    record(log, { tick: 2, type: "input", player: "p_3", seq: 1, dx: -1, dy: 0 });

    const expectedBroadcasts = new Map<number, string>();
    for (let i = 0; i < 5; i++) {
      stepRoom(world);
      expectedBroadcasts.set(world.tick, hashSnapshot(snapshot(world)));
    }

    const result = replay(log, world.tick);
    expect(result.finalHash).toBe(hashSnapshot(snapshot(world)));
    for (const [tick, hash] of expectedBroadcasts) {
      expect(result.broadcastHashes.get(tick)).toBe(hash);
    }
    expect(result.broadcastHashes.has(1)).toBe(false); // segment starts at the checkpoint
  });

  it("rebuilds the field from its created event, and a respawn from its spawn event", () => {
    const content: AreaContent = {
      creatures: [{ kind: "mossling", hp: 50, speed: 60, xp: 5 }],
      spawns: [
        { id: "c_1", kind: "mossling", x: 460, y: 500 },
        { id: "c_2", kind: "mossling", x: 700, y: 700 },
      ],
      respawnTicks: 0,
    };
    const room = createArea("area-1", content);
    joinRoom(room, "p_1");
    const created = room.log.events[0];
    if (created.type !== "activity_created" || !created.enemies) throw new Error("field spawns were not recorded");
    expect(created.enemies.map((e) => e.id)).toEqual(["c_1", "c_2"]);

    // Hit it once: it survives and flees (the pending flee is logged state).
    expect(attack(room.world, "p_1", "c_1")).toBe(true);
    record(room.log, { tick: 0, type: "attack", player: "p_1", target: "c_1" });
    for (let i = 0; i < 30; i++) stepRoom(room.world);
    const struck = room.world.enemies.get("c_1")!;
    expect(struck.hp).toBeGreaterThan(0);
    expect(struck.fleeUntil).toBeGreaterThan(room.world.tick - 30);
    // Finish it; the spawner brings it back and records the return.
    expect(attack(room.world, "p_1", "c_1")).toBe(true);
    record(room.log, { tick: room.world.tick, type: "attack", player: "p_1", target: "c_1" });
    stepArea(room); // notices the death, schedules the respawn
    stepArea(room); // the delay (0) is due: respawns and records it
    expect(room.log.events.some((e) => e.type === "spawn")).toBe(true);
    for (let i = 0; i < 5; i++) stepRoom(room.world);
    expect(replay(room.log, room.world.tick).finalHash).toBe(hashSnapshot(snapshot(room.world)));

    // A malformed spawn in the event is refused, like a malformed checkpoint.
    const bad = {
      ...room.log,
      events: [{ index: 0, tick: 0, type: "activity_created" as const, activity: "area", enemies: [{ ...created.enemies[0], x: Number.NaN }] }],
    };
    expect(() => replay(bad, 1)).toThrow(/invalid enemy/);
  });

  it("replays a restore event with the saved state, clearing direction only", () => {
    const saved = { id: "p_1", x: 321, y: 456, dirX: 1, dirY: 0, hp: 0, maxHp: 140, damage: 33, slot: 3, lastAttackTick: 12, respawnAtTick: 500 };
    const log = createCommandLog();
    record(log, { tick: 0, type: "join", player: "p_1" });
    record(log, { tick: 0, type: "leave", player: "p_1" });
    record(log, { tick: 0, type: "restore", player: "p_1", state: saved });
    const room = createRoom();
    addPlayer(room, "p_1");
    removePlayer(room, "p_1");
    restorePlayer(room, saved);
    for (let i = 0; i < 3; i++) stepRoom(room);
    expect(room.players.get("p_1")?.hp).toBe(0);
    expect(room.players.get("p_1")?.x).toBe(321);
    expect(replay(log, room.tick).finalHash).toBe(hashSnapshot(snapshot(room)));
  });

  it("refuses a restore event with an invalid player state", () => {
    const bad = { id: "p_1", x: Number.NaN, y: 456, dirX: 0, dirY: 0, hp: 100, maxHp: 100, damage: 25, slot: 0, lastAttackTick: -30 };
    const log = createCommandLog();
    record(log, { tick: 0, type: "join", player: "p_1" });
    record(log, { tick: 1, type: "restore", player: "p_1", state: bad });
    expect(() => replay(log, 2)).toThrow(/command log restore event at tick 1 has an invalid player/);

    const missing = createCommandLog();
    record(missing, { tick: 0, type: "join", player: "p_1" });
    record(missing, { tick: 1, type: "restore", player: "p_1", state: { id: "p_1" } as never });
    expect(() => replay(missing, 2)).toThrow(/command log restore event at tick 1 has an invalid player/);
  });

  it("replays a power event's heal flag: heal false keeps hp, default heals", () => {
    const damaged = { id: "p_1", x: 440, y: 500, dirX: 0, dirY: 0, hp: 50, maxHp: 100, damage: 25, slot: 0, lastAttackTick: -30 };
    const hpAfterReplay = (heal: boolean | undefined): number => {
      const log = createCommandLog();
      record(log, { tick: 0, type: "join", player: "p_1" });
      record(log, { tick: 0, type: "restore", player: "p_1", state: damaged });
      record(log, { tick: 0, type: "power", player: "p_1", maxHp: 140, damage: 33, ...(heal === undefined ? {} : { heal }) });
      const room = createRoom();
      addPlayer(room, "p_1");
      restorePlayer(room, damaged);
      setPlayerPower(room, "p_1", { maxHp: 140, damage: 33 }, { heal: heal !== false });
      stepRoom(room);
      expect(replay(log, room.tick).finalHash).toBe(hashSnapshot(snapshot(room)));
      return room.players.get("p_1")!.hp;
    };
    expect(hpAfterReplay(false)).toBe(50);
    expect(hpAfterReplay(true)).toBe(140);
    expect(hpAfterReplay(undefined)).toBe(140);
  });

  it("treats kill and enter events as audit-only", () => {
    const log = createCommandLog();
    record(log, { tick: 0, type: "join", player: "p_1" });
    record(log, { tick: 0, type: "enter", player: "p_1", target: "area-1" });
    record(log, { tick: 1, type: "kill", player: "p_1", enemy: "c_1", xp: 25 });
    const room = createRoom();
    addPlayer(room, "p_1");
    for (let i = 0; i < 3; i++) stepRoom(room);
    expect(replay(log, 3).finalHash).toBe(hashSnapshot(snapshot(room)));
  });

  it("rotates a live room log through the rooms helper", () => {
    const hub = createHub();
    joinRoom(hub, "p_1");
    joinRoom(hub, "p_2");
    hub.log.maxEvents = 1;
    stepRoom(hub.world); // tick 1, the boundary a tick-loop rotation would see

    expect(maybeRotateRoomLog(hub)).toBe(true);
    expect(hub.log.base.tick).toBe(1);
    expect(hub.log.base.players.map((p) => p.id)).toEqual(["p_1", "p_2"]);
    expect(hub.log.events).toHaveLength(0);
    expect(maybeRotateRoomLog(hub)).toBe(false); // now below the bound
  });

  it("rotates on the byte bound too, keeping replay exact", () => {
    const world = createRoom();
    const log = createCommandLog(SIM_TAG, TICK_HZ, 1_000_000, 300); // event bound irrelevant, 300 bytes
    addPlayer(world, "p_1");
    record(log, { tick: 0, type: "join", player: "p_1" });
    for (let i = 0; i < 5; i++) record(log, { tick: 0, type: "chat", player: "p_1", text: "x".repeat(80) });
    expect(log.events.length).toBeLessThan(log.maxEvents);
    expect(log.bytes).toBeGreaterThanOrEqual(300);
    stepRoom(world); // tick 1: a boundary sheds the tick-0 events

    expect(rotateCommandLog(log, world)).toBe(true);
    expect(log.events).toHaveLength(0);
    expect(log.bytes).toBe(0); // recomputed exactly, not carried over

    setDirection(world, "p_1", 1, 0);
    record(log, { tick: 1, type: "input", player: "p_1", seq: 1, dx: 1, dy: 0 });
    expect(log.bytes).toBeGreaterThan(0);
    expect(replay(log, world.tick).finalHash).toBe(hashSnapshot(snapshot(world)));
  });

  it("refuses out-of-order and future events instead of silently misreplaying", () => {
    const unordered = createCommandLog();
    record(unordered, { tick: 2, type: "join", player: "p_a" });
    record(unordered, { tick: 1, type: "join", player: "p_b" });
    expect(() => replay(unordered, 3)).toThrow(/out of order/);

    const future = createCommandLog();
    record(future, { tick: 5, type: "join", player: "p_a" });
    expect(() => replay(future, 2)).toThrow(/beyond final tick/);
  });

  it("refuses non-integer ticks, bad final ticks and unusable checkpoints", () => {
    const fractional = createCommandLog();
    record(fractional, { tick: 1.5, type: "join", player: "p_a" });
    record(fractional, { tick: 2, type: "join", player: "p_b" });
    // Without the guard this "replays": applyAt never matches 1.5 and every
    // later event is silently skipped.
    expect(() => replay(fractional, 3)).toThrow(/integer/);

    const log = createCommandLog();
    record(log, { tick: 0, type: "join", player: "p_a" });
    expect(() => replay(log, 1.5)).toThrow(/non-negative integer/);
    expect(() => replay(log, Number.NaN)).toThrow(/non-negative integer/);
    expect(() => replay(log, Number.POSITIVE_INFINITY)).toThrow(/non-negative integer/);
    expect(() => replay(log, -1)).toThrow(/non-negative integer/);

    const basePlayer = { id: "p_a", x: 1, y: 2, dirX: 0, dirY: 0, hp: 100, maxHp: 100, damage: 25, slot: 0, lastAttackTick: -30 };
    const badBase = { ...log, base: { tick: 0, nextSlot: 0, players: [{ ...basePlayer, x: Number.NaN }] } };
    expect(() => replay(badBase, 1)).toThrow(/invalid player/);
    const dupBase = {
      ...log,
      base: {
        tick: 0,
        nextSlot: 0,
        players: [basePlayer, { ...basePlayer, x: 3, y: 4 }],
      },
    };
    expect(() => replay(dupBase, 1)).toThrow(/duplicate player id/);
  });

  it("rejects unknown event types and invalid power payloads in the validation pass", () => {
    const unknown = createCommandLog();
    unknown.events.push({ index: 0, tick: 0, type: "bogus", player: "p_1" } as never);
    expect(() => replay(unknown, 1)).toThrow(/unknown command log event type "bogus" at tick 0/);

    const invalidPower = (payload: Record<string, unknown>) => {
      const log = createCommandLog();
      log.events.push({ index: 0, tick: 0, type: "power", player: "p_1", ...payload } as never);
      return () => replay(log, 1);
    };
    expect(invalidPower({ maxHp: 0, damage: 10 })).toThrow(/power event at tick 0 is invalid/);
    expect(invalidPower({ maxHp: -5, damage: 10 })).toThrow(/power event at tick 0 is invalid/);
    expect(invalidPower({ maxHp: Number.NaN, damage: 10 })).toThrow(/power event at tick 0 is invalid/);
    expect(invalidPower({ maxHp: 100, damage: -1 })).toThrow(/power event at tick 0 is invalid/);
    expect(invalidPower({ maxHp: 100, damage: Number.POSITIVE_INFINITY })).toThrow(/power event at tick 0 is invalid/);
    expect(invalidPower({ maxHp: 100 })).toThrow(/power event at tick 0 is invalid/);
    // A non-boolean heal must never turn into an implicit "heal" request.
    expect(invalidPower({ maxHp: 100, damage: 10, heal: 0 })).toThrow(/power event at tick 0 is invalid/);
    expect(invalidPower({ maxHp: 100, damage: 10, heal: "false" })).toThrow(/power event at tick 0 is invalid/);
    expect(invalidPower({ maxHp: 100, damage: 10, heal: null })).toThrow(/power event at tick 0 is invalid/);
    // Absent, true and false remain valid (absent means the default: heal).
    expect(() => invalidPower({ maxHp: 100, damage: 10 })()).not.toThrow();
    expect(() => invalidPower({ maxHp: 100, damage: 10, heal: true })()).not.toThrow();
    expect(() => invalidPower({ maxHp: 100, damage: 10, heal: false })()).not.toThrow();
  });
});
