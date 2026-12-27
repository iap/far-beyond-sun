import { existsSync, mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { connect as netConnect, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { startServer, type RunningServer } from "../src/index";
import { CHARACTER_VERSION, InMemoryStore, SqliteStore, hashToken } from "../src/store";
import { AREA_CONTENT, PROTOCOL_VERSION, stepRoom, type ServerMessage } from "@far-beyond-the-sun/engine";
import { createArea, createHub, joinRoom, stepArea, type AreaContent } from "../src/rooms";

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
    ws.on("close", (code) => reject(new Error("socket closed before welcome (code " + code + ")")));
    ws.on("error", reject);
  });
}

function connectExpectError(port: number, token?: string): Promise<Extract<ServerMessage, { t: "error" }>> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    sockets.push(ws);
    ws.on("open", () => ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "hello", token })));
    ws.on("message", (data) => {
      const msg = JSON.parse(data.toString()) as ServerMessage;
      if (msg.t === "error") resolve(msg);
    });
    ws.on("error", reject);
  });
}

function connectWithHeaders(port: number, headers: Record<string, string>): Promise<TestClient> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers });
    sockets.push(ws);
    const messages: ServerMessage[] = [];
    ws.on("open", () => ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "hello" })));
    ws.on("message", (data) => {
      const msg = JSON.parse(data.toString()) as ServerMessage;
      messages.push(msg);
      if (msg.t === "welcome") resolve({ ws, messages, welcome: msg });
    });
    ws.on("close", (code) => reject(new Error("socket closed before welcome (code " + code + ")")));
    ws.on("error", reject);
  });
}

/** Resolves with the close code of a socket the server is expected to reject. */
function closedWith(port: number, headers?: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, headers ? { headers } : undefined);
    sockets.push(ws);
    ws.on("close", (code) => resolve(code));
    ws.on("error", reject);
  });
}

/** Raw upgrade that never answers the server's close frame, to observe a lingering socket. */
function rawUpgrade(port: number, path: string, origin: string): Promise<{ socket: Socket; received: string[] }> {
  return new Promise((resolve, reject) => {
    const received: string[] = [];
    const socket = netConnect(port, "127.0.0.1", () => {
      socket.write(
        `GET ${path} HTTP/1.1\r\n` +
          `Host: 127.0.0.1:${port}\r\n` +
          `Upgrade: websocket\r\n` +
          `Connection: Upgrade\r\n` +
          `Sec-WebSocket-Key: MDEyMzQ1Njc4OWFiY2RlZg==\r\n` +
          `Sec-WebSocket-Version: 13\r\n` +
          `Origin: ${origin}\r\n\r\n`,
      );
    });
    socket.on("data", (chunk) => received.push(chunk.toString("latin1")));
    socket.once("error", reject);
    socket.once("connect", () => resolve({ socket, received }));
  });
}

interface ReadyBody {
  ok: boolean;
  uptimeMs: number;
  connections: number;
  sessions: number;
  rooms: Array<{ id: string; kind: string; players: number; enemies: number; tick: number }>;
}

async function fetchReady(port: number): Promise<ReadyBody> {
  const response = await fetch(`http://127.0.0.1:${port}/ready`);
  expect(response.status).toBe(200);
  return (await response.json()) as ReadyBody;
}

function latest(client: TestClient): Extract<ServerMessage, { t: "snapshot" }> | undefined {
  for (let i = client.messages.length - 1; i >= 0; i--) {
    const m = client.messages[i];
    if (m.t === "snapshot") return m;
  }
  return undefined;
}

function lastRoom(client: TestClient): Extract<ServerMessage, { t: "room" }> | undefined {
  for (let i = client.messages.length - 1; i >= 0; i--) {
    const m = client.messages[i];
    if (m.t === "room") return m;
  }
  return undefined;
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

describe("mmorpg room prototype", () => {
  it("welcomes two clients with distinct identities and keeps their snapshots consistent", async () => {
    server = await startServer({ port: 0 });
    const a = await connect(server.port);
    const b = await connect(server.port);

    expect(a.welcome.session.playerId).not.toBe(b.welcome.session.playerId);
    expect(a.welcome.character.id).toBe(a.welcome.session.characterId);
    expect(a.welcome.session.roomId).toBe("hub-1");

    await waitFor(() => (latest(a)?.tick ?? 0) > a.welcome.tick);
    await waitFor(() => (latest(b)?.tick ?? 0) > b.welcome.tick);

    const byTick = new Map<number, string>();
    for (const c of [a, b]) {
      for (const m of c.messages) {
        if (m.t !== "snapshot") continue;
        const players = JSON.stringify(m.players);
        const prev = byTick.get(m.tick);
        if (prev === undefined) byTick.set(m.tick, players);
        else expect(players).toBe(prev);
      }
    }
  });

  it("applies a command authoritatively and both clients see it", async () => {
    server = await startServer({ port: 0 });
    const a = await connect(server.port);
    const b = await connect(server.port);
    const me = a.welcome.session.playerId;

    const startX = a.welcome.snapshot.players.find((p) => p.id === me)!.x;
    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "input", seq: 1, dx: 1, dy: 0 }));
    await waitFor(() => (latest(a)?.players.find((p) => p.id === me)?.x ?? startX) > startX + 40);

    const ax = latest(a)!.players.find((p) => p.id === me)!.x;
    const bx = latest(b)!.players.find((p) => p.id === me)!.x;
    expect(ax).toBeGreaterThan(startX + 40);
    expect(Math.abs(ax - bx)).toBeLessThan(15); // same authoritative state, at most one snapshot apart
    expect(latest(a)!.ack[me]).toBe(1);
  });

  it("stops a player when the client releases every key", async () => {
    server = await startServer({ port: 0 });
    const a = await connect(server.port);
    const me = a.welcome.session.playerId;
    const startX = a.welcome.snapshot.players.find((p) => p.id === me)!.x;

    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "input", seq: 1, dx: 1, dy: 0 }));
    await waitFor(() => (latest(a)?.players.find((p) => p.id === me)?.x ?? startX) > startX + 20);

    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "input", seq: 2, dx: 0, dy: 0 }));
    await waitFor(() => latest(a)?.ack[me] === 2);
    const stoppedAt = latest(a)!.players.find((p) => p.id === me)!.x;
    await sleep(100);
    expect(latest(a)!.players.find((p) => p.id === me)!.x).toBe(stoppedAt);
  });

  it("gives a fresh player its level-1 power in the snapshot", async () => {
    server = await startServer({ port: 0 });
    const a = await connect(server.port);
    const mine = a.welcome.snapshot.players.find((p) => p.id === a.welcome.session.playerId)!;
    expect(mine.hp).toBe(100);
    expect(mine.maxHp).toBe(100);
  });

  it("rejects a third client after the handshake", async () => {
    server = await startServer({ port: 0, maxPlayers: 2 });
    await connect(server.port);
    await connect(server.port);

    const error = await connectExpectError(server.port);
    expect(error.code).toBe("room_full");
  });

  it("rejects malformed input without changing the authoritative state", async () => {
    server = await startServer({ port: 0 });
    const a = await connect(server.port);
    const me = a.welcome.session.playerId;

    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "input", seq: 1, dx: "left", dy: 0 }));
    await waitFor(() => a.messages.some((m) => m.t === "error" && m.code === "bad_message") && latest(a) !== undefined);

    expect(latest(a)!.players.find((p) => p.id === me)!.x).toBe(a.welcome.snapshot.players.find((p) => p.id === me)!.x);
  });

  it("requires hello before any other message", async () => {
    server = await startServer({ port: 0 });
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}`);
    sockets.push(ws);
    const error = await new Promise<Extract<ServerMessage, { t: "error" }>>((resolve, reject) => {
      ws.on("open", () => ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "input", seq: 1, dx: 0, dy: 0 })));
      ws.on("message", (data) => {
        const msg = JSON.parse(data.toString()) as ServerMessage;
        if (msg.t === "error") resolve(msg);
      });
      ws.on("error", reject);
    });
    expect(error.code).toBe("not_authenticated");
  });

  it("resumes a session from its token", async () => {
    server = await startServer({ port: 0 });
    const a = await connect(server.port);
    const token = a.welcome.session.token;
    await new Promise<void>((resolve) => {
      a.ws.once("close", () => resolve());
      a.ws.close();
    });

    const b = await connect(server.port, token);
    expect(b.welcome.session.playerId).toBe(a.welcome.session.playerId);
    expect(b.welcome.session.characterId).toBe(a.welcome.session.characterId);
    // The token rotates on resume: a leaked token dies when the owner returns.
    expect(b.welcome.session.token).not.toBe(token);
    // ...and the rotated token is the one that resumes next.
    b.ws.close();
    const c = await connect(server.port, b.welcome.session.token);
    expect(c.welcome.session.characterId).toBe(a.welcome.session.characterId);
  });

  it("keeps the previous token usable during the rotation grace window", async () => {
    const store = new InMemoryStore();
    server = await startServer({ port: 0, store, tokenGraceMs: 5000, sessionTtlMs: 60_000 });
    const a = await connect(server.port);
    const oldToken = a.welcome.session.token;
    const characterId = a.welcome.session.characterId;
    a.ws.close();
    await sleep(50);

    const b = await connect(server.port, oldToken);
    expect(b.welcome.session.token).not.toBe(oldToken);
    expect(b.welcome.session.characterId).toBe(characterId);
    expect(store.listSessions().some((s) => s.tokenHash === hashToken(oldToken))).toBe(true); // grace row kept

    // A client that lost the welcome carrying the new token can still recover.
    b.ws.close();
    await sleep(50);
    const recovered = await connect(server.port, oldToken);
    expect(recovered.welcome.session.characterId).toBe(characterId);
    // Resuming with the old token must not rotate again: welcome carries the
    // current token, which the client stores.
    expect(recovered.welcome.session.token).toBe(b.welcome.session.token);
  });

  it("refuses a grace token while the owner's connection is live and never sends it the current token", async () => {
    const store = new InMemoryStore();
    server = await startServer({ port: 0, store, tokenGraceMs: 5000, sessionTtlMs: 60_000 });
    const a = await connect(server.port);
    const oldToken = a.welcome.session.token;
    a.ws.close();
    await sleep(50);
    const owner = await connect(server.port, oldToken); // rotates; oldToken enters grace
    const currentToken = owner.welcome.session.token;
    expect(currentToken).not.toBe(oldToken);

    // A second socket presents the rotated-away token while the owner is live.
    const messages: ServerMessage[] = [];
    const intruder = new WebSocket(`ws://127.0.0.1:${server.port}`);
    sockets.push(intruder);
    const closed = new Promise<number>((resolve) => intruder.on("close", (code) => resolve(code)));
    intruder.on("message", (data) => messages.push(JSON.parse(data.toString()) as ServerMessage));
    await new Promise<void>((resolve) => intruder.on("open", resolve));
    intruder.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "hello", token: oldToken }));

    expect(await closed).toBe(4001);
    expect(messages.some((m) => m.t === "error" && m.code === "session_replaced")).toBe(true);
    // The current token is never handed to the holder of the old one.
    expect(messages.some((m) => m.t === "welcome")).toBe(false);
    expect(messages.some((m) => m.t === "welcome" && m.session.token === currentToken)).toBe(false);

    // The owner's socket is untouched: still open, still authoritative, and it
    // never saw a session_replaced error.
    expect(owner.ws.readyState).toBe(WebSocket.OPEN);
    expect(owner.messages.some((m) => m.t === "error" && m.code === "session_replaced")).toBe(false);
    const me = owner.welcome.session.playerId;
    owner.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "input", seq: 1, dx: 1, dy: 0 }));
    await waitFor(() => latest(owner)?.ack[me] === 1);
    // The grace row survived the refusal: it was neither consumed nor extended.
    expect(store.listSessions().some((s) => s.tokenHash === hashToken(oldToken))).toBe(true);
  });

  it("does not extend the grace window by reuse and expires it while the owner is live", async () => {
    const store = new InMemoryStore();
    server = await startServer({ port: 0, store, tokenGraceMs: 400, sweepIntervalMs: 25, sessionTtlMs: 60_000 });
    const a = await connect(server.port);
    const oldToken = a.welcome.session.token;
    const characterId = a.welcome.session.characterId;
    a.ws.close();
    await sleep(50);
    await connect(server.port, oldToken); // rotates; the old row enters grace

    const reused = await connectExpectError(server.port, oldToken); // within grace, owner live: refused
    expect(reused.code).toBe("session_replaced");

    // The grace row dies at its original deadline even though a connection is
    // live, and the character stays (the live session references it).
    await waitFor(() => !store.listSessions().some((s) => s.tokenHash === hashToken(oldToken)));
    expect(store.loadCharacter(characterId)).toBeDefined();
  });

  it("expires the rotated-away token after the grace window without losing the character", async () => {
    const store = new InMemoryStore();
    server = await startServer({ port: 0, store, tokenGraceMs: 60, sweepIntervalMs: 25, sessionTtlMs: 60_000 });
    const a = await connect(server.port);
    const oldToken = a.welcome.session.token;
    const characterId = a.welcome.session.characterId;
    a.ws.close();
    await sleep(50);

    const b = await connect(server.port, oldToken); // rotates; old row enters grace
    b.ws.close();
    await waitFor(() => !store.listSessions().some((s) => s.tokenHash === hashToken(oldToken)));
    // The rotated session still references the character, so the sweep must not delete it...
    expect(store.loadCharacter(characterId)).toBeDefined();
    // ...and the old (possibly leaked) token is dead.
    const error = await connectExpectError(server.port, oldToken);
    expect(error.code).toBe("invalid_token");
  });

  it("replaces an older connection that reuses the token", async () => {
    server = await startServer({ port: 0 });
    const a = await connect(server.port);
    const b = await connect(server.port, a.welcome.session.token);

    expect(b.welcome.session.playerId).toBe(a.welcome.session.playerId);
    await waitFor(() => a.messages.some((m) => m.t === "error" && m.code === "session_replaced"));
  });

  it("resumes a session and keeps id counters across a restart with a durable store", async () => {
    const dataFile = join(mkdtempSync(join(tmpdir(), "fbts-server-")), "world.db");
    server = await startServer({ port: 0, dataFile });
    const a = await connect(server.port);
    const token = a.welcome.session.token;
    const playerId = a.welcome.session.playerId;
    const characterId = a.welcome.session.characterId;
    a.ws.close();
    await server.close();
    server = undefined;

    server = await startServer({ port: 0, dataFile });
    const b = await connect(server.port, token);
    expect(b.welcome.session.playerId).toBe(playerId);
    expect(b.welcome.session.characterId).toBe(characterId);
    expect(b.welcome.character.id).toBe(characterId);

    // Counters persisted: the next new identity continues the sequence.
    const c = await connect(server.port);
    expect(c.welcome.session.playerId).not.toBe(playerId);
    expect(c.welcome.session.characterId).not.toBe(characterId);
  });

  it("stops a resumed character that was moving", async () => {
    server = await startServer({ port: 0 });
    const a = await connect(server.port);
    const me = a.welcome.session.playerId;
    const startX = a.welcome.snapshot.players.find((p) => p.id === me)!.x;
    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "input", seq: 1, dx: 1, dy: 0 }));
    await waitFor(() => (latest(a)?.players.find((p) => p.id === me)?.x ?? startX) > startX + 30);

    // A new connection resumes the session while the old one is still open.
    const b = await connect(server.port, a.welcome.session.token);
    const resumedX = b.welcome.snapshot.players.find((p) => p.id === me)!.x;
    await sleep(400);
    const laterX = latest(b)!.players.find((p) => p.id === me)!.x;
    expect(laterX).toBeLessThanOrEqual(resumedX + 15); // at most one snapshot step, not continued motion
  });

  it("rejects an unknown token", async () => {
    server = await startServer({ port: 0 });
    const error = await connectExpectError(server.port, "no-such-token");
    expect(error.code).toBe("invalid_token");
  });

  it("revokes an expired session but keeps its character", async () => {
    const store = new InMemoryStore();
    server = await startServer({ port: 0, store, sessionTtlMs: 60 });
    const a = await connect(server.port);
    const { token, characterId } = a.welcome.session;

    a.ws.close(); // disconnect refreshes expiry to now + TTL, as a real idle player would have
    // Give the character progression: expiry must still never destroy it.
    const progressed = { ...a.welcome.character, xp: 50 };
    store.saveCharacter(progressed);
    await sleep(200);
    const error = await connectExpectError(server.port, token);
    expect(error.code).toBe("token_expired");
    expect(store.listSessions()).toHaveLength(0); // the credential is gone...
    expect(store.loadCharacter(characterId)).toEqual(progressed); // ...the progression is not
  });

  it("deletes a never-played character together with its expired session", async () => {
    const store = new InMemoryStore();
    server = await startServer({ port: 0, store, sessionTtlMs: 60 });
    const a = await connect(server.port);
    const { token, characterId } = a.welcome.session;

    a.ws.close();
    await sleep(200);
    const error = await connectExpectError(server.port, token);
    expect(error.code).toBe("token_expired");
    expect(store.listSessions()).toHaveLength(0);
    // No xp, no items, level 1: nothing to preserve, and keeping the row
    // would let anonymous hello spam grow the store without bound.
    expect(store.loadCharacter(characterId)).toBeUndefined();
  });

  it("evicts never-played identities before a progressed character under capacity pressure", async () => {
    const store = new InMemoryStore();
    // Hub cap 1 (session cap 4 * 1); sweep often so eviction runs promptly.
    server = await startServer({ port: 0, store, maxPlayers: 1, sweepIntervalMs: 25, sessionTtlMs: 60_000 });
    const port = server.port;
    const makeIdentity = async () => {
      const c = await connect(port);
      const identity = { token: c.welcome.session.token, characterId: c.welcome.session.characterId, character: c.welcome.character };
      c.ws.close();
      await sleep(60); // let the server process the disconnect (hub slot + idle state)
      return identity;
    };

    const progressed = await makeIdentity();
    store.saveCharacter({ ...progressed.character, xp: 80 });
    const neverPlayed = [await makeIdentity(), await makeIdentity(), await makeIdentity(), await makeIdentity()];

    // The 25ms sweeper may already have evicted by the time all five exist.
    await waitFor(() => store.listSessions().length === 4);
    expect(store.loadCharacter(progressed.characterId)?.xp).toBe(80); // progressed survives
    expect(store.loadCharacter(neverPlayed[0].characterId)).toBeUndefined(); // oldest never-played evicted whole

    const resumed = await connect(server.port, progressed.token);
    expect(resumed.welcome.character.xp).toBe(80);
    const error = await connectExpectError(server.port, neverPlayed[0].token);
    expect(error.code).toBe("invalid_token");
  });

  it("refuses connections beyond the admission cap", async () => {
    server = await startServer({ port: 0, maxConnections: 2 });
    await connect(server.port);
    await connect(server.port);

    const code = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${server!.port}`);
      sockets.push(ws);
      ws.on("close", (closeCode) => resolve(closeCode));
      ws.on("error", reject);
    });
    expect(code).toBe(1013);
  });

  it("caps sockets per client address and honours only trusted proxy headers", async () => {
    server = await startServer({ port: 0, maxConnectionsPerIp: 1 });
    await connect(server.port);
    expect(await closedWith(server.port)).toBe(1013);
    await server.close();
    server = undefined;

    // Untrusted X-Forwarded-For is ignored: both sockets are 127.0.0.1.
    server = await startServer({ port: 0, maxConnectionsPerIp: 1, trustProxy: 0 });
    await connectWithHeaders(server.port, { "x-forwarded-for": "203.0.113.1" });
    expect(await closedWith(server.port, { "x-forwarded-for": "203.0.113.2" })).toBe(1013);
    await server.close();
    server = undefined;

    // One trusted hop: the rightmost XFF entry is the client.
    server = await startServer({ port: 0, maxConnectionsPerIp: 1, trustProxy: 1 });
    await connectWithHeaders(server.port, { "x-forwarded-for": "203.0.113.1" });
    await connectWithHeaders(server.port, { "x-forwarded-for": "203.0.113.2" });
    // A forged left entry changes nothing: the rightmost address is still capped.
    expect(await closedWith(server.port, { "x-forwarded-for": "198.51.100.9, 203.0.113.2" })).toBe(1013);
    await server.close();
    server = undefined;

    // Two trusted hops: chain is [socket, proxy1, client]; the client is index 2.
    server = await startServer({ port: 0, maxConnectionsPerIp: 1, trustProxy: 2 });
    await connectWithHeaders(server.port, { "x-forwarded-for": "198.51.100.7, 203.0.113.50" });
    await connectWithHeaders(server.port, { "x-forwarded-for": "198.51.100.8, 203.0.113.50" }); // same proxy, other client
    expect(await closedWith(server.port, { "x-forwarded-for": "198.51.100.7, 203.0.113.99" })).toBe(1013); // same client, forged proxy
  });

  it("frees a per-address slot when the owner disconnects", async () => {
    server = await startServer({ port: 0, maxConnectionsPerIp: 1 });
    const first = await connect(server.port);
    expect(await closedWith(server.port)).toBe(1013);
    await new Promise<void>((resolve) => {
      first.ws.once("close", () => resolve());
      first.ws.close();
    });
    // Wait for the server-side close handler to finish leaving before reconnecting.
    await waitFor(() => server!.commandLog("hub-1")!.log.events.some((e) => e.type === "leave" && e.player === first.welcome.session.playerId));
    const second = await connect(server.port); // the slot was released
    expect(second.welcome.session.playerId).toBeDefined();
  });

  it("closes a socket that floods messages before hello", async () => {
    server = await startServer({ port: 0, maxMessagesPerSecond: 5 });
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}`);
    sockets.push(ws);
    const messages: ServerMessage[] = [];
    const started = Date.now();
    ws.on("message", (data) => messages.push(JSON.parse(data.toString()) as ServerMessage));
    const closed = new Promise<number>((resolve, reject) => {
      ws.on("close", (code) => resolve(code));
      ws.on("error", reject);
    });
    await new Promise<void>((resolve) => ws.on("open", () => resolve()));
    for (let i = 0; i < 10 && ws.readyState === WebSocket.OPEN; i++) ws.send("{not json");
    expect(await closed).toBe(1008);
    const elapsed = Date.now() - started;
    // The per-socket rate limit is what closed it, not the hello timeout.
    expect(messages.some((m) => m.t === "error" && m.code === "bad_message" && m.message === "message rate exceeded")).toBe(true);
    expect(messages.some((m) => m.t === "error" && m.code === "hello_timeout")).toBe(false);
    expect(elapsed).toBeLessThan(1000);
  });

  it("does not leak a session bound to a dead socket when the hello store write fails", async () => {
    const store = new InMemoryStore();
    let failures = 1;
    const originalTouch = store.touchSession.bind(store);
    store.touchSession = (tokenHash, expiresAt, roomId) => {
      if (failures-- > 0) throw new Error("disk full");
      originalTouch(tokenHash, expiresAt, roomId);
    };
    server = await startServer({ port: 0, store, sessionTtlMs: 60, sweepIntervalMs: 25 });
    const error = await connectExpectError(server.port);
    expect(error.code).toBe("internal");
    // With a socket bound before the failed write, the sweeper skipped the
    // session forever (ws !== undefined). It must expire instead.
    await waitFor(() => store.listSessions().length === 0);
  });

  it("answers invalid_token (not internal) for a session whose character is gone", async () => {
    const store = new InMemoryStore();
    store.createSession(hashToken("dead-token"), { token: "", playerId: "p_dead", characterId: "c_missing", roomId: "hub-1" }, Date.now() + 60_000);
    server = await startServer({ port: 0, store });
    const error = await connectExpectError(server.port, "dead-token");
    expect(error.code).toBe("invalid_token"); // client clears the token and starts fresh
    expect(store.listSessions()).toHaveLength(0); // dead credential revoked, not retried forever
  });

  it("times out a connection that never sends hello", async () => {
    server = await startServer({ port: 0, helloTimeoutMs: 50 });
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}`);
    sockets.push(ws);
    const error = await new Promise<Extract<ServerMessage, { t: "error" }>>((resolve, reject) => {
      ws.on("message", (data) => {
        const msg = JSON.parse(data.toString()) as ServerMessage;
        if (msg.t === "error") resolve(msg);
      });
      ws.on("error", reject);
    });
    expect(error.code).toBe("hello_timeout");
  });

  it("broadcasts chat to everyone in the room", async () => {
    server = await startServer({ port: 0 });
    const a = await connect(server.port);
    const b = await connect(server.port);

    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "chat", text: "hello room" }));
    await waitFor(() => b.messages.some((m) => m.t === "chat" && m.text === "hello room"));
  });

  it("enforces the absolute session age cap even when the expiry is far away", async () => {
    const store = new InMemoryStore();
    server = await startServer({ port: 0, store, maxSessionAgeMs: 50, sessionTtlMs: 60_000 });
    const a = await connect(server.port);
    const token = a.welcome.session.token;
    a.ws.close();
    await sleep(200);
    const error = await connectExpectError(server.port, token);
    expect(error.code).toBe("token_expired");
  });

  it("keeps a session's creation time across rotation", async () => {
    const store = new InMemoryStore();
    server = await startServer({ port: 0, store, maxSessionAgeMs: 60_000, sessionTtlMs: 60_000 });
    const a = await connect(server.port);
    const createdAt = store.listSessions()[0].createdAt;
    a.ws.close();
    await sleep(50);

    const b = await connect(server.port, a.welcome.session.token);
    const rotated = store.listSessions().find((s) => s.tokenHash === hashToken(b.welcome.session.token))!;
    expect(rotated.createdAt).toBe(createdAt); // rotation must not reset the age
  });

  it("caps social messages below movement so chat spam cannot starve input", async () => {
    server = await startServer({ port: 0 });
    const a = await connect(server.port);
    const me = a.welcome.session.playerId;
    for (let i = 0; i < 12; i++) a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "chat", text: `spam ${i}` }));
    await waitFor(() => a.messages.filter((m) => m.t === "chat").length >= 8);
    await sleep(100);
    expect(a.messages.filter((m) => m.t === "chat")).toHaveLength(8); // MAX_SOCIAL_PER_SECOND

    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "input", seq: 1, dx: 1, dy: 0 }));
    await waitFor(() => latest(a)?.ack[me] === 1); // movement has its own budget
  });

  it("replays the recent chat to a player who joins later", async () => {
    server = await startServer({ port: 0 });
    const a = await connect(server.port);
    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "chat", text: "earlier words" }));
    await waitFor(() => a.messages.some((m) => m.t === "chat" && m.text === "earlier words"));

    const b = await connect(server.port);
    await waitFor(() => b.messages.some((m) => m.t === "chat" && m.text === "earlier words"));
  });
  it("replays the hub chat after returning from the field", async () => {
    server = await startServer({ port: 0 });
    const a = await connect(server.port);
    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "chat", text: "hub words" }));
    await waitFor(() => a.messages.some((m) => m.t === "chat" && m.text === "hub words"));
    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "enter" }));
    await waitFor(() => lastRoom(a)?.room.kind === "area");
    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "return" }));
    await waitFor(() => lastRoom(a)?.room.kind === "hub");
    // The client cleared chat on the moves; the hub's history must come back.
    expect(a.messages.filter((m) => m.t === "chat" && m.text === "hub words").length).toBeGreaterThanOrEqual(2);
  });

  it("runs the field: passive creatures spawn, a kill awards xp, a respawn follows", async () => {
    const content: AreaContent = {
      creatures: [{ kind: "mossling", hp: 25, speed: 60, xp: 200 }],
      spawns: [{ id: "c_1", kind: "mossling", x: 500, y: 500 }],
      respawnTicks: 5,
    };
    server = await startServer({ port: 0, areaContent: content });
    const a = await connect(server.port);
    const me = a.welcome.session.playerId;
    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "enter" }));
    await waitFor(() => lastRoom(a)?.room.kind === "area");
    await waitFor(() => (latest(a)?.enemies.length ?? 0) > 0, 5000);
    expect(latest(a)!.enemies[0].behavior).toBe("passive");

    // Walk to the creature and hit it (it stands near the entry, but wanders).
    let seq = 0;
    for (let guard = 0; guard < 60; guard++) {
      const snap = latest(a);
      const enemy = snap?.enemies.find((e) => e.id === "c_1");
      if (!enemy) break;
      const mine = snap?.players.find((p) => p.id === me);
      if (mine) {
        const dx = enemy.x - mine.x;
        const dy = enemy.y - mine.y;
        if (Math.hypot(dx, dy) <= 70) {
          a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "input", seq: ++seq, dx: 0, dy: 0 }));
          a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "attack", target: "c_1" }));
        } else {
          a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "input", seq: ++seq, dx: Math.sign(dx), dy: Math.sign(dy) }));
        }
      }
      await sleep(150);
    }

    // 200 xp crosses the 150 curve: the message carries the new level.
    await waitFor(() => a.messages.some((m) => m.t === "xp" && m.gained === 200), 5000);
    const xp = a.messages.find((m) => m.t === "xp" && m.gained === 200)!;
    if (xp.t !== "xp") throw new Error("no xp message");
    expect(xp.xp).toBe(200);
    expect(xp.level).toBe(2);

    // The kill is audited and the respawn is recorded for replay.
    const log = server.commandLog("area-1")!;
    expect(log.log.events.some((e) => e.type === "kill" && e.player === me && e.xp === 200)).toBe(true);
    await waitFor(() => server!.commandLog("area-1")!.log.events.some((e) => e.type === "spawn"), 5000);
  }, 30000);

  it("applies new combat power in the field on level-up, without a room move", async () => {
    // Regression: awardKill only cached the new stats, so the active world
    // player kept level-1 damage/hp until reconnect or a room change -- in a
    // field that never ends, that is forever.
    const content: AreaContent = {
      creatures: [{ kind: "mossling", hp: 25, speed: 60, xp: 25 }],
      spawns: [{ id: "c_1", kind: "mossling", x: 500, y: 500 }],
      respawnTicks: 10_000,
    };
    const store = new InMemoryStore();
    server = await startServer({ port: 0, store, areaContent: content });
    const a = await connect(server.port);
    const me = a.welcome.session.playerId;
    // 140 xp: one mossling (25) crosses the 150 curve to level 2.
    store.saveCharacter({ ...a.welcome.character, xp: 140 });
    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "enter" }));
    await waitFor(() => lastRoom(a)?.room.kind === "area");
    await waitFor(() => (latest(a)?.enemies.length ?? 0) > 0, 5000);
    expect(latest(a)!.players.find((pl) => pl.id === me)?.maxHp).toBe(100);

    let seq = 0;
    for (let guard = 0; guard < 80 && !a.messages.some((m) => m.t === "xp"); guard++) {
      const snap = latest(a);
      const enemy = snap?.enemies.find((e) => e.id === "c_1");
      const mine = snap?.players.find((pl) => pl.id === me);
      if (enemy && mine) {
        const dx = enemy.x - mine.x;
        const dy = enemy.y - mine.y;
        if (Math.hypot(dx, dy) <= 70) {
          a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "input", seq: ++seq, dx: 0, dy: 0 }));
          a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "attack", target: "c_1" }));
        } else {
          a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "input", seq: ++seq, dx: Math.sign(dx), dy: Math.sign(dy) }));
        }
      }
      await sleep(120);
    }
    await waitFor(() => a.messages.some((m) => m.t === "xp"), 5000);
    // Level-2 ceiling (100 + 10) is live in the SAME room, no move/reconnect.
    await waitFor(() => latest(a)?.players.find((pl) => pl.id === me)?.maxHp === 110, 5000);
    // ...and the power change is a logged event, so replay agrees.
    expect(server.commandLog("area-1")!.log.events.some((e) => e.type === "power" && e.player === me && e.maxHp === 110)).toBe(true);
  }, 30000);

  it("does not re-apply power (heal) on a kill that does not level up", async () => {
    // Regression (Codex round 5): awardKill called applyPower on EVERY kill,
    // and applyPower->setPlayerPower full-heals, so each kill was a free heal.
    // Power now applies only when the award changes the level. PvP is disabled
    // by design (attack handler: enemies only), so there is no public way to
    // wound the victim; the observable proxy is the power event applyPower
    // logs: none may appear for a non-leveling kill.
    const store = new InMemoryStore();
    store.saveCharacter({
      id: "c_b",
      name: "Bee",
      archetype: "spark",
      level: 2,
      xp: 200,
      items: [],
      stats: { hp: 110, damage: 28, speed: 220 },
    });
    store.createSession(hashToken("b-token"), { token: "", playerId: "p_b", characterId: "c_b", roomId: "hub-1" }, Date.now() + 60_000);
    const content: AreaContent = {
      creatures: [{ kind: "mossling", hp: 25, speed: 60, xp: 25 }],
      spawns: [{ id: "c_1", kind: "mossling", x: 500, y: 500 }],
      respawnTicks: 10_000,
    };
    server = await startServer({ port: 0, store, areaContent: content });
    const victim = await connect(server.port, "b-token");
    const victimId = victim.welcome.session.playerId;
    victim.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "enter" }));
    await waitFor(() => lastRoom(victim)?.room.kind === "area");
    await waitFor(() => (latest(victim)?.enemies.length ?? 0) > 0, 5000);
    await waitFor(() => latest(victim)?.players.find((pl) => pl.id === victimId)?.maxHp === 110, 5000);
    const powerEvents = () => server!.commandLog("area-1")!.log.events.filter((e) => e.type === "power" && e.player === victimId).length;
    const powersOnEnter = powerEvents();
    expect(powersOnEnter).toBe(1); // entering applies power once

    let seq = 0;
    for (let guard = 0; guard < 80 && !victim.messages.some((m) => m.t === "xp"); guard++) {
      const snap = latest(victim);
      const enemy = snap?.enemies.find((e) => e.id === "c_1");
      const mine = snap?.players.find((pl) => pl.id === victimId);
      if (enemy && mine) {
        const dx = enemy.x - mine.x;
        const dy = enemy.y - mine.y;
        if (Math.hypot(dx, dy) <= 70) {
          victim.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "input", seq: ++seq, dx: 0, dy: 0 }));
          victim.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "attack", target: "c_1" }));
        } else {
          victim.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "input", seq: ++seq, dx: Math.sign(dx), dy: Math.sign(dy) }));
        }
      }
      await sleep(120);
    }
    await waitFor(() => victim.messages.some((m) => m.t === "xp" && m.xp === 225), 5000);
    await sleep(300);
    expect(powerEvents()).toBe(powersOnEnter); // unchanged: no heal path taken
  }, 30000);

  it("retries a transiently failing kill award instead of losing the xp", async () => {
    // Regression: one store throw after the killing blow silently ate the
    // award. The transaction rolls back whole, so bounded retries are safe
    // and cannot double-credit.
    class FlakyStore extends InMemoryStore {
      failures = 0;
      override saveCharacter(character: Parameters<InMemoryStore["saveCharacter"]>[0]): void {
        if (this.failures > 0) {
          this.failures--;
          throw new Error("transient write failure");
        }
        super.saveCharacter(character);
      }
    }
    const store = new FlakyStore();
    const content: AreaContent = {
      creatures: [{ kind: "mossling", hp: 25, speed: 60, xp: 200 }],
      spawns: [{ id: "c_1", kind: "mossling", x: 500, y: 500 }],
      respawnTicks: 10_000,
    };
    server = await startServer({ port: 0, store, areaContent: content });
    const a = await connect(server.port);
    const me = a.welcome.session.playerId;
    const characterId = a.welcome.session.characterId;
    store.failures = 2; // the first two save attempts of the award throw
    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "enter" }));
    await waitFor(() => lastRoom(a)?.room.kind === "area");
    await waitFor(() => (latest(a)?.enemies.length ?? 0) > 0, 5000);

    let seq = 0;
    for (let guard = 0; guard < 80 && !a.messages.some((m) => m.t === "xp"); guard++) {
      const snap = latest(a);
      const enemy = snap?.enemies.find((e) => e.id === "c_1");
      const mine = snap?.players.find((pl) => pl.id === me);
      if (enemy && mine) {
        const dx = enemy.x - mine.x;
        const dy = enemy.y - mine.y;
        if (Math.hypot(dx, dy) <= 70) {
          a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "input", seq: ++seq, dx: 0, dy: 0 }));
          a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "attack", target: "c_1" }));
        } else {
          a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "input", seq: ++seq, dx: Math.sign(dx), dy: Math.sign(dy) }));
        }
      }
      await sleep(120);
    }
    await waitFor(() => a.messages.some((m) => m.t === "xp" && m.gained === 200), 5000);
    expect(store.loadCharacter(characterId)?.xp).toBe(200); // credited exactly once
  }, 30000);

  it("enters the field with a group and returns to the hub", async () => {
    server = await startServer({ port: 0 });
    const a = await connect(server.port);
    const b = await connect(server.port);
    const aId = a.welcome.session.playerId;
    const bId = b.welcome.session.playerId;

    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "group", with: bId }));
    await waitFor(() => (lastRoom(b)?.room.invites.length ?? 0) === 1);
    b.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "group_accept", from: aId }));
    await waitFor(() => (lastRoom(a)?.room.groups.length ?? 0) === 1);

    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "enter" }));
    await waitFor(() => lastRoom(a)?.room.kind === "area" && lastRoom(b)?.room.kind === "area");
    expect([...lastRoom(a)!.room.players].sort()).toEqual([aId, bId].sort());
    expect(server.commandLog("area-1")).toBeDefined();

    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "return" }));
    await waitFor(() => lastRoom(a)?.room.kind === "hub" && lastRoom(b)?.room.kind === "hub");
    // Returning is symmetric with entering: the whole group comes home together.
    expect(lastRoom(a)!.room.players).toEqual(expect.arrayContaining([aId, bId]));
    expect(lastRoom(b)!.room.players).toEqual(expect.arrayContaining([aId, bId]));
    expect(lastRoom(a)!.room.groups).toHaveLength(0); // the group is dissolved on return
  });

  it("refuses a group return when the hub cannot seat every member", async () => {
    server = await startServer({ port: 0, maxPlayers: 2 });
    const a = await connect(server.port);
    const b = await connect(server.port);
    const aId = a.welcome.session.playerId;
    const bId = b.welcome.session.playerId;
    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "group", with: bId }));
    await waitFor(() => (lastRoom(b)?.room.invites.length ?? 0) === 1);
    b.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "group_accept", from: aId }));
    await waitFor(() => (lastRoom(a)?.room.groups.length ?? 0) === 1);
    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "enter" }));
    await waitFor(() => lastRoom(a)?.room.kind === "area" && lastRoom(b)?.room.kind === "area");

    const c = await connect(server.port); // hub now has 1 of 2 seats: too few for both
    await waitFor(() => lastRoom(c)?.room.players.length === 1);
    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "return" }));
    await waitFor(() => a.messages.some((m) => m.t === "error" && m.code === "room_full"));
    expect(lastRoom(a)?.room.kind).toBe("area");
    expect(lastRoom(b)?.room.kind).toBe("area");

    c.ws.close();
    await waitFor(() => server!.commandLog("hub-1")!.log.events.some((e) => e.type === "leave" && e.player === c.welcome.session.playerId));
    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "return" }));
    await waitFor(() => lastRoom(a)?.room.kind === "hub" && lastRoom(b)?.room.kind === "hub");
  });

  it("does not move an invited player until they accept", async () => {
    server = await startServer({ port: 0 });
    const a = await connect(server.port);
    const b = await connect(server.port);
    const aId = a.welcome.session.playerId;
    const bId = b.welcome.session.playerId;

    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "group", with: bId }));
    await waitFor(() => (lastRoom(b)?.room.invites.length ?? 0) === 1);

    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "enter" }));
    await waitFor(() => lastRoom(a)?.room.kind === "area");
    expect(lastRoom(b)?.room.kind).toBe("hub");
    expect(lastRoom(a)!.room.players).toContain(aId);
    expect(lastRoom(a)!.room.players).not.toContain(bId);
  });

  it("tells existing players when someone joins", async () => {
    server = await startServer({ port: 0 });
    const a = await connect(server.port);
    await waitFor(() => lastRoom(a) !== undefined);
    expect(lastRoom(a)!.room.players.length).toBe(1);

    await connect(server.port);
    await waitFor(() => lastRoom(a)!.room.players.length === 2);
  });

  it("keeps the hub at capacity: a return is refused until a slot frees", async () => {
    server = await startServer({ port: 0, maxPlayers: 2 });
    const a = await connect(server.port);
    const b = await connect(server.port);
    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "enter" })); // one hub slot frees
    await waitFor(() => lastRoom(a)?.room.kind === "area");
    const c = await connect(server.port); // the hub is full again: b and c
    await waitFor(() => lastRoom(c)?.room.players.length === 2);

    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "return" }));
    await waitFor(() => a.messages.some((m) => m.t === "error" && m.code === "room_full"));
    expect(lastRoom(a)?.room.kind).toBe("area"); // stays in the field

    b.ws.close();
    await waitFor(() => lastRoom(c)?.room.players.length === 1);
    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "return" }));
    await waitFor(() => lastRoom(a)?.room.kind === "hub");
  });

  it("rejects enter from the field and return from the hub", async () => {
    server = await startServer({ port: 0 });
    const a = await connect(server.port);
    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "return" }));
    await waitFor(() => a.messages.filter((m) => m.t === "error" && m.code === "bad_input").length === 1);

    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "enter" }));
    await waitFor(() => lastRoom(a)?.room.kind === "area");
    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "enter" }));
    await waitFor(() => a.messages.filter((m) => m.t === "error" && m.code === "bad_input").length === 2);
  });

  it("drops an invite when the target declines", async () => {
    server = await startServer({ port: 0 });
    const a = await connect(server.port);
    const b = await connect(server.port);
    const aId = a.welcome.session.playerId;

    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "group", with: b.welcome.session.playerId }));
    await waitFor(() => (lastRoom(b)?.room.invites.length ?? 0) === 1);

    b.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "group_decline", from: aId }));
    await waitFor(() => (lastRoom(b)?.room.invites.length ?? 0) === 0);

    // A declined invite cannot be accepted afterwards.
    b.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "group_accept", from: aId }));
    await waitFor(() => b.messages.some((m) => m.t === "error" && m.code === "bad_input"));
    expect(lastRoom(b)!.room.groups.length).toBe(0);
  });

  it("migrates a level earned under an older xp curve at load instead of dropping it", async () => {
    // Stored under the old 100-xp curve: level 2 at 100 xp. The current curve
    // needs 150 for level 2, so loading must raise xp, never lower the level.
    const store = new InMemoryStore();
    store.saveCharacter({
      id: "c_old",
      name: "Veteran",
      archetype: "spark",
      level: 2,
      xp: 100,
      items: [],
      stats: { hp: 110, damage: 28, speed: 220 },
    });
    store.createSession(hashToken("old-token"), { token: "", playerId: "p_old", characterId: "c_old", roomId: "hub-1" }, Date.now() + 60_000);
    server = await startServer({ port: 0, store });
    const c = await connect(server.port, "old-token");
    expect(c.welcome.character.level).toBe(2);
    expect(c.welcome.character.xp).toBeGreaterThanOrEqual(150);
    // The room snapshot must carry the same saved power, not the default
    // level-1 stats that a resumed hello used to apply before loading them.
    const me = c.welcome.session.playerId;
    const snapshotPlayer = c.welcome.snapshot.players.find((p) => p.id === me);
    expect(snapshotPlayer?.maxHp).toBe(110);
    // The snapshot carries hp only; the power event carries both saved stats.
    const powerEvents = server.commandLog("hub-1")!.log.events.filter((e) => e.type === "power" && e.player === me);
    expect(powerEvents.at(-1)).toMatchObject({ maxHp: 110, damage: 28 });
    expect(store.loadCharacter("c_old")?.level).toBe(2); // migration persisted
    expect(store.loadCharacter("c_old")?.xp).toBe(c.welcome.character.xp);
  });

  it("does not overwrite an existing character id when allocating a fresh identity", async () => {
    const store = new InMemoryStore();
    store.saveCharacter({
      id: "c_5",
      name: "Veteran",
      archetype: "spark",
      level: 4,
      xp: 600,
      items: [],
      stats: { hp: 130, damage: 32, speed: 220 },
    });
    for (let i = 1; i <= 4; i++) expect(store.nextId("character")).toBe(i); // counter sits at 4, next would be c_5
    server = await startServer({ port: 0, store });
    const fresh = await connect(server.port);
    expect(fresh.welcome.session.characterId).toBe("c_6");
    expect(store.loadCharacter("c_5")).toMatchObject({ id: "c_5", level: 4, xp: 600 });
  });

  it("answers server_outdated for a future-version character and keeps its session and row untouched", async () => {
    const dataFile = join(mkdtempSync(join(tmpdir(), "fbts-server-")), "world.db");
    const futureCharacter = {
      id: "c_1",
      name: "Future",
      archetype: "spark",
      level: 4,
      xp: 600,
      items: ["relic"],
      stats: { hp: 130, damage: 32, speed: 220 },
    };
    const first = new SqliteStore(dataFile);
    first.saveCharacter(futureCharacter);
    first.createSession(hashToken("future-token"), { token: "future-token", playerId: "p_1", characterId: "c_1", roomId: "hub-1" }, Date.now() + 60_000);
    first.close();
    const futureData = JSON.stringify({ ...futureCharacter, v: CHARACTER_VERSION + 1 });
    const raw = new DatabaseSync(dataFile);
    raw.prepare("UPDATE characters SET data = ? WHERE id = ?").run(futureData, "c_1");
    raw.close();

    server = await startServer({ port: 0, dataFile });
    const error = await connectExpectError(server.port, "future-token");
    expect(error.code).toBe("server_outdated");
    expect(error.message).toBe("this character was saved by a newer server version; update and retry");

    const check = new DatabaseSync(dataFile, { readOnly: true });
    const sessionRow = check.prepare("SELECT data FROM sessions WHERE token_hash = ?").get(hashToken("future-token"));
    const characterRow = check.prepare("SELECT data FROM characters WHERE id = ?").get("c_1") as { data: string };
    check.close();
    expect(sessionRow).toBeDefined();
    expect(characterRow.data).toBe(futureData);
  });

  it("sweeps an expired future-version session without touching its character row", async () => {
    const dataFile = join(mkdtempSync(join(tmpdir(), "fbts-server-")), "world.db");
    const futureCharacter = {
      id: "c_1",
      name: "Future",
      archetype: "spark",
      level: 4,
      xp: 600,
      items: ["relic"],
      stats: { hp: 130, damage: 32, speed: 220 },
    };
    const first = new SqliteStore(dataFile);
    first.saveCharacter(futureCharacter);
    first.createSession(hashToken("future-token"), { token: "", playerId: "p_1", characterId: "c_1", roomId: "hub-1" }, Date.now() + 30, Date.now() - 1000);
    first.close();
    const futureData = JSON.stringify({ ...futureCharacter, v: CHARACTER_VERSION + 1 });
    const raw = new DatabaseSync(dataFile);
    raw.prepare("UPDATE characters SET data = ? WHERE id = ?").run(futureData, "c_1");
    raw.close();

    const store = new SqliteStore(dataFile);
    server = await startServer({ port: 0, store, sweepIntervalMs: 25 });
    await waitFor(() => store.listSessions().length === 0, 5000);
    await server.close();
    server = undefined;

    const check = new DatabaseSync(dataFile);
    const characterRow = check.prepare("SELECT data FROM characters WHERE id = ?").get("c_1") as { data: string } | undefined;
    const sessionCount = check.prepare("SELECT COUNT(*) AS n FROM sessions").get() as { n: number };
    check.close();
    expect(sessionCount.n).toBe(0);
    expect(characterRow?.data).toBe(futureData); // byte-identical, never deleted or altered
  });

  it("never deletes a future-version character when capacity eviction picks its idle session", async () => {
    const dataFile = join(mkdtempSync(join(tmpdir(), "fbts-server-")), "world.db");
    const futureCharacter = {
      id: "c_1",
      name: "Future",
      archetype: "spark",
      level: 4,
      xp: 600,
      items: ["relic"],
      stats: { hp: 130, damage: 32, speed: 220 },
    };
    const first = new SqliteStore(dataFile);
    first.saveCharacter(futureCharacter);
    // Earliest expiry among progressed rows: the eviction sort picks it first.
    first.createSession(hashToken("future-token"), { token: "", playerId: "p_1", characterId: "c_1", roomId: "hub-1" }, Date.now() + 1000);
    for (let i = 2; i <= 6; i++) {
      first.saveCharacter({
        id: `c_${i}`,
        name: `Wanderer-${i}`,
        archetype: "spark",
        level: 2,
        xp: 150,
        items: [],
        stats: { hp: 110, damage: 28, speed: 220 },
      });
      first.createSession(hashToken(`token-${i}`), { token: "", playerId: `p_${i}`, characterId: `c_${i}`, roomId: "hub-1" }, Date.now() + 60_000);
    }
    first.close();
    const futureData = JSON.stringify({ ...futureCharacter, v: CHARACTER_VERSION + 1 });
    const raw = new DatabaseSync(dataFile);
    raw.prepare("UPDATE characters SET data = ? WHERE id = ?").run(futureData, "c_1");
    raw.close();

    const store = new SqliteStore(dataFile);
    server = await startServer({ port: 0, store, maxPlayers: 1, sweepIntervalMs: 25 }); // cap 4 sessions
    await waitFor(() => store.listSessions().length <= 4, 5000);
    expect(store.listSessions().some((s) => s.tokenHash === hashToken("future-token"))).toBe(false); // evicted
    await server.close();
    server = undefined;

    const check = new DatabaseSync(dataFile);
    const characterRow = check.prepare("SELECT data FROM characters WHERE id = ?").get("c_1") as { data: string } | undefined;
    check.close();
    expect(characterRow?.data).toBe(futureData); // its character row survived eviction
  });

  it("falls back to the hub when the remembered field is full, and refuses when the hub is full too", async () => {
    const store = new InMemoryStore();
    server = await startServer({ port: 0, store, areaCapacity: 2, maxPlayers: 3 });
    const a = await connect(server.port);
    const aId = a.welcome.session.playerId;
    const aToken = a.welcome.session.token;
    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "enter" }));
    await waitFor(() => lastRoom(a)?.room.kind === "area");
    const b = await connect(server.port);
    b.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "enter" }));
    await waitFor(() => lastRoom(b)?.room.kind === "area");

    // A disconnects; C takes the field slot so area-1 is full again.
    a.ws.close();
    await waitFor(() => server!.commandLog("area-1")!.log.events.some((e) => e.type === "leave" && e.player === aId));
    const c = await connect(server.port);
    c.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "enter" }));
    await waitFor(() => lastRoom(c)?.room.kind === "area");

    // Fill the hub (capacity 3) with fresh players.
    const d = await connect(server.port);
    const e = await connect(server.port);
    const f = await connect(server.port);
    await waitFor(() => lastRoom(f)?.room.players.length === 3);

    // Area full and hub full: the reconnect is refused.
    const full = await connectExpectError(server.port, aToken);
    expect(full.code).toBe("room_full");

    // Free one hub seat: the same token now lands in the hub instead of failing.
    f.ws.close();
    await waitFor(() => server!.commandLog("hub-1")!.log.events.some((ev) => ev.type === "leave" && ev.player === f.welcome.session.playerId));
    const back = await connect(server.port, aToken);
    expect(back.welcome.session.roomId).toBe("hub-1");
    expect(lastRoom(back)?.room.kind).toBe("hub");
    expect(store.findSession(hashToken(back.welcome.session.token))?.session.roomId).toBe("hub-1");
    expect(d.welcome.session.playerId).toBeDefined();
    expect(e.welcome.session.playerId).toBeDefined();
  });

  it("keeps the server running when a sweep listing or revoke throws, and retries the drop", async () => {
    class FlakySweepStore extends InMemoryStore {
      listFailures = 0;
      revokeFailures = 0;
      override listSessions() {
        if (this.listFailures > 0) {
          this.listFailures--;
          throw new Error("list failed");
        }
        return super.listSessions();
      }
      override revokeSession(tokenHash: string) {
        if (this.revokeFailures > 0) {
          this.revokeFailures--;
          throw new Error("revoke failed");
        }
        super.revokeSession(tokenHash);
      }
    }
    const store = new FlakySweepStore();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      server = await startServer({ port: 0, store, sessionTtlMs: 500, sweepIntervalMs: 25 });
      const a = await connect(server.port);
      const b = await connect(server.port);
      const aId = a.welcome.session.playerId;
      const bId = b.welcome.session.playerId;
      a.ws.close();
      b.ws.close();
      await waitFor(() => {
        const events = server!.commandLog("hub-1")!.log.events;
        return events.some((ev) => ev.type === "leave" && ev.player === aId) && events.some((ev) => ev.type === "leave" && ev.player === bId);
      });
      store.listFailures = 1;
      store.revokeFailures = 1;
      await waitFor(
        () => errorSpy.mock.calls.some((call) => call[0] === "session sweep failed:" && call[1] instanceof Error && call[1].message === "list failed"),
        5000,
      );
      await waitFor(() => store.listSessions().length === 0, 5000);
      const failures = errorSpy.mock.calls.filter((call) => call[1] instanceof Error) as Array<[string, Error]>;
      expect(failures.some(([message, error]) => message === "session sweep failed:" && error.message === "list failed")).toBe(true);
      expect(failures.some(([message, error]) => message === "session drop failed:" && error.message === "revoke failed")).toBe(true);
      // The caught error object itself is passed, so its stack is kept in the log.
      expect(failures.every(([, error]) => typeof error.stack === "string")).toBe(true);

      const c = await connect(server.port); // the server kept serving
      expect(c.welcome.session.playerId).toBeDefined();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("rejects a blank DATA_FILE instead of silently using in-memory or a stray file", async () => {
    await expect(startServer({ port: 0, dataFile: "" })).rejects.toThrow(/DATA_FILE must not be blank/);
    await expect(startServer({ port: 0, dataFile: "   " })).rejects.toThrow(/DATA_FILE must not be blank/);
  });

  it("releases the store lock and rejects cleanly when the listen port is taken", async () => {
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", () => resolve()));
    const taken = (blocker.address() as AddressInfo).port;
    const dataFile = join(mkdtempSync(join(tmpdir(), "fbts-server-")), "world.db");
    try {
      await expect(startServer({ port: taken, dataFile })).rejects.toThrow();
      expect(existsSync(`${dataFile}.lock`)).toBe(false);
      const second = await startServer({ port: 0, dataFile });
      try {
        expect(second.port).toBeGreaterThan(0);
        const a = await connect(second.port);
        expect(a.welcome.session.playerId).toBeDefined();
      } finally {
        await second.close();
      }
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });

  it("ignores frames sent after a protocol rejection until the socket closes", async () => {
    const store = new InMemoryStore();
    server = await startServer({ port: 0, store });
    const observer = await connect(server.port);
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}`);
    sockets.push(ws);
    const messages: ServerMessage[] = [];
    ws.on("message", (data) => messages.push(JSON.parse(data.toString()) as ServerMessage));
    await new Promise<void>((resolve) => ws.on("open", () => resolve()));
    // Pipeline a non-hello frame (fails with not_authenticated) immediately
    // followed by a valid hello and chat: the rejected socket must not act.
    ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "input", seq: 1, dx: 0, dy: 0 }));
    ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "hello" }));
    ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "chat", text: "after rejection" }));
    await waitFor(() => messages.some((m) => m.t === "error" && m.code === "not_authenticated"));
    await sleep(150);
    expect(messages.some((m) => m.t === "welcome")).toBe(false);
    expect(observer.messages.some((m) => m.t === "chat" && m.text === "after rejection")).toBe(false);
    expect(store.listSessions()).toHaveLength(1); // only the observer's identity
  });

  it("counts origin-rejected sockets in admission until they close, then frees the slot", async () => {
    server = await startServer({ port: 0, maxConnectionsPerIp: 1, allowedOrigins: ["http://allowed.example"] });
    const raw = await rawUpgrade(server.port, "/", "http://evil.example");
    try {
      await waitFor(() => raw.received.join("").includes('"code":"origin"'));
      // The raw client never answers the close frame, so the server-side
      // socket lingers; it still holds the per-address admission slot.
      expect(await closedWith(server.port)).toBe(1013);
      expect((await fetchReady(server.port)).connections).toBe(1);
    } finally {
      raw.socket.destroy();
    }
    let connections = 1;
    for (let i = 0; i < 200 && connections !== 0; i++) {
      await sleep(10);
      connections = (await fetchReady(server.port)).connections;
    }
    expect(connections).toBe(0);
    const admitted = await connect(server.port);
    expect(admitted.welcome.session.playerId).toBeDefined();
  });

  it("rejects binary frames with bad_message text frames only", async () => {
    server = await startServer({ port: 0 });
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}`);
    sockets.push(ws);
    const error = await new Promise<Extract<ServerMessage, { t: "error" }>>((resolve, reject) => {
      ws.on("open", () => ws.send(Buffer.from(JSON.stringify({ v: PROTOCOL_VERSION, t: "hello" }))));
      ws.on("message", (data) => {
        const msg = JSON.parse(data.toString()) as ServerMessage;
        if (msg.t === "error") resolve(msg);
      });
      ws.on("error", reject);
    });
    expect(error.code).toBe("bad_message");
    expect(error.message).toBe("text frames only");
  });

  it("serves /health for GET/HEAD (405 otherwise), /ready JSON, and rejects upgrades on other paths", async () => {
    server = await startServer({ port: 0 });
    const base = `http://127.0.0.1:${server.port}`;

    const get = await fetch(`${base}/health`);
    expect(get.status).toBe(200);
    expect(await get.text()).toBe("ok");
    const head = await fetch(`${base}/health`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    const post = await fetch(`${base}/health`, { method: "POST" });
    expect(post.status).toBe(405);
    expect(await post.text()).toContain("GET or HEAD");

    const readyResponse = await fetch(`${base}/ready`);
    expect(readyResponse.status).toBe(200);
    expect(readyResponse.headers.get("content-type")).toBe("application/json");
    const ready = (await readyResponse.json()) as ReadyBody;
    expect(ready.ok).toBe(true);
    expect(ready.uptimeMs).toBeGreaterThanOrEqual(0);
    expect(ready.connections).toBe(0);
    expect(ready.sessions).toBe(0);
    expect(ready.rooms.map((room) => room.id).sort()).toEqual(["area-1", "hub-1"]);
    for (const room of ready.rooms) {
      expect(room.kind === "hub" || room.kind === "area").toBe(true);
      expect(typeof room.players).toBe("number");
      expect(typeof room.enemies).toBe("number");
      expect(typeof room.tick).toBe("number");
    }
    expect((await fetch(`${base}/ready`, { method: "POST" })).status).toBe(405);

    const wrongPath = await new Promise<boolean>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${server!.port}/not-ws`);
      let opened = false;
      const done = () => {
        if (!opened) resolve(false);
      };
      ws.on("open", () => {
        opened = true;
        ws.close();
        resolve(true);
      });
      ws.on("error", done);
      ws.on("close", done);
    });
    expect(wrongPath).toBe(false);
  });

  it("binds 127.0.0.1 by default and reports the bound host", async () => {
    server = await startServer({ port: 0 });
    expect(server.host).toBe("127.0.0.1");
    await server.close();
    server = undefined;
    server = await startServer({ port: 0, host: "127.0.0.1" });
    expect(server.host).toBe("127.0.0.1");
    const a = await connect(server.port);
    expect(a.welcome.session.playerId).toBeDefined();
  });

  it("bounds pre-auth message rate per address and rejects oversized pre-auth frames", async () => {
    server = await startServer({ port: 0 });
    const messages: ServerMessage[] = [];
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}`);
    sockets.push(ws);
    const closed = new Promise<number>((resolve, reject) => {
      ws.on("close", (code) => resolve(code));
      ws.on("error", reject);
    });
    ws.on("message", (data) => messages.push(JSON.parse(data.toString()) as ServerMessage));
    await new Promise<void>((resolve) => ws.on("open", () => resolve()));
    for (let i = 0; i < 21 && ws.readyState === WebSocket.OPEN; i++) ws.send("{not json");
    expect(await closed).toBe(1008);
    expect(messages.some((m) => m.t === "error" && m.code === "bad_message" && m.message === "too many messages before hello")).toBe(true);

    const oversized = new WebSocket(`ws://127.0.0.1:${server.port}`);
    sockets.push(oversized);
    const oversizedError = await new Promise<Extract<ServerMessage, { t: "error" }>>((resolve, reject) => {
      oversized.on("open", () => oversized.send("x".repeat(2000)));
      oversized.on("message", (data) => {
        const msg = JSON.parse(data.toString()) as ServerMessage;
        if (msg.t === "error") resolve(msg);
      });
      oversized.on("error", reject);
    });
    expect(oversizedError.code).toBe("bad_message");
    expect(oversizedError.message).toBe("message too long before hello");
  });

  it("limits fresh identity creation per address per minute", async () => {
    // Hub cap 64 so 30 concurrent fresh identities fit; only the per-address
    // identity budget is under test.
    server = await startServer({ port: 0, maxPlayers: 64, maxConnectionsPerIp: 64 });
    for (let i = 0; i < 15; i++) await connect(server.port);
    await sleep(1100); // stay under the 20/s pre-auth window
    for (let i = 0; i < 15; i++) await connect(server.port);
    await sleep(1100);
    // The 31st fresh hello is over the 30/min budget for this address.
    const refused = await new Promise<{ error?: Extract<ServerMessage, { t: "error" }>; code: number }>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${server!.port}`);
      sockets.push(ws);
      let error: Extract<ServerMessage, { t: "error" }> | undefined;
      ws.on("open", () => ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "hello" })));
      ws.on("message", (data) => {
        const msg = JSON.parse(data.toString()) as ServerMessage;
        if (msg.t === "error") error = msg;
      });
      ws.on("close", (code) => resolve({ error, code }));
      ws.on("error", reject);
    });
    expect(refused.error?.code).toBe("bad_input");
    expect(refused.error?.message).toBe("too many new sessions from this address; try again later");
    expect(refused.code).toBe(1008);
  }, 15000);

  it("replies once per window when a player exceeds the input budget", async () => {
    server = await startServer({ port: 0 });
    const a = await connect(server.port);
    for (let i = 1; i <= 45; i++) a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "input", seq: i, dx: 0, dy: 0 }));
    await waitFor(() => a.messages.some((m) => m.t === "error" && m.code === "bad_input" && m.message === "rate limit exceeded"));
    await sleep(150);
    const rateErrors = a.messages.filter((m) => m.t === "error" && m.code === "bad_input" && m.message === "rate limit exceeded");
    expect(rateErrors).toHaveLength(1);
  });

  it("does not reset the rate window when the same player reconnects", async () => {
    const store = new InMemoryStore();
    server = await startServer({ port: 0, store });
    const a = await connect(server.port);
    const token = a.welcome.session.token;
    const playerId = a.welcome.session.playerId;
    for (let i = 1; i <= 41; i++) a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "input", seq: i, dx: 0, dy: 0 }));
    await waitFor(() => a.messages.some((m) => m.t === "error" && m.code === "bad_input" && m.message === "rate limit exceeded"));
    await new Promise<void>((resolve) => {
      a.ws.once("close", () => resolve());
      a.ws.close();
    });

    const b = await connect(server.port, token);
    expect(b.welcome.session.playerId).toBe(playerId);
    b.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "input", seq: 42, dx: 0, dy: 0 }));
    // The window survived the reconnect: the input is still over budget (and
    // the one over-limit error was already sent in this window), so no ack.
    await sleep(150);
    expect(b.messages.some((m) => m.t === "error" && m.code === "bad_input" && m.message === "rate limit exceeded")).toBe(false);
    expect(latest(b)?.ack[playerId] ?? 0).toBe(0);
  });

  it("closes a live socket when its stored session expires", async () => {
    const store = new InMemoryStore();
    server = await startServer({ port: 0, store, sessionTtlMs: 120, sweepIntervalMs: 20 });
    const a = await connect(server.port);
    await waitFor(() => a.messages.some((m) => m.t === "error" && m.code === "token_expired"), 3000);
    expect(a.messages.some((m) => m.t === "error" && m.code === "token_expired" && m.message === "the session expired; reconnect without a token")).toBe(true);
    await waitFor(() => store.listSessions().length === 0);
    // The stored row is revoked while the socket is still open; the runtime
    // record must be released when that socket closes (not kept forever), and
    // the player must leave the room.
    const deadline = Date.now() + 3000;
    let ready = await fetchReady(server.port);
    while ((ready.sessions !== 0 || ready.connections !== 0) && Date.now() < deadline) {
      await sleep(20);
      ready = await fetchReady(server.port);
    }
    expect(ready.sessions).toBe(0);
    expect(ready.connections).toBe(0);
    expect(ready.rooms.find((room) => room.id === "hub-1")?.players).toBe(0);
  });

  it("closes a live socket when its session passes the absolute age cap", async () => {
    const store = new InMemoryStore();
    server = await startServer({ port: 0, store, sessionTtlMs: 60_000, maxSessionAgeMs: 100, sweepIntervalMs: 20 });
    const a = await connect(server.port);
    await waitFor(() => a.messages.some((m) => m.t === "error" && m.code === "token_expired"), 3000);
    expect(a.messages.some((m) => m.t === "error" && m.code === "token_expired" && m.message === "the session is too old; reconnect without a token")).toBe(
      true,
    );
  });

  it("logs a missing character as a skipped kill award and records xp 0 in the audit", async () => {
    const content: AreaContent = {
      creatures: [{ kind: "mossling", hp: 25, speed: 60, xp: 25 }],
      spawns: [{ id: "c_1", kind: "mossling", x: 500, y: 500 }],
      respawnTicks: 10_000,
    };
    const store = new InMemoryStore();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      server = await startServer({ port: 0, store, areaContent: content });
      const a = await connect(server.port);
      const me = a.welcome.session.playerId;
      const characterId = a.welcome.session.characterId;
      a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "enter" }));
      await waitFor(() => lastRoom(a)?.room.kind === "area");
      await waitFor(() => (latest(a)?.enemies.length ?? 0) > 0, 5000);
      store.deleteCharacter(characterId); // the character vanishes before the kill

      let seq = 0;
      for (let guard = 0; guard < 80 && !server.commandLog("area-1")!.log.events.some((e) => e.type === "kill" && e.player === me); guard++) {
        const snap = latest(a);
        const enemy = snap?.enemies.find((e) => e.id === "c_1");
        const mine = snap?.players.find((pl) => pl.id === me);
        if (enemy && mine) {
          const dx = enemy.x - mine.x;
          const dy = enemy.y - mine.y;
          if (Math.hypot(dx, dy) <= 70) {
            a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "input", seq: ++seq, dx: 0, dy: 0 }));
            a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "attack", target: "c_1" }));
          } else {
            a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "input", seq: ++seq, dx: Math.sign(dx), dy: Math.sign(dy) }));
          }
        }
        await sleep(120);
      }
      await waitFor(() => server!.commandLog("area-1")!.log.events.some((e) => e.type === "kill" && e.player === me), 5000);
      const kill = server.commandLog("area-1")!.log.events.find((e) => e.type === "kill" && e.player === me);
      expect(kill).toMatchObject({ type: "kill", player: me, enemy: "c_1", xp: 0 });
      expect(a.messages.some((m) => m.t === "xp")).toBe(false);
      expect(errorSpy.mock.calls.some((call) => call[0] === `kill award skipped: character ${characterId} is missing`)).toBe(true);
    } finally {
      errorSpy.mockRestore();
    }
  }, 30000);

  it("logs exhausted kill-award retries and records xp 0 in the audit", async () => {
    class FailingSaveStore extends InMemoryStore {
      failing = false;
      override saveCharacter(character: Parameters<InMemoryStore["saveCharacter"]>[0]): void {
        if (this.failing) throw new Error("disk full");
        super.saveCharacter(character);
      }
    }
    const content: AreaContent = {
      creatures: [{ kind: "mossling", hp: 25, speed: 60, xp: 25 }],
      spawns: [{ id: "c_1", kind: "mossling", x: 500, y: 500 }],
      respawnTicks: 10_000,
    };
    const store = new FailingSaveStore();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      server = await startServer({ port: 0, store, areaContent: content });
      const a = await connect(server.port);
      const me = a.welcome.session.playerId;
      a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "enter" }));
      await waitFor(() => lastRoom(a)?.room.kind === "area");
      await waitFor(() => (latest(a)?.enemies.length ?? 0) > 0, 5000);
      store.failing = true; // every award write fails until the retries run out

      let seq = 0;
      for (let guard = 0; guard < 80 && !server.commandLog("area-1")!.log.events.some((e) => e.type === "kill" && e.player === me); guard++) {
        const snap = latest(a);
        const enemy = snap?.enemies.find((e) => e.id === "c_1");
        const mine = snap?.players.find((pl) => pl.id === me);
        if (enemy && mine) {
          const dx = enemy.x - mine.x;
          const dy = enemy.y - mine.y;
          if (Math.hypot(dx, dy) <= 70) {
            a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "input", seq: ++seq, dx: 0, dy: 0 }));
            a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "attack", target: "c_1" }));
          } else {
            a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "input", seq: ++seq, dx: Math.sign(dx), dy: Math.sign(dy) }));
          }
        }
        await sleep(120);
      }
      await waitFor(() => server!.commandLog("area-1")!.log.events.some((e) => e.type === "kill" && e.player === me), 5000);
      const kill = server.commandLog("area-1")!.log.events.find((e) => e.type === "kill" && e.player === me);
      expect(kill).toMatchObject({ type: "kill", player: me, enemy: "c_1", xp: 0 });
      expect(a.messages.some((m) => m.t === "xp")).toBe(false);
      expect(errorSpy.mock.calls.some((call) => call[0] === "kill award failed after retries: Error: disk full")).toBe(true);
    } finally {
      errorSpy.mockRestore();
    }
  }, 30000);

  it("steps the hub and the field with sixteen players within the gross tick budget", () => {
    const hub = createHub();
    const field = createArea("area-1", AREA_CONTENT);
    for (let i = 0; i < 8; i++) joinRoom(hub, `p_${i}`);
    for (let i = 8; i < 16; i++) joinRoom(field, `p_${i}`);
    // CPU time, not wall time: on a loaded machine wall time measures
    // descheduling (the bench reports both for the same reason).
    const samples: number[] = [];
    for (let t = 0; t < 600; t++) {
      const cpu0 = process.cpuUsage();
      stepRoom(hub.world);
      stepRoom(field.world);
      stepArea(field);
      const cpu = process.cpuUsage(cpu0);
      samples.push((cpu.user + cpu.system) / 1000);
    }
    samples.sort((x, y) => x - y);
    const p99 = samples[Math.floor(samples.length * 0.99)];
    // A gross-regression guard, not the authority budget: this suite runs in
    // parallel with every other workspace, and contention alone pushed a run
    // past 8 ms. On Windows process.cpuUsage() is quantised to ~15.6 ms clock
    // ticks, so the 1% tail lands on 16/31/47 ms whenever a few samples cross
    // a tick; the guard is wider there. The 8 ms p99 is measured by the bench,
    // which runs alone (Linux CI).
    const budgetMs = process.platform === "win32" ? 64 : 16;
    expect(p99).toBeLessThan(budgetMs);
  });
});
