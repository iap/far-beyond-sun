import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { startServer, type RunningServer } from "../src/index";
import { PROTOCOL_VERSION, type ServerMessage } from "@far-beyond-the-sun/engine";
import { replay } from "../src/replay";
import { hashSnapshot } from "../src/canonical";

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

function connectExpectError(port: number): Promise<Extract<ServerMessage, { t: "error" }>> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    sockets.push(ws);
    ws.on("open", () => ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "hello" })));
    ws.on("message", (data) => {
      const msg = JSON.parse(data.toString()) as ServerMessage;
      if (msg.t === "error") resolve(msg);
    });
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

function latest(client: TestClient): Extract<ServerMessage, { t: "snapshot" }> | undefined {
  for (let i = client.messages.length - 1; i >= 0; i--) {
    const m = client.messages[i];
    if (m.t === "snapshot") return m;
  }
  return undefined;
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

describe("companion bots", () => {
  it("live in the hub, greet a joiner, answer chat and walk around", async () => {
    server = await startServer({ port: 0, botCount: 2 });
    const a = await connect(server.port);

    await waitFor(() => (lastRoom(a)?.room.players ?? []).includes("bot_1") && (lastRoom(a)?.room.players ?? []).includes("bot_2"));
    // The newcomer is greeted by a companion, without any human online.
    await waitFor(() => a.messages.some((m) => m.t === "chat" && m.from.startsWith("bot_")));

    // Chat gets a deterministic answer when it asks for one.
    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "chat", text: "hello bots" }));
    await waitFor(() => a.messages.some((m) => m.t === "chat" && m.from.startsWith("bot_") && m.text.startsWith("Hi ")));

    // Bots are real moving actors: their snapshot positions change over time.
    const start = a.welcome.snapshot.players.filter((p) => p.id.startsWith("bot_"));
    expect(start).toHaveLength(2);
    await waitFor(() => {
      const now = latest(a);
      return now !== undefined && start.some((p) => now.players.some((q) => q.id === p.id && (q.x !== p.x || q.y !== p.y)));
    }, 5000);
  });

  it("accepts a group invite and fights beside a player in the dungeon", async () => {
    server = await startServer({
      port: 0,
      botCount: 2,
      dungeonContent: { huskHp: 50, huskDamage: 1, huskSpeed: 60, wardenHp: 50, wardenDamage: 1, wardenRange: 40, wardenSpeed: 60 },
    });
    const a = await connect(server.port);
    const me = a.welcome.session.playerId;

    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "group", with: "bot_1" }));
    await waitFor(() => (lastRoom(a)?.room.groups ?? []).some((group) => group.includes("bot_1") && group.includes(me)));
    expect((lastRoom(a)!.room.groups[0] ?? []).sort()).toEqual(["bot_1", me].sort());

    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "launch", activity: "dungeon" }));
    await waitFor(() => lastRoom(a)?.room.kind === "activity" && (lastRoom(a)?.room.players ?? []).includes("bot_1"));
    const activityId = lastRoom(a)!.room.id;

    // The bot clears the encounter; the player stands still.
    await waitFor(() => a.messages.some((m) => m.t === "result"), 60000);
    const result = a.messages.find((m) => m.t === "result");
    expect(result?.t === "result" && result.won).toBe(true);
    expect(result?.t === "result" && result.xp).toBe(100);

    // Its blows are in the retained activity log, replayable like any command.
    const frozen = server.commandLog(activityId)!;
    expect(frozen.log.events.some((e) => e.type === "attack" && e.player === "bot_1")).toBe(true);
    expect(frozen.log.events.some((e) => e.type === "input" && e.player === "bot_1")).toBe(true);
    const result2 = replay(frozen.log, frozen.finalTick);
    expect(result2.finalHash).toBe(hashSnapshot(frozen.finalSnapshot));

    // And the bot comes home: a finished room never traps it.
    await waitFor(() => lastRoom(a)?.room.kind === "hub");
    await waitFor(() => (lastRoom(a)?.room.players ?? []).includes("bot_1"));
  }, 90000);

  it("keeps dungeon broadcasts replayable while a bot fights", async () => {
    server = await startServer({
      port: 0,
      botCount: 2,
      dungeonContent: { huskHp: 50, huskDamage: 1, huskSpeed: 60, wardenHp: 50, wardenDamage: 1, wardenRange: 40, wardenSpeed: 60 },
    });
    const a = await connect(server.port);
    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "group", with: "bot_1" }));
    await waitFor(() => (lastRoom(a)?.room.groups ?? []).some((group) => group.includes("bot_1")));
    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "launch", activity: "dungeon" }));
    await waitFor(() => lastRoom(a)?.room.kind === "activity");
    const activityId = lastRoom(a)!.room.id;
    await waitFor(() => a.messages.some((m) => m.t === "result"), 60000);

    // Every activity broadcast the player saw must be what replay computes:
    // the enemies the activity spawned have to be in the log, not just the
    // final (empty) room.
    const frozen = server.commandLog(activityId)!;
    const replayed = replay(frozen.log, frozen.finalTick);
    const broadcasts = new Map<number, string>();
    let current: string | undefined;
    for (const m of a.messages) {
      if (m.t === "room") current = m.room.id;
      else if (m.t === "snapshot" && current === activityId && m.tick <= frozen.finalTick) {
        broadcasts.set(m.tick, hashSnapshot({ tick: m.tick, players: m.players, enemies: m.enemies }));
      }
    }
    expect(broadcasts.size).toBeGreaterThan(10);
    for (const [tick, hash] of broadcasts) expect(replayed.broadcastHashes.get(tick)).toBe(hash);
    expect(replayed.finalHash).toBe(hashSnapshot(frozen.finalSnapshot));
  }, 90000);

  it("finishes and replays the dungeon after its player disconnects", async () => {
    server = await startServer({
      port: 0,
      botCount: 2,
      dungeonContent: { huskHp: 50, huskDamage: 1, huskSpeed: 60, wardenHp: 50, wardenDamage: 1, wardenRange: 40, wardenSpeed: 60 },
    });
    const a = await connect(server.port);
    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "group", with: "bot_1" }));
    await waitFor(() => (lastRoom(a)?.room.groups ?? []).some((group) => group.includes("bot_1")));
    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "launch", activity: "dungeon" }));
    await waitFor(() => lastRoom(a)?.room.kind === "activity" && (latest(a)?.enemies.length ?? 0) > 0);
    const activityId = lastRoom(a)!.room.id;

    // The human drops; the bot has to keep fighting alone and finish the round.
    a.ws.close();
    await waitFor(() => server!.commandLog(activityId)!.log.events.some((e) => e.type === "activity_result"), 60000);

    const frozen = server.commandLog(activityId)!;
    const replayed = replay(frozen.log, frozen.finalTick);
    const broadcasts = new Map<number, string>();
    let current: string | undefined;
    for (const m of a.messages) {
      if (m.t === "room") current = m.room.id;
      else if (m.t === "snapshot" && current === activityId && m.tick <= frozen.finalTick) {
        broadcasts.set(m.tick, hashSnapshot({ tick: m.tick, players: m.players, enemies: m.enemies }));
      }
    }
    expect(broadcasts.size).toBeGreaterThan(0);
    for (const [tick, hash] of broadcasts) expect(replayed.broadcastHashes.get(tick)).toBe(hash);
    expect(replayed.finalHash).toBe(hashSnapshot(frozen.finalSnapshot));
    // The bot came home rather than being trapped in the finished room.
    const b = await connect(server.port);
    expect(b.welcome.snapshot.players.map((p) => p.id)).toContain("bot_1");
  }, 90000);

  it("sits out a versus round instead of holding the beacon against the player", async () => {
    server = await startServer({ port: 0, botCount: 2, activityTicks: 90 });
    const a = await connect(server.port);
    const b = await connect(server.port);
    const me = a.welcome.session.playerId;

    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "group", with: "bot_1" }));
    await waitFor(() => (lastRoom(a)?.room.groups ?? []).some((group) => group.includes("bot_1")));
    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "launch", activity: "spar" }));
    await waitFor(() => lastRoom(a)?.room.kind === "activity");

    // The bot declined aloud and stayed in the hub; the player went alone.
    expect(lastRoom(a)!.room.players).not.toContain("bot_1");
    expect(lastRoom(a)!.room.players).toContain(me);
    await waitFor(() => b.messages.some((m) => m.t === "chat" && m.from === "bot_1" && m.text.includes("sit the spar out")));
    expect(lastRoom(b)!.room.players).toContain("bot_1");
  });

  it("do not consume the hub's player capacity", async () => {
    server = await startServer({ port: 0, botCount: 2, maxPlayers: 1 });
    // If companions counted, this first human would already be refused.
    await connect(server.port);
    const b = await connectExpectError(server.port);
    expect(b.code).toBe("room_full");
  });

  it("keep hub broadcasts replayable: recorded commands, exact hashes", async () => {
    server = await startServer({ port: 0, botCount: 2 });
    const a = await connect(server.port);
    let seq = 0;
    for (let i = 0; i < 8; i++) {
      a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "input", seq: ++seq, dx: 1, dy: i % 2 }));
      await sleep(30);
    }
    await sleep(400); // let bot decisions happen at several 4 Hz ticks
    const frozen = server.commandLog("hub-1")!;
    const result = replay(frozen.log, frozen.finalTick);

    const broadcasts = new Map<number, string>();
    for (const m of a.messages) {
      if (m.t !== "snapshot" || m.tick > frozen.finalTick) continue;
      broadcasts.set(m.tick, hashSnapshot({ tick: m.tick, players: m.players, enemies: m.enemies }));
    }
    expect(broadcasts.size).toBeGreaterThan(0);
    for (const [tick, hash] of broadcasts) expect(result.broadcastHashes.get(tick)).toBe(hash);
    expect(result.finalHash).toBe(hashSnapshot(frozen.finalSnapshot));
    // The log really carries the bots, not just the human.
    expect(frozen.log.events.some((e) => e.type === "join" && e.player.startsWith("bot_"))).toBe(true);
    expect(frozen.log.events.some((e) => e.type === "input" && e.player.startsWith("bot_"))).toBe(true);
  });
});
