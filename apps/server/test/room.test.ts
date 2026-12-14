import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { startServer, type RunningServer } from "../src/index";
import { PROTOCOL_VERSION, type ServerMessage } from "@far-beyond-the-sun/engine";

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

  it("rejects a third client after the handshake", async () => {
    server = await startServer({ port: 0 });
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
    expect(b.welcome.session.token).toBe(token);
  });

  it("replaces an older connection that reuses the token", async () => {
    server = await startServer({ port: 0 });
    const a = await connect(server.port);
    const b = await connect(server.port, a.welcome.session.token);

    expect(b.welcome.session.playerId).toBe(a.welcome.session.playerId);
    await waitFor(() => a.messages.some((m) => m.t === "error" && m.code === "session_replaced"));
  });

  it("rejects an unknown token", async () => {
    server = await startServer({ port: 0 });
    const error = await connectExpectError(server.port, "no-such-token");
    expect(error.code).toBe("invalid_token");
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
});
