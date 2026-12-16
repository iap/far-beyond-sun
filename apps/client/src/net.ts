import { PROTOCOL_VERSION, type Character, type PlayerSnapshot, type RoomInfo, type ServerMessage, type Session } from "@far-beyond-the-sun/engine";

const TOKEN_KEY = "far-beyond-the-sun-token";

export interface RoomSnapshot {
  tick: number;
  players: PlayerSnapshot[];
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
  onChat(message: ChatMessage): void;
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
    const ws = new WebSocket(this.url);
    this.ws = ws;
    ws.onopen = () => {
      const token = localStorage.getItem(TOKEN_KEY) ?? undefined;
      ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "hello", token }));
    };
    ws.onmessage = (event) => {
      let msg: ServerMessage;
      try {
        msg = JSON.parse(event.data as string) as ServerMessage;
      } catch {
        this.handlers.onStatus("bad message from server");
        return;
      }
      this.handle(msg);
    };
    ws.onerror = () => this.handlers.onStatus("connection error");
    ws.onclose = () => {
      this.authed = false;
      if (this.ws !== ws) return; // a newer socket owns the connection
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

  sendLaunch(activity: string): void {
    if (!this.authed || this.ws?.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "launch", activity }));
  }

  private handle(msg: ServerMessage): void {
    if (msg.v !== PROTOCOL_VERSION) {
      this.canRetry = false;
      this.handlers.onStatus("protocol mismatch");
      this.ws?.close();
      return;
    }
    if (msg.t === "welcome") {
      this.authed = true;
      this.retryDelay = 1000; // a working connection resets the backoff
      localStorage.setItem(TOKEN_KEY, msg.session.token);
      this.handlers.onWelcome(msg.session, msg.character);
    } else if (msg.t === "room") {
      this.handlers.onRoom(msg.room, { tick: msg.tick, players: msg.snapshot.players, ack: {}, receivedAt: performance.now() });
    } else if (msg.t === "snapshot") {
      this.handlers.onSnapshot({ tick: msg.tick, players: msg.players, ack: msg.ack, receivedAt: performance.now() });
    } else if (msg.t === "chat") {
      this.handlers.onChat({ from: msg.from, text: msg.text, tick: msg.tick });
    } else if (msg.t === "result") {
      this.handlers.onResult({ activity: msg.activity, won: msg.won, xp: msg.xp, score: msg.score, character: msg.character });
    } else if (msg.t === "error") {
      this.handlers.onStatus(`error: ${msg.code}`);
      if (msg.code === "invalid_token" || msg.code === "token_expired") localStorage.removeItem(TOKEN_KEY);
      // Retrying would steal the session back from the tab that owns it, forever.
      if (msg.code === "session_replaced") this.canRetry = false;
    }
  }
}
