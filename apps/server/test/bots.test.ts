import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { startServer, type RunningServer } from "../src/index";
import { PROTOCOL_VERSION, type ServerMessage } from "@far-beyond-the-sun/engine";
import { replay } from "../src/replay";
import { hashSnapshot } from "../src/canonical";
import { botReply } from "../src/bots";
import type { AreaContent } from "../src/rooms";

interface TestClient {
  ws: WebSocket;
  messages: ServerMessage[];
  welcome: Extract<ServerMessage, { t: "welcome" }>;
}

/** A field the companions empty quickly, so a test sees kills and respawns fast. */
const FAST_FIELD: AreaContent = {
  creatures: [{ kind: "mossling", hp: 25, speed: 60, xp: 5 }],
  spawns: [
    { id: "c_1", kind: "mossling", x: 350, y: 500 },
    { id: "c_2", kind: "mossling", x: 540, y: 540 },
  ],
  respawnTicks: 5,
};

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

/** Every snapshot a client saw in one room, hashed, for replay comparison. */
function broadcasts(client: TestClient, roomId: string, finalTick: number): Map<number, string> {
  const seen = new Map<number, string>();
  let current: string | undefined;
  for (const m of client.messages) {
    if (m.t === "room") current = m.room.id;
    else if (m.t === "snapshot" && current === roomId && m.tick <= finalTick) {
      seen.set(m.tick, hashSnapshot({ tick: m.tick, players: m.players, enemies: m.enemies }));
    }
  }
  return seen;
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

  it("accepts a group invite, follows into the field, fights, and comes home", async () => {
    server = await startServer({ port: 0, botCount: 2, areaContent: FAST_FIELD });
    const a = await connect(server.port);

    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "group", with: "bot_1" }));
    await waitFor(() => (lastRoom(a)?.room.groups ?? []).some((group) => group.includes("bot_1")));
    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "enter" }));
    await waitFor(() => lastRoom(a)?.room.kind === "area" && (lastRoom(a)?.room.players ?? []).includes("bot_1"));

    // The bot fights the field's creatures; its commands are in the area log.
    await waitFor(() => server!.commandLog("area-1")!.log.events.some((e) => e.type === "attack" && e.player === "bot_1"), 10000);
    const frozen = server.commandLog("area-1")!;
    expect(frozen.log.events.some((e) => e.type === "input" && e.player === "bot_1")).toBe(true);
    expect(replay(frozen.log, frozen.finalTick).finalHash).toBe(hashSnapshot(frozen.finalSnapshot));

    // The human returns; the companion does not farm an empty field.
    const hubBotInputs = () => server!.commandLog("hub-1")!.log.events.filter((e) => e.type === "input" && e.player === "bot_1").length;
    const inputsBeforeReturn = hubBotInputs();
    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "return" }));
    await waitFor(() => lastRoom(a)?.room.kind === "hub" && (lastRoom(a)?.room.players ?? []).includes("bot_1"));

    // Coming home must not freeze the companion: its hub walk state resets, so
    // it keeps issuing input in the hub after the return.
    await waitFor(() => hubBotInputs() > inputsBeforeReturn, 5000);
  }, 30000);

  it("stops a field bot when the last creature dies and records the bot kill", async () => {
    const lastStand: AreaContent = {
      creatures: [{ kind: "mossling", hp: 25, speed: 60, xp: 5 }],
      spawns: [{ id: "c_1", kind: "mossling", x: 350, y: 500 }],
      respawnTicks: 60_000,
    };
    server = await startServer({ port: 0, botCount: 1, areaContent: lastStand });
    const a = await connect(server.port);
    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "group", with: "bot_1" }));
    await waitFor(() => (lastRoom(a)?.room.groups ?? []).some((group) => group.includes("bot_1")));
    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "enter" }));
    await waitFor(() => lastRoom(a)?.room.kind === "area" && (lastRoom(a)?.room.players ?? []).includes("bot_1"));

    // The bot kills the only creature, and the audit log records the kill.
    await waitFor(() => server!.commandLog("area-1")!.log.events.some((e) => e.type === "kill" && e.player === "bot_1"), 15_000);
    const kill = server.commandLog("area-1")!.log.events.find((e) => e.type === "kill" && e.player === "bot_1");
    expect(kill).toMatchObject({ type: "kill", player: "bot_1", enemy: "c_1", xp: 0 });

    // With no creature left the bot must stop (0,0), not keep its last direction.
    await waitFor(() => server!.commandLog("area-1")!.log.events.some((e) => e.type === "input" && e.player === "bot_1" && e.dx === 0 && e.dy === 0), 5000);
    await sleep(100); // let a snapshot reflect the stop
    const stopped = latest(a)!.players.find((p) => p.id === "bot_1")!;
    await sleep(400);
    const later = latest(a)!.players.find((p) => p.id === "bot_1")!;
    expect({ x: later.x, y: later.y }).toEqual({ x: stopped.x, y: stopped.y });
  }, 30000);

  it("brings companions home when the last human disconnects from the field", async () => {
    server = await startServer({ port: 0, botCount: 2, areaContent: FAST_FIELD });
    const a = await connect(server.port);
    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "group", with: "bot_1" }));
    await waitFor(() => (lastRoom(a)?.room.groups ?? []).some((group) => group.includes("bot_1")));
    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "enter" }));
    await waitFor(() => lastRoom(a)?.room.kind === "area" && (lastRoom(a)?.room.players ?? []).includes("bot_1"));

    // No Return button: the tab just closes. The companion must not be
    // stranded in the empty field (invisible from the hub, holding a slot).
    a.ws.close();
    await sleep(300);
    const b = await connect(server.port);
    await waitFor(() => lastRoom(b)?.room.kind === "hub" && (lastRoom(b)?.room.players ?? []).includes("bot_1"));
  }, 30000);

  it("keeps field broadcasts replayable while a bot fights", async () => {
    server = await startServer({ port: 0, botCount: 2, areaContent: FAST_FIELD });
    const a = await connect(server.port);
    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "group", with: "bot_1" }));
    await waitFor(() => (lastRoom(a)?.room.groups ?? []).some((group) => group.includes("bot_1")));
    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "enter" }));
    await waitFor(() => lastRoom(a)?.room.kind === "area" && (lastRoom(a)?.room.players ?? []).includes("bot_1"));

    await sleep(800);
    const frozen = server.commandLog("area-1")!;
    const replayed = replay(frozen.log, frozen.finalTick);
    const seen = broadcasts(a, "area-1", frozen.finalTick);
    expect(seen.size).toBeGreaterThan(5);
    for (const [tick, hash] of seen) expect(replayed.broadcastHashes.get(tick)).toBe(hash);
    expect(replayed.finalHash).toBe(hashSnapshot(frozen.finalSnapshot));
  }, 30000);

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

    const seen = broadcasts(a, "hub-1", frozen.finalTick);
    expect(seen.size).toBeGreaterThan(0);
    for (const [tick, hash] of seen) expect(result.broadcastHashes.get(tick)).toBe(hash);
    expect(result.finalHash).toBe(hashSnapshot(frozen.finalSnapshot));
    // The log really carries the bots, not just the human.
    expect(frozen.log.events.some((e) => e.type === "join" && e.player.startsWith("bot_"))).toBe(true);
    expect(frozen.log.events.some((e) => e.type === "input" && e.player.startsWith("bot_"))).toBe(true);
  });

  it("answers field chat with field advice and stays quiet on unactionable lines", async () => {
    server = await startServer({ port: 0, botCount: 1, areaContent: FAST_FIELD });
    const a = await connect(server.port);
    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "group", with: "bot_1" }));
    await waitFor(() => (lastRoom(a)?.room.groups ?? []).some((group) => group.includes("bot_1")));
    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "enter" }));
    await waitFor(() => lastRoom(a)?.room.kind === "area" && (lastRoom(a)?.room.players ?? []).includes("bot_1"));

    const botLines = () => a.messages.flatMap((m) => (m.t === "chat" && m.from === "bot_1" ? [m.text] : []));
    const before = botLines().length;
    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "chat", text: "ok" }));
    await sleep(250);
    expect(botLines().length).toBe(before); // no generic echo for unactionable chat

    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "chat", text: "hello" }));
    await waitFor(() => botLines().some((text) => text.startsWith("Hi ")));
    expect(botLines().at(-1)).not.toMatch(/Invite me|press Group/);

    // A grouping question in the field gets field-accurate advice, not the hub button.
    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "chat", text: "how do I group?" }));
    await waitFor(() => botLines().some((text) => text.includes("only happen in the hub")));
    expect(botLines().at(-1)).not.toMatch(/press Group/);
  }, 30000);

  it("returns a grouped companion with the human while another player stays in the field", async () => {
    server = await startServer({ port: 0, botCount: 1, areaContent: FAST_FIELD });
    const a = await connect(server.port);
    const b = await connect(server.port);
    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "group", with: "bot_1" }));
    await waitFor(() => (lastRoom(a)?.room.groups ?? []).some((group) => group.includes("bot_1")));
    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "enter" }));
    await waitFor(() => lastRoom(a)?.room.kind === "area" && (lastRoom(a)?.room.players ?? []).includes("bot_1"));
    b.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "enter" }));
    await waitFor(() => lastRoom(b)?.room.kind === "area");

    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "return" }));
    await waitFor(() => lastRoom(a)?.room.kind === "hub" && (lastRoom(a)?.room.players ?? []).includes("bot_1"));
    // b is still in the field, so bot_1 was not swept home for an empty field:
    // it came back as a member of a's group.
    expect(lastRoom(b)?.room.kind).toBe("area");
  }, 30000);
});

describe("companion chat replies", () => {
  it("keeps hub-only instructions out of field replies", () => {
    expect(botReply("hello", "bot_1", "p_1", "hub")).toBe("Hi p_1! I'm bot_1. Invite me to a group and we can hunt in the field together.");
    expect(botReply("hello", "bot_1", "p_1", "area")).toBe("Hi p_1! I'm bot_1, right behind you. Let's find some creatures.");
    expect(botReply("how do I group?", "bot_1", "p_1", "hub")).toContain("press Group");
    expect(botReply("how do I group?", "bot_1", "p_1", "area")).toContain("only happen in the hub");
    expect(botReply("how do I group?", "bot_1", "p_1", "area")).not.toContain("press Group");
    expect(botReply("bot_1", "bot_1", "p_1", "area")).not.toContain("Invite me");
    expect(botReply("what do you do?", "bot_1", "p_1", "area")).toContain("only work back in the hub");
    expect(botReply("what is a bot?", "bot_1", "p_1", "area")).not.toContain("keep the hub company");
    expect(botReply("where are the creatures?", "bot_1", "p_1", "area")).toContain("Use Return");
  });

  it("stays quiet when the line does not ask for a reply", () => {
    expect(botReply("ok", "bot_1", "p_1", "hub")).toBeUndefined();
    expect(botReply("lol", "bot_1", "p_1", "area")).toBeUndefined();
  });
});
