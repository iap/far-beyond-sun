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
    enemies.push({
      id: e.id,
      kind: e.kind,
      behavior: e.behavior === "passive" ? "passive" : "hostile",
      x: e.x,
      y: e.y,
      hp: e.hp,
      maxHp,
      ...(strike ? { strike } : {}),
    });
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

/** A kill's reward, so the HUD can show the new total and level without reconnecting. */
export interface XpAward {
  gained: number;
  xp: number;
  level: number;
}

export interface RoomClientHandlers {
  onWelcome(session: Session, character: Character): void;
  onRoom(room: RoomInfo, snapshot: RoomSnapshot): void;
  onSnapshot(snapshot: RoomSnapshot): void;
  /** Optional: a headless client may have no chat surface to deliver lines to. */
  onChat?(message: ChatMessage): void;
  onXp?(award: XpAward): void;
  /**
   * Optional: a server `error` frame, with its human message, so the UI can
   * explain the failure instead of showing the raw code. onStatus still
   * receives `error: <code>` for the existing classification and gating.
   */
  onServerError?(code: string, message: string): void;
  onStatus(status: string): void;
}

/** How long the client waits for a welcome after a socket opens before retrying. */
export const HELLO_TIMEOUT_MS = 10_000;

/**
 * Error codes that invalidate the stored token: clear it so the next hello
 * starts a fresh session instead of replaying a rejected one.
 */
export function clearsToken(code: string): boolean {
  return code === "invalid_token" || code === "token_expired";
}

/**
 * Error codes reconnecting cannot fix: retrying would hammer a server that
 * will refuse again, or steal the session back from the tab that owns it.
 */
export function stopsRetry(code: string): boolean {
  return code === "session_replaced" || code === "origin" || code === "version" || code === "server_outdated";
}

/**
 * The client's half of the protocol. It sends intent only (hello, input, chat,
 * group, enter, return) and treats every snapshot as immutable authoritative state.
 */
export class RoomClient {
  /** True only when the CURRENT socket completed its welcome handshake. */
  get authenticated(): boolean {
    return this.authed;
  }

  private ws?: WebSocket;
  private seq = 0;
  private authed = false;
  private stopped = false;
  /** Cleared by an error reconnecting cannot fix: a version mismatch or a session another tab owns. */
  private canRetry = true;
  /** Grows while the server stays unreachable, so a full room is not hammered once a second. */
  private retryDelay = 1000;
  private retryTimer?: ReturnType<typeof setTimeout>;
  /** Client-side hello timeout for the current socket; cleared on welcome/close/stop. */
  private welcomeTimer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly url: string,
    private readonly handlers: RoomClientHandlers,
  ) {}

  private clearWelcomeTimer(): void {
    if (this.welcomeTimer !== undefined) {
      clearTimeout(this.welcomeTimer);
      this.welcomeTimer = undefined;
    }
  }

  private scheduleRetry(): void {
    if (this.stopped || !this.canRetry) return;
    if (this.retryTimer !== undefined) clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      this.connect();
    }, this.retryDelay);
    this.retryDelay = Math.min(this.retryDelay * 2, 10_000);
  }

  connect(): void {
    if (this.retryTimer !== undefined) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
    this.clearWelcomeTimer();
    // A new socket is unauthenticated until ITS welcome arrives: never send
    // input on the strength of an earlier socket's handshake.
    this.authed = false;
    this.canRetry = true;
    const previous = this.ws;
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.url);
    } catch {
      // A blocked or malformed URL must not throw out of the connect call;
      // report it and retry like any other transport failure.
      this.handlers.onStatus("connection error");
      this.scheduleRetry();
      return;
    }
    this.ws = ws;
    previous?.close(); // superseded: its handlers see a newer owner and stand down
    ws.onopen = () => {
      if (this.ws !== ws) return; // superseded before it opened
      this.clearWelcomeTimer();
      this.welcomeTimer = setTimeout(() => {
        if (this.ws !== ws) return;
        this.welcomeTimer = undefined;
        this.handlers.onStatus("connection error");
        ws.close(); // onclose schedules the existing retry
      }, HELLO_TIMEOUT_MS);
      const token = readToken();
      ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "hello", token }));
    };
    ws.onmessage = (event) => {
      if (this.ws !== ws) return; // late message from a superseded socket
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
      this.handle(msg, ws);
    };
    ws.onerror = () => {
      if (this.ws !== ws) return;
      this.handlers.onStatus("connection error");
    };
    ws.onclose = () => {
      if (this.ws !== ws) return; // a newer socket owns the connection (and its auth)
      this.clearWelcomeTimer();
      this.authed = false;
      if (!this.stopped && this.canRetry) {
        this.handlers.onStatus("reconnecting…");
        this.scheduleRetry();
      }
    };
  }

  stop(): void {
    this.stopped = true;
    this.clearWelcomeTimer();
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

  sendEnter(): void {
    if (!this.authed || this.ws?.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "enter" }));
  }

  sendReturn(): void {
    if (!this.authed || this.ws?.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "return" }));
  }

  private badMessage(): void {
    this.handlers.onStatus("bad message from server");
  }

  private handle(msg: ServerMessage, ws: WebSocket): void {
    if (!isRecord(msg)) {
      this.badMessage(); // JSON null/array/scalar frames carry no version to read
      return;
    }
    if (typeof msg.v === "number" && msg.v !== PROTOCOL_VERSION) {
      this.canRetry = false;
      this.handlers.onStatus("protocol mismatch");
      ws.close(); // close the socket that sent the mismatched frame, not a newer one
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
      this.clearWelcomeTimer();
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
      // Sanitise instead of dereferencing: main.ts filters room.invites, so
      // garbage there must degrade to empty defaults, not throw in the socket
      // handler.
      const room: RoomInfo = {
        id: msg.room.id,
        kind: msg.room.kind === "area" ? "area" : "hub",
        players: validIdList(msg.room.players),
        groups: validGroups(msg.room.groups),
        invites: validInvites(msg.room.invites),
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
    } else if (msg.t === "xp") {
      if (!isFiniteNumber(msg.gained) || !isFiniteNumber(msg.xp) || !isFiniteNumber(msg.level)) {
        this.badMessage();
        return;
      }
      this.handlers.onXp?.({ gained: msg.gained, xp: msg.xp, level: msg.level });
    } else if (msg.t === "error") {
      if (typeof msg.code !== "string") {
        this.badMessage();
        return;
      }
      // The friendly error surface hears first, so onStatus can explain the
      // refusal while it still keeps the existing `error: <code>` contract.
      this.handlers.onServerError?.(msg.code, typeof msg.message === "string" ? msg.message : "");
      this.handlers.onStatus(`error: ${msg.code}`);
      if (clearsToken(msg.code)) clearToken();
      // Retrying would steal the session back from the tab that owns it, or
      // hammer a server that will keep refusing this client, forever.
      if (stopsRetry(msg.code)) this.canRetry = false;
    } else {
      this.badMessage();
    }
  }
}
