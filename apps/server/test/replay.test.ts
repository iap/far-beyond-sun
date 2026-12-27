import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { startServer, type RunningServer } from "../src/index";
import {
  PROTOCOL_VERSION,
  TICK_HZ,
  DUNGEON_CONTENT,
  addPlayer,
  attack,
  createRoom,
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
import { createActivity, createHub, joinRoom, maybeRotateRoomLog } from "../src/rooms";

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

// Sockets and the tick loop make every wait load-sensitive; 10 s only widens
// the failure budget, the awaited condition is unchanged.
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

  it("replays every hub broadcast across a launch and a return", async () => {
    server = await startServer({ port: 0, activityTicks: 90 });
    const a = await connect(server.port);
    const b = await connect(server.port);

    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "group", with: b.welcome.session.playerId }));
    await waitFor(() => b.messages.some((m) => m.t === "room" && m.room.invites.length === 1));
    b.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "group_accept", from: a.welcome.session.playerId }));
    await waitFor(() => a.messages.some((m) => m.t === "room" && m.room.groups.length === 1));

    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "launch", activity: "spar" }));
    await waitFor(() => a.messages.some((m) => m.t === "result") && b.messages.some((m) => m.t === "result"), 5000);
    await waitFor(() => [...a.messages].reverse().find((m) => m.t === "room")?.room.kind === "hub");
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
    expect(hubTypes).toContain("launch");

    // The deleted activity room's log is retained and replays its outcome.
    const activityLog = server.commandLog("act-1")!;
    expect(activityLog).toBeDefined();
    expect(activityLog.log.events.find((e) => e.type === "activity_created")).toMatchObject({ activity: "spar", endsAtTick: 90 });
    const actReplay = replay(activityLog.log, activityLog.finalTick);
    expect(actReplay.finalHash).toBe(hashSnapshot(activityLog.finalSnapshot));
    expect(actReplay.activities).toHaveLength(1);
    const outcome = actReplay.activities[0];
    const ids = [a.welcome.session.playerId, b.welcome.session.playerId].sort();
    expect(Object.keys(outcome.scores).sort()).toEqual(ids);
    // Neither player moved to the beacon: 0-0 is a draw, both get the loss xp.
    expect(Object.values(outcome.xp).sort((x, y) => x - y)).toEqual([25, 25]);
    expect(outcome.winner).toBeNull();

    const broadcasts = new Map<number, string>();
    for (const client of [a, b]) {
      let current: string | undefined;
      for (const m of client.messages) {
        if (m.t === "room") current = m.room.id;
        else if (m.t === "snapshot" && current === "hub-1" && m.tick <= frozen.finalTick) {
          broadcasts.set(m.tick, hashSnapshot({ tick: m.tick, players: m.players, enemies: m.enemies }));
        }
      }
    }
    expect(broadcasts.size).toBeGreaterThan(0);
    for (const [tick, hash] of broadcasts) expect(result.broadcastHashes.get(tick)).toBe(hash);
  });

  it("records character power when a player enters an activity", async () => {
    server = await startServer({ port: 0, activityTicks: 600 });
    const a = await connect(server.port);
    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "launch", activity: "spar" }));
    await waitFor(() => server!.commandLog("act-1") !== undefined);
    const frozen = server!.commandLog("act-1")!;
    // Without this event a join after the checkpoint replays with default
    // stats, and PvE damage (which comes from the character) diverges.
    expect(frozen.log.events.find((e) => e.type === "power")).toMatchObject({ player: a.welcome.session.playerId, maxHp: 100, damage: 25 });
    expect(replay(frozen.log, frozen.finalTick).finalHash).toBe(hashSnapshot(frozen.finalSnapshot));
  });

  it("replays character power as a world command", () => {
    const enemy = {
      id: "e_1",
      kind: "husk",
      x: 480,
      y: 500,
      hp: 500,
      maxHp: 500,
      speed: 0,
      damage: 0,
      aggroRadius: 0,
      attackRange: 0,
      attackCooldownTicks: 60,
      lastAttackTick: -60,
    };
    const log = createCommandLog();
    log.base = { tick: 0, nextSlot: 0, players: [], enemies: [enemy] };
    record(log, { tick: 0, type: "join", player: "p_a" });
    record(log, { tick: 0, type: "power", player: "p_a", maxHp: 120, damage: 60 });
    record(log, { tick: 0, type: "attack", player: "p_a", target: "e_1" });

    // The same commands applied directly: 60 damage leaves the husk at 440,
    // the default 25 would leave 475, so the hash binds the power event.
    const live = createRoom();
    live.enemies.set(enemy.id, { ...enemy });
    addPlayer(live, "p_a");
    setPlayerPower(live, "p_a", { maxHp: 120, damage: 60 });
    expect(attack(live, "p_a", "e_1")).toBe(true);
    expect(live.enemies.get("e_1")!.hp).toBe(440);
    expect(replay(log, 0).finalHash).toBe(hashSnapshot(snapshot(live)));
  });

  it("replays a power event with heal: false without healing or reviving", () => {
    const log = createCommandLog();
    log.base = {
      tick: 0,
      nextSlot: 1,
      players: [{ id: "p_a", x: 500, y: 500, dirX: 0, dirY: 0, hp: 0, maxHp: 100, damage: 25, slot: 0, lastAttackTick: -30, respawnAtTick: 120 }],
    };
    record(log, { tick: 0, type: "power", player: "p_a", maxHp: 130, damage: 40, heal: false });

    const live = createRoom();
    const p = addPlayer(live, "p_a");
    p.x = 500;
    p.y = 500;
    p.hp = 0;
    p.respawnAtTick = 120;
    setPlayerPower(live, "p_a", { maxHp: 130, damage: 40 }, { heal: false });
    const snap = snapshot(live).players[0];
    expect(snap.hp).toBe(0);
    expect(snap.maxHp).toBe(130);
    expect(replay(log, 0).finalHash).toBe(hashSnapshot(snapshot(live)));
  });

  it("replays a restore event with the saved state and no heal", () => {
    const log = createCommandLog();
    log.base = { tick: 0, nextSlot: 1, players: [] };
    record(log, { tick: 0, type: "join", player: "p_a" });
    record(log, { tick: 0, type: "power", player: "p_a", maxHp: 100, damage: 25 });
    record(log, { tick: 1, type: "input", player: "p_a", seq: 1, dx: 1, dy: 0 });
    record(log, { tick: 5, type: "leave", player: "p_a" });
    const saved = { id: "p_a", x: 320, y: 400, dirX: 0, dirY: 0, hp: 37, maxHp: 100, damage: 25, slot: 0, lastAttackTick: -30 };
    record(log, { tick: 8, type: "restore", player: "p_a", state: saved });
    record(log, { tick: 8, type: "input", player: "p_a", seq: 2, dx: 1, dy: 0 });

    // The same world built directly: restored at tick 8, then two steps (8->10).
    const live = createRoom();
    addPlayer(live, "p_a");
    setPlayerPower(live, "p_a", { maxHp: 100, damage: 25 });
    live.tick = 8;
    restorePlayer(live, saved);
    setDirection(live, "p_a", 1, 0);
    stepRoom(live);
    stepRoom(live);
    const snap = snapshot(live).players[0];
    expect(snap.hp).toBe(37); // not healed
    expect(snap.x).toBeGreaterThan(320); // kept moving from the restored position
    expect(replay(log, 10).finalHash).toBe(hashSnapshot(snapshot(live)));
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

  it("replays a dungeon activity exactly from its seeded genesis checkpoint", () => {
    // Low husk hp keeps the kill case cheap: the first landed hit removes one.
    const room = createActivity("act-1", 300, "dungeon", { ...DUNGEON_CONTENT, huskHp: 25 });
    joinRoom(room, "p_1");

    const broadcasts = new Map<number, string>();
    const step = (): void => {
      stepRoom(room.world);
      broadcasts.set(room.world.tick, hashSnapshot(snapshot(room.world)));
    };

    // Enemies aggro and close in; record the attack only when it landed, as the server does.
    let attacked = false;
    for (let i = 0; i < 120 && !attacked; i++) {
      step();
      if (attack(room.world, "p_1", "e_husk_1")) {
        record(room.log, { tick: room.world.tick, type: "attack", player: "p_1", target: "e_husk_1" });
        attacked = true;
      }
    }
    expect(attacked).toBe(true);
    expect(room.world.enemies.has("e_husk_1")).toBe(false);
    for (let i = 0; i < 10; i++) step();

    const result = replay(room.log, room.world.tick);
    expect(result.finalHash).toBe(hashSnapshot(snapshot(room.world)));
    expect(broadcasts.size).toBeGreaterThan(0);
    for (const [tick, hash] of broadcasts) expect(result.broadcastHashes.get(tick)).toBe(hash);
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

  it("reproduces activity outcomes from created/result events", () => {
    const log = createCommandLog();
    record(log, { tick: 0, type: "activity_created", activity: "spar", endsAtTick: 90 });
    record(log, { tick: 0, type: "join", player: "p_1" });
    record(log, { tick: 0, type: "join", player: "p_2" });
    record(log, { tick: 2, type: "activity_result", activity: "spar", winner: "p_1", scores: { p_1: 3, p_2: 1 }, xp: { p_1: 100, p_2: 25 } });

    const result = replay(log, 2);
    expect(result.activities).toEqual([{ activity: "spar", endsAtTick: 90, winner: "p_1", scores: { p_1: 3, p_2: 1 }, xp: { p_1: 100, p_2: 25 } }]);
  });
});
