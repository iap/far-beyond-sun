import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { startServer, type RunningServer } from "../server/index";
import { PROTOCOL_VERSION, type ServerMessage } from "../shared/protocol";
import { hashSnapshot } from "../server/canonical";
import { replay } from "../server/replay";

interface TestClient {
  ws: WebSocket;
  messages: ServerMessage[];
  welcome: Extract<ServerMessage, { t: "welcome" }>;
}

function connect(port: number): Promise<TestClient> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    sockets.push(ws);
    const messages: ServerMessage[] = [];
    ws.on("open", () => ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "hello" })));
    ws.on("message", (data) => {
      const msg = JSON.parse(data.toString()) as ServerMessage;
      messages.push(msg);
      if (msg.t === "welcome") resolve({ ws, messages, welcome: msg });
    });
    ws.on("error", reject);
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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
  it("reproduces every broadcast snapshot and the final state", async () => {
    server = await startServer({ port: 0 });
    const a = await connect(server.port);
    const b = await connect(server.port);

    let seqA = 0;
    let seqB = 0;
    for (let i = 0; i < 20; i++) {
      a.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "input", seq: ++seqA, dx: i % 2 ? 1 : -1, dy: i % 3 ? 1 : 0 }));
      b.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "input", seq: ++seqB, dx: 0, dy: i % 2 ? -1 : 1 }));
      await sleep(10);
    }
    await sleep(100); // let the last broadcasts land before freezing the log

    const frozen = server.commandLog();
    const result = replay(frozen.log, frozen.finalTick);

    const broadcasts = new Map<number, string>();
    for (const client of [a, b]) {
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
});
