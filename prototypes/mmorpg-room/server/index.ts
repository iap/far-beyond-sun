import { createServer, type Server } from "node:http";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { WebSocketServer, WebSocket } from "ws";
import { addPlayer, createRoom, removePlayer, setDirection, snapshot, stepRoom, TICK_HZ } from "../shared/sim";
import { isClientMessage, type ServerMessage } from "../shared/protocol";

export interface StartOptions {
  port?: number;
  maxPlayers?: number;
  /** Exact allowed origins. Omitted: localhost/127.0.0.1 only (non-browser clients send none). */
  allowedOrigins?: string[];
}

export interface RunningServer {
  port: number;
  close: () => Promise<void>;
}

const SNAPSHOT_EVERY = 3; // 20 Hz at 60 Hz ticks
const MAX_INPUTS_PER_SECOND = 40;

export async function startServer(opts: StartOptions = {}): Promise<RunningServer> {
  const requestedPort = opts.port ?? Number(process.env.PORT ?? 8787);
  const maxPlayers = opts.maxPlayers ?? 2;
  const room = createRoom();
  const clients = new Map<number, WebSocket>();
  const acks = new Map<number, number>();
  const lastSeq = new Map<number, number>();
  const inputWindow = new Map<number, { start: number; count: number }>();
  let nextId = 1;

  function originAllowed(origin: string | undefined): boolean {
    if (origin === undefined) return true; // non-browser client (tests, CLI)
    if (opts.allowedOrigins && opts.allowedOrigins.length > 0) return opts.allowedOrigins.includes(origin);
    try {
      const host = new URL(origin).hostname;
      return host === "localhost" || host === "127.0.0.1";
    } catch {
      return false;
    }
  }

  const http: Server = createServer(async (req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
      return;
    }
    try {
      const html = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(html);
    } catch {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
    }
  });

  const wss = new WebSocketServer({ server: http });

  function send(ws: WebSocket, msg: ServerMessage): void {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  }

  wss.on("connection", (ws, req) => {
    if (!originAllowed(req.headers.origin)) {
      send(ws, { v: 1, t: "error", code: "origin", message: "origin not allowed" });
      ws.close(1008, "origin");
      return;
    }
    if (clients.size >= maxPlayers) {
      send(ws, { v: 1, t: "error", code: "room_full", message: "room is full" });
      ws.close(1008, "room full");
      return;
    }

    const id = nextId++;
    addPlayer(room, id);
    clients.set(id, ws);
    acks.set(id, 0);
    lastSeq.set(id, 0);
    send(ws, { v: 1, t: "welcome", id, tick: room.tick, snapshot: snapshot(room) });

    ws.on("message", (data) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(data.toString());
      } catch {
        send(ws, { v: 1, t: "error", code: "bad_json", message: "expected JSON" });
        return;
      }
      if (!isClientMessage(parsed)) {
        send(ws, { v: 1, t: "error", code: "bad_message", message: "unsupported message" });
        return;
      }
      if (parsed.t === "ping") {
        send(ws, { v: 1, t: "pong", ts: parsed.ts });
        return;
      }

      // input: monotonic sequence, rate limited, server-side validated
      if (parsed.seq <= (lastSeq.get(id) ?? 0)) return; // stale or replayed
      const now = Date.now();
      const win = inputWindow.get(id);
      if (!win || now - win.start > 1000) inputWindow.set(id, { start: now, count: 1 });
      else if (++win.count > MAX_INPUTS_PER_SECOND) return;
      if (!setDirection(room, id, parsed.dx, parsed.dy)) {
        send(ws, { v: 1, t: "error", code: "bad_input", message: "invalid direction" });
        return;
      }
      lastSeq.set(id, parsed.seq);
      acks.set(id, parsed.seq);
    });

    ws.on("close", () => {
      clients.delete(id);
      acks.delete(id);
      lastSeq.delete(id);
      inputWindow.delete(id);
      removePlayer(room, id);
    });
  });

  await new Promise<void>((resolve) => http.listen(requestedPort, resolve));
  const address = http.address();
  const port = typeof address === "object" && address ? address.port : requestedPort;

  function broadcast(): void {
    const players = snapshot(room).players;
    const ack: Record<number, number> = {};
    for (const [cid, seq] of acks) ack[cid] = seq;
    for (const ws of clients.values()) send(ws, { v: 1, t: "snapshot", tick: room.tick, players, ack });
  }

  let acc = 0;
  let last = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    acc += now - last;
    last = now;
    let steps = 0;
    while (acc >= 1000 / TICK_HZ && steps < 5) {
      stepRoom(room);
      acc -= 1000 / TICK_HZ;
      steps++;
      if (room.tick % SNAPSHOT_EVERY === 0) broadcast();
    }
  }, 4);

  async function close(): Promise<void> {
    clearInterval(timer);
    for (const ws of clients.values()) ws.terminate();
    clients.clear();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => http.close(() => resolve()));
  }

  return { port, close };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const allowed = (process.env.ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const server = await startServer({ allowedOrigins: allowed.length > 0 ? allowed : undefined });
  console.log(`mmorpg-room listening on http://localhost:${server.port} (websocket on the same port)`);
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.on(sig, () => {
      void server.close().then(() => process.exit(0));
    });
  }
}
