import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { startServer, type RunningServer } from "../server/index";
import { PROTOCOL_VERSION, type ServerMessage } from "../shared/protocol";
import { TICK_HZ } from "../shared/sim";
import { hashSnapshot } from "../server/canonical";
import { createCommandLog, record, SIM_TAG } from "../server/command-log";
import { replay } from "../server/replay";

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

    // Disconnect B, let the server record the leave, then resume with its token.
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
    expect(frozen.log.events.some((e) => e.type === "leave")).toBe(true);
    const result = replay(frozen.log, frozen.finalTick);

    const broadcasts = new Map<number, string>();
    for (const client of [a, b2]) {
      for (const m of client.messages) {
        if (m.t !== "snapshot" || m.tick > frozen.finalTick) continue;
        const hash = hashSnapshot({ tick: m.tick, players: m.players });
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

  it("refuses stale, mismatched or truncated logs", () => {
    const log = createCommandLog();
    record(log, { tick: 0, type: "join", player: "p_1" });

    expect(() => replay({ ...log, simVersion: "mmorpg-room-sim-0" }, 1)).toThrow(/stale/);
    expect(() => replay({ ...log, tickHz: 30 }, 1)).toThrow(/tick rate/);
    expect(() => replay({ ...log, truncated: true }, 1)).toThrow(/truncated/);
    expect(() => replay({ ...log, v: 99 as typeof log.v }, 1)).toThrow(/version/);
  });

  it("stops recording at its bound", () => {
    const log = createCommandLog(SIM_TAG, TICK_HZ, 2);
    for (let i = 0; i < 5; i++) record(log, { tick: i, type: "join", player: `p_${i}` });
    expect(log.events.length).toBe(2);
    expect(log.truncated).toBe(true);
  });
});
