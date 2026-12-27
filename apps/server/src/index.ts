import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { pathToFileURL } from "node:url";
import { WebSocketServer, WebSocket } from "ws";
import {
  MAX_CHAT_LENGTH,
  PROTOCOL_VERSION,
  TICK_HZ,
  AREA_CONTENT,
  attack,
  creatureKind,
  isClientMessage,
  levelFor,
  reconcileProgress,
  setPlayerPower,
  statsForLevel,
  messageVersion,
  setDirection,
  snapshot,
  stepRoom,
  type Character,
  type CharacterId,
  type CombatStats,
  type EnemyState,
  type ErrorCode,
  type PlayerId,
  type RoomId,
  type ServerMessage,
  type Session,
  type Snapshot,
} from "@far-beyond-the-sun/engine";
import { record, type CommandLog } from "./command-log";
import {
  BOT_DECISION_TICKS,
  BOT_IDS,
  areaBotAction,
  botAttack,
  botInput,
  botReply,
  botSays,
  botWelcome,
  createBotWalk,
  hubBotDirection,
  type BotWalk,
} from "./bots";
import { InMemoryStore, SqliteStore, hashToken, type Store, type StoredSession } from "./store";
import {
  AREA_CAPACITY,
  AREA_ID,
  CHAT_HISTORY,
  HUB_CAPACITY,
  HUB_ID,
  createArea,
  createHub,
  groupOf,
  joinRoom,
  leaveRoom,
  maybeRotateRoomLog,
  roomInfo,
  stepArea,
  type AreaContent,
  type ChatLine,
  type Room,
} from "./rooms";

const SNAPSHOT_EVERY = 3; // 20 Hz at 60 Hz ticks
const MAX_INPUTS_PER_SECOND = 40;
const MAX_SOCIAL_PER_SECOND = 8;
const MAX_MESSAGE_BYTES = 64 * 1024;
const MAX_BUFFERED_BYTES = 1024 * 1024;
/** Before hello, one frame carrying more than this many characters is rejected before JSON.parse. */
const MAX_PRE_AUTH_MESSAGE_CHARS = 1024;
/** Before hello, one client address may send this many frames per second. */
const PRE_AUTH_MESSAGES_PER_SECOND = 20;
/** Fresh hellos (no token) one address may create per minute. */
const NEW_IDENTITIES_PER_MINUTE = 30;
const NEW_IDENTITY_WINDOW_MS = 60_000;
const DEFAULT_HELLO_TIMEOUT_MS = 5_000;
const DEFAULT_SESSION_TTL_MS = 30 * 60 * 1000;
/** Absolute lifetime: age caps a token even when it is kept warm by use. */
const DEFAULT_MAX_SESSION_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const SWEEP_EVERY_MS = 15_000;
const DEFAULT_MAX_CONNECTIONS = 256;
const DEFAULT_MAX_CONNECTIONS_PER_IP = 8;
const DEFAULT_MAX_MESSAGES_PER_SECOND = 120;
/** One-shot grace for a rotated-away token (not extended by reuse): the client stores the new one from `welcome`. */
const DEFAULT_TOKEN_GRACE_MS = 2 * 60 * 1000;
const HEARTBEAT_MS = 30_000;
const MAX_STEPS_PER_CALLBACK = 5;
const MAX_CATCH_UP_MS = 250;
/** How long an activity nobody is in stays resumable before it is retired. */

export interface StartOptions {
  port?: number;
  /** Interface to bind (default: HOST env or 127.0.0.1). */
  host?: string;
  /** Players in the hub and in the field area (each room caps separately). */
  maxPlayers?: number;
  /** Players in the field area; defaults to `AREA_CAPACITY`. */
  areaCapacity?: number;
  /** Field content (creature kinds, spawn points, respawn delay); tests shrink it. */
  areaContent?: AreaContent;
  /**
   * Companion bots spawned in the hub (at most `BOT_IDS.length`). They are
   * room members without sockets, characters or sessions: they do not count
   * against the hub's player capacity (they take field slots like anyone).
   * The dev server enables two; the library default is none so tests and
   * benches opt in explicitly.
   */
  botCount?: number;
  /** Exact allowed origins. Omitted: only this server's own localhost origins. */
  allowedOrigins?: string[];
  helloTimeoutMs?: number;
  sessionTtlMs?: number;
  /** Absolute session age cap, enforced at hello and in the sweep (rotation preserves age). */
  maxSessionAgeMs?: number;
  /** World-layer store (ADR 0003). Defaults to in-memory unless `dataFile` is set. */
  store?: Store;
  /** SQLite file for the durable store. Tests pass a temp path for restart coverage. */
  dataFile?: string;
  /** Total inbound socket cap (admission control against connection floods). */
  maxConnections?: number;
  /** Sockets one client address may hold. */
  maxConnectionsPerIp?: number;
  /**
   * Trusted reverse-proxy hops in front of this server (0: none). With N
   * trusted hops the client address is the Nth entry from the right of
   * `X-Forwarded-For` (appended by each proxy), never a client-supplied
   * value further left. Set it to the real proxy count: trusting one hop too
   * many lets a client forge its address and dodge the per-IP cap.
   */
  trustProxy?: number;
  /** Messages one socket may send per second (any content, any auth state). */
  maxMessagesPerSecond?: number;
  /** One-shot grace for a rotated-away token, so a client that lost `welcome` can recover. */
  tokenGraceMs?: number;
  /** Sweeper interval. Tests shorten it to exercise capacity eviction. */
  sweepIntervalMs?: number;
  /**
   * Measurement hook: one sample per fixed step covering the whole step
   * (every room's step, broadcast, log rotation and bot decisions), as wall
   * milliseconds and CPU milliseconds (user+system, so OS descheduling is
   * excluded but GC is not). Omitted in production; the load harness supplies
   * it. A throwing hook is swallowed: measuring must never break the world.
   */
  onTickTiming?: (wallMs: number, cpuMs: number) => void;
}

/** An immutable view of a room's command log, safe to replay after the server moves on. */
export interface FrozenLog {
  log: CommandLog;
  finalTick: number;
  finalSnapshot: Snapshot;
}

export interface RunningServer {
  port: number;
  /** The actual bound address (e.g. `127.0.0.1`). */
  host: string;
  close: () => Promise<void>;
  /** The hub by default; another room by id (the field area is `area-1`). */
  commandLog: (roomId?: RoomId) => FrozenLog | undefined;
}

interface SessionRecord {
  session: Session;
  ws?: WebSocket;
  expiresAt: number;
  /** Origin of this session chain; rotation keeps it (absolute lifetime). */
  createdAt: number;
  /**
   * Set by the sweeper when it revoked this session's stored row while its
   * socket was still open: the close handler then releases the runtime record
   * instead of touching a row that no longer exists.
   */
  revoked?: boolean;
  /**
   * Cached character stats, so applying power when the tick moves a player
   * needs no store read (ADR 0003: the loop does not touch the store).
   * Loaded at hello, updated after every award or loot change.
   */
  stats?: CombatStats;
}

const ARCHETYPES = [{ id: "spark" }];

interface RateWindow {
  start: number;
  count: number;
  /** Whether the over-limit error was already sent for this window. */
  warned: boolean;
}

export async function startServer(opts: StartOptions = {}): Promise<RunningServer> {
  const startedAt = Date.now();
  const envPort = process.env.PORT?.trim(); // "" must mean unset, not ephemeral 0
  const requestedPort = opts.port ?? Number(envPort ? envPort : 8787);
  if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) {
    throw new Error(`invalid port ${requestedPort}: set PORT to an integer between 0 and 65535`);
  }
  const envHost = process.env.HOST?.trim();
  const requestedHost = opts.host ?? (envHost ? envHost : "127.0.0.1");
  const maxPlayers = opts.maxPlayers ?? HUB_CAPACITY;
  const areaCapacity = opts.areaCapacity ?? AREA_CAPACITY;
  const botCount = Math.max(0, Math.min(Math.floor(opts.botCount ?? 0), BOT_IDS.length));
  const bots = new Set<PlayerId>(BOT_IDS.slice(0, botCount));
  const botWalks = new Map<PlayerId, BotWalk>();
  /**
   * Ephemeral group ids. Groups are room state that is never persisted, so
   * the 60 Hz loop must not touch the store for them (ADR 0003) - and with
   * companions, a group can now form inside the tick.
   */
  let nextGroupId = 0;
  const helloTimeoutMs = opts.helloTimeoutMs ?? DEFAULT_HELLO_TIMEOUT_MS;
  const sessionTtlMs = opts.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
  const maxSessionAgeMs = opts.maxSessionAgeMs ?? DEFAULT_MAX_SESSION_AGE_MS;
  const maxConnections = opts.maxConnections ?? DEFAULT_MAX_CONNECTIONS;
  const maxConnectionsPerIp = opts.maxConnectionsPerIp ?? DEFAULT_MAX_CONNECTIONS_PER_IP;
  const trustProxy = Math.max(0, Math.floor(opts.trustProxy ?? 0));
  const maxMessagesPerSecond = opts.maxMessagesPerSecond ?? DEFAULT_MAX_MESSAGES_PER_SECOND;
  const tokenGraceMs = opts.tokenGraceMs ?? DEFAULT_TOKEN_GRACE_MS;
  const sweepIntervalMs = opts.sweepIntervalMs ?? SWEEP_EVERY_MS;

  const hub = createHub();
  /** The one shared field map: persistent for the life of the process. */
  const area = createArea(AREA_ID, opts.areaContent ?? AREA_CONTENT);
  const rooms = new Map<RoomId, Room>([
    [hub.id, hub],
    [area.id, area],
  ]);
  // Companions are ordinary hub members from tick 0: their joins are the first
  // events in the hub log, so replay meets them exactly where the live room did.
  for (const bot of bots) {
    joinRoom(hub, bot);
    botWalks.set(bot, createBotWalk());
  }
  // Durable world layer (ADR 0003): characters, hashed sessions, id counters.
  // sessionByPlayer is only the live runtime index (socket binding); the store
  // is the durable truth and survives a restart when backed by SQLite.
  const store = opts.store ?? (opts.dataFile !== undefined ? new SqliteStore(opts.dataFile) : new InMemoryStore());
  const sessionByPlayer = new Map<PlayerId, SessionRecord>();
  const socketsByPlayer = new Map<PlayerId, WebSocket>();
  const clients = new Set<WebSocket>();
  const alive = new Map<WebSocket, boolean>();
  const acks = new Map<PlayerId, number>();
  const lastSeq = new Map<PlayerId, number>();
  const inputWindow = new Map<PlayerId, RateWindow>();
  /** Chat, group and room changes share a smaller budget than movement. */
  const socialWindow = new Map<PlayerId, RateWindow>();
  /** Per-address pre-auth message budget, before any hello. */
  const preAuthWindow = new Map<string, RateWindow>();
  /** Per-address budget for fresh identities (hellos without a token). */
  const identityWindow = new Map<string, RateWindow>();
  /** Sockets already refused by fail(): their frames are ignored until the close handshake ends. */
  const refused = new WeakSet<WebSocket>();
  /** Live sockets per normalized client address (admission control). */
  const connectionsByIp = new Map<string, number>();
  /** The address a socket was counted under, so close decrements exactly once. */
  const countedIp = new WeakMap<WebSocket, string>();
  let port = requestedPort;

  function capacity(room: Room): number {
    return room.kind === "hub" ? maxPlayers : areaCapacity;
  }

  /**
   * Members that count against a room's cap. Bots never shrink the hub's
   * player capacity (they are company, not occupants), but they do take a
   * field slot: they fight there like anyone else.
   */
  function occupancy(room: Room): number {
    if (room.kind !== "hub") return room.players.size;
    let humans = 0;
    for (const playerId of room.players) if (!bots.has(playerId)) humans++;
    return humans;
  }

  /** Whether `playerId` may be in `room`: members are never refused, only newcomers. */
  function hasSpace(room: Room, playerId: PlayerId): boolean {
    return room.players.has(playerId) || occupancy(room) < capacity(room);
  }

  /** Lowercase and unmap IPv4-in-IPv6 (`::ffff:127.0.0.1`), so one client is one key. */
  function normalizeAddress(address: string): string {
    const lower = address.trim().toLowerCase();
    return lower.startsWith("::ffff:") ? lower.slice("::ffff:".length) : lower;
  }

  /**
   * The client address for per-IP admission. With trusted proxies the header
   * chain is [socket peer, ...X-Forwarded-For right-to-left] and the first
   * entry that is not a trusted proxy is the client; entries left of it are
   * client-supplied and ignored (forging them changes nothing).
   */
  function clientAddress(remoteAddress: string | undefined, forwardedFor: string | string[] | undefined): string {
    const remote = normalizeAddress(remoteAddress ?? "unknown");
    if (trustProxy === 0) return remote;
    const header = Array.isArray(forwardedFor) ? forwardedFor.join(",") : (forwardedFor ?? "");
    const forwarded = header
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .reverse();
    const chain = [remote, ...forwarded];
    return normalizeAddress(chain[Math.min(trustProxy, chain.length - 1)]);
  }

  function originAllowed(origin: string | undefined): boolean {
    if (origin === undefined) return true; // non-browser client (tests, CLI)
    if (opts.allowedOrigins && opts.allowedOrigins.length > 0) return opts.allowedOrigins.includes(origin);
    // Exact origins only: this server, plus Vite's default dev origin.
    return (
      origin === `http://localhost:${port}` || origin === `http://127.0.0.1:${port}` || origin === "http://localhost:5173" || origin === "http://127.0.0.1:5173"
    );
  }

  const http: Server = createServer((req, res) => {
    const method = req.method ?? "GET";
    const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    if (pathname === "/health") {
      if (method !== "GET" && method !== "HEAD") {
        res.writeHead(405, { "content-type": "text/plain", allow: "GET, HEAD" });
        res.end("method not allowed: use GET or HEAD");
        return;
      }
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(method === "HEAD" ? undefined : "ok");
      return;
    }
    if (pathname === "/ready") {
      if (method !== "GET" && method !== "HEAD") {
        res.writeHead(405, { "content-type": "text/plain", allow: "GET, HEAD" });
        res.end("method not allowed: use GET or HEAD");
        return;
      }
      // Readiness: connection and runtime-session counts plus per-room
      // population (bots included in players, as in snapshots) without
      // touching the store.
      const body = JSON.stringify({
        ok: true,
        uptimeMs: Date.now() - startedAt,
        connections: clients.size,
        sessions: sessionByPlayer.size,
        rooms: [...rooms.values()].map((room) => ({
          id: room.id,
          kind: room.kind,
          players: room.players.size,
          enemies: room.world.enemies.size,
          tick: room.world.tick,
        })),
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(method === "HEAD" ? undefined : body);
      return;
    }
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found: this process speaks WebSocket only; the client is a separate static build");
  });

  const wss = new WebSocketServer({ server: http, maxPayload: MAX_MESSAGE_BYTES, path: "/" });

  function sendPayload(ws: WebSocket, payload: string): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    if (ws.bufferedAmount > MAX_BUFFERED_BYTES) {
      ws.terminate();
      return;
    }
    ws.send(payload);
  }

  function send(ws: WebSocket, msg: ServerMessage): void {
    sendPayload(ws, JSON.stringify(msg));
  }

  function sendError(ws: WebSocket, code: ErrorCode, message: string): void {
    send(ws, { v: PROTOCOL_VERSION, t: "error", code, message });
  }

  /** Report a protocol failure and end the connection; the close handler does the cleanup. */
  function fail(ws: WebSocket, code: ErrorCode, message: string): void {
    // Mark first: the close handshake can take up to 30 s, during which the
    // message listener must ignore every buffered frame from this socket.
    refused.add(ws);
    sendError(ws, code, message);
    ws.close(1008, code);
  }

  /**
   * One fixed-window budget. Returns "ok" while inside the budget,
   * "limited" on the first over-limit message of a window, and
   * "already_limited" on further excess messages (so the caller replies once,
   * not once per dropped frame, which would itself be an error loop).
   */
  function windowLimited(windows: Map<string, RateWindow>, key: string, max: number, windowMs = 1000): "ok" | "limited" | "already_limited" {
    const now = Date.now();
    const win = windows.get(key);
    if (!win || now - win.start > windowMs) {
      windows.set(key, { start: now, count: 1, warned: false });
      return "ok";
    }
    win.count++;
    if (win.count <= max) return "ok";
    if (win.warned) return "already_limited";
    win.warned = true;
    return "limited";
  }

  /**
   * Writes the tick must not perform inline (ADR 0003: the 60 Hz loop never
   * touches the store). While `inTick` is set, the activity-finish award
   * transaction and room-move session touches queue here; the timer flushes
   * them after the step batch, still in the same callback, so no socket
   * handler can observe the gap. The store is synchronous SQLite, so this is
   * ordering, not offloading — and reads in the tick (loading characters to
   * award xp, inside the award transaction) remain until a character cache
   * exists. Outside the tick both paths run immediately.
   */
  const deferredWrites: Array<() => void> = [];
  let inTick = false;

  function touchSessionDuringTick(tokenHash: string, expiresAt: number, roomId: Session["roomId"]): void {
    if (inTick) deferredWrites.push(() => store.touchSession(tokenHash, expiresAt, roomId));
    else store.touchSession(tokenHash, expiresAt, roomId);
  }

  function flushDeferredWrites(): void {
    // One failing write (disk full, locked store) must not drop the writes
    // queued behind it or escape the timer callback and crash every room.
    for (const write of deferredWrites.splice(0)) {
      try {
        write();
      } catch (error) {
        console.error(`deferred store write failed: ${String(error)}`);
      }
    }
  }

  function dropSession(rec: SessionRecord): void {
    store.transaction(() => {
      store.revokeSession(hashToken(rec.session.token));
      store.deleteCharacter(rec.session.characterId);
    });
    forgetDeparted(rec.session.playerId);
    if (sessionByPlayer.get(rec.session.playerId) === rec) sessionByPlayer.delete(rec.session.playerId);
  }

  /**
   * A dropped identity must not leave a kept field state behind: the id could
   * be allocated again after a counter reset and would otherwise restore
   * another player's hp/position.
   */
  function forgetDeparted(playerId: PlayerId): void {
    for (const room of rooms.values()) room.departed.delete(playerId);
  }

  /** A character with no xp, level or items holds no progression worth keeping. */
  function isNeverPlayed(character: Character | undefined): boolean {
    return !character || (character.xp === 0 && character.level <= 1 && character.items.length === 0);
  }

  /**
   * Whether expiry/eviction may delete this character whole. A row written by
   * a newer server is never "never played": it cannot be read by this version
   * and must survive untouched until that server returns.
   */
  function characterNeverPlayed(characterId: CharacterId): boolean {
    if (store.characterState(characterId) === "future") return false;
    return isNeverPlayed(store.loadCharacter(characterId));
  }

  /**
   * One listing, indexed: characterId -> the stored token hashes that
   * reference it. A sweep passes one index through every drop instead of
   * re-listing (and JSON-parsing every row) per dropped session.
   */
  function sessionTokensByCharacter(sessions: Array<StoredSession & { tokenHash: string }>): Map<CharacterId, Set<string>> {
    const byCharacter = new Map<CharacterId, Set<string>>();
    for (const stored of sessions) {
      const tokens = byCharacter.get(stored.session.characterId);
      if (tokens) tokens.add(stored.tokenHash);
      else byCharacter.set(stored.session.characterId, new Set([stored.tokenHash]));
    }
    return byCharacter;
  }

  /**
   * Sweeper/hello path: the session may exist only in the store (after a restart).
   * Expiry and capacity eviction revoke the credential; a character **with
   * progression** survives untouched (ADR 0003: a restart must not lower a
   * level or remove an owned item) — unreachable until an account/recovery
   * path exists, but never destroyed by a timer. A never-played identity is
   * deleted whole instead, so anonymous hello spam cannot accumulate durable
   * rows forever or evict real players' credentials ahead of its own.
   *
   * `references` is the caller's listing index (see `sessionTokensByCharacter`);
   * it is kept in step by removing the dropped token, so a sweep's later drops
   * see exactly what a fresh listing would. Omitted, one listing is taken.
   */
  function dropStoredSession(
    tokenHash: string,
    playerId: PlayerId,
    characterId: CharacterId,
    references: Map<CharacterId, Set<string>> = sessionTokensByCharacter(store.listSessions()),
  ): void {
    // A token in its rotation grace window shares its character with the
    // rotated session: deleting the character for one row would break the
    // other, possibly live, session.
    const tokens = references.get(characterId);
    const referencedElsewhere = tokens !== undefined && tokens.size - (tokens.has(tokenHash) ? 1 : 0) > 0;
    if (!referencedElsewhere && characterNeverPlayed(characterId)) {
      store.transaction(() => {
        store.revokeSession(tokenHash);
        store.deleteCharacter(characterId);
      });
    } else {
      store.revokeSession(tokenHash);
    }
    tokens?.delete(tokenHash); // the row is gone: keep the index exact
    // Only forget the kept field state when this was the player's last stored
    // session: a rotated-away grace row expires while the current token row is
    // still valid, and forgetting then would let the next reconnect heal.
    if (!referencedElsewhere) forgetDeparted(playerId);
    const live = sessionByPlayer.get(playerId);
    if (live && live.ws === undefined) sessionByPlayer.delete(playerId);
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
      stats: statsForLevel(1),
    };
  }

  /** Give a just-joined room player its character's power (from the cached stats). */
  function applyPower(room: Room, rec: SessionRecord, options: { heal?: boolean } = {}): void {
    const stats = rec.stats;
    if (!stats) return;
    const heal = options.heal !== false;
    if (!setPlayerPower(room.world, rec.session.playerId, { maxHp: stats.hp, damage: stats.damage }, { heal })) return;
    // The log must carry power too: a join after the checkpoint would replay
    // with default stats, and since melee damage against enemies comes from
    // the character, the replayed fight would diverge from the live one.
    record(room.log, { tick: room.world.tick, type: "power", player: rec.session.playerId, maxHp: stats.hp, damage: stats.damage, heal });
  }

  /**
   * Award a creature kill: xp to the killer's character, then (only after the
   * store commit) the audit event and the client's xp message. A bot or a
   * player without a live character has nothing to award; the kill still
   * happened in the world.
   */
  function awardKill(room: Room, playerId: PlayerId, enemy: EnemyState): void {
    const kind = room.area ? creatureKind(room.area.content, enemy.kind) : undefined;
    if (!kind || kind.xp <= 0) return;
    const rec = sessionByPlayer.get(playerId);
    if (!rec) return;
    let character: Character | undefined;
    let leveledUp = false;
    let missing = false;
    // Bounded retry: the killing blow already removed the creature, so one
    // transient store failure must not silently eat the award. The store
    // transaction rolls back as a whole, so retrying cannot double-credit.
    let lastError: unknown;
    for (let attempt = 0; attempt < 3 && character === undefined && !missing; attempt++) {
      try {
        character = store.transaction(() => {
          const character = store.loadCharacter(rec.session.characterId);
          if (!character) {
            missing = true; // retrying cannot conjure a character: stop
            return undefined;
          }
          // A level earned under an older curve is not lost when xp is awarded.
          const progress = reconcileProgress(character.xp, character.level);
          character.xp = progress.xp;
          character.level = progress.level;
          character.stats = progress.stats;
          character.xp += kind.xp;
          leveledUp = levelFor(character.xp) !== progress.level;
          character.level = levelFor(character.xp);
          character.stats = statsForLevel(character.level); // level changes real power
          store.saveCharacter(character);
          return character;
        });
      } catch (error) {
        lastError = error;
      }
    }
    if (!character) {
      if (missing) {
        console.error(`kill award skipped: character ${rec.session.characterId} is missing`);
      } else {
        console.error(`kill award failed after retries: ${String(lastError)}`);
      }
      // The kill happened in the world, but no xp was awarded: the audit event
      // records xp 0 rather than claiming a reward that was never credited.
      record(room.log, { tick: room.world.tick, type: "kill", player: playerId, enemy: enemy.id, xp: 0 });
      return;
    }
    rec.stats = character.stats;
    if (leveledUp) {
      // The field can run indefinitely, so a level-up must change combat power
      // HERE, not only on the next room move/reconnect. applyPower also logs
      // the power event, so replay reproduces the new damage from this tick.
      // Gated on the level actually changing: applyPower full-heals via
      // setPlayerPower, and an ordinary kill must not heal at all.
      applyPower(room, rec);
    }
    record(room.log, { tick: room.world.tick, type: "kill", player: playerId, enemy: enemy.id, xp: kind.xp });
    const ws = socketsByPlayer.get(playerId);
    if (ws) send(ws, { v: PROTOCOL_VERSION, t: "xp", gained: kind.xp, xp: character.xp, level: character.level });
  }

  function sendRoom(ws: WebSocket, room: Room): void {
    send(ws, { v: PROTOCOL_VERSION, t: "room", room: roomInfo(room), tick: room.world.tick, snapshot: snapshot(room.world) });
  }

  /** The room's recent chat, replayed to a client that just entered it (join or room change). */
  function sendChatHistory(ws: WebSocket, room: Room): void {
    for (const line of room.chat) send(ws, { v: PROTOCOL_VERSION, t: "chat", from: line.from, text: line.text, tick: line.tick });
  }

  function broadcastRoomInfo(room: Room, except?: PlayerId): void {
    for (const playerId of room.players) {
      if (playerId === except) continue;
      const ws = socketsByPlayer.get(playerId);
      if (ws) sendRoom(ws, room);
    }
  }

  function broadcastSnapshot(room: Room): void {
    const snap = snapshot(room.world);
    const ack: Record<PlayerId, number> = {};
    for (const playerId of room.players) ack[playerId] = acks.get(playerId) ?? 0;
    // One serialization per room: every member receives the identical payload,
    // and the 20 Hz broadcast is the tick's largest allocation source.
    const payload = JSON.stringify({ v: PROTOCOL_VERSION, t: "snapshot", tick: snap.tick, players: snap.players, enemies: snap.enemies, ack });
    for (const playerId of room.players) {
      const ws = socketsByPlayer.get(playerId);
      if (ws) sendPayload(ws, payload);
    }
  }

  /** Move one session between rooms; the room state and the session follow. */
  function moveTo(rec: SessionRecord, target: Room): void {
    const current = rooms.get(rec.session.roomId);
    if (current === target) return;
    if (current) leaveRoom(current, rec.session.playerId);
    rec.session.roomId = target.id;
    touchSessionDuringTick(hashToken(rec.session.token), rec.expiresAt, target.id);
    joinRoom(target, rec.session.playerId);
    applyPower(target, rec);
    // applyPower full-heals via setPlayerPower. That is intentional for
    // power/reconciliation and replay; in the passive field there is no
    // damage, but for damaging content a room move resets HP. Design
    // decision for the briarback line, not a bug in this slice.
    if (rec.ws) {
      sendRoom(rec.ws, target);
      // The client clears chat on a room change: replay the destination's
      // history or the hub's earlier lines silently disappear on return.
      sendChatHistory(rec.ws, target);
    }
    if (current) broadcastRoomInfo(current);
    broadcastRoomInfo(target);
  }

  /** The room a bot is in (bots have no session to ask). */
  function roomWithBot(bot: PlayerId): Room | undefined {
    for (const room of rooms.values()) if (room.players.has(bot)) return room;
    return undefined;
  }

  /** Companions do not farm an empty field: once no human is left there, they come home (they hold no hub slot). */
  function sendBotsHomeIfFieldEmpty(): void {
    if ([...area.players].some((member) => !bots.has(member))) return;
    for (const bot of bots) if (area.players.has(bot)) moveBotTo(bot, hub);
  }

  /**
   * Move one bot between rooms. Its join/leave are recorded in both rooms'
   * logs, so replay follows it exactly like a player; it has no session,
   * socket or character to carry. The hub walk state resets: the bot's cached
   * last direction belonged to the room it left, and reusing it would make
   * the hub bot skip its first move after coming home.
   */
  function moveBotTo(bot: PlayerId, target: Room): void {
    const current = roomWithBot(bot);
    if (current === target) return;
    if (current) leaveRoom(current, bot);
    joinRoom(target, bot);
    botWalks.set(bot, createBotWalk());
    if (current) broadcastRoomInfo(current);
    broadcastRoomInfo(target);
  }

  /** A log with its mutable payloads (spawns, restore states, checkpoint rows) copied. */
  function copyLog(log: CommandLog): CommandLog {
    return {
      ...log,
      events: log.events.map((e) =>
        e.type === "activity_created" && e.enemies
          ? { ...e, enemies: e.enemies.map((enemy) => ({ ...enemy })) }
          : e.type === "spawn"
            ? { ...e, enemy: { ...e.enemy } }
            : e.type === "restore"
              ? { ...e, state: { ...e.state } }
              : { ...e },
      ),
      base: {
        ...log.base,
        players: log.base.players.map((p) => ({ ...p })),
        enemies: log.base.enemies?.map((e) => ({ ...e })),
      },
    };
  }

  function freezeRoomLog(room: Room): FrozenLog {
    return { log: copyLog(room.log), finalTick: room.world.tick, finalSnapshot: snapshot(room.world) };
  }

  /**
   * One tick of companion behaviour, after the broadcast: every world command
   * a bot issues is recorded at this tick and replayed after the same
   * broadcast, which is what keeps live and replay hashes equal.
   */
  function stepBots(): void {
    if (bots.size === 0) return;
    for (const room of rooms.values()) {
      if (room.kind === "hub") stepHubBots(room);
      else stepAreaBots(room);
    }
  }

  function stepHubBots(room: Room): void {
    // A bot answers one pending invite per tick: grouping with a companion
    // never waits for a second human.
    for (const bot of bots) {
      if (!room.players.has(bot)) continue;
      const inviters = room.invites.get(bot);
      if (!inviters || inviters.size === 0) continue;
      const from = [...inviters].sort()[0];
      if (acceptGroup(room, bot, from) === undefined) broadcastRoomInfo(room);
      else {
        inviters.delete(from);
        if (inviters.size === 0) room.invites.delete(bot);
      }
    }
    if (room.world.tick % BOT_DECISION_TICKS !== 0) return;
    for (const bot of bots) {
      if (!room.players.has(bot)) continue;
      const walk = botWalks.get(bot);
      if (!walk) continue;
      const direction = hubBotDirection(room.world, bot, walk, room.world.tick);
      if (!direction || (direction.dx === walk.lastDx && direction.dy === walk.lastDy)) continue;
      if (botInput(room, bot, direction.dx, direction.dy)) {
        walk.lastDx = direction.dx;
        walk.lastDy = direction.dy;
      }
    }
  }

  function stepAreaBots(room: Room): void {
    if (room.world.tick % BOT_DECISION_TICKS !== 0) return;
    for (const bot of bots) {
      if (!room.players.has(bot)) continue;
      const action = areaBotAction(room, bot);
      if (!action) continue;
      if (action.direction) botInput(room, bot, action.direction.dx, action.direction.dy);
      if (action.attack) botAttack(room, bot, action.attack);
    }
  }

  /** Deliver one chat line to every connected member (bots have no socket and are skipped). */
  function broadcastChat(room: Room, line: ChatLine): void {
    for (const member of room.players) {
      const memberWs = socketsByPlayer.get(member);
      if (memberWs) send(memberWs, { v: PROTOCOL_VERSION, t: "chat", from: line.from, text: line.text, tick: line.tick });
    }
  }

  /** The bots present in a room, sorted, so a speaker choice is deterministic. */
  function botsIn(room: Room): PlayerId[] {
    return [...bots].filter((bot) => room.players.has(bot)).sort();
  }

  function handleChat(playerId: PlayerId, text: string): void {
    const rec = sessionByPlayer.get(playerId);
    const room = rec ? rooms.get(rec.session.roomId) : undefined;
    if (!room) return;
    const trimmed = text.trim();
    if (!trimmed) return;
    const line: ChatLine = { from: playerId, text: trimmed.slice(0, MAX_CHAT_LENGTH), tick: room.world.tick };
    room.chat.push(line);
    if (room.chat.length > CHAT_HISTORY) room.chat.shift();
    record(room.log, { tick: line.tick, type: "chat", player: playerId, text: line.text });
    broadcastChat(room, line);
    // Companions answer what they can act on in any room, with room-appropriate
    // replies; the speaker alternates by tick. Unactionable chat stays unanswered.
    const present = botsIn(room);
    if (present.length === 0) return;
    const speaker = present[line.tick % present.length];
    const reply = botReply(line.text, speaker, playerId, room.kind);
    if (reply) broadcastChat(room, botSays(room, speaker, reply));
  }

  function handleGroup(ws: WebSocket, playerId: PlayerId, other: PlayerId): void {
    const rec = sessionByPlayer.get(playerId);
    const room = rec ? rooms.get(rec.session.roomId) : undefined;
    if (!room || room.kind !== "hub") {
      sendError(ws, "bad_input", "grouping only happens in the hub");
      return;
    }
    if (other === playerId || !room.players.has(other)) {
      sendError(ws, "bad_input", "that player is not in this room");
      return;
    }
    if (groupOf(room, playerId)?.has(other)) return; // already together
    const merged = new Set([...(groupOf(room, playerId) ?? [playerId]), ...(groupOf(room, other) ?? [other])]);
    if (merged.size > areaCapacity) {
      sendError(ws, "bad_input", `a group holds at most ${areaCapacity}`);
      return;
    }
    let inviters = room.invites.get(other);
    if (!inviters) room.invites.set(other, (inviters = new Set()));
    if (inviters.has(playerId)) return;
    inviters.add(playerId);
    record(room.log, { tick: room.world.tick, type: "group", player: playerId, with: other });
    broadcastRoomInfo(room);
  }

  /**
   * Merge the accepting player into the inviter's group. Returns an error
   * message with nothing changed, or undefined on success; the caller
   * broadcasts the new room info.
   */
  function acceptGroup(room: Room, playerId: PlayerId, from: PlayerId): string | undefined {
    const inviters = room.invites.get(playerId);
    if (!inviters || !inviters.has(from) || !room.players.has(from)) return "no such invite";
    const mine = groupOf(room, playerId);
    const theirs = groupOf(room, from);
    const merged = new Set([...(mine ?? [playerId]), ...(theirs ?? [from])]);
    if (merged.size > areaCapacity) return `a group holds at most ${areaCapacity}`;
    inviters.delete(from);
    if (inviters.size === 0) room.invites.delete(playerId);

    if (theirs) {
      theirs.add(playerId);
      if (mine && mine !== theirs) {
        for (const member of mine) theirs.add(member);
        for (const [groupId, members] of room.groups) if (members === mine) room.groups.delete(groupId);
      }
    } else if (mine) {
      mine.add(from);
    } else {
      room.groups.set(`g_${++nextGroupId}`, new Set([playerId, from]));
    }
    // The group is together now: drop invites inside it.
    const now = groupOf(room, playerId) ?? new Set([playerId, from]);
    for (const [target, froms] of room.invites) {
      if (!now.has(target)) continue;
      for (const inviter of froms) if (now.has(inviter)) froms.delete(inviter);
      if (froms.size === 0) room.invites.delete(target);
    }
    record(room.log, { tick: room.world.tick, type: "group_accept", player: playerId, from });
    return undefined;
  }

  /** A group only forms when the invited player accepts: nobody is moved without consent. */
  function handleGroupAccept(ws: WebSocket, playerId: PlayerId, from: PlayerId): void {
    const rec = sessionByPlayer.get(playerId);
    const room = rec ? rooms.get(rec.session.roomId) : undefined;
    if (!room || room.kind !== "hub") {
      sendError(ws, "bad_input", "grouping only happens in the hub");
      return;
    }
    const error = acceptGroup(room, playerId, from);
    if (error) {
      sendError(ws, "bad_input", error);
      return;
    }
    broadcastRoomInfo(room);
  }

  function handleGroupDecline(ws: WebSocket, playerId: PlayerId, from: PlayerId): void {
    const rec = sessionByPlayer.get(playerId);
    const room = rec ? rooms.get(rec.session.roomId) : undefined;
    if (!room || room.kind !== "hub") {
      sendError(ws, "bad_input", "grouping only happens in the hub");
      return;
    }
    const inviters = room.invites.get(playerId);
    if (!inviters || !inviters.has(from)) {
      sendError(ws, "bad_input", "no such invite");
      return;
    }
    inviters.delete(from);
    if (inviters.size === 0) room.invites.delete(playerId);
    record(room.log, { tick: room.world.tick, type: "group_decline", player: playerId, from });
    broadcastRoomInfo(room);
  }

  /**
   * Enter the field from the hub: you and your group (companions included)
   * move together. The field is shared and persistent, so this is a room
   * move, not the start of a round. The group travels with you, so a group
   * returns together too (see handleReturn).
   */
  function handleEnter(ws: WebSocket, playerId: PlayerId): void {
    const rec = sessionByPlayer.get(playerId);
    const room = rec ? rooms.get(rec.session.roomId) : undefined;
    if (!rec || !room || room.kind !== "hub") {
      sendError(ws, "bad_input", "enter the field from the hub");
      return;
    }
    const group = groupOf(room, playerId);
    const members = group ? [...group].sort() : [playerId];
    if (area.players.size + members.length > capacity(area)) {
      sendError(ws, "room_full", "the field is full");
      return;
    }
    for (const member of members) {
      if (bots.has(member)) {
        moveBotTo(member, area);
      } else {
        const memberRec = sessionByPlayer.get(member);
        if (memberRec) moveTo(memberRec, area);
      }
      // One audit event per member, not just the initiator. Replay ignores
      // enter, but the audit should reflect the whole group's move.
      record(room.log, { tick: room.world.tick, type: "enter", player: member, target: area.id });
    }
    if (group) {
      for (const [groupId, membersOfGroup] of room.groups) if (membersOfGroup === group) room.groups.delete(groupId);
      // Carry the group into the field: groups are per-room state, and the
      // return handler stays symmetric with enter only if the group exists
      // where the players are.
      area.groups.set(`g_${++nextGroupId}`, new Set(members));
      broadcastRoomInfo(room);
      broadcastRoomInfo(area);
    }
  }

  /**
   * Return to the hub from the field; the hub's own capacity decides whether
   * you may. Symmetric with handleEnter: if you are in a group, every member
   * (companions included) needs a hub seat and moves together, then the group
   * is dissolved.
   */
  function handleReturn(ws: WebSocket, playerId: PlayerId): void {
    const rec = sessionByPlayer.get(playerId);
    const room = rec ? rooms.get(rec.session.roomId) : undefined;
    if (!rec || !room || room.kind !== "area") {
      sendError(ws, "bad_input", "return from the field");
      return;
    }
    const group = groupOf(room, playerId);
    if (group) {
      const members = [...group].sort();
      // Bots hold no hub seat (occupancy excludes them, like capacity does).
      const humans = members.filter((member) => !bots.has(member)).length;
      if (occupancy(hub) + humans > capacity(hub)) {
        sendError(ws, "room_full", "the hub is full");
        return;
      }
      for (const member of members) {
        if (bots.has(member)) {
          moveBotTo(member, hub);
        } else {
          const memberRec = sessionByPlayer.get(member);
          if (memberRec) moveTo(memberRec, hub);
        }
      }
      for (const [groupId, membersOfGroup] of room.groups) if (membersOfGroup === group) room.groups.delete(groupId);
      broadcastRoomInfo(room);
      sendBotsHomeIfFieldEmpty();
      return;
    }
    if (!hasSpace(hub, playerId)) {
      sendError(ws, "room_full", "the hub is full");
      return;
    }
    moveTo(rec, hub);
    sendBotsHomeIfFieldEmpty();
  }

  function handleHello(ws: WebSocket, token: string | undefined): { rec: SessionRecord; resumed: boolean } | undefined {
    let rec: SessionRecord | undefined;
    if (token === undefined) {
      // Character, counters and session are one identity: they commit
      // together or not at all, never as an orphaned half.
      rec = store.transaction(() => {
        const playerN = store.nextId("player");
        const characterN = store.nextId("character");
        const created: SessionRecord = {
          session: {
            token: randomBytes(32).toString("base64url"),
            playerId: `p_${playerN}`,
            characterId: `c_${characterN}`,
            roomId: HUB_ID,
          },
          expiresAt: Date.now() + sessionTtlMs,
          createdAt: Date.now(),
        };
        store.saveCharacter(createCharacter(created.session.characterId, characterN));
        store.createSession(hashToken(created.session.token), created.session, created.expiresAt, created.createdAt);
        return created;
      });
      sessionByPlayer.set(rec.session.playerId, rec);
    } else {
      const stored = store.findSession(hashToken(token));
      if (!stored) {
        fail(ws, "invalid_token", "unknown token");
        return undefined;
      }
      const live = sessionByPlayer.get(stored.session.playerId);
      // Expiry is bypassed only for the token of a live connection: any other
      // row (a rotated-away grace token included) dies at its own expiry even
      // while the owner is online, or a leaked token would never die.
      const presentedIsLiveToken = live?.session.token === token && live.ws !== undefined;
      if (!presentedIsLiveToken && Date.now() > stored.expiresAt) {
        dropStoredSession(hashToken(token), stored.session.playerId, stored.session.characterId);
        fail(ws, "token_expired", "the session expired; reconnect without a token");
        return undefined;
      }
      // Absolute age cap: sliding expiry alone lets a used token live forever.
      if (!presentedIsLiveToken && Date.now() - stored.createdAt > maxSessionAgeMs) {
        dropStoredSession(hashToken(token), stored.session.playerId, stored.session.characterId);
        fail(ws, "token_expired", "the session is too old; reconnect without a token");
        return undefined;
      }
      // Check the character before anything rotates: a session whose
      // character is gone can never be used (e.g. the row was quarantined as
      // corrupt), so answer invalid_token now and leave no grace row behind.
      // A row from a newer server is the exception: keep the session and the
      // character untouched and tell the client to update.
      if (!store.loadCharacter(stored.session.characterId)) {
        if (store.characterState(stored.session.characterId) === "future") {
          fail(ws, "server_outdated", "this character was saved by a newer server version; update and retry");
          return undefined;
        }
        store.revokeSession(hashToken(token));
        forgetDeparted(stored.session.playerId);
        if (live && live.ws === undefined) sessionByPlayer.delete(stored.session.playerId);
        fail(ws, "invalid_token", "session has no character");
        return undefined;
      }
      // Grace resume is a recovery path for an owner that is offline. While a
      // live connection owns the session, the holder of a rotated-away token
      // must not take it over: binding it would evict the owner and `welcome`
      // would hand the current token to the old one's holder. Refuse before any
      // store write or socket bind; only the presenting socket is closed.
      if (live?.ws !== undefined && live.session.token !== token) {
        sendError(ws, "session_replaced", "another connection owns this session");
        ws.close(4001, "session_replaced");
        return undefined;
      }
      // Rehydrate the runtime record (the presented token is the plaintext).
      rec = live ?? { session: { ...stored.session, token }, expiresAt: stored.expiresAt, createdAt: stored.createdAt };
      if (!live) sessionByPlayer.set(stored.session.playerId, rec);
    }

    const playerId = rec.session.playerId;
    if (!rooms.has(rec.session.roomId)) rec.session.roomId = HUB_ID;
    let room = rooms.get(rec.session.roomId)!;
    // An existing member is never refused: a room can be at capacity after
    // players return from an activity, and their own reconnect must still work.
    if (!hasSpace(room, playerId)) {
      if (room.kind === "area" && hasSpace(hub, playerId)) {
        // The remembered field is full but the hub has a seat: bring the
        // reconnecting player home instead of stranding them. Any kept field
        // state must not linger to resurrect them later.
        room.departed.delete(playerId);
        rec.session.roomId = HUB_ID;
        room = hub;
      } else {
        if (token === undefined) dropSession(rec); // do not leak a never-used identity
        fail(ws, "room_full", "room is full");
        return undefined;
      }
    }

    // The store write happens before the socket is bound: if it throws, the
    // session must stay unbound so the sweeper can still expire it. Binding
    // first (the old order) leaked a session chained to a dead socket forever
    // when touchSession failed, because the close handler then returned early.
    //
    // The token rotates on resume, atomically: a leaked bearer token dies once
    // its grace window passes after the owner reconnects, instead of staying
    // valid forever on a sliding expiry. The presented token keeps a short,
    // one-shot grace window (never extended by reuse), so a client that lost
    // the `welcome` carrying the new token can recover within it: resuming
    // with a grace token does not rotate again, and `welcome` carries the
    // current token, which the client stores.
    const expiresAt = Date.now() + sessionTtlMs;
    rec.expiresAt = expiresAt;
    if (token !== undefined) {
      const previous = rec.session;
      if (previous.token === token) {
        const rotated: Session = { ...previous, token: randomBytes(32).toString("base64url") };
        store.transaction(() => {
          store.touchSession(hashToken(token), Date.now() + tokenGraceMs, previous.roomId);
          store.createSession(hashToken(rotated.token), rotated, expiresAt, rec.createdAt);
        });
        rec.session = rotated;
      }
      // Else the presented token is an older one in its grace window: no
      // rotation (each resume would add another row), and no grace extension.
      else store.touchSession(hashToken(rec.session.token), expiresAt, rec.session.roomId);
    } else {
      // Fresh identity: its session was just created with the same expiry.
      store.touchSession(hashToken(rec.session.token), expiresAt, rec.session.roomId);
    }
    if (rec.ws && rec.ws !== ws) {
      const old = rec.ws;
      rec.ws = ws; // bind before telling the old socket: its close handler must see a new owner
      sendError(old, "session_replaced", "another connection resumed this session");
      old.close(4001, "session_replaced");
    }
    rec.ws = ws;
    socketsByPlayer.set(playerId, ws);
    const resumed = room.players.has(playerId) || room.departed.has(playerId);
    joinRoom(room, playerId);
    if (resumed) {
      // A resumed session may still carry the previous connection's direction,
      // and a fresh idle client sends nothing to stop it. Stop the character
      // and log the stop so replay reproduces it.
      setDirection(room.world, playerId, 0, 0);
      record(room.log, { tick: room.world.tick, type: "input", player: playerId, seq: 0, dx: 0, dy: 0 });
    }
    acks.set(playerId, 0);
    lastSeq.set(playerId, 0);
    // inputWindow/socialWindow are deliberately NOT reset on hello/reconnect:
    // otherwise a client could reconnect to get a fresh per-second budget.
    // Stale entries are pruned by the sweeper.
    return { rec, resumed };
  }

  wss.on("connection", (ws, req) => {
    ws.on("error", () => {
      // Nothing to do here: the 'close' event that follows does the cleanup.
      // Registered first so a socket rejected below can never emit unhandled.
    });
    const address = clientAddress(req.socket.remoteAddress, req.headers["x-forwarded-for"]);
    if (clients.size >= maxConnections) {
      // Admission control: shed load before timers or store writes can pile up.
      try {
        ws.close(1013, "server full");
      } catch {
        // Already closing.
      }
      return;
    }
    if ((connectionsByIp.get(address) ?? 0) >= maxConnectionsPerIp) {
      // One address cannot hold the whole server (behind the proxy every
      // player shares the proxy's address, so trustProxy must be set).
      try {
        ws.close(1013, "too many connections from this address");
      } catch {
        // Already closing.
      }
      return;
    }
    // Account every upgraded socket BEFORE the origin check: an origin-rejected
    // socket still consumes an admission slot until it closes (and the close
    // listener below frees it exactly once), so it cannot linger outside the
    // maxConnections/maxConnectionsPerIp accounting during ws's close timeout.
    clients.add(ws);
    connectionsByIp.set(address, (connectionsByIp.get(address) ?? 0) + 1);
    countedIp.set(ws, address);
    alive.set(ws, true);
    ws.on("close", () => {
      clients.delete(ws);
      alive.delete(ws);
      const counted = countedIp.get(ws);
      if (counted !== undefined) {
        countedIp.delete(ws);
        const left = (connectionsByIp.get(counted) ?? 1) - 1;
        if (left <= 0) connectionsByIp.delete(counted);
        else connectionsByIp.set(counted, left);
      }
    });
    if (!originAllowed(req.headers.origin)) {
      fail(ws, "origin", "origin not allowed");
      return;
    }
    let sessionRecord: SessionRecord | undefined;
    let playerId: PlayerId | undefined;
    let messageWindow = { start: performance.now(), count: 0 };

    ws.on("pong", () => alive.set(ws, true));

    const helloTimer = setTimeout(() => {
      if (playerId === undefined) fail(ws, "hello_timeout", "no hello within the deadline");
    }, helloTimeoutMs);
    helloTimer.unref();

    ws.on("message", (data, isBinary) => {
      // A refused socket or one already closing must ignore frames: the close
      // handshake can take up to 30 s (Windows), and processing buffered
      // frames after a version/not_authenticated/invalid_token/hello_timeout
      // failure would let the client keep acting on a rejected socket.
      if (refused.has(ws) || ws.readyState !== WebSocket.OPEN) return;
      // Per-socket budget before parsing: malformed-frame floods cost CPU and
      // each used to earn an error reply, with no auth needed to sustain them.
      const now = performance.now();
      if (now - messageWindow.start > 1000) messageWindow = { start: now, count: 0 };
      if (++messageWindow.count > maxMessagesPerSecond) {
        fail(ws, "bad_message", "message rate exceeded");
        return;
      }
      if (isBinary) {
        // The protocol is text JSON only; a binary frame is refused before
        // any decoding or parsing, but the per-socket rate check still ran first.
        fail(ws, "bad_message", "text frames only");
        return;
      }
      const raw = data.toString();
      if (playerId === undefined) {
        // Pre-auth abuse bounds: one address must not be able to drive the
        // server's JSON.parse or keep huge frames in flight before hello.
        if (raw.length > MAX_PRE_AUTH_MESSAGE_CHARS) {
          fail(ws, "bad_message", "message too long before hello");
          return;
        }
        if (windowLimited(preAuthWindow, address, PRE_AUTH_MESSAGES_PER_SECOND) !== "ok") {
          fail(ws, "bad_message", "too many messages before hello");
          return;
        }
      }
      try {
        handleMessage(raw);
      } catch (error) {
        // One bad frame or store error must never escape the listener and
        // take the whole server down.
        console.error(`message handling failed: ${String(error)}`);
        fail(ws, "internal", "internal error");
      }
    });

    function handleMessage(raw: string): void {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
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
        if (parsed.token === undefined) {
          // Fresh identities are an abuse surface (each hello creates rows in the
          // store): one address gets a small budget per minute.
          if (windowLimited(identityWindow, address, NEW_IDENTITIES_PER_MINUTE, NEW_IDENTITY_WINDOW_MS) !== "ok") {
            fail(ws, "bad_input", "too many new sessions from this address; try again later");
            return;
          }
        }
        let hello: { rec: SessionRecord; resumed: boolean } | undefined;
        try {
          hello = handleHello(ws, parsed.token);
        } catch (error) {
          console.error(`hello failed: ${String(error)}`);
          fail(ws, "internal", "internal error");
          return;
        }
        if (!hello) return; // the failure was already reported
        const rec = hello.rec;
        sessionRecord = rec;
        playerId = rec.session.playerId;
        clearTimeout(helloTimer);
        const character = store.loadCharacter(rec.session.characterId);
        if (!character) {
          // Defensive: the character existed before rotation (checked in
          // handleHello) but vanished in between. Revoke the rotated token
          // and the presented one (now in its grace window) together, and
          // answer invalid_token so the client clears the dead credential
          // instead of retrying it forever.
          const rotatedHash = hashToken(rec.session.token);
          const presentedToken = parsed.token;
          store.transaction(() => {
            store.revokeSession(rotatedHash);
            if (presentedToken !== undefined) store.revokeSession(hashToken(presentedToken));
          });
          if (sessionByPlayer.get(playerId) === rec) sessionByPlayer.delete(playerId);
          fail(ws, "invalid_token", "session has no character");
          return;
        }
        const progress = reconcileProgress(character.xp, character.level);
        if (progress.xp !== character.xp || progress.level !== character.level) {
          // Migrate once, at load, so a returning character keeps its level
          // under the current curve instead of losing it on the next award.
          character.xp = progress.xp;
          character.level = progress.level;
          character.stats = progress.stats;
          store.saveCharacter(character);
        }
        rec.stats = character.stats; // cache for tick-time power application
        const room = rooms.get(rec.session.roomId)!;
        // Apply the saved power only now that it is loaded, and only when the
        // room player is still on default/older stats. applyPower logs a power
        // event, so applying unconditionally here would duplicate one on every
        // hello (and on a fresh level-1 join there is nothing to correct).
        const worldPlayer = room.world.players.get(playerId);
        if (!worldPlayer || worldPlayer.maxHp !== character.stats.hp || worldPlayer.damage !== character.stats.damage) {
          // A restored or live member keeps its hp; a genuine new entry heals.
          applyPower(room, rec, { heal: !hello.resumed });
        }
        send(ws, { v: PROTOCOL_VERSION, t: "welcome", session: rec.session, character, tick: room.world.tick, snapshot: snapshot(room.world) });
        sendRoom(ws, room);
        // The history was kept for joiners and reconnects, not only for live chat.
        sendChatHistory(ws, room);
        broadcastRoomInfo(room, playerId);
        // Companions greet a genuinely new identity once: a returning session
        // (live, reconnected or a grace token) is not new. The greeting is
        // broadcast after the history, so the joiner sees it once.
        if (parsed.token === undefined && room.kind === "hub") {
          const present = botsIn(room);
          if (present.length > 0) {
            const speaker = present[room.world.tick % present.length];
            broadcastChat(room, botSays(room, speaker, botWelcome(speaker, playerId)));
          }
        }
        return;
      }

      if (playerId === undefined) {
        fail(ws, "not_authenticated", "send hello first");
        return;
      }
      // A replaced connection may still have messages queued: it no longer owns the session.
      if (sessionRecord?.ws !== ws) return;
      // Separate budgets: a chatty player must not starve their own movement
      // (input is the latency-critical path), and chat cannot use the whole
      // input allowance to grow the command log.
      const isInput = parsed.t === "input" || parsed.t === "attack";
      const limit = windowLimited(isInput ? inputWindow : socialWindow, playerId, isInput ? MAX_INPUTS_PER_SECOND : MAX_SOCIAL_PER_SECOND);
      if (limit !== "ok") {
        // Reply once per window (not per dropped frame, which would itself be an
        // error loop) instead of silently dropping.
        if (limit === "limited") sendError(ws, "bad_input", "rate limit exceeded");
        return;
      }

      if (parsed.t === "ping") {
        send(ws, { v: PROTOCOL_VERSION, t: "pong", ts: parsed.ts });
        return;
      }
      if (parsed.t === "attack") {
        const rec = sessionByPlayer.get(playerId);
        const room = rec ? rooms.get(rec.session.roomId) : undefined;
        if (!room) return;
        const target = room.world.enemies.get(parsed.target);
        // PvE only for now: player-vs-player needs its own consent rules.
        if (!target) return;
        if (attack(room.world, playerId, parsed.target)) {
          record(room.log, { tick: room.world.tick, type: "attack", player: playerId, target: parsed.target });
          if (!room.world.enemies.has(parsed.target)) awardKill(room, playerId, target);
        }
        return;
      }
      if (parsed.t === "chat") {
        handleChat(playerId, parsed.text);
        return;
      }
      if (parsed.t === "group") {
        handleGroup(ws, playerId, parsed.with);
        return;
      }
      if (parsed.t === "group_accept") {
        handleGroupAccept(ws, playerId, parsed.from);
        return;
      }
      if (parsed.t === "group_decline") {
        handleGroupDecline(ws, playerId, parsed.from);
        return;
      }
      if (parsed.t === "enter") {
        handleEnter(ws, playerId);
        return;
      }
      if (parsed.t === "return") {
        handleReturn(ws, playerId);
        return;
      }

      if (parsed.t !== "input") return; // every other type returned above

      // input: monotonic sequence, server-side validated
      const rec = sessionByPlayer.get(playerId);
      const room = rec ? rooms.get(rec.session.roomId) : undefined;
      if (!room) return;
      if (parsed.seq <= (lastSeq.get(playerId) ?? 0)) return; // stale or replayed
      if (!setDirection(room.world, playerId, parsed.dx, parsed.dy)) {
        sendError(ws, "bad_input", "invalid direction");
        return;
      }
      lastSeq.set(playerId, parsed.seq);
      acks.set(playerId, parsed.seq);
      record(room.log, { tick: room.world.tick, type: "input", player: playerId, seq: parsed.seq, dx: parsed.dx, dy: parsed.dy });
    }

    ws.on("close", () => {
      try {
        clearTimeout(helloTimer);
        // clients/connectionsByIp/countedIp are released by the admission
        // close listener registered before the origin check.
        if (!sessionRecord || !playerId) return;
        if (sessionRecord.ws !== ws) return; // a newer connection owns this session now
        sessionRecord.ws = undefined;
        if (sessionRecord.revoked) {
          // The sweeper already revoked this session's stored row while the
          // socket was still open: there is no row to touch, and the runtime
          // record must not be kept (a revoked session can never resume).
          if (sessionByPlayer.get(playerId) === sessionRecord) sessionByPlayer.delete(playerId);
          socketsByPlayer.delete(playerId);
          const revokedRoom = rooms.get(sessionRecord.session.roomId);
          if (revokedRoom) {
            leaveRoom(revokedRoom, playerId);
            broadcastRoomInfo(revokedRoom);
            if (revokedRoom === area) sendBotsHomeIfFieldEmpty();
          }
          forgetDeparted(playerId);
          acks.delete(playerId);
          lastSeq.delete(playerId);
          return;
        }
        sessionRecord.expiresAt = Date.now() + sessionTtlMs;
        try {
          store.touchSession(hashToken(sessionRecord.session.token), sessionRecord.expiresAt, sessionRecord.session.roomId);
        } catch (error) {
          console.error(`session touch on disconnect failed: ${String(error)}`);
        }
        socketsByPlayer.delete(playerId);
        const room = rooms.get(sessionRecord.session.roomId);
        if (room) {
          leaveRoom(room, playerId, { keepState: true });
          broadcastRoomInfo(room);
          // Logging out of the field is a return without the button: if this
          // was the last human there, companions come home instead of being
          // stranded in an empty field (and gone from the hub).
          if (room === area) sendBotsHomeIfFieldEmpty();
        }
        acks.delete(playerId);
        lastSeq.delete(playerId);
        // inputWindow/socialWindow stay keyed by playerId across reconnects so
        // a reconnect cannot reset the per-second budget; the sweeper prunes
        // them once their window is long past.
      } catch (error) {
        console.error(`disconnect cleanup failed: ${String(error)}`);
      }
    });
  });

  try {
    await new Promise<void>((resolve, reject) => {
      // Both listeners must exist before listen(): the WebSocketServer forwards
      // the HTTP server's 'error' to its own 'error' event, and an unhandled
      // 'error' on either emitter crashes the process instead of rejecting.
      const onError = (error: unknown) => reject(error);
      wss.once("error", onError);
      http.once("error", onError);
      http.listen(requestedPort, requestedHost, () => {
        wss.off("error", onError);
        http.off("error", onError);
        resolve();
      });
    });
  } catch (error) {
    // Listen failed (e.g. EADDRINUSE): release the store and its lock and
    // detach the WebSocketServer so a retry in the same process starts clean.
    try {
      wss.close();
    } catch {
      // Already closing.
    }
    try {
      store.close();
    } catch {
      // Never opened a database handle; nothing left to release.
    }
    throw error;
  }
  const address = http.address();
  port = typeof address === "object" && address ? address.port : requestedPort;
  const boundHost = typeof address === "object" && address ? address.address : requestedHost;

  let acc = 0;
  let last = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    acc += now - last;
    last = now;
    if (acc > MAX_CATCH_UP_MS) acc = MAX_CATCH_UP_MS; // drop backlog rather than spiral
    let steps = 0;
    try {
      while (acc >= 1000 / TICK_HZ && steps < MAX_STEPS_PER_CALLBACK) {
        const stepStarted = performance.now();
        const cpuStarted = process.cpuUsage();
        inTick = true;
        try {
          for (const room of rooms.values()) stepRoom(room.world);
          // Broadcast before the activity step: events it records at tick T are
          // replayed after T's hash, so T's snapshot must not contain them yet.
          for (const room of rooms.values()) {
            if (room.world.tick % SNAPSHOT_EVERY === 0) broadcastSnapshot(room);
          }
          // Rotate at the tick boundary: after this tick's broadcast, before the
          // field spawner or any message can record at this tick (see command-log).
          for (const room of rooms.values()) maybeRotateRoomLog(room);
          stepArea(area);
          stepBots();
        } finally {
          inTick = false;
        }
        acc -= 1000 / TICK_HZ;
        steps++;
        if (opts.onTickTiming) {
          const wall = performance.now() - stepStarted;
          const cpu = process.cpuUsage(cpuStarted);
          try {
            opts.onTickTiming(wall, (cpu.user + cpu.system) / 1000);
          } catch {
            // A measurement hook must never break the world loop.
          }
        }
      }
    } catch (error) {
      // A store error mid-step must not kill the world loop; the step count is
      // dropped so the next callback starts clean instead of catch-up spinning.
      console.error(`tick failed: ${String(error)}`);
      acc = 0;
    }
    flushDeferredWrites();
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
    try {
      const now = Date.now();
      // One listing for the whole sweep: expiry drops and capacity eviction
      // share it, tracking the remaining count locally instead of re-querying.
      const storedSessions = store.listSessions();
      const references = sessionTokensByCharacter(storedSessions);
      const dropped = new Set<string>();
      for (const stored of storedSessions) {
        const live = sessionByPlayer.get(stored.session.playerId);
        // A live connection protects only its own row: rotated-away grace rows
        // must still expire, or a leaked token would live as long as the owner.
        const isLiveToken = live?.ws !== undefined && stored.tokenHash === hashToken(live.session.token);
        const expired = now > stored.expiresAt;
        const tooOld = now - stored.createdAt > maxSessionAgeMs;
        if (isLiveToken) {
          // An open socket must not live forever: when the live token's own
          // expiry or absolute age cap passes, fail it and drop the stored row.
          // `revoked` makes the close handler release the runtime record too.
          if (!expired && !tooOld) continue;
          if (live?.ws) {
            live.revoked = true;
            fail(live.ws, "token_expired", tooOld ? "the session is too old; reconnect without a token" : "the session expired; reconnect without a token");
          }
          try {
            dropStoredSession(stored.tokenHash, stored.session.playerId, stored.session.characterId, references);
            dropped.add(stored.tokenHash);
          } catch (error) {
            console.error("session drop failed:", error);
          }
          continue;
        }
        if (!expired && !tooOld) continue;
        try {
          dropStoredSession(stored.tokenHash, stored.session.playerId, stored.session.characterId, references);
          dropped.add(stored.tokenHash);
        } catch (error) {
          console.error("session drop failed:", error);
        }
      }
      let remaining = storedSessions.length - dropped.size;
      if (remaining > 4 * maxPlayers) {
        // Never-played identities evict first (oldest first among them); a
        // character with progression is evicted only when nothing else is
        // idle, and even then only its credential goes (see dropStoredSession).
        const idle = storedSessions
          .filter((s) => !dropped.has(s.tokenHash) && sessionByPlayer.get(s.session.playerId)?.ws === undefined)
          .map((s) => ({ s, neverPlayed: characterNeverPlayed(s.session.characterId) }))
          .sort((a, b) => (a.neverPlayed === b.neverPlayed ? a.s.expiresAt - b.s.expiresAt : a.neverPlayed ? -1 : 1))
          .map(({ s }) => s);
        for (const stored of idle) {
          if (remaining <= 4 * maxPlayers) break;
          try {
            dropStoredSession(stored.tokenHash, stored.session.playerId, stored.session.characterId, references);
            remaining--;
          } catch (error) {
            console.error("session drop failed:", error);
          }
        }
      }
      // Prune stale per-address and per-player rate windows so the maps stay
      // bounded without deleting them at disconnect (which would reset budgets).
      for (const windows of [preAuthWindow, identityWindow, inputWindow, socialWindow]) {
        for (const [key, win] of windows) {
          if (now - win.start > 60_000) windows.delete(key);
        }
      }
    } catch (error) {
      console.error("session sweep failed:", error);
    }
  }, sweepIntervalMs);
  sweeper.unref();

  function commandLog(roomId: RoomId = HUB_ID): FrozenLog | undefined {
    const room = rooms.get(roomId);
    return room ? freezeRoomLog(room) : undefined;
  }

  let closePromise: Promise<void> | undefined;
  function close(): Promise<void> {
    // Idempotent: a second signal (or a test racing cleanup) returns the same
    // shutdown instead of re-closing the store and rejecting.
    closePromise ??= (async () => {
      clearInterval(timer);
      clearInterval(heartbeat);
      clearInterval(sweeper);
      for (const ws of wss.clients) ws.terminate();
      clients.clear();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => http.close(() => resolve()));
      store.close();
    })();
    return closePromise;
  }

  return { port, host: boundHost, close, commandLog };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const allowed = (process.env.ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const dataFile = process.env.DATA_FILE?.trim() || undefined;
  const host = process.env.HOST?.trim() || "127.0.0.1";
  // Limits must be positive: a 0 from a typo would refuse every connection or
  // close every socket on its first message. TRUST_PROXY alone may be 0.
  const numberEnv = (name: string, allowZero = false): number | undefined => {
    const raw = process.env[name]?.trim();
    if (!raw) return undefined;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < (allowZero ? 0 : 1)) {
      throw new Error(`${name} must be a ${allowZero ? "non-negative" : "positive"} integer, got ${raw}`);
    }
    return value;
  };
  const server = await startServer({
    host,
    allowedOrigins: allowed.length > 0 ? allowed : undefined,
    dataFile,
    // Companions are on in normal play; HUB_BOTS=0 turns them off.
    botCount: numberEnv("HUB_BOTS", true) ?? 2,
    maxConnections: numberEnv("MAX_CONNECTIONS"),
    maxConnectionsPerIp: numberEnv("MAX_CONNECTIONS_PER_IP"),
    maxMessagesPerSecond: numberEnv("MAX_MESSAGES_PER_SECOND"),
    sessionTtlMs: numberEnv("SESSION_TTL_MS"),
    maxSessionAgeMs: numberEnv("MAX_SESSION_AGE_MS"),
    trustProxy: numberEnv("TRUST_PROXY", true),
  });
  const shownHost = server.host.includes(":") ? `[${server.host}]` : server.host;
  console.log(
    `mmorpg-room listening on http://${shownHost}:${server.port} (websocket on the same port)${dataFile ? `, durable store ${dataFile}` : ", in-memory store"}`,
  );
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.on(sig, () => {
      void server.close().then(
        () => process.exit(0),
        () => process.exit(1),
      );
    });
  }
}
