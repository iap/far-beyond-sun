import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { WebSocketServer, WebSocket } from "ws";
import { SPEED, TICK_HZ, addPlayer, createRoom, removePlayer, setDirection, snapshot, stepRoom } from "../shared/sim";
import {
  PROTOCOL_VERSION,
  isClientMessage,
  messageVersion,
  type Character,
  type CharacterId,
  type ErrorCode,
  type PlayerId,
  type RoomId,
  type ServerMessage,
  type Session,
  type Snapshot,
} from "../shared/protocol";
import { createCommandLog, record, type CommandLog } from "./command-log";

const ROOM_ID: RoomId = "hub-1";
const SNAPSHOT_EVERY = 3; // 20 Hz at 60 Hz ticks
const MAX_INPUTS_PER_SECOND = 40;
const MAX_MESSAGE_BYTES = 64 * 1024;
const MAX_BUFFERED_BYTES = 1024 * 1024;
const DEFAULT_HELLO_TIMEOUT_MS = 5_000;
const DEFAULT_SESSION_TTL_MS = 30 * 60 * 1000;
const SWEEP_EVERY_MS = 15_000;
const HEARTBEAT_MS = 30_000;
const MAX_STEPS_PER_CALLBACK = 5;
const MAX_CATCH_UP_MS = 250;

export interface StartOptions {
  port?: number;
  maxPlayers?: number;
  /** Exact allowed origins. Omitted: only this server's own localhost origins. */
  allowedOrigins?: string[];
  helloTimeoutMs?: number;
  sessionTtlMs?: number;
}

/** An immutable view of the command log, safe to replay after the server moves on. */
export interface FrozenLog {
  log: CommandLog;
  finalTick: number;
  finalSnapshot: Snapshot;
}

export interface RunningServer {
  port: number;
  close: () => Promise<void>;
  commandLog: () => FrozenLog;
}

interface SessionRecord {
  session: Session;
  ws?: WebSocket;
  expiresAt: number;
}

interface CharacterStore {
  byId: Map<CharacterId, Character>;
  byPlayer: Map<PlayerId, CharacterId>;
}

const ARCHETYPES = [{ id: "spark", stats: { hp: 100, damage: 10, speed: SPEED } }];

export async function startServer(opts: StartOptions = {}): Promise<RunningServer> {
  const requestedPort = opts.port ?? Number(process.env.PORT ?? 8787);
  const maxPlayers = opts.maxPlayers ?? 2;
  const helloTimeoutMs = opts.helloTimeoutMs ?? DEFAULT_HELLO_TIMEOUT_MS;
  const sessionTtlMs = opts.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;

  const room = createRoom();
  const sessions = new Map<string, SessionRecord>();
  const characters: CharacterStore = { byId: new Map(), byPlayer: new Map() };
  const cmdLog = createCommandLog();
  const clients = new Set<WebSocket>();
  const alive = new Map<WebSocket, boolean>();
  const acks = new Map<PlayerId, number>();
  const lastSeq = new Map<PlayerId, number>();
  const inputWindow = new Map<PlayerId, { start: number; count: number }>();
  /** Which authenticated player owns a socket; also marks a socket as welcomed. */
  const socketPlayer = new WeakMap<WebSocket, PlayerId>();
  let nextPlayer = 1;
  let nextCharacter = 1;
  let port = requestedPort;

  function originAllowed(origin: string | undefined): boolean {
    if (origin === undefined) return true; // non-browser client (tests, CLI)
    if (opts.allowedOrigins && opts.allowedOrigins.length > 0) return opts.allowedOrigins.includes(origin);
    return origin === `http://localhost:${port}` || origin === `http://127.0.0.1:${port}`;
  }

  const http: Server = createServer(async (req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
      return;
    }
    if (req.url !== "/" && req.url !== "/index.html") {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
      return;
    }
    try {
      const html = await readFile(new URL("../public/index.html", import.meta.url), "utf8");
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(html);
    } catch {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end("index.html missing");
    }
  });

  const wss = new WebSocketServer({ server: http, maxPayload: MAX_MESSAGE_BYTES });

  function send(ws: WebSocket, msg: ServerMessage): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    if (ws.bufferedAmount > MAX_BUFFERED_BYTES) {
      ws.terminate();
      return;
    }
    ws.send(JSON.stringify(msg));
  }

  function sendError(ws: WebSocket, code: ErrorCode, message: string): void {
    send(ws, { v: PROTOCOL_VERSION, t: "error", code, message });
  }

  /** Report a protocol failure and end the connection; the close handler does the cleanup. */
  function fail(ws: WebSocket, code: ErrorCode, message: string): void {
    sendError(ws, code, message);
    ws.close(1008, code);
  }

  function rateLimited(playerId: PlayerId): boolean {
    const now = Date.now();
    const win = inputWindow.get(playerId);
    if (!win || now - win.start > 1000) {
      inputWindow.set(playerId, { start: now, count: 1 });
      return false;
    }
    win.count++;
    return win.count > MAX_INPUTS_PER_SECOND;
  }

  function dropSession(token: string, rec: SessionRecord): void {
    sessions.delete(token);
    characters.byId.delete(rec.session.characterId);
    characters.byPlayer.delete(rec.session.playerId);
  }

  function createCharacter(id: CharacterId, n: number): Character {
    const archetype = ARCHETYPES[0];
    return {
      id,
      name: `Wanderer-${n}`,
      archetype: archetype.id,
      level: 1,
      xp: 0,
      items: [],
      stats: { ...archetype.stats },
    };
  }

  function handleHello(ws: WebSocket, token: string | undefined): SessionRecord | undefined {
    let rec: SessionRecord | undefined;
    if (token === undefined) {
      const playerId = `p_${nextPlayer++}`;
      const characterId = `c_${nextCharacter++}`;
      characters.byId.set(characterId, createCharacter(characterId, nextCharacter - 1));
      characters.byPlayer.set(playerId, characterId);
      rec = {
        session: { token: randomBytes(32).toString("base64url"), playerId, characterId, roomId: ROOM_ID },
        expiresAt: Date.now() + sessionTtlMs,
      };
      sessions.set(rec.session.token, rec);
    } else {
      rec = sessions.get(token);
      if (!rec) {
        fail(ws, "invalid_token", "unknown token");
        return undefined;
      }
      if (rec.ws === undefined && Date.now() > rec.expiresAt) {
        dropSession(token, rec);
        fail(ws, "token_expired", "the session expired; reconnect without a token");
        return undefined;
      }
    }

    const playerId = rec.session.playerId;
    const others = room.players.size - (room.players.has(playerId) ? 1 : 0);
    if (others >= maxPlayers) {
      if (token === undefined) dropSession(rec.session.token, rec); // do not leak a never-used identity
      fail(ws, "room_full", "room is full");
      return undefined;
    }

    if (rec.ws && rec.ws !== ws) {
      const old = rec.ws;
      rec.ws = ws; // bind first: the old socket's close handler must see it is no longer the owner
      sendError(old, "session_replaced", "another connection resumed this session");
      old.close(4001, "session_replaced");
    }
    rec.ws = ws;
    rec.expiresAt = Date.now() + sessionTtlMs;
    socketPlayer.set(ws, playerId);
    if (!room.players.has(playerId)) {
      addPlayer(room, playerId);
      record(cmdLog, { tick: room.tick, type: "join", player: playerId });
    }
    acks.set(playerId, 0);
    lastSeq.set(playerId, 0);
    inputWindow.delete(playerId);
    return rec;
  }

  wss.on("connection", (ws, req) => {
    ws.on("error", () => {
      // Nothing to do here: the 'close' event that follows does the cleanup.
      // Registered first so a socket rejected below can never emit unhandled.
    });
    if (!originAllowed(req.headers.origin)) {
      fail(ws, "origin", "origin not allowed");
      return;
    }
    clients.add(ws);
    alive.set(ws, true);
    let sessionRecord: SessionRecord | undefined;
    let playerId: PlayerId | undefined;
    let joined = false;

    ws.on("pong", () => alive.set(ws, true));

    const helloTimer = setTimeout(() => {
      if (playerId === undefined) fail(ws, "hello_timeout", "no hello within the deadline");
    }, helloTimeoutMs);
    helloTimer.unref();

    ws.on("message", (data) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(data.toString());
      } catch {
        sendError(ws, "bad_json", "expected JSON");
        return;
      }

      const version = messageVersion(parsed);
      if (version !== undefined && version !== PROTOCOL_VERSION) {
        fail(ws, "version", `protocol version ${version} is not supported (server speaks ${PROTOCOL_VERSION})`);
        return;
      }
      if (!isClientMessage(parsed)) {
        sendError(ws, "bad_message", "unsupported message");
        return;
      }

      if (parsed.t === "hello") {
        if (playerId !== undefined) {
          sendError(ws, "already_authenticated", "hello was already accepted");
          return;
        }
        const rec = handleHello(ws, parsed.token);
        if (!rec) return; // the failure was already reported
        sessionRecord = rec;
        playerId = rec.session.playerId;
        joined = room.players.has(playerId);
        clearTimeout(helloTimer);
        const character = characters.byId.get(rec.session.characterId);
        if (!character) {
          fail(ws, "internal", "session has no character");
          return;
        }
        send(ws, { v: PROTOCOL_VERSION, t: "welcome", session: rec.session, character, tick: room.tick, snapshot: snapshot(room) });
        return;
      }

      if (playerId === undefined) {
        fail(ws, "not_authenticated", "send hello first");
        return;
      }
      // A replaced connection may still have messages queued: it no longer owns the session.
      if (sessionRecord?.ws !== ws) return;
      if (rateLimited(playerId)) return;

      if (parsed.t === "ping") {
        send(ws, { v: PROTOCOL_VERSION, t: "pong", ts: parsed.ts });
        return;
      }

      // input: monotonic sequence, server-side validated
      if (parsed.seq <= (lastSeq.get(playerId) ?? 0)) return; // stale or replayed
      if (!setDirection(room, playerId, parsed.dx, parsed.dy)) {
        sendError(ws, "bad_input", "invalid direction");
        return;
      }
      lastSeq.set(playerId, parsed.seq);
      acks.set(playerId, parsed.seq);
      record(cmdLog, { tick: room.tick, type: "input", player: playerId, seq: parsed.seq, dx: parsed.dx, dy: parsed.dy });
    });

    ws.on("close", () => {
      clearTimeout(helloTimer);
      clients.delete(ws);
      alive.delete(ws);
      if (!sessionRecord || !playerId) return;
      if (sessionRecord.ws !== ws) return; // a newer connection owns this session now
      sessionRecord.ws = undefined;
      sessionRecord.expiresAt = Date.now() + sessionTtlMs;
      if (joined) {
        removePlayer(room, playerId);
        record(cmdLog, { tick: room.tick, type: "leave", player: playerId });
      }
      acks.delete(playerId);
      lastSeq.delete(playerId);
      inputWindow.delete(playerId);
    });
  });

  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(requestedPort, () => {
      http.off("error", reject);
      resolve();
    });
  });
  const address = http.address();
  port = typeof address === "object" && address ? address.port : requestedPort;

  function broadcast(): void {
    const snap = snapshot(room);
    const ack: Record<PlayerId, number> = {};
    for (const [pid, seq] of acks) ack[pid] = seq;
    for (const ws of clients) {
      if (!socketPlayer.has(ws)) continue; // never leak state to an unauthenticated socket
      send(ws, { v: PROTOCOL_VERSION, t: "snapshot", tick: snap.tick, players: snap.players, ack });
    }
  }

  let acc = 0;
  let last = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    acc += now - last;
    last = now;
    if (acc > MAX_CATCH_UP_MS) acc = MAX_CATCH_UP_MS; // drop backlog rather than spiral
    let steps = 0;
    while (acc >= 1000 / TICK_HZ && steps < MAX_STEPS_PER_CALLBACK) {
      stepRoom(room);
      acc -= 1000 / TICK_HZ;
      steps++;
      if (room.tick % SNAPSHOT_EVERY === 0) broadcast();
    }
  }, 4);

  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (alive.get(ws) === false) {
        ws.terminate();
        continue;
      }
      alive.set(ws, false);
      ws.ping();
    }
  }, HEARTBEAT_MS);
  heartbeat.unref();

  const sweeper = setInterval(() => {
    const now = Date.now();
    for (const [token, rec] of sessions) {
      if (rec.ws !== undefined || now <= rec.expiresAt) continue;
      dropSession(token, rec);
    }
    if (sessions.size > 4 * maxPlayers) {
      const idle = [...sessions.entries()].filter(([, rec]) => rec.ws === undefined).sort((a, b) => a[1].expiresAt - b[1].expiresAt);
      for (const [token, rec] of idle) {
        if (sessions.size <= 4 * maxPlayers) break;
        dropSession(token, rec);
      }
    }
  }, SWEEP_EVERY_MS);
  sweeper.unref();

  function commandLog(): FrozenLog {
    return {
      log: { ...cmdLog, events: cmdLog.events.map((e) => ({ ...e })) },
      finalTick: room.tick,
      finalSnapshot: snapshot(room),
    };
  }

  async function close(): Promise<void> {
    clearInterval(timer);
    clearInterval(heartbeat);
    clearInterval(sweeper);
    for (const ws of wss.clients) ws.terminate();
    clients.clear();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => http.close(() => resolve()));
  }

  return { port, close, commandLog };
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
