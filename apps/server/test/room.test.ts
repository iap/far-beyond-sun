import { mkdtempSync } from "node:fs";
import { cpus, loadavg, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { startServer, type RunningServer } from "../src/index";
import { replay } from "../src/replay";
import { CHARACTER_VERSION, InMemoryStore, SqliteStore, hashToken } from "../src/store";
import { PROTOCOL_VERSION, RESPAWN_TICKS, snapshot, stepRoom, type ServerMessage } from "@far-beyond-the-sun/engine";
import {
  ARENA_CENTER,
  BEACON_RADIUS,
  DUNGEON_CONTENT,
  LOSE_XP,
  activityFinished,
  activityWinner,
  createActivity,
  createHub,
  joinRoom,
  leaveRoom,
  roomInfo,
  scoreActivity,
} from "../src/rooms";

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
    // A socket closed before welcome (e.g. 1013 admission cap) must reject
    // immediately instead of hanging until the test timeout.
    ws.on("close", (code) => reject(new Error(`socket closed before welcome (code ${code})`)));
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
    ws.on("close", (code) => reject(new Error(`socket closed before welcome (code ${code})`)));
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
    const firstId = first.welcome.session.playerId;
    expect(await closedWith(server.port)).toBe(1013);
    await new Promise<void>((resolve) => {
      first.ws.once("close", () => resolve());
      first.ws.close();
    });
    // Wait for the server's own close handler to release the slot (the leave
    // event is recorded after the per-address count is decremented) instead of
    // racing it with an immediate reconnect.
    await waitFor(() => server!.commandLog("hub-1")!.log.events.some((e) => e.type === "leave" && e.player === firstId));
    const second = await connect(server.port); // the slot was released
    expect(second.welcome.session.playerId).toBeDefined();
  });

  it("closes a socket that floods messages before hello", async () => {
    server = await startServer({ port: 0, maxMessagesPerSecond: 5 });
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}`);
    sockets.push(ws);
    const closed = new Promise<number>((resolve, reject) => {
      ws.on("close", (code) => resolve(code));
      ws.on("error", reject);
    });
    await new Promise<void>((resolve) => ws.on("open", () => resolve()));
    for (let i = 0; i < 10 && ws.readyState === WebSocket.OPEN; i++) ws.send("{not json");
    expect(await closed).toBe(1008);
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

  it("retries a failed award transaction instead of losing the xp", async () => {
    const store = new InMemoryStore();
    const originalSave = store.saveCharacter.bind(store);
    let failures = 0; // armed only before the launch: identity creation also saves
    store.saveCharacter = (character) => {
      if (failures > 0) {
        failures--;
        throw new Error("disk full");
      }
      originalSave(character);
    };
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      server = await startServer({ port: 0, store, activityTicks: 90 });
      const a = await connect(server.port);
      const b = await connect(server.port);
      a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "group", with: b.welcome.session.playerId }));
      await waitFor(() => b.messages.some((m) => m.t === "room" && m.room.invites.length === 1));
      b.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "group_accept", from: a.welcome.session.playerId }));
      await waitFor(() => a.messages.some((m) => m.t === "room" && m.room.groups.length === 1));
      failures = 1; // arm only now: identity creation also saves characters
      a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "launch", activity: "spar" }));
      // The first award save throws; the retry on a later flush must still deliver.
      await waitFor(() => a.messages.some((m) => m.t === "result") && b.messages.some((m) => m.t === "result"), 8000);
      expect(errors.mock.calls.some(([line]) => String(line).includes("award transaction failed"))).toBe(true);
      // The retained audit log must include the outcome the retry recorded.
      const retained = server.commandLog("act-1")!;
      expect(retained.log.events.some((e) => e.type === "activity_result")).toBe(true);
    } finally {
      errors.mockRestore();
    }
  }, 15000);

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

  it("runs a cooperative dungeon: enemies spawn, attacks land, clearing wins for everyone", async () => {
    // Shrunk encounter numbers keep the protocol loop fast; the production
    // values are pinned by the unit test below.
    server = await startServer({
      port: 0,
      dungeonContent: { huskHp: 50, huskDamage: 2, wardenHp: 100, wardenDamage: 5, wardenRange: 60, wardenSpeed: 100 },
    });
    const a = await connect(server.port);
    const b = await connect(server.port);
    const me = a.welcome.session.playerId;
    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "group", with: b.welcome.session.playerId }));
    await waitFor(() => b.messages.some((m) => m.t === "room" && m.room.invites.length === 1));
    b.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "group_accept", from: me }));
    await waitFor(() => a.messages.some((m) => m.t === "room" && m.room.groups.length === 1));

    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "launch", activity: "dungeon" }));
    await waitFor(() => [...a.messages].reverse().find((m) => m.t === "room")?.room.kind === "activity");
    const entered = [...a.messages].reverse().find((m) => m.t === "room");
    if (entered?.t !== "room") throw new Error("no room message");
    expect(entered.snapshot.enemies.map((e) => e.kind).sort()).toEqual(["husk", "husk", "warden"]);
    // Wait for the first activity snapshot: the hub's last one has no enemies,
    // and the kill loop below judges from `latest(a)`.
    await waitFor(() => (latest(a)?.enemies.length ?? 0) > 0, 5000);

    // Play like a player: walk to the enemy, then attack when in range.
    // (Enemies may prefer the other, stationary player, so standing still
    // can deadlock out of range.) Cooldown means some swings miss.
    let seq = 0;
    const kill = async (target: string): Promise<void> => {
      for (let guard = 0; guard < 60; guard++) {
        const snap = latest(a);
        const enemy = snap?.enemies.find((e) => e.id === target);
        if (!enemy) return;
        const mine = snap?.players.find((p) => p.id === me);
        if (mine) {
          const dx = enemy.x - mine.x;
          const dy = enemy.y - mine.y;
          if (Math.hypot(dx, dy) <= 70) {
            a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "input", seq: ++seq, dx: 0, dy: 0 }));
            a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "attack", target }));
          } else {
            a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "input", seq: ++seq, dx: Math.sign(dx), dy: Math.sign(dy) }));
          }
        }
        await sleep(300);
      }
      throw new Error(`${target} did not die`);
    };
    await kill("e_husk_1");
    await kill("e_husk_2");
    await kill("e_warden");
    // Every enemy hp the clients were shown: the boss really lost hp, not just vanished.
    const wardenHps = a.messages.flatMap((m) => (m.t === "snapshot" ? m.enemies.filter((e) => e.id === "e_warden").map((e) => e.hp) : []));
    expect(wardenHps.length).toBeGreaterThan(0);
    expect(Math.min(...wardenHps)).toBeLessThan(100);

    await waitFor(() => a.messages.some((m) => m.t === "result") && b.messages.some((m) => m.t === "result"), 15000);
    const resultA = a.messages.find((m) => m.t === "result")!;
    const resultB = b.messages.find((m) => m.t === "result")!;
    expect(resultA.won).toBe(true);
    expect(resultB.won).toBe(true);
    expect([resultA.xp, resultB.xp]).toEqual([100, 100]);
    // One win banks 100 xp: below the 150 curve, so no level yet (content is
    // not outgrown in a single run); the clear still drops loot.
    expect(resultA.character.xp).toBe(100);
    expect(resultA.character.level).toBe(1);
    expect(resultA.character.stats.damage).toBe(25);
    expect(resultA.character.items).toContain("warden-core");
  }, 60000);

  it("launches a group into an activity and returns to the hub with xp", async () => {
    server = await startServer({ port: 0, activityTicks: 90 });
    const a = await connect(server.port);
    const b = await connect(server.port);

    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "group", with: b.welcome.session.playerId }));
    await waitFor(() => (lastRoom(b)?.room.invites.length ?? 0) === 1);
    b.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "group_accept", from: a.welcome.session.playerId }));
    await waitFor(() => (lastRoom(a)?.room.groups.length ?? 0) === 1);

    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "launch", activity: "spar" }));
    await waitFor(() => lastRoom(a)?.room.kind === "activity" && lastRoom(b)?.room.kind === "activity");
    expect(lastRoom(a)!.room.players.length).toBe(2);
    expect(server.commandLog(lastRoom(a)!.room.id)).toBeDefined();

    await waitFor(() => a.messages.some((m) => m.t === "result") && b.messages.some((m) => m.t === "result"), 5000);
    await waitFor(() => lastRoom(a)?.room.kind === "hub");
    const result = a.messages.find((m) => m.t === "result");
    expect(result).toBeDefined();
    if (result && result.t === "result") {
      expect(result.xp).toBeGreaterThan(0);
      // The HUD gets the leveled character from the result, without a reconnect.
      expect(result.character.xp).toBeGreaterThan(0);
      expect(result.character.level).toBeGreaterThanOrEqual(1);
    }
  });

  it("does not move an invited player until they accept", async () => {
    server = await startServer({ port: 0, activityTicks: 90 });
    const a = await connect(server.port);
    const b = await connect(server.port);
    const aId = a.welcome.session.playerId;
    const bId = b.welcome.session.playerId;

    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "group", with: bId }));
    await waitFor(() => (lastRoom(b)?.room.invites.length ?? 0) === 1);

    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "launch", activity: "spar" }));
    await waitFor(() => lastRoom(a)?.room.kind === "activity");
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

  it("keeps the hub at capacity and admits a returning player when a slot frees", async () => {
    server = await startServer({ port: 0, maxPlayers: 2, activityTicks: 60 });
    const a = await connect(server.port);
    const b = await connect(server.port);
    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "launch", activity: "spar" }));
    await waitFor(() => lastRoom(a)?.room.kind === "activity");
    const c = await connect(server.port); // the hub is full again: b and c
    await waitFor(() => lastRoom(c)?.room.players.length === 2);

    await waitFor(() => a.messages.some((m) => m.t === "result"), 5000);
    // The hub is full: the finished room holds A instead of overflowing the hub.
    expect(lastRoom(a)!.room.kind).toBe("activity");
    expect(lastRoom(c)!.room.players.length).toBe(2);

    b.ws.close();
    await waitFor(() => lastRoom(a)?.room.kind === "hub");
    expect(lastRoom(c)!.room.players.length).toBe(2);
  });

  it("rejects an activity it does not run", async () => {
    server = await startServer({ port: 0 });
    const a = await connect(server.port);
    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "launch", activity: "unknown" }));
    await waitFor(() => a.messages.some((m) => m.t === "error" && m.code === "bad_input"));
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

  it("never launches into a finished activity", async () => {
    server = await startServer({ port: 0, maxPlayers: 1, activityTicks: 60 });
    const a = await connect(server.port);
    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "launch", activity: "spar" }));
    await waitFor(() => lastRoom(a)?.room.kind === "activity");

    const b = await connect(server.port); // the hub is free again
    await waitFor(() => a.messages.some((m) => m.t === "result"), 5000);
    expect(lastRoom(a)!.room.kind).toBe("activity"); // finished, waiting for the hub
    const waitingRoom = lastRoom(a)!.room.id;

    b.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "launch", activity: "spar" }));
    await waitFor(() => lastRoom(b)?.room.kind === "activity");
    expect(lastRoom(b)!.room.id).not.toBe(waitingRoom);
  });

  it("still launches when two finished rooms hold players waiting for the hub", async () => {
    server = await startServer({ port: 0, maxPlayers: 2, activityCapacity: 1, activityTicks: 120 });
    const a = await connect(server.port);
    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "launch", activity: "spar" }));
    await waitFor(() => lastRoom(a)?.room.kind === "activity");

    const b = await connect(server.port);
    b.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "launch", activity: "spar" }));
    await waitFor(() => lastRoom(b)?.room.kind === "activity");
    expect(lastRoom(b)!.room.id).not.toBe(lastRoom(a)!.room.id);

    const c = await connect(server.port);
    const d = await connect(server.port); // the hub is full
    await waitFor(() => lastRoom(d)?.room.players.length === 2);
    await waitFor(() => a.messages.some((m) => m.t === "result") && b.messages.some((m) => m.t === "result"), 5000);
    expect(lastRoom(a)!.room.kind).toBe("activity");
    expect(lastRoom(b)!.room.kind).toBe("activity");

    // The two finished rooms must not count as live activities: without this
    // launch nobody can ever free a hub slot again.
    c.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "launch", activity: "spar" }));
    await waitFor(() => lastRoom(c)?.room.kind === "activity");
    await waitFor(() => lastRoom(a)?.room.kind === "hub" || lastRoom(b)?.room.kind === "hub");
  });

  it("keeps an activity score across a disconnect", () => {
    const room = createActivity("act-1", 600);
    joinRoom(room, "p_1");
    room.activity!.scores.set("p_1", 7);
    leaveRoom(room, "p_1");
    joinRoom(room, "p_1");
    expect(room.activity!.scores.get("p_1")).toBe(7);
  });

  it("awards the win to a scorer who disconnected without rejoining", () => {
    const room = createActivity("act-1", 600);
    joinRoom(room, "p_1");
    joinRoom(room, "p_2");
    room.activity!.scores.set("p_1", 7);
    room.activity!.scores.set("p_2", 3);
    leaveRoom(room, "p_1");
    expect(activityWinner(room)).toBe("p_1");
  });

  it("an idle player at spawn does not score the spar beacon", () => {
    const room = createActivity("act-s", 600);
    joinRoom(room, "p_1");
    const p = room.world.players.get("p_1")!;
    // Spawns sit outside the beacon on purpose: standing still must not win.
    expect(Math.hypot(p.x - ARENA_CENTER, p.y - ARENA_CENTER)).toBeGreaterThan(BEACON_RADIUS);
    scoreActivity(room);
    expect(room.activity!.scores.get("p_1")).toBe(0);

    p.x = ARENA_CENTER;
    p.y = ARENA_CENTER;
    scoreActivity(room);
    expect(room.activity!.scores.get("p_1")).toBe(1);
  });

  it("carries the activity kind in RoomInfo for every activity, and none in the hub", () => {
    expect(roomInfo(createHub()).activity).toBeUndefined();
    expect(roomInfo(createActivity("act-s", 600, "spar")).activity).toBe("spar");
    expect(roomInfo(createActivity("act-d", 600, "dungeon")).activity).toBe("dungeon");
  });

  it("the production dungeon uses the tuned encounter numbers", () => {
    const dungeon = createActivity("act-c", 600, "dungeon");
    const byId = new Map(snapshot(dungeon.world).enemies.map((e) => [e.id, e.hp]));
    expect(byId.get("e_warden")).toBe(DUNGEON_CONTENT.wardenHp);
    expect(byId.get("e_husk_1")).toBe(DUNGEON_CONTENT.huskHp);
    expect(byId.get("e_husk_2")).toBe(DUNGEON_CONTENT.huskHp);
  });

  it("a dungeon finishes when cleared or when its timer ends", () => {
    const dungeon = createActivity("act-d", 600, "dungeon");
    expect(dungeon.world.enemies.size).toBeGreaterThan(0);
    expect(activityFinished(dungeon)).toBe(false);
    dungeon.world.enemies.clear();
    expect(activityFinished(dungeon)).toBe(true);

    const timed = createActivity("act-t", 60, "dungeon");
    expect(activityFinished(timed)).toBe(false);
    timed.world.tick = 60;
    expect(activityFinished(timed)).toBe(true);
  });

  it("retires an abandoned activity after its grace instead of holding a slot", async () => {
    server = await startServer({ port: 0, activityTicks: 10_000, emptyActivityGraceTicks: 60 });
    const a = await connect(server.port);
    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "launch", activity: "spar" }));
    await waitFor(() => server!.commandLog("act-1") !== undefined);
    a.ws.close();
    await waitFor(() => server!.commandLog("act-1") === undefined, 10_000); // 60 ticks = 1 s of grace
  });

  it("keeps an empty activity resumable within the grace", async () => {
    server = await startServer({ port: 0, activityTicks: 10_000, emptyActivityGraceTicks: 600 });
    const a = await connect(server.port);
    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "launch", activity: "spar" }));
    await waitFor(() => server!.commandLog("act-1") !== undefined);
    const token = a.welcome.session.token;
    a.ws.close();
    await sleep(100);
    const b = await connect(server.port, token);
    expect(b.welcome.session.roomId).toBe("act-1"); // a short drop resumes the round
  });

  it("does not count an empty activity toward the activity cap", async () => {
    server = await startServer({ port: 0, activityTicks: 10_000, activityCapacity: 1, emptyActivityGraceTicks: 10_000 });
    const a = await connect(server.port);
    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "launch", activity: "spar" }));
    await waitFor(() => server!.commandLog("act-1") !== undefined);
    const b = await connect(server.port);
    b.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "launch", activity: "dungeon" }));
    await waitFor(() => server!.commandLog("act-2") !== undefined);
    b.ws.close(); // act-2 is empty now but must not block a third launch
    await waitFor(() => server!.commandLog("act-2")!.log.events.some((e) => e.type === "leave"));

    const c = await connect(server.port);
    c.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "launch", activity: "spar" })); // act-1 is full
    await waitFor(() => [...c.messages].reverse().find((m) => m.t === "room")?.room.kind === "activity");
    expect(c.messages.some((m) => m.t === "error" && m.code === "room_full")).toBe(false);
  });

  it("resumes a durable level-3 character with its level power in welcome, the first snapshot and the room", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "fbts-server-")), "resume.sqlite");
    const store = new SqliteStore(file);
    store.saveCharacter({
      id: "c_1",
      name: "Wanderer-1",
      archetype: "spark",
      level: 3,
      xp: 300,
      items: [],
      stats: { hp: 120, damage: 31, speed: 220 },
    });
    store.createSession(hashToken("level-3-token"), { token: "", playerId: "p_1", characterId: "c_1", roomId: "hub-1" }, Date.now() + 600_000, Date.now());
    store.close();

    server = await startServer({ port: 0, dataFile: file });
    const a = await connect(server.port, "level-3-token");
    expect(a.welcome.character.stats.hp).toBe(120);
    expect(a.welcome.snapshot.players.find((p) => p.id === "p_1")!.maxHp).toBe(120);
    await waitFor(() => lastRoom(a) !== undefined);
    const firstRoom = lastRoom(a)!;
    const mine = firstRoom.snapshot.players.find((p) => p.id === "p_1")!;
    expect(mine.maxHp).toBe(120);
    expect(mine.hp).toBe(120);
  });

  it("keeps a downed player down and its respawn timer armed when it reconnects", async () => {
    server = await startServer({
      port: 0,
      activityTicks: 10_000,
      dungeonContent: { huskHp: 100_000, huskDamage: 100, wardenHp: 100_000, wardenDamage: 0 },
    });
    const a = await connect(server.port);
    const me = a.welcome.session.playerId;
    const token = a.welcome.session.token;
    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "launch", activity: "dungeon" }));
    await waitFor(() => lastRoom(a)?.room.kind === "activity");
    const roomId = lastRoom(a)!.room.id;
    await waitFor(() => latest(a)?.players.find((p) => p.id === me)?.hp === 0, 10_000);
    const downTick = latest(a)!.tick;

    // Reconnect while the old socket is still open: the player is a live
    // member of the room, so hello must not heal or revive it.
    const b = await connect(server.port, token);
    expect(b.welcome.snapshot.players.find((p) => p.id === me)!.hp).toBe(0);
    const powerEvents = server.commandLog(roomId)!.log.events.filter((e) => e.type === "power");
    expect(powerEvents.at(-1)).toMatchObject({ player: me, heal: false });
    await waitFor(() => (latest(b)?.tick ?? 0) > downTick + 10);
    expect(latest(b)!.players.find((p) => p.id === me)!.hp).toBe(0);

    // The original respawn timer stayed armed: it fires at the original down
    // tick + RESPAWN_TICKS (snapshots are every 3 ticks), not 3 s from now.
    await waitFor(() => latest(b)?.players.find((p) => p.id === me)?.hp === 100, 10_000);
    const respawnTick = latest(b)!.tick;
    expect(respawnTick).toBeGreaterThanOrEqual(downTick + RESPAWN_TICKS - 3);
    expect(respawnTick).toBeLessThanOrEqual(downTick + RESPAWN_TICKS + 5);
  }, 15000);

  it("restores a disconnected player's hp, down state and position on reconnect inside the activity", async () => {
    server = await startServer({
      port: 0,
      activityTicks: 10_000,
      dungeonContent: { huskHp: 100_000, huskDamage: 100, wardenHp: 100_000, wardenDamage: 0 },
    });
    const a = await connect(server.port);
    const me = a.welcome.session.playerId;
    const token = a.welcome.session.token;
    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "launch", activity: "dungeon" }));
    await waitFor(() => lastRoom(a)?.room.kind === "activity");
    const roomId = lastRoom(a)!.room.id;
    await waitFor(() => latest(a)?.players.find((p) => p.id === me)?.hp === 0, 10_000);
    const downed = latest(a)!.players.find((p) => p.id === me)!;

    // Fully disconnect: the server removes the player from the room, but a
    // reconnect inside the same round restores the state instead of healing.
    await new Promise<void>((resolve) => {
      a.ws.once("close", () => resolve());
      a.ws.close();
    });
    await waitFor(() => server!.commandLog(roomId)?.log.events.some((e) => e.type === "leave" && e.player === me) ?? false);
    await sleep(50);

    const b = await connect(server.port, token);
    expect(b.welcome.session.roomId).toBe(roomId);
    const restored = b.welcome.snapshot.players.find((p) => p.id === me)!;
    expect(restored.hp).toBe(0);
    expect(restored.x).toBeCloseTo(downed.x);
    expect(restored.y).toBeCloseTo(downed.y);

    const events = server.commandLog(roomId)!.log.events;
    const restoreIndex = events.findIndex((e) => e.type === "restore" && e.player === me);
    expect(restoreIndex).toBeGreaterThanOrEqual(0);
    expect(events[restoreIndex]).toMatchObject({ type: "restore", player: me, state: { hp: 0, maxHp: 100 } });
    const powerAfter = events.slice(restoreIndex).find((e) => e.type === "power");
    expect(powerAfter).toMatchObject({ type: "power", player: me, heal: false });
  }, 15000);

  it("refuses a future-version character with server_outdated and keeps the session and character row", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "fbts-server-")), "future.sqlite");
    const store = new SqliteStore(file);
    const saved = {
      id: "c_1",
      name: "Future",
      archetype: "spark",
      level: 5,
      xp: 900,
      items: ["keepsake"],
      stats: { hp: 140, damage: 37, speed: 220 },
    };
    store.saveCharacter(saved);
    store.createSession(hashToken("future-token"), { token: "", playerId: "p_1", characterId: "c_1", roomId: "hub-1" }, Date.now() + 600_000, Date.now());
    store.close();

    const futureData = JSON.stringify({ ...saved, v: CHARACTER_VERSION + 1 });
    const raw = new DatabaseSync(file);
    raw.prepare("UPDATE characters SET data = ? WHERE id = ?").run(futureData, "c_1");
    raw.close();

    server = await startServer({ port: 0, dataFile: file });
    const error = await connectExpectError(server.port, "future-token");
    expect(error.code).toBe("server_outdated");
    expect(error.message).toMatch(/newer server version/);

    const check = new DatabaseSync(file);
    const sessionRow = check.prepare("SELECT data FROM sessions WHERE token_hash = ?").get(hashToken("future-token")) as { data: string } | undefined;
    const charRow = check.prepare("SELECT data FROM characters WHERE id = ?").get("c_1") as { data: string } | undefined;
    check.close();
    expect(sessionRow).toBeDefined(); // not revoked
    expect(charRow?.data).toBe(futureData); // row untouched
  });

  it("keeps a future-version character when its expired session is swept", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "fbts-server-")), "future-sweep.sqlite");
    const store = new SqliteStore(file);
    const saved = {
      id: "c_1",
      name: "Future",
      archetype: "spark",
      level: 5,
      xp: 900,
      items: ["keepsake"],
      stats: { hp: 140, damage: 37, speed: 220 },
    };
    store.saveCharacter(saved);
    // Expired session: the sweeper drops it.
    store.createSession(
      hashToken("future-token"),
      { token: "", playerId: "p_1", characterId: "c_1", roomId: "hub-1" },
      Date.now() - 1_000,
      Date.now() - 120_000,
    );
    store.close();

    const futureData = JSON.stringify({ ...saved, v: CHARACTER_VERSION + 1 });
    const raw = new DatabaseSync(file);
    raw.prepare("UPDATE characters SET data = ? WHERE id = ?").run(futureData, "c_1");
    raw.close();

    server = await startServer({ port: 0, dataFile: file, sweepIntervalMs: 30 });
    const sessionCount = (): number => {
      const db = new DatabaseSync(file);
      try {
        return (db.prepare("SELECT COUNT(*) AS n FROM sessions").get() as { n: number }).n;
      } finally {
        db.close();
      }
    };
    await waitFor(() => {
      try {
        return sessionCount() === 0;
      } catch {
        return false; // the server is mid-write
      }
    });
    const check = new DatabaseSync(file);
    const charRow = check.prepare("SELECT data FROM characters WHERE id = ?").get("c_1") as { data: string } | undefined;
    check.close();
    expect(charRow?.data).toBe(futureData); // never deleted by the sweeper
  });

  it("falls back to the hub when the remembered activity filled up", async () => {
    server = await startServer({ port: 0, maxPlayers: 3, activityCapacity: 2, activityTicks: 600 });
    const a = await connect(server.port);
    const aId = a.welcome.session.playerId;
    const aToken = a.welcome.session.token;
    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "launch", activity: "spar" }));
    await waitFor(() => lastRoom(a)?.room.kind === "activity");
    const actId = lastRoom(a)!.room.id;

    const b = await connect(server.port);
    b.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "launch", activity: "spar" }));
    await waitFor(() => lastRoom(b)?.room.kind === "activity" && lastRoom(b)!.room.id === actId);

    await new Promise<void>((resolve) => {
      a.ws.once("close", () => resolve());
      a.ws.close();
    });
    await waitFor(() => server!.commandLog(actId)?.log.events.some((e) => e.type === "leave" && e.player === aId) ?? false);

    const c = await connect(server.port);
    c.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "launch", activity: "spar" }));
    await waitFor(() => lastRoom(c)?.room.kind === "activity" && lastRoom(c)!.room.id === actId);
    expect(lastRoom(c)!.room.players).toHaveLength(2); // activity full again

    const resumed = await connect(server.port, aToken);
    expect(resumed.welcome.session.roomId).toBe("hub-1"); // hub fallback, not room_full
    expect(resumed.welcome.snapshot.players.map((p) => p.id)).toContain(aId);
  });

  it("still answers room_full when the remembered activity and the hub are both full", async () => {
    server = await startServer({ port: 0, maxPlayers: 2, activityCapacity: 2, activityTicks: 600 });
    const a = await connect(server.port);
    const aId = a.welcome.session.playerId;
    const aToken = a.welcome.session.token;
    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "launch", activity: "spar" }));
    await waitFor(() => lastRoom(a)?.room.kind === "activity");
    const actId = lastRoom(a)!.room.id;

    const b = await connect(server.port);
    b.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "launch", activity: "spar" }));
    await waitFor(() => lastRoom(b)?.room.kind === "activity" && lastRoom(b)!.room.id === actId);

    const c = await connect(server.port);
    await new Promise<void>((resolve) => {
      a.ws.once("close", () => resolve());
      a.ws.close();
    });
    await waitFor(() => server!.commandLog(actId)?.log.events.some((e) => e.type === "leave" && e.player === aId) ?? false);
    c.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "launch", activity: "spar" }));
    await waitFor(() => lastRoom(c)?.room.kind === "activity" && lastRoom(c)!.room.id === actId);
    expect(lastRoom(c)!.room.players).toHaveLength(2); // activity full again

    await connect(server.port); // hub capacity 2: two fresh players fill it
    await connect(server.port);
    const error = await connectExpectError(server.port, aToken);
    expect(error.code).toBe("room_full");
  });

  it("keeps serving when a session sweep throws", async () => {
    const store = new InMemoryStore();
    const realListSessions = store.listSessions.bind(store);
    let failures = 1;
    store.listSessions = () => {
      if (failures > 0) {
        failures--;
        throw new Error("store temporarily unavailable");
      }
      return realListSessions();
    };
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      server = await startServer({ port: 0, store, sweepIntervalMs: 20 });
      await waitFor(() => errors.mock.calls.some(([line]) => String(line).includes("session sweep failed: Error: store temporarily unavailable")));
      const a = await connect(server.port);
      expect(a.welcome.session.playerId).toBeDefined();
    } finally {
      errors.mockRestore();
    }
  });

  it("keeps sweeping the other expired sessions when one drop fails", async () => {
    const store = new InMemoryStore();
    const realRevoke = store.revokeSession.bind(store);
    let failures = 1;
    store.revokeSession = (tokenHash: string) => {
      if (failures > 0) {
        failures--;
        throw new Error("simulated drop failure");
      }
      realRevoke(tokenHash);
    };
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      for (const n of [1, 2]) {
        store.saveCharacter({
          id: `c_${n}`,
          name: `Wanderer-${n}`,
          archetype: "spark",
          level: 1,
          xp: 0,
          items: [],
          stats: { hp: 100, damage: 25, speed: 220 },
        });
        store.createSession(
          hashToken(`expired-${n}`),
          { token: "", playerId: `p_${n}`, characterId: `c_${n}`, roomId: "hub-1" },
          Date.now() - 1_000,
          Date.now() - 120_000,
        );
      }
      server = await startServer({ port: 0, store, sweepIntervalMs: 20 });
      await waitFor(() => errors.mock.calls.some(([line]) => String(line).includes("session sweep failed: Error: simulated drop failure")));
      await waitFor(() => store.listSessions().length === 0); // the second drop still went through, the first was retried
    } finally {
      errors.mockRestore();
    }
  });

  it("a fresh hello skips ids already present in the durable store instead of overwriting them", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "fbts-server-")), "ids.sqlite");
    const store = new SqliteStore(file);
    store.saveCharacter({
      id: "c_5",
      name: "Wanderer-5",
      archetype: "spark",
      level: 4,
      xp: 500,
      items: ["keepsake"],
      stats: { hp: 130, damage: 34, speed: 220 },
    });
    store.createSession(hashToken("token-5"), { token: "", playerId: "p_5", characterId: "c_5", roomId: "hub-1" }, Date.now() + 600_000, Date.now() - 1000);
    store.close();
    const raw = new DatabaseSync(file);
    raw.exec("INSERT OR REPLACE INTO counters (kind, value) VALUES ('character', 4), ('player', 4)");
    raw.close();

    server = await startServer({ port: 0, dataFile: file });
    const fresh = await connect(server.port);
    expect(fresh.welcome.session.characterId).toBe("c_6");
    expect(fresh.welcome.session.playerId).toBe("p_6");
    const original = await connect(server.port, "token-5");
    expect(original.welcome.character).toMatchObject({ id: "c_5", level: 4, xp: 500, items: ["keepsake"] });
  });

  it("two idle players in a spar draw: no winner and both get the loss xp", async () => {
    server = await startServer({ port: 0, activityTicks: 90 });
    const a = await connect(server.port);
    const b = await connect(server.port);
    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "group", with: b.welcome.session.playerId }));
    await waitFor(() => (lastRoom(b)?.room.invites.length ?? 0) === 1);
    b.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "group_accept", from: a.welcome.session.playerId }));
    await waitFor(() => (lastRoom(a)?.room.groups.length ?? 0) === 1);
    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "launch", activity: "spar" }));
    await waitFor(() => a.messages.some((m) => m.t === "result") && b.messages.some((m) => m.t === "result"), 5000);

    const ra = a.messages.find((m) => m.t === "result")!;
    const rb = b.messages.find((m) => m.t === "result")!;
    expect(ra.won).toBe(false);
    expect(rb.won).toBe(false);
    expect(ra.xp).toBe(LOSE_XP);
    expect(rb.xp).toBe(LOSE_XP);
    const outcome = server.commandLog("act-1")!.log.events.find((e) => e.type === "activity_result");
    expect(outcome).toBeDefined();
    expect(outcome?.type === "activity_result" ? outcome.winner : undefined).toBeNull();
    expect(outcome?.type === "activity_result" ? outcome.xp : {}).toEqual({
      [a.welcome.session.playerId]: LOSE_XP,
      [b.welcome.session.playerId]: LOSE_XP,
    });
  });

  it("a solo player scoring in a spar has no winner and gets the loss xp", async () => {
    server = await startServer({ port: 0, activityTicks: 180 });
    const a = await connect(server.port);
    const me = a.welcome.session.playerId;
    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "launch", activity: "spar" }));
    await waitFor(() => lastRoom(a)?.room.kind === "activity");
    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "input", seq: 1, dx: 1, dy: 0 }));
    await waitFor(() => (latest(a)?.players.find((p) => p.id === me)?.x ?? 0) >= ARENA_CENTER - 10);
    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "input", seq: 2, dx: 0, dy: 0 }));
    await waitFor(() => latest(a)?.ack[me] === 2);
    await waitFor(() => a.messages.some((m) => m.t === "result"), 5000);

    const result = a.messages.find((m) => m.t === "result")!;
    expect(result.score).toBeGreaterThan(0); // the player really scored
    expect(result.won).toBe(false);
    expect(result.xp).toBe(LOSE_XP);
    const outcome = server.commandLog("act-1")!.log.events.find((e) => e.type === "activity_result");
    expect(outcome?.type === "activity_result" ? outcome.winner : "missing").toBeNull();
  });

  it("refreshes a leveled-up player's max hp in the hub snapshot after an award", async () => {
    const store = new InMemoryStore();
    server = await startServer({ port: 0, store, activityTicks: 60 });
    const a = await connect(server.port);
    const b = await connect(server.port);
    const aId = a.welcome.session.playerId;
    const bId = b.welcome.session.playerId;
    // 125 xp + the 25 xp loss result reaches 150: level 2 (hp 110, damage 28).
    for (const client of [a, b]) {
      const ch = store.loadCharacter(client.welcome.session.characterId)!;
      store.saveCharacter({ ...ch, xp: 125, level: 1, stats: { hp: 100, damage: 25, speed: 220 } });
    }
    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "group", with: bId }));
    await waitFor(() => (lastRoom(b)?.room.invites.length ?? 0) === 1);
    b.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "group_accept", from: aId }));
    await waitFor(() => (lastRoom(a)?.room.groups.length ?? 0) === 1);
    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "launch", activity: "spar" }));
    await waitFor(() => a.messages.some((m) => m.t === "result") && b.messages.some((m) => m.t === "result"), 5000);
    await waitFor(() => lastRoom(a)?.room.kind === "hub" && lastRoom(b)?.room.kind === "hub");
    await waitFor(() => (latest(a)?.players.find((p) => p.id === aId)?.maxHp ?? 0) === 110, 5000);
    expect(latest(a)!.players.find((p) => p.id === aId)!.maxHp).toBe(110);
    expect(latest(b)!.players.find((p) => p.id === bId)!.maxHp).toBe(110);
  });

  it("records the activity result before refreshing a waiting player's power", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "fbts-server-")), "order.sqlite");
    const store = new SqliteStore(file);
    // 125 xp + the 25 xp loss result reaches 150: level 2 (hp 110, damage 28).
    store.saveCharacter({ id: "c_1", name: "Wanderer-1", archetype: "spark", level: 1, xp: 125, items: [], stats: { hp: 100, damage: 25, speed: 220 } });
    store.createSession(hashToken("level-token"), { token: "", playerId: "p_1", characterId: "c_1", roomId: "hub-1" }, Date.now() + 600_000, Date.now());
    store.close();

    server = await startServer({ port: 0, dataFile: file, maxPlayers: 1, activityTicks: 30 });
    const a = await connect(server.port, "level-token");
    a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "launch", activity: "spar" }));
    await waitFor(() => lastRoom(a)?.room.kind === "activity");
    const roomId = lastRoom(a)!.room.id;
    await connect(server.port); // fills the hub: the winner stays waiting in the finished activity
    await waitFor(() => a.messages.some((m) => m.t === "result"), 10_000);
    expect(a.messages.find((m) => m.t === "result")?.character.level).toBe(2);

    const frozen = server.commandLog(roomId)!;
    const events = frozen.log.events;
    const resultIndex = events.findIndex((e) => e.type === "activity_result");
    const powerIndex = events.findIndex((e, i) => i > resultIndex && e.type === "power" && e.heal === false);
    expect(resultIndex).toBeGreaterThanOrEqual(0);
    expect(powerIndex).toBeGreaterThan(resultIndex); // the log stays in tick order for replay
    expect(() => replay(frozen.log, frozen.finalTick)).not.toThrow();
  }, 15000);

  it("steps three rooms with sixteen players under the 8 ms p99 budget", (ctx) => {
    const rooms = [createHub(), createActivity("act-1", 600), createActivity("act-2", 600)];
    let n = 0;
    for (const room of rooms) {
      const count = room.kind === "hub" ? 8 : 4;
      for (let i = 0; i < count; i++) joinRoom(room, `p_${n++}`);
    }
    const wallSamples: number[] = [];
    const cpuSamples: number[] = [];
    for (let t = 0; t < 600; t++) {
      const wallStart = performance.now();
      const cpuStart = process.cpuUsage();
      for (const room of rooms) {
        stepRoom(room.world);
        scoreActivity(room);
      }
      const cpu = process.cpuUsage(cpuStart);
      wallSamples.push(performance.now() - wallStart);
      cpuSamples.push((cpu.user + cpu.system) / 1000);
    }
    const p99 = (samples: number[]) => {
      const sorted = [...samples].sort((x, y) => x - y);
      return sorted[Math.floor(sorted.length * 0.99)];
    };
    const wallP99 = p99(wallSamples);
    const cpuP99 = p99(cpuSamples);
    console.log(`p99 over 600 ticks: wall ${wallP99.toFixed(2)} ms, cpu ${cpuP99.toFixed(2)} ms`);

    // CPU time excludes the time the process sat descheduled, so this is the
    // load-independent check: it measures the work the rooms actually do.
    expect(cpuP99).toBeLessThan(8);

    // Wall time also counts host preemption. Only assert it when the host is
    // not oversubscribed; a load average above the core count means it is.
    const load = loadavg()[0];
    const cores = cpus().length;
    if (load > cores) {
      ctx.skip(
        `host contended: 1-min load average ${load.toFixed(2)} exceeds ${cores} CPUs, so wall p99 ${wallP99.toFixed(2)} ms is not asserted (cpu p99 ${cpuP99.toFixed(2)} ms passed)`,
      );
    }
    expect(wallP99).toBeLessThan(8);
  });
});
