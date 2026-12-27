import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PROTOCOL_VERSION, type RoomInfo } from "@far-beyond-the-sun/engine";
import { RoomClient, clearsToken, stopsRetry, type RoomClientHandlers } from "../src/net";

const TOKEN_KEY = "far-beyond-the-sun-token";

/** Minimal WebSocket stand-in: property handlers, manual open/message/close driving. */
class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  static readonly OPEN = 1;

  readyState = 0; // CONNECTING
  readonly sent: string[] = [];
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;

  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
    this.readyState = 3;
  }

  simulateOpen(): void {
    this.readyState = 1;
    this.onopen?.();
  }

  simulateMessage(data: unknown): void {
    this.onmessage?.({ data: typeof data === "string" ? data : JSON.stringify(data) });
  }

  simulateClose(): void {
    this.readyState = 3;
    this.onclose?.();
  }

  lastSent(): Record<string, unknown> {
    return JSON.parse(this.sent[this.sent.length - 1]) as Record<string, unknown>;
  }
}

class FakeStorage {
  private map = new Map<string, string>();
  throwing = false;

  getItem(key: string): string | null {
    if (this.throwing) throw new Error("storage blocked");
    return this.map.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    if (this.throwing) throw new Error("storage blocked");
    this.map.set(key, value);
  }

  removeItem(key: string): void {
    if (this.throwing) throw new Error("storage blocked");
    this.map.delete(key);
  }

  seed(key: string, value: string): void {
    this.map.set(key, value);
  }

  peek(key: string): string | undefined {
    return this.map.get(key);
  }
}

const SESSION = { token: "tok-1", playerId: "p_1", characterId: "c_1", roomId: "hub-1" };
const CHARACTER = { id: "c_1", name: "Wanderer-1", archetype: "spark", level: 1, xp: 0, items: [], stats: { hp: 100, damage: 10, speed: 220 } };

function makeHandlers() {
  return {
    onWelcome: vi.fn(),
    onRoom: vi.fn(),
    onSnapshot: vi.fn(),
    onChat: vi.fn(),
    onResult: vi.fn(),
    onStatus: vi.fn(),
  } satisfies RoomClientHandlers;
}

function welcomeFrame(token = "tok-1") {
  return { v: PROTOCOL_VERSION, t: "welcome", session: { ...SESSION, token }, character: CHARACTER, tick: 0, snapshot: { tick: 0, players: [] } };
}

let storage: FakeStorage;
let handlers: ReturnType<typeof makeHandlers>;

function latestSocket(): FakeWebSocket {
  return FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
}

function connectAndWelcome(token = "tok-1"): { client: RoomClient; ws: FakeWebSocket } {
  const client = new RoomClient("ws://server.test:8787", handlers);
  client.connect();
  const ws = latestSocket();
  ws.simulateOpen();
  ws.simulateMessage(welcomeFrame(token));
  return { client, ws };
}

beforeEach(() => {
  FakeWebSocket.instances = [];
  storage = new FakeStorage();
  handlers = makeHandlers();
  vi.stubGlobal("WebSocket", FakeWebSocket);
  vi.stubGlobal("localStorage", storage);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("RoomClient hello and token storage", () => {
  it("hellos without a token when none is stored, and with it when one is", () => {
    const client = new RoomClient("ws://server.test:8787", handlers);
    client.connect();
    latestSocket().simulateOpen();
    expect(latestSocket().lastSent()).toEqual({ v: PROTOCOL_VERSION, t: "hello" });

    storage.seed(TOKEN_KEY, "saved-token");
    const client2 = new RoomClient("ws://server.test:8787", handlers);
    client2.connect();
    latestSocket().simulateOpen();
    expect(latestSocket().lastSent()).toEqual({ v: PROTOCOL_VERSION, t: "hello", token: "saved-token" });
  });

  it("stores the welcome token and sends input only after welcome", () => {
    const { client, ws } = connectAndWelcome("tok-abc");
    expect(storage.peek(TOKEN_KEY)).toBe("tok-abc");
    expect(handlers.onWelcome).toHaveBeenCalledWith(SESSION && { ...SESSION, token: "tok-abc" }, CHARACTER);
    expect(client.sendInput(1, 0)).toBe(1);
    expect(JSON.parse(ws.sent[ws.sent.length - 1])).toEqual({ v: PROTOCOL_VERSION, t: "input", seq: 1, dx: 1, dy: 0 });
  });

  it("does not send input before welcome", () => {
    const client = new RoomClient("ws://server.test:8787", handlers);
    client.connect();
    latestSocket().simulateOpen();
    expect(client.sendInput(1, 0)).toBeUndefined();
  });

  it("keeps working in memory when localStorage throws on every access", () => {
    storage.throwing = true;
    const { client, ws } = connectAndWelcome("mem-token");
    // The throwing setItem must not swallow the welcome.
    expect(handlers.onWelcome).toHaveBeenCalledTimes(1);
    expect(client.sendInput(0, 1)).toBe(1);

    // Reconnect: hello carries the in-memory token despite storage still throwing.
    ws.simulateClose();
    client.connect();
    const ws2 = latestSocket();
    expect(() => ws2.simulateOpen()).not.toThrow();
    expect(ws2.lastSent()).toEqual({ v: PROTOCOL_VERSION, t: "hello", token: "mem-token" });
  });

  it("clears the stored token on invalid_token so the next hello starts fresh", () => {
    const { client, ws } = connectAndWelcome("tok-abc");
    ws.simulateMessage({ v: PROTOCOL_VERSION, t: "error", code: "invalid_token", message: "unknown token" });
    expect(storage.peek(TOKEN_KEY)).toBeUndefined();
    client.connect();
    latestSocket().simulateOpen();
    expect(latestSocket().lastSent()).toEqual({ v: PROTOCOL_VERSION, t: "hello" });
  });
});

describe("RoomClient malformed server messages", () => {
  it("reports bad JSON and non-string frames without calling handlers", () => {
    const { ws } = connectAndWelcome();
    vi.clearAllMocks();
    expect(() => ws.simulateMessage("{not json")).not.toThrow();
    expect(() => ws.onmessage?.({ data: { binary: true } })).not.toThrow();
    expect(handlers.onStatus).toHaveBeenCalledWith("bad message from server");
    expect(handlers.onSnapshot).not.toHaveBeenCalled();
  });

  it("drops a snapshot with garbage players instead of throwing into the frame loop", () => {
    const { ws } = connectAndWelcome();
    vi.clearAllMocks();
    expect(() => ws.simulateMessage({ v: PROTOCOL_VERSION, t: "snapshot", tick: 5, players: [{ id: "p_1", x: "fast", y: 0 }], ack: {} })).not.toThrow();
    expect(handlers.onSnapshot).not.toHaveBeenCalled();
    expect(handlers.onStatus).toHaveBeenCalledWith("bad message from server");
  });

  it("tolerates a snapshot with a missing ack by delivering an empty one", () => {
    const { ws } = connectAndWelcome();
    vi.clearAllMocks();
    ws.simulateMessage({ v: PROTOCOL_VERSION, t: "snapshot", tick: 5, players: [{ id: "p_1", x: 10, y: 20, hp: 100, maxHp: 100 }] });
    expect(handlers.onSnapshot).toHaveBeenCalledTimes(1);
    const snapshot = (handlers.onSnapshot.mock.calls[0] as [{ ack: Record<string, number> }])[0];
    expect(snapshot.ack).toEqual({});
  });

  it("drops null and version-less frames without closing or disabling retry", () => {
    vi.useFakeTimers();
    const { ws } = connectAndWelcome();
    vi.clearAllMocks();
    expect(() => ws.simulateMessage("null")).not.toThrow();
    expect(() => ws.simulateMessage({ t: "snapshot", tick: 1, players: [] })).not.toThrow(); // no v at all
    expect(handlers.onSnapshot).not.toHaveBeenCalled();
    expect(ws.closed).toBe(false);

    const before = FakeWebSocket.instances.length;
    ws.simulateClose();
    vi.advanceTimersByTime(1000);
    expect(FakeWebSocket.instances.length).toBe(before + 1); // retry still alive
  });

  it("ignores pong frames instead of reporting them as bad messages", () => {
    const { ws } = connectAndWelcome();
    vi.clearAllMocks();
    ws.simulateMessage({ v: PROTOCOL_VERSION, t: "pong", ts: 123 });
    expect(handlers.onStatus).not.toHaveBeenCalledWith("bad message from server");
  });

  it("sanitises a room message with garbage invites/groups/kind instead of throwing downstream", () => {
    const { ws } = connectAndWelcome();
    vi.clearAllMocks();
    expect(() =>
      ws.simulateMessage({
        v: PROTOCOL_VERSION,
        t: "room",
        tick: 3,
        room: { id: "hub-1", kind: "weird", activity: 42, players: ["p_1", 42], groups: null, invites: "garbage", beacon: { x: "no" } },
        snapshot: { tick: 3, players: [{ id: "p_1", x: 1, y: 2, hp: 100, maxHp: 100 }] },
      }),
    ).not.toThrow();
    expect(handlers.onRoom).toHaveBeenCalledTimes(1);
    const roomArg = (handlers.onRoom.mock.calls[0] as [RoomInfo])[0];
    expect(roomArg.kind).toBe("hub");
    expect(roomArg.players).toEqual(["p_1"]);
    expect(roomArg.groups).toEqual([]);
    expect(roomArg.invites).toEqual([]);
    expect(roomArg.beacon).toBeUndefined();
    expect(roomArg.activity).toBeUndefined(); // a non-string kind is dropped, not coerced
  });

  it("keeps the activity kind on a room message so the HUD can title it", () => {
    const { ws } = connectAndWelcome();
    vi.clearAllMocks();
    ws.simulateMessage({
      v: PROTOCOL_VERSION,
      t: "room",
      tick: 3,
      room: { id: "act-1", kind: "activity", activity: "spar", players: [], groups: [], invites: [] },
      snapshot: { tick: 3, players: [] },
    });
    expect(handlers.onRoom).toHaveBeenCalledTimes(1);
    const roomArg = (handlers.onRoom.mock.calls[0] as [RoomInfo])[0];
    expect(roomArg.activity).toBe("spar");
  });

  it("sanitises enemies in snapshots instead of trusting them", () => {
    const { ws } = connectAndWelcome();
    vi.clearAllMocks();
    ws.simulateMessage({
      v: PROTOCOL_VERSION,
      t: "snapshot",
      tick: 5,
      players: [{ id: "p_1", x: 10, y: 20, hp: 100, maxHp: 100 }],
      enemies: [
        { id: "e_1", kind: "husk", x: 1, y: 2, hp: 50, maxHp: 100, strike: { x: 3, y: 4, atTick: 99 } },
        { id: "e_2", kind: "husk", x: 5, y: 6, hp: 40, maxHp: "no", strike: { x: "no", y: 4, atTick: 99 } },
        { id: "e_3", kind: "husk", x: 7, y: 8, hp: 30 }, // no maxHp field at all
        { id: "e_4", kind: "husk", x: 9, y: 10, hp: Number.NaN, maxHp: 10 }, // hp is the must-have
        { id: "e_5", kind: "husk", x: 11, y: 12, hp: 25, maxHp: 0 }, // a zero ceiling must not hide hp
        { id: 7, kind: "husk" },
        null,
      ],
      ack: {},
    });
    expect(handlers.onSnapshot).toHaveBeenCalledTimes(1);
    const snapshot = (handlers.onSnapshot.mock.calls[0] as [{ enemies: unknown[] }])[0];
    expect(snapshot.enemies).toEqual([
      { id: "e_1", kind: "husk", x: 1, y: 2, hp: 50, maxHp: 100, strike: { x: 3, y: 4, atTick: 99 } },
      // Malformed strike and maxHp are dropped/fall back; the enemy is kept.
      { id: "e_2", kind: "husk", x: 5, y: 6, hp: 40, maxHp: 40 },
      { id: "e_3", kind: "husk", x: 7, y: 8, hp: 30, maxHp: 30 }, // missing ceiling falls back to hp, never dropped
      { id: "e_5", kind: "husk", x: 11, y: 12, hp: 25, maxHp: 25 }, // zero ceiling falls back to hp too
    ]);
  });

  it("drops a welcome without a usable session and stays unauthenticated", () => {
    for (const session of [undefined, { token: "t" }, { token: "t", playerId: "" }]) {
      const client = new RoomClient("ws://server.test:8787", handlers);
      client.connect();
      const ws = latestSocket();
      ws.simulateOpen();
      ws.simulateMessage({ v: PROTOCOL_VERSION, t: "welcome", session, character: CHARACTER, tick: 0, snapshot: { tick: 0, players: [] } });
      expect(handlers.onWelcome).not.toHaveBeenCalled();
      expect(client.sendInput(1, 0)).toBeUndefined();
    }
  });

  it("drops a player snapshot without a usable hp", () => {
    const { ws } = connectAndWelcome();
    vi.clearAllMocks();
    ws.simulateMessage({ v: PROTOCOL_VERSION, t: "snapshot", tick: 5, players: [{ id: "p_1", x: 10, y: 20 }], ack: {} });
    expect(handlers.onSnapshot).not.toHaveBeenCalled();
    expect(handlers.onStatus).toHaveBeenCalledWith("bad message from server");
  });
});

describe("RoomClient reconnect behaviour", () => {
  it("backs off exponentially between retries", () => {
    vi.useFakeTimers();
    const client = new RoomClient("ws://server.test:8787", handlers);
    client.connect();
    expect(FakeWebSocket.instances).toHaveLength(1);

    latestSocket().simulateClose();
    vi.advanceTimersByTime(999);
    expect(FakeWebSocket.instances).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(FakeWebSocket.instances).toHaveLength(2);

    latestSocket().simulateClose();
    vi.advanceTimersByTime(1000);
    expect(FakeWebSocket.instances).toHaveLength(2); // second delay is 2000ms
    vi.advanceTimersByTime(1000);
    expect(FakeWebSocket.instances).toHaveLength(3);
  });

  it("does not retry after a protocol mismatch or session replacement", () => {
    vi.useFakeTimers();
    const { ws } = connectAndWelcome();
    ws.simulateMessage({ v: 999, t: "snapshot", tick: 1, players: [], ack: {} });
    expect(handlers.onStatus).toHaveBeenCalledWith("protocol mismatch");
    const before = FakeWebSocket.instances.length;
    ws.simulateClose();
    vi.advanceTimersByTime(20_000);
    expect(FakeWebSocket.instances).toHaveLength(before);

    const second = connectAndWelcome();
    second.ws.simulateMessage({ v: PROTOCOL_VERSION, t: "error", code: "session_replaced", message: "taken" });
    const beforeSecond = FakeWebSocket.instances.length;
    second.ws.simulateClose();
    vi.advanceTimersByTime(20_000);
    expect(FakeWebSocket.instances).toHaveLength(beforeSecond);
  });

  it("a stale socket closing does not clear the newer socket's authentication", () => {
    const { client, ws: first } = connectAndWelcome();
    client.connect(); // manual reconnect supersedes the first socket
    const second = latestSocket();
    expect(first.closed).toBe(true);
    second.simulateOpen();
    second.simulateMessage(welcomeFrame("tok-2"));
    expect(client.sendInput(1, 0)).toBe(1);

    first.simulateClose(); // late close event from the superseded socket
    expect(client.sendInput(0, 1)).toBe(2);
  });
});

describe("RoomClient error classification", () => {
  const transientCodes = [
    "room_full",
    "bad_input",
    "bad_message",
    "bad_json",
    "hello_timeout",
    "not_authenticated",
    "already_authenticated",
    "internal",
  ] as const;

  it("only invalid_token and token_expired clear the stored token", () => {
    expect(clearsToken("invalid_token")).toBe(true);
    expect(clearsToken("token_expired")).toBe(true);
    for (const code of [...transientCodes, "version", "origin", "server_outdated", "session_replaced"]) {
      expect(clearsToken(code)).toBe(false);
    }
  });

  it("stops retrying for session_replaced, origin, version and server_outdated only", () => {
    expect(stopsRetry("session_replaced")).toBe(true);
    expect(stopsRetry("origin")).toBe(true);
    expect(stopsRetry("version")).toBe(true);
    expect(stopsRetry("server_outdated")).toBe(true);
    for (const code of [...transientCodes, "invalid_token", "token_expired"]) {
      expect(stopsRetry(code)).toBe(false);
    }
  });

  it("keeps reconnecting after a transient error and keeps the token", () => {
    for (const code of transientCodes) {
      vi.useFakeTimers();
      FakeWebSocket.instances = [];
      const { ws } = connectAndWelcome("tok-abc");
      ws.simulateMessage({ v: PROTOCOL_VERSION, t: "error", code, message: "transient" });
      expect(handlers.onStatus).toHaveBeenLastCalledWith(`error: ${code}`);
      expect(storage.peek(TOKEN_KEY)).toBe("tok-abc");
      const before = FakeWebSocket.instances.length;
      ws.simulateClose();
      vi.advanceTimersByTime(1000);
      expect(FakeWebSocket.instances.length).toBe(before + 1);
      vi.useRealTimers();
    }
  });

  it("stops reconnecting after origin, version (matching v), session_replaced and server_outdated", () => {
    vi.useFakeTimers();
    for (const code of ["origin", "version", "session_replaced", "server_outdated"] as const) {
      FakeWebSocket.instances = [];
      const { ws } = connectAndWelcome("tok-abc");
      ws.simulateMessage({ v: PROTOCOL_VERSION, t: "error", code, message: "fatal" });
      expect(handlers.onStatus).toHaveBeenLastCalledWith(`error: ${code}`);
      expect(storage.peek(TOKEN_KEY)).toBe("tok-abc"); // none of these is a token failure
      const before = FakeWebSocket.instances.length;
      ws.simulateClose();
      vi.advanceTimersByTime(20_000);
      expect(FakeWebSocket.instances).toHaveLength(before);
    }
  });

  it("never clears the token for server_outdated", () => {
    const { ws } = connectAndWelcome("tok-abc");
    ws.simulateMessage({ v: PROTOCOL_VERSION, t: "error", code: "server_outdated", message: "update the client" });
    expect(handlers.onStatus).toHaveBeenLastCalledWith("error: server_outdated");
    expect(storage.peek(TOKEN_KEY)).toBe("tok-abc");
  });

  it("keeps the server_outdated status and token when the server closes the socket, with no retry", () => {
    vi.useFakeTimers();
    const { ws } = connectAndWelcome("tok-abc");
    ws.simulateMessage({ v: PROTOCOL_VERSION, t: "error", code: "server_outdated", message: "update the client" });
    expect(handlers.onStatus).toHaveBeenLastCalledWith("error: server_outdated");
    const before = FakeWebSocket.instances.length;
    vi.clearAllMocks();
    ws.simulateClose(); // the server closes with 1008 right after the error
    vi.advanceTimersByTime(20_000);
    expect(FakeWebSocket.instances).toHaveLength(before); // no retry timer fired
    expect(handlers.onStatus).not.toHaveBeenCalled(); // no 'reconnecting…' overwrite
    expect(storage.peek(TOKEN_KEY)).toBe("tok-abc");
  });

  it("clears the token for token_expired too", () => {
    const { ws } = connectAndWelcome("tok-abc");
    ws.simulateMessage({ v: PROTOCOL_VERSION, t: "error", code: "token_expired", message: "expired" });
    expect(storage.peek(TOKEN_KEY)).toBeUndefined();
  });
});
