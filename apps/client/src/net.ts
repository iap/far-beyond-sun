import {
  PROTOCOL_VERSION,
  type Character,
  type EnemySnapshot,
  type PlayerId,
  type PlayerSnapshot,
  type RoomInfo,
  type ServerMessage,
  type Session,
} from "@far-beyond-the-sun/engine";

const TOKEN_KEY = "far-beyond-the-sun-token";

/**
 * Error codes that invalidate the stored session token. Only these clear it:
 * a version/origin/server_outdated refusal is not about the token, and
 * clearing it would discard a valid session.
 */
export function clearsToken(code: string): boolean {
  return code === "invalid_token" || code === "token_expired";
}

/**
 * Error codes where reconnecting can never succeed: retrying would steal the
 * session back from the tab that owns it, loop a rejected origin, or repeat a
 * protocol version the server already refused (either direction). The server
 * closes with 1008 right after sending server_outdated, so without it the
 * reconnect would immediately overwrite the fatal status with 'reconnecting…'.
 */
export function stopsRetry(code: string): boolean {
  return code === "session_replaced" || code === "origin" || code === "version" || code === "server_outdated";
}

/**
 * Token storage that cannot break the connection: in sandboxed or
 * partitioned frames `localStorage` access throws (SecurityError), and an
 * unguarded read in `onopen` would abort the hello forever. The in-memory
 * copy keeps reconnects working for the life of the page either way.
 */
let memoryToken: string | undefined;

function readToken(): string | undefined {
  try {
    return localStorage.getItem(TOKEN_KEY) ?? memoryToken;
  } catch {
    return memoryToken;
  }
}

function storeToken(token: string): void {
  memoryToken = token;
  try {
    localStorage.setItem(TOKEN_KEY, token);
  } catch {
    // Memory copy above still carries this session.
  }
}

function clearToken(): void {
  memoryToken = undefined;
  try {
    localStorage.removeItem(TOKEN_KEY);
  } catch {
    // Memory copy is already cleared.
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isValidPlayers(value: unknown): value is PlayerSnapshot[] {
  return (
    Array.isArray(value) &&
    value.every((p) => isRecord(p) && typeof p.id === "string" && isFiniteNumber(p.x) && isFiniteNumber(p.y) && isFiniteNumber(p.hp) && isFiniteNumber(p.maxHp))
  );
}

function validIdList(value: unknown): PlayerId[] {
  return Array.isArray(value) ? value.filter((v): v is PlayerId => typeof v === "string") : [];
}

function validGroups(value: unknown): PlayerId[][] {
  return Array.isArray(value) ? value.filter((g): g is PlayerId[] => Array.isArray(g)).map(validIdList) : [];
}

function validInvites(value: unknown): RoomInfo["invites"] {
  if (!Array.isArray(value)) return [];
  const invites: RoomInfo["invites"] = [];
  for (const invite of value) {
    if (isRecord(invite) && typeof invite.from === "string" && typeof invite.to === "string") {
      invites.push({ from: invite.from, to: invite.to });
    }
  }
  return invites;
}

function validEnemies(value: unknown): EnemySnapshot[] {
  if (!Array.isArray(value)) return [];
  const enemies: EnemySnapshot[] = [];
  for (const e of value) {
    if (!isRecord(e) || typeof e.id !== "string" || typeof e.kind !== "string" || !isFiniteNumber(e.x) || !isFiniteNumber(e.y) || !isFiniteNumber(e.hp)) {
      continue;
    }
    // A malformed ceiling falls back to the current hp (a full bar) rather
    // than dropping a live enemy: hp is the number the fight depends on, and
    // a non-positive ceiling must never hide it.
    const maxHp = isFiniteNumber(e.maxHp) && e.maxHp > 0 ? e.maxHp : e.hp;
    // A malformed telegraph is dropped, never trusted: the renderer reads it.
    const strike =
      isRecord(e.strike) && isFiniteNumber(e.strike.x) && isFiniteNumber(e.strike.y) && isFiniteNumber(e.strike.atTick)
        ? { x: e.strike.x, y: e.strike.y, atTick: e.strike.atTick }
        : undefined;
    enemies.push({ id: e.id, kind: e.kind, x: e.x, y: e.y, hp: e.hp, maxHp, ...(strike ? { strike } : {}) });
  }
  return enemies;
}

function validAck(value: unknown): Record<PlayerId, number> {
  if (!isRecord(value)) return {};
  const ack: Record<PlayerId, number> = {};
  for (const [id, seq] of Object.entries(value)) {
    if (isFiniteNumber(seq)) ack[id] = seq;
  }
  return ack;
}

export interface RoomSnapshot {
  tick: number;
  players: PlayerSnapshot[];
  enemies: EnemySnapshot[];
  ack: Record<string, number>;
  /** Local arrival time, used only for interpolation. */
  receivedAt: number;
}

export interface ChatMessage {
  from: string;
  text: string;
  tick: number;
}

export interface ActivityResult {
  activity: string;
  won: boolean;
  xp: number;
  score: number;
  /** The character after the result, so the HUD can show a new level without reconnecting. */
  character: Character;
}

export interface RoomClientHandlers {
  onWelcome(session: Session, character: Character): void;
  onRoom(room: RoomInfo, snapshot: RoomSnapshot): void;
  onSnapshot(snapshot: RoomSnapshot): void;
  /** Optional: with no chat UI there is nobody to deliver lines to. */
  onChat?(message: ChatMessage): void;
  onResult(result: ActivityResult): void;
  onStatus(status: string): void;
}

/**
 * The client's half of the protocol. It sends intent only (hello, input, chat,
 * group, launch) and treats every snapshot as immutable authoritative state.
 */
export class RoomClient {
  private ws?: WebSocket;
  private seq = 0;
  private authed = false;
  private stopped = false;
  /** Cleared by an error reconnecting cannot fix: a version mismatch or a session another tab owns. */
  private canRetry = true;
  /** Grows while the server stays unreachable, so a full room is not hammered once a second. */
  private retryDelay = 1000;
  private retryTimer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly url: string,
    private readonly handlers: RoomClientHandlers,
  ) {}

  connect(): void {
    if (this.retryTimer !== undefined) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
    this.canRetry = true;
    const previous = this.ws;
    const ws = new WebSocket(this.url);
    this.ws = ws;
    previous?.close(); // superseded: its onclose sees a newer owner and stands down
    ws.onopen = () => {
      const token = readToken();
      ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "hello", token }));
    };
    ws.onmessage = (event) => {
      if (typeof event.data !== "string") {
        this.handlers.onStatus("bad message from server");
        return;
      }
      let msg: ServerMessage;
      try {
        msg = JSON.parse(event.data) as ServerMessage;
      } catch {
        this.handlers.onStatus("bad message from server");
        return;
      }
      this.handle(msg);
    };
    ws.onerror = () => this.handlers.onStatus("connection error");
    ws.onclose = () => {
      if (this.ws !== ws) return; // a newer socket owns the connection (and its auth)
      this.authed = false;
      if (!this.stopped && this.canRetry) {
        this.handlers.onStatus("reconnecting…");
        this.retryTimer = setTimeout(() => this.connect(), this.retryDelay);
        this.retryDelay = Math.min(this.retryDelay * 2, 10_000);
      }
    };
  }

  stop(): void {
    this.stopped = true;
    if (this.retryTimer !== undefined) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
    this.ws?.close();
  }

  /** Sends one input; returns its sequence for prediction, or undefined if not sent. */
  sendInput(dx: number, dy: number): number | undefined {
    if (!this.authed || this.ws?.readyState !== WebSocket.OPEN) return undefined;
    const seq = ++this.seq;
    this.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "input", seq, dx, dy }));
    return seq;
  }

  sendChat(text: string): void {
    if (!this.authed || this.ws?.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "chat", text }));
  }

  sendGroup(withId: string): void {
    if (!this.authed || this.ws?.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "group", with: withId }));
  }

  sendGroupAccept(fromId: string): void {
    if (!this.authed || this.ws?.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "group_accept", from: fromId }));
  }

  sendGroupDecline(fromId: string): void {
    if (!this.authed || this.ws?.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "group_decline", from: fromId }));
  }

  /** Ask the authoritative room to strike one target id (enemies today). */
  sendAttack(target: string): void {
    if (!this.authed || this.ws?.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "attack", target }));
  }

  sendLaunch(activity: string): void {
    if (!this.authed || this.ws?.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "launch", activity }));
  }

  private badMessage(): void {
    this.handlers.onStatus("bad message from server");
  }

  private handle(msg: ServerMessage): void {
    if (!isRecord(msg)) {
      this.badMessage(); // JSON null/array/scalar frames carry no version to read
      return;
    }
    if (typeof msg.v === "number" && msg.v !== PROTOCOL_VERSION) {
      this.canRetry = false;
      this.handlers.onStatus("protocol mismatch");
      this.ws?.close();
      return;
    }
    if (msg.v !== PROTOCOL_VERSION) {
      // Missing/garbled version: drop this frame only. One junk frame must
      // neither close the socket nor permanently disable reconnecting.
      this.badMessage();
      return;
    }
    // Version alone does not make a payload safe to dereference: a malformed
    // snapshot (missing ack, non-numeric positions) must drop the message,
    // never throw into the frame loop. Shapes are checked per message type.
    if (msg.t === "welcome") {
      const { session, character } = msg;
      if (
        !isRecord(session) ||
        typeof session.token !== "string" ||
        session.token.length === 0 ||
        typeof session.playerId !== "string" ||
        session.playerId.length === 0 ||
        !isRecord(character) ||
        typeof character.name !== "string" ||
        !isFiniteNumber((character as { level?: unknown }).level)
      ) {
        this.badMessage();
        return;
      }
      this.authed = true;
      this.retryDelay = 1000; // a working connection resets the backoff
      storeToken(session.token);
      this.handlers.onWelcome(session, character);
    } else if (msg.t === "room") {
      if (
        !isRecord(msg.room) ||
        typeof msg.room.id !== "string" ||
        !isRecord(msg.snapshot) ||
        !isValidPlayers(msg.snapshot.players) ||
        !isFiniteNumber(msg.tick)
      ) {
        this.badMessage();
        return;
      }
      // Sanitise instead of dereferencing: main.ts filters room.invites and
      // the renderer reads kind/beacon unconditionally, so garbage there
      // must degrade to empty defaults, not throw in the socket handler.
      const beacon =
        isRecord(msg.room.beacon) && isFiniteNumber(msg.room.beacon.x) && isFiniteNumber(msg.room.beacon.y) && isFiniteNumber(msg.room.beacon.radius)
          ? { x: msg.room.beacon.x, y: msg.room.beacon.y, radius: msg.room.beacon.radius }
          : undefined;
      const room: RoomInfo = {
        id: msg.room.id,
        kind: msg.room.kind === "activity" ? "activity" : "hub",
        players: validIdList(msg.room.players),
        groups: validGroups(msg.room.groups),
        invites: validInvites(msg.room.invites),
        ...(typeof msg.room.activity === "string" ? { activity: msg.room.activity } : {}),
        ...(isFiniteNumber(msg.room.endsAtTick) ? { endsAtTick: msg.room.endsAtTick } : {}),
        ...(beacon ? { beacon } : {}),
      };
      this.handlers.onRoom(room, {
        tick: msg.tick,
        players: msg.snapshot.players,
        enemies: validEnemies(msg.snapshot.enemies),
        ack: {},
        receivedAt: performance.now(),
      });
    } else if (msg.t === "pong") {
      // Valid frame with nothing for the UI to do (this client sends no pings).
      return;
    } else if (msg.t === "snapshot") {
      if (!isFiniteNumber(msg.tick) || !isValidPlayers(msg.players)) {
        this.badMessage();
        return;
      }
      // A missing/garbled ack means "no acknowledgement in this snapshot"
      // (the room-message case), never a crash in the predictor.
      this.handlers.onSnapshot({
        tick: msg.tick,
        players: msg.players,
        enemies: validEnemies(msg.enemies),
        ack: validAck(msg.ack),
        receivedAt: performance.now(),
      });
    } else if (msg.t === "chat") {
      if (typeof msg.from !== "string" || typeof msg.text !== "string" || !isFiniteNumber(msg.tick)) {
        this.badMessage();
        return;
      }
      this.handlers.onChat?.({ from: msg.from, text: msg.text, tick: msg.tick });
    } else if (msg.t === "result") {
      if (
        typeof msg.activity !== "string" ||
        typeof msg.won !== "boolean" ||
        !isFiniteNumber(msg.xp) ||
        !isFiniteNumber(msg.score) ||
        !isRecord(msg.character) ||
        typeof (msg.character as { name?: unknown }).name !== "string" ||
        !isFiniteNumber((msg.character as { level?: unknown }).level)
      ) {
        this.badMessage();
        return;
      }
      this.handlers.onResult({ activity: msg.activity, won: msg.won, xp: msg.xp, score: msg.score, character: msg.character });
    } else if (msg.t === "error") {
      if (typeof msg.code !== "string") {
        this.badMessage();
        return;
      }
      this.handlers.onStatus(`error: ${msg.code}`);
      if (clearsToken(msg.code)) clearToken();
      if (stopsRetry(msg.code)) this.canRetry = false;
    } else {
      this.badMessage();
    }
  }
}
