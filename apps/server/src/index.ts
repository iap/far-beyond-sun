import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { pathToFileURL } from "node:url";
import { WebSocketServer, WebSocket } from "ws";
import {
  MAX_CHAT_LENGTH,
  PROTOCOL_VERSION,
  TICK_HZ,
  attack,
  isClientMessage,
  levelFor,
  setPlayerPower,
  statsForLevel,
  messageVersion,
  setDirection,
  snapshot,
  stepRoom,
  type Character,
  type CharacterId,
  type CombatStats,
  type ErrorCode,
  type PlayerId,
  type RoomId,
  type ServerMessage,
  type Session,
  type Snapshot,
} from "@far-beyond-the-sun/engine";
import { record, type CommandLog } from "./command-log";
import { InMemoryStore, SqliteStore, hashToken, type Store, type StoredSession } from "./store";
import {
  ACTIVITY_CAPACITY,
  ACTIVITY_KINDS,
  ACTIVITY_TICKS,
  DUNGEON_CONTENT,
  DUNGEON_TICKS,
  CHAT_HISTORY,
  HUB_CAPACITY,
  HUB_ID,
  LOSE_XP,
  MAX_ACTIVITIES,
  WIN_XP,
  activityCleared,
  activityFinished,
  activityWinner,
  createActivity,
  createHub,
  groupOf,
  joinRoom,
  leaveRoom,
  maybeRotateRoomLog,
  roomInfo,
  scoreActivity,
  type ActivityKind,
  type ChatLine,
  type DungeonContent,
  type Room,
} from "./rooms";

const SNAPSHOT_EVERY = 3; // 20 Hz at 60 Hz ticks
const MAX_INPUTS_PER_SECOND = 40;
const MAX_SOCIAL_PER_SECOND = 8;
const MAX_MESSAGE_BYTES = 64 * 1024;
const MAX_BUFFERED_BYTES = 1024 * 1024;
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
/** Bounded retries for a failed award transaction before the xp is given up (and logged). */
const MAX_AWARD_RETRIES = 3;
/** Finished activity logs kept for audit after their room is deleted. */
const MAX_FINISHED_LOGS = 8;
const HEARTBEAT_MS = 30_000;
const MAX_STEPS_PER_CALLBACK = 5;
const MAX_CATCH_UP_MS = 250;
/** How long an activity nobody is in stays resumable before it is retired. */
const DEFAULT_EMPTY_ACTIVITY_GRACE_TICKS = 30 * TICK_HZ;

export interface StartOptions {
  port?: number;
  /** Players in the hub. Each activity caps at `activityCapacity`. */
  maxPlayers?: number;
  /** Exact allowed origins. Omitted: only this server's own localhost origins. */
  allowedOrigins?: string[];
  helloTimeoutMs?: number;
  sessionTtlMs?: number;
  /** Absolute session age cap, enforced at hello and in the sweep (rotation preserves age). */
  maxSessionAgeMs?: number;
  /** Length of one activity, in ticks. Tests shorten it. */
  activityTicks?: number;
  /** Players per activity. Tests shrink it; the hub option covers the other room. */
  activityCapacity?: number;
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
  /** Dungeon encounter numbers; tests shrink them, production uses DUNGEON_CONTENT. */
  dungeonContent?: Partial<DungeonContent>;
  /** Sweeper interval. Tests shorten it to exercise capacity eviction. */
  sweepIntervalMs?: number;
  /** How long an abandoned (empty, unfinished) activity stays resumable. Tests shorten it. */
  emptyActivityGraceTicks?: number;
}

/** An immutable view of a room's command log, safe to replay after the server moves on. */
export interface FrozenLog {
  log: CommandLog;
  finalTick: number;
  finalSnapshot: Snapshot;
}

export interface RunningServer {
  port: number;
  close: () => Promise<void>;
  /** The hub by default; another room by id. Undefined once an activity is gone. */
  commandLog: (roomId?: RoomId) => FrozenLog | undefined;
}

interface SessionRecord {
  session: Session;
  ws?: WebSocket;
  expiresAt: number;
  /** Origin of this session chain; rotation keeps it (absolute lifetime). */
  createdAt: number;
  /**
   * Cached character stats, so applying power when the tick moves a player
   * needs no store read (ADR 0003: the loop does not touch the store).
   * Loaded at hello, updated after every award or loot change.
   */
  stats?: CombatStats;
}

const ARCHETYPES = [{ id: "spark" }];

export async function startServer(opts: StartOptions = {}): Promise<RunningServer> {
  const envPort = process.env.PORT?.trim(); // "" must mean unset, not ephemeral 0
  const requestedPort = opts.port ?? Number(envPort ? envPort : 8787);
  if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) {
    throw new Error(`invalid port ${requestedPort}: set PORT to an integer between 0 and 65535`);
  }
  const maxPlayers = opts.maxPlayers ?? HUB_CAPACITY;
  const helloTimeoutMs = opts.helloTimeoutMs ?? DEFAULT_HELLO_TIMEOUT_MS;
  const sessionTtlMs = opts.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
  const maxSessionAgeMs = opts.maxSessionAgeMs ?? DEFAULT_MAX_SESSION_AGE_MS;
  const activityTicks = opts.activityTicks ?? ACTIVITY_TICKS;
  const activityCapacity = opts.activityCapacity ?? ACTIVITY_CAPACITY;
  const maxConnections = opts.maxConnections ?? DEFAULT_MAX_CONNECTIONS;
  const maxConnectionsPerIp = opts.maxConnectionsPerIp ?? DEFAULT_MAX_CONNECTIONS_PER_IP;
  const trustProxy = Math.max(0, Math.floor(opts.trustProxy ?? 0));
  const maxMessagesPerSecond = opts.maxMessagesPerSecond ?? DEFAULT_MAX_MESSAGES_PER_SECOND;
  const tokenGraceMs = opts.tokenGraceMs ?? DEFAULT_TOKEN_GRACE_MS;
  const dungeonContent: DungeonContent = { ...DUNGEON_CONTENT, ...opts.dungeonContent };
  const sweepIntervalMs = opts.sweepIntervalMs ?? SWEEP_EVERY_MS;
  const emptyActivityGraceTicks = opts.emptyActivityGraceTicks ?? DEFAULT_EMPTY_ACTIVITY_GRACE_TICKS;

  const hub = createHub();
  const activities = new Map<RoomId, Room>();
  const rooms = new Map<RoomId, Room>([[hub.id, hub]]);
  /** Frozen logs of deleted activity rooms, oldest pruned past the cap. */
  const finishedLogs = new Map<RoomId, FrozenLog>();
  /** Failed award-transaction attempts per activity room (bounded retry). */
  const awardRetries = new Map<RoomId, number>();
  // Durable world layer (ADR 0003): characters, hashed sessions, id counters.
  // sessionByPlayer is only the live runtime index (socket binding); the store
  // is the durable truth and survives a restart when backed by SQLite.
  const store = opts.store ?? (opts.dataFile ? new SqliteStore(opts.dataFile) : new InMemoryStore());
  const sessionByPlayer = new Map<PlayerId, SessionRecord>();
  const socketsByPlayer = new Map<PlayerId, WebSocket>();
  const clients = new Set<WebSocket>();
  const alive = new Map<WebSocket, boolean>();
  const acks = new Map<PlayerId, number>();
  const lastSeq = new Map<PlayerId, number>();
  const inputWindow = new Map<PlayerId, { start: number; count: number }>();
  /** Chat, group and launch share a smaller budget than movement. */
  const socialWindow = new Map<PlayerId, { start: number; count: number }>();
  /** Which authenticated player owns a socket; also marks a socket as welcomed. */
  const socketPlayer = new WeakMap<WebSocket, PlayerId>();
  /** Live sockets per normalized client address (admission control). */
  const connectionsByIp = new Map<string, number>();
  /** The address a socket was counted under, so close decrements exactly once. */
  const countedIp = new WeakMap<WebSocket, string>();
  let port = requestedPort;

  function capacity(room: Room): number {
    return room.kind === "hub" ? maxPlayers : activityCapacity;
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
    if (req.url === "/health") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
      return;
    }
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found: this process speaks WebSocket only; the client is a separate static build");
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

  /** One fixed-window budget; true once `max` messages arrived in this second. */
  function windowLimited(windows: Map<PlayerId, { start: number; count: number }>, playerId: PlayerId, max: number): boolean {
    const now = Date.now();
    const win = windows.get(playerId);
    if (!win || now - win.start > 1000) {
      windows.set(playerId, { start: now, count: 1 });
      return false;
    }
    win.count++;
    return win.count > max;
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
    if (sessionByPlayer.get(rec.session.playerId) === rec) sessionByPlayer.delete(rec.session.playerId);
  }

  /** A character with no xp, level or items holds no progression worth keeping. */
  function isNeverPlayed(character: Character | undefined): boolean {
    return !character || (character.xp === 0 && character.level <= 1 && character.items.length === 0);
  }

  /**
   * Whether dropping a session may delete its character. A row written by a
   * newer server is not ours to judge: characterState reports `future` and the
   * row must be kept untouched (the same reason handleHello answers
   * server_outdated instead of invalid_token).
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
    tokens?.delete(tokenHash); // the row is about to go: keep the index exact
    if (!referencedElsewhere && characterNeverPlayed(characterId)) {
      store.transaction(() => {
        store.revokeSession(tokenHash);
        store.deleteCharacter(characterId);
      });
    } else {
      store.revokeSession(tokenHash);
    }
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

  /**
   * Give a room player its character's power (from the cached stats). Used on
   * join, on resume (heal: false, so a live or restored member keeps its hp
   * and down state) and after an award (refreshing the new level's ceiling).
   */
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

  function sendRoom(ws: WebSocket, room: Room): void {
    send(ws, { v: PROTOCOL_VERSION, t: "room", room: roomInfo(room), tick: room.world.tick, snapshot: snapshot(room.world) });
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
    for (const playerId of room.players) {
      const ws = socketsByPlayer.get(playerId);
      if (ws) send(ws, { v: PROTOCOL_VERSION, t: "snapshot", tick: snap.tick, players: snap.players, enemies: snap.enemies, ack });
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
    if (rec.ws) sendRoom(rec.ws, target);
    if (current) broadcastRoomInfo(current);
    broadcastRoomInfo(target);
  }

  /** Put a session back in the hub if it has room; false leaves it where it is. */
  function tryEnterHub(rec: SessionRecord): boolean {
    const playerId = rec.session.playerId;
    if (hub.players.size >= capacity(hub) && !hub.players.has(playerId)) return false;
    moveTo(rec, hub);
    return true;
  }

  /** Admit waiting players when a hub slot frees. Offline players are admitted on reconnect. */
  function drainHub(): void {
    for (const room of [...activities.values()]) {
      if (!room.activity?.finished) continue;
      for (const playerId of [...room.players].sort()) {
        if (hub.players.size >= capacity(hub)) return;
        const rec = sessionByPlayer.get(playerId);
        if (!rec || rec.ws === undefined) continue;
        tryEnterHub(rec);
      }
      maybeDeleteActivity(room);
    }
  }

  function freezeRoomLog(room: Room): FrozenLog {
    return {
      log: {
        ...room.log,
        events: room.log.events.map((e) => (e.type === "activity_result" ? { ...e, scores: { ...e.scores }, xp: { ...e.xp } } : { ...e })),
        base: { ...room.log.base, players: room.log.base.players.map((p) => ({ ...p })) },
      },
      finalTick: room.world.tick,
      finalSnapshot: snapshot(room.world),
    };
  }

  function copyFrozenLog(frozen: FrozenLog): FrozenLog {
    return {
      log: {
        ...frozen.log,
        events: frozen.log.events.map((e) => (e.type === "activity_result" ? { ...e, scores: { ...e.scores }, xp: { ...e.xp } } : { ...e })),
        base: { ...frozen.log.base, players: frozen.log.base.players.map((p) => ({ ...p })) },
      },
      finalTick: frozen.finalTick,
      finalSnapshot: {
        tick: frozen.finalSnapshot.tick,
        players: frozen.finalSnapshot.players.map((p) => ({ ...p })),
        enemies: frozen.finalSnapshot.enemies.map((e) => ({ ...e })),
      },
    };
  }

  function retainFinishedLog(room: Room): void {
    finishedLogs.set(room.id, freezeRoomLog(room));
    while (finishedLogs.size > MAX_FINISHED_LOGS) {
      const oldest = finishedLogs.keys().next().value;
      if (oldest === undefined) break;
      finishedLogs.delete(oldest);
    }
  }

  function maybeDeleteActivity(room: Room): void {
    if (room.kind !== "activity" || !room.activity?.finished || room.players.size > 0) return;
    // Retain the finished room's log for audit/replay instead of losing the
    // outcome record with the room; bounded to the most recent few. In the
    // tick the capture queues behind the deferred award transaction, so the
    // frozen log includes the activity_result event that transaction records
    // on commit — capturing now would freeze the log without its outcome.
    if (inTick) deferredWrites.push(() => retainFinishedLog(room));
    else retainFinishedLog(room);
    activities.delete(room.id);
    rooms.delete(room.id);
  }

  function finishActivity(room: Room): void {
    const activity = room.activity;
    if (!activity || activity.finished) return;
    activity.finished = true;
    const finishTick = room.world.tick;
    const winner = activityWinner(room);
    // A cooperative kind (dungeon) decides the outcome for everyone together;
    // a versus kind (spar) keeps the single highest scorer. The definition owns
    // which is which.
    const cleared = activityCleared(room);
    // Award every scored participant, including one who disconnected before
    // the end: their credential survives until its TTL (expiry revokes the
    // session, never the character), and the result message is simply not
    // sent when no socket is bound.
    //
    // The awards persist as one transaction — every scored participant or
    // none — and result messages are sent only after that commit, so a
    // crash or store failure mid-loop can never tell a player about xp that
    // was rolled back (or award only half the room). In the tick this unit
    // is deferred to the post-step flush; outside it runs immediately.
    const persistAwards = (): void => {
      const awards: Array<{ playerId: PlayerId; won: boolean; xp: number; character: Character }> = [];
      try {
        store.transaction(() => {
          for (const playerId of [...activity.scores.keys()].sort()) {
            const won = cleared ?? playerId === winner;
            const xp = won ? WIN_XP : LOSE_XP;
            const rec = sessionByPlayer.get(playerId);
            const character = rec ? store.loadCharacter(rec.session.characterId) : undefined;
            if (!character) continue;
            character.xp += xp;
            character.level = levelFor(character.xp);
            character.stats = statsForLevel(character.level); // level changes real power
            if (cleared) {
              // Dungeon clear loot rides the result's character payload.
              if (!character.items.includes("warden-core")) character.items.push("warden-core");
            }
            store.saveCharacter(character);
            awards.push({ playerId, won, xp, character });
          }
        });
      } catch (error) {
        // A transient store failure must not silently drop the awards: retry
        // on later flushes, bounded. Nothing is sent for a rolled-back unit.
        const retries = awardRetries.get(room.id) ?? 0;
        if (retries < MAX_AWARD_RETRIES) {
          awardRetries.set(room.id, retries + 1);
          console.error(`award transaction failed (retry ${retries + 1}/${MAX_AWARD_RETRIES}): ${String(error)}`);
          deferredWrites.push(persistAwards);
        } else {
          awardRetries.delete(room.id);
          console.error(`award transaction failed ${MAX_AWARD_RETRIES + 1} times, giving up: ${String(error)}`);
        }
        return;
      }
      awardRetries.delete(room.id);
      // Audit trail: recorded only after the award transaction commits, so
      // the log can never claim xp that was rolled back. `finishTick`, not
      // the flush tick — deferred execution may run several steps later.
      // Recorded BEFORE the live power refresh below: if a player is still in
      // this room the refresh records a `power` event at this room's (possibly
      // later) tick, and the log must stay in tick order for replay.
      record(room.log, {
        tick: finishTick,
        type: "activity_result",
        activity: activity.kind,
        winner: cleared !== undefined ? null : (winner ?? null),
        scores: Object.fromEntries([...activity.scores.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
        xp: Object.fromEntries(awards.map((a) => [a.playerId, a.xp] as const)),
      });
      // The cached stats follow the committed character, so the next room move
      // applies the new power without a store read. Then refresh the player's
      // current room only when the stats actually changed: the hub is a safe
      // zone so a level-up there fills the new hp ceiling (no stale hp bar),
      // while a player still waiting in the finished activity is only clamped
      // — an award must never heal a live fight.
      for (const award of awards) {
        const rec = sessionByPlayer.get(award.playerId);
        if (!rec) continue;
        const previous = rec.stats;
        rec.stats = award.character.stats;
        const changed = !previous || previous.hp !== rec.stats.hp || previous.damage !== rec.stats.damage;
        if (!changed) continue;
        const currentRoom = rooms.get(rec.session.roomId);
        if (currentRoom) applyPower(currentRoom, rec, { heal: currentRoom.kind === "hub" });
      }
      // A retried award records its result after the retained frozen copy was
      // taken (retention was queued behind the first, failed attempt). Keep
      // the retained log in step with the live one.
      if (finishedLogs.has(room.id)) finishedLogs.set(room.id, freezeRoomLog(room));
      for (const award of awards) {
        const ws = socketsByPlayer.get(award.playerId);
        if (ws) {
          send(ws, {
            v: PROTOCOL_VERSION,
            t: "result",
            activity: activity.kind,
            won: award.won,
            xp: award.xp,
            score: activity.scores.get(award.playerId) ?? 0,
            character: award.character,
          });
        }
      }
    };
    if (inTick) deferredWrites.push(persistAwards);
    else persistAwards();
    // The hub may be full: players wait in the finished room until a slot frees.
    for (const playerId of [...room.players].sort()) {
      const rec = sessionByPlayer.get(playerId);
      if (rec) tryEnterHub(rec);
    }
    maybeDeleteActivity(room);
    broadcastRoomInfo(hub);
  }

  /**
   * Retire an activity nobody has been in for the grace period. Without this an
   * abandoned room holds a launch slot until its timer (up to five minutes)
   * and other launches are refused as room_full while nothing is running.
   */
  function retireEmptyActivities(): void {
    for (const room of [...activities.values()]) {
      if (room.activity?.finished || room.players.size > 0 || room.emptySinceTick === undefined) continue;
      if (room.world.tick - room.emptySinceTick < emptyActivityGraceTicks) continue;
      activities.delete(room.id);
      rooms.delete(room.id);
    }
  }

  function stepActivities(): void {
    for (const room of [...activities.values()]) {
      if (room.activity?.finished) continue;
      scoreActivity(room);
      if (activityFinished(room)) finishActivity(room);
    }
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
    for (const member of room.players) {
      const memberWs = socketsByPlayer.get(member);
      if (memberWs) send(memberWs, { v: PROTOCOL_VERSION, t: "chat", from: line.from, text: line.text, tick: line.tick });
    }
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
    if (merged.size > activityCapacity) {
      sendError(ws, "bad_input", `a group holds at most ${activityCapacity}`);
      return;
    }
    let inviters = room.invites.get(other);
    if (!inviters) room.invites.set(other, (inviters = new Set()));
    if (inviters.has(playerId)) return;
    inviters.add(playerId);
    record(room.log, { tick: room.world.tick, type: "group", player: playerId, with: other });
    broadcastRoomInfo(room);
  }

  /** A group only forms when the invited player accepts: nobody is moved without consent. */
  function handleGroupAccept(ws: WebSocket, playerId: PlayerId, from: PlayerId): void {
    const rec = sessionByPlayer.get(playerId);
    const room = rec ? rooms.get(rec.session.roomId) : undefined;
    if (!room || room.kind !== "hub") {
      sendError(ws, "bad_input", "grouping only happens in the hub");
      return;
    }
    const inviters = room.invites.get(playerId);
    if (!inviters || !inviters.has(from) || !room.players.has(from)) {
      sendError(ws, "bad_input", "no such invite");
      return;
    }
    const mine = groupOf(room, playerId);
    const theirs = groupOf(room, from);
    const merged = new Set([...(mine ?? [playerId]), ...(theirs ?? [from])]);
    if (merged.size > activityCapacity) {
      sendError(ws, "bad_input", `a group holds at most ${activityCapacity}`);
      return;
    }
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
      room.groups.set(`g_${store.nextId("group")}`, new Set([playerId, from]));
    }
    // The group is together now: drop invites inside it.
    const now = groupOf(room, playerId) ?? new Set([playerId, from]);
    for (const [target, froms] of room.invites) {
      if (!now.has(target)) continue;
      for (const inviter of froms) if (now.has(inviter)) froms.delete(inviter);
      if (froms.size === 0) room.invites.delete(target);
    }
    record(room.log, { tick: room.world.tick, type: "group_accept", player: playerId, from });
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

  function handleLaunch(ws: WebSocket, playerId: PlayerId, activity: string): void {
    const rec = sessionByPlayer.get(playerId);
    const room = rec ? rooms.get(rec.session.roomId) : undefined;
    if (!room || room.kind !== "hub") {
      sendError(ws, "bad_input", "launch from the hub");
      return;
    }
    if (!ACTIVITY_KINDS.includes(activity as ActivityKind)) {
      sendError(ws, "bad_input", `unknown activity: ${activity}`);
      return;
    }
    const kind = activity as ActivityKind;
    const group = groupOf(room, playerId);
    const members = group ? [...group].sort() : [playerId];
    let target = [...activities.values()].find(
      (r) => !r.activity?.finished && r.activity?.kind === kind && r.players.size + members.length <= activityCapacity,
    );
    if (!target) {
      // Finished rooms only hold players waiting for a hub slot: they must not
      // block the launch that frees one.
      const live = [...activities.values()].filter((r) => !r.activity?.finished && r.players.size > 0).length;
      if (live >= MAX_ACTIVITIES) {
        sendError(ws, "room_full", "every activity is full");
        return;
      }
      const id = `act-${store.nextId("activity")}`;
      target = createActivity(id, kind === "dungeon" ? DUNGEON_TICKS : activityTicks, kind, dungeonContent);
      activities.set(id, target);
      rooms.set(id, target);
    }
    record(room.log, { tick: room.world.tick, type: "launch", player: playerId, activity, target: target.id });
    for (const member of members) {
      const memberRec = sessionByPlayer.get(member);
      if (memberRec) moveTo(memberRec, target);
    }
    if (group) {
      for (const [groupId, membersOfGroup] of room.groups) if (membersOfGroup === group) room.groups.delete(groupId);
      broadcastRoomInfo(room);
    }
    // Launching frees hub slots: admit anyone waiting in a finished activity.
    drainHub();
  }

  function handleHello(ws: WebSocket, token: string | undefined): SessionRecord | undefined {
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
      const character = store.loadCharacter(stored.session.characterId);
      if (!character) {
        // A row written by a newer server is not ours to delete or revoke:
        // keep both the character and the session and tell the client to
        // update instead of wiping the credential it cannot use here.
        if (store.characterState(stored.session.characterId) === "future") {
          fail(ws, "server_outdated", "this character was saved by a newer server version; update and retry");
          return undefined;
        }
        store.revokeSession(hashToken(token));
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
      if (!rec.stats) rec.stats = character.stats; // so the join below can apply level power
      if (!live) sessionByPlayer.set(stored.session.playerId, rec);
    }

    const playerId = rec.session.playerId;
    if (!rooms.has(rec.session.roomId)) rec.session.roomId = HUB_ID;
    let room = rooms.get(rec.session.roomId)!;
    // An existing member is never refused: a room can be at capacity after
    // players return from an activity, and their own reconnect must still work.
    if (!room.players.has(playerId) && room.players.size >= capacity(room)) {
      // A player whose remembered activity filled up meanwhile is not locked
      // out while the hub still has room: fall back to the hub instead of
      // answering room_full. The session roomId follows, so the rotation and
      // touch writes below record the hub.
      if (room.kind === "activity" && hub.players.size < capacity(hub)) {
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
      socketPlayer.delete(old); // stop broadcasting to a superseded socket before it closes
      sendError(old, "session_replaced", "another connection resumed this session");
      old.close(4001, "session_replaced");
    }
    rec.ws = ws;
    socketPlayer.set(ws, playerId);
    socketsByPlayer.set(playerId, ws);
    const resumed = room.players.has(playerId) || room.departed.has(playerId);
    joinRoom(room, playerId);
    // A resumed member (still live, or restored after a disconnect inside the
    // activity) keeps its hp and down state; only a player actually entering
    // the room gets the full heal.
    applyPower(room, rec, { heal: !resumed });
    if (resumed) {
      // A resumed session may still carry the previous connection's direction,
      // and a fresh idle client sends nothing to stop it. Stop the character
      // and log the stop so replay reproduces it.
      setDirection(room.world, playerId, 0, 0);
      record(room.log, { tick: room.world.tick, type: "input", player: playerId, seq: 0, dx: 0, dy: 0 });
    }
    acks.set(playerId, 0);
    lastSeq.set(playerId, 0);
    inputWindow.delete(playerId);
    socialWindow.delete(playerId);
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
    if (clients.size >= maxConnections) {
      // Admission control: shed load before timers or store writes can pile up.
      try {
        ws.close(1013, "server full");
      } catch {
        // Already closing.
      }
      return;
    }
    const address = clientAddress(req.socket.remoteAddress, req.headers["x-forwarded-for"]);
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
    clients.add(ws);
    connectionsByIp.set(address, (connectionsByIp.get(address) ?? 0) + 1);
    countedIp.set(ws, address);
    alive.set(ws, true);
    let sessionRecord: SessionRecord | undefined;
    let playerId: PlayerId | undefined;
    let messageWindow = { start: performance.now(), count: 0 };

    ws.on("pong", () => alive.set(ws, true));

    const helloTimer = setTimeout(() => {
      if (playerId === undefined) fail(ws, "hello_timeout", "no hello within the deadline");
    }, helloTimeoutMs);
    helloTimer.unref();

    ws.on("message", (data) => {
      // Per-socket budget before parsing: malformed-frame floods cost CPU and
      // each used to earn an error reply, with no auth needed to sustain them.
      const now = performance.now();
      if (now - messageWindow.start > 1000) messageWindow = { start: now, count: 0 };
      if (++messageWindow.count > maxMessagesPerSecond) {
        fail(ws, "bad_message", "message rate exceeded");
        return;
      }
      try {
        handleMessage(data.toString());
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
        let rec: SessionRecord | undefined;
        try {
          rec = handleHello(ws, parsed.token);
        } catch (error) {
          console.error(`hello failed: ${String(error)}`);
          fail(ws, "internal", "internal error");
          return;
        }
        if (!rec) return; // the failure was already reported
        sessionRecord = rec;
        playerId = rec.session.playerId;
        clearTimeout(helloTimer);
        const character = store.loadCharacter(rec.session.characterId);
        if (!character) {
          // A newer server's row must stay untouched (and the session valid).
          if (store.characterState(rec.session.characterId) === "future") {
            fail(ws, "server_outdated", "this character was saved by a newer server version; update and retry");
            return;
          }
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
        rec.stats = character.stats; // cache for tick-time power application
        const room = rooms.get(rec.session.roomId)!;
        send(ws, { v: PROTOCOL_VERSION, t: "welcome", session: rec.session, character, tick: room.world.tick, snapshot: snapshot(room.world) });
        sendRoom(ws, room);
        // The history was kept for joiners and reconnects, not only for live chat.
        for (const line of room.chat) send(ws, { v: PROTOCOL_VERSION, t: "chat", from: line.from, text: line.text, tick: line.tick });
        broadcastRoomInfo(room, playerId);
        // A finished activity may still hold this player while the hub was full.
        if (room.kind === "activity" && room.activity?.finished) tryEnterHub(rec);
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
      if (windowLimited(isInput ? inputWindow : socialWindow, playerId, isInput ? MAX_INPUTS_PER_SECOND : MAX_SOCIAL_PER_SECOND)) return;

      if (parsed.t === "ping") {
        send(ws, { v: PROTOCOL_VERSION, t: "pong", ts: parsed.ts });
        return;
      }
      if (parsed.t === "attack") {
        const rec = sessionByPlayer.get(playerId);
        const room = rec ? rooms.get(rec.session.roomId) : undefined;
        if (!room) return;
        // PvE only for now: player-vs-player needs its own consent rules.
        if (!room.world.enemies.has(parsed.target)) return;
        if (attack(room.world, playerId, parsed.target)) {
          record(room.log, { tick: room.world.tick, type: "attack", player: playerId, target: parsed.target });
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
      if (parsed.t === "launch") {
        handleLaunch(ws, playerId, parsed.activity);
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
        clients.delete(ws);
        alive.delete(ws);
        const counted = countedIp.get(ws);
        if (counted !== undefined) {
          countedIp.delete(ws);
          const left = (connectionsByIp.get(counted) ?? 1) - 1;
          if (left <= 0) connectionsByIp.delete(counted);
          else connectionsByIp.set(counted, left);
        }
        if (!sessionRecord || !playerId) return;
        if (sessionRecord.ws !== ws) return; // a newer connection owns this session now
        sessionRecord.ws = undefined;
        sessionRecord.expiresAt = Date.now() + sessionTtlMs;
        try {
          store.touchSession(hashToken(sessionRecord.session.token), sessionRecord.expiresAt, sessionRecord.session.roomId);
        } catch (error) {
          console.error(`session touch on disconnect failed: ${String(error)}`);
        }
        socketsByPlayer.delete(playerId);
        const room = rooms.get(sessionRecord.session.roomId);
        if (room) {
          leaveRoom(room, playerId);
          broadcastRoomInfo(room);
          if (room.kind === "activity") maybeDeleteActivity(room);
        }
        drainHub();
        acks.delete(playerId);
        lastSeq.delete(playerId);
        inputWindow.delete(playerId);
        socialWindow.delete(playerId);
      } catch (error) {
        console.error(`disconnect cleanup failed: ${String(error)}`);
      }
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
        inTick = true;
        try {
          for (const room of rooms.values()) stepRoom(room.world);
          // Broadcast before the activity step: events it records at tick T are
          // replayed after T's hash, so T's snapshot must not contain them yet.
          for (const room of rooms.values()) {
            if (room.world.tick % SNAPSHOT_EVERY === 0) broadcastSnapshot(room);
          }
          // Rotate at the tick boundary: after this tick's broadcast, before the
          // activity step or any message can record at this tick (see command-log).
          for (const room of rooms.values()) maybeRotateRoomLog(room);
          stepActivities();
          retireEmptyActivities();
        } finally {
          inTick = false;
        }
        acc -= 1000 / TICK_HZ;
        steps++;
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
        if (isLiveToken || (now <= stored.expiresAt && now - stored.createdAt <= maxSessionAgeMs)) continue;
        try {
          dropStoredSession(stored.tokenHash, stored.session.playerId, stored.session.characterId, references);
        } catch (error) {
          console.error(`session sweep failed: ${String(error)}`);
          continue;
        }
        dropped.add(stored.tokenHash);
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
          } catch (error) {
            console.error(`session sweep failed: ${String(error)}`);
            continue;
          }
          remaining--;
        }
      }
    } catch (error) {
      // A store failure must not escape the timer callback: an uncaught
      // exception here would take the whole server down. Log and let the next
      // sweep try again.
      console.error(`session sweep failed: ${String(error)}`);
    }
  }, sweepIntervalMs);
  sweeper.unref();

  function commandLog(roomId: RoomId = HUB_ID): FrozenLog | undefined {
    const room = rooms.get(roomId);
    if (room) return freezeRoomLog(room);
    const finished = finishedLogs.get(roomId); // deleted activity rooms keep their audit log
    return finished ? copyFrozenLog(finished) : undefined;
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

  return { port, close, commandLog };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const allowed = (process.env.ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const dataFile = process.env.DATA_FILE || undefined;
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
    allowedOrigins: allowed.length > 0 ? allowed : undefined,
    dataFile,
    maxConnections: numberEnv("MAX_CONNECTIONS"),
    maxConnectionsPerIp: numberEnv("MAX_CONNECTIONS_PER_IP"),
    maxMessagesPerSecond: numberEnv("MAX_MESSAGES_PER_SECOND"),
    maxSessionAgeMs: numberEnv("MAX_SESSION_AGE_MS"),
    trustProxy: numberEnv("TRUST_PROXY", true),
  });
  console.log(
    `mmorpg-room listening on http://localhost:${server.port} (websocket on the same port)${dataFile ? `, durable store ${dataFile}` : ", in-memory store"}`,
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
