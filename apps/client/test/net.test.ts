import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PROTOCOL_VERSION, type RoomInfo } from "@far-beyond-the-sun/engine";
import { HELLO_TIMEOUT_MS, RoomClient, clearsToken, stopsRetry, type RoomClientHandlers } from "../src/net";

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
    onXp: vi.fn(),
    onServerError: vi.fn(),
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

  it("reports authenticated only for the current welcomed socket", () => {
    const client = new RoomClient("ws://server.test:8787", handlers);
    expect(client.authenticated).toBe(false);
    client.connect();
    const ws = latestSocket();
    ws.simulateOpen();
    expect(client.authenticated).toBe(false);
    ws.simulateMessage(welcomeFrame("tok-1"));
    expect(client.authenticated).toBe(true);
    ws.simulateClose();
    expect(client.authenticated).toBe(false);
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

  it("delivers a well-formed chat line and drops a malformed one", () => {
    const { ws } = connectAndWelcome();
    vi.clearAllMocks();
    ws.simulateMessage({ v: PROTOCOL_VERSION, t: "chat", from: "p_2", text: "hello", tick: 7 });
    expect(handlers.onChat).toHaveBeenCalledWith({ from: "p_2", text: "hello", tick: 7 });

    ws.simulateMessage({ v: PROTOCOL_VERSION, t: "chat", from: "p_2", text: "hello" });
    expect(handlers.onChat).toHaveBeenCalledTimes(1);
    expect(handlers.onStatus).toHaveBeenCalledWith("bad message from server");
  });

  it("sanitises a room message with garbage invites/groups/kind instead of throwing downstream", () => {
    const { ws } = connectAndWelcome();
    vi.clearAllMocks();
    expect(() =>
      ws.simulateMessage({
        v: PROTOCOL_VERSION,
        t: "room",
        tick: 3,
        room: { id: "hub-1", kind: "weird", players: ["p_1", 42], groups: null, invites: "garbage", beacon: { x: "no" } },
        snapshot: { tick: 3, players: [{ id: "p_1", x: 1, y: 2, hp: 100, maxHp: 100 }] },
      }),
    ).not.toThrow();
    expect(handlers.onRoom).toHaveBeenCalledTimes(1);
    const roomArg = (handlers.onRoom.mock.calls[0] as [RoomInfo])[0];
    expect(roomArg.kind).toBe("hub");
    expect(roomArg.players).toEqual(["p_1"]);
    expect(roomArg.groups).toEqual([]);
    expect(roomArg.invites).toEqual([]);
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
        { id: "e_1", kind: "husk", behavior: "hostile", x: 1, y: 2, hp: 50, maxHp: 100, strike: { x: 3, y: 4, atTick: 99 } },
        { id: "e_2", kind: "husk", behavior: "passive", x: 5, y: 6, hp: 40, maxHp: "no", strike: { x: "no", y: 4, atTick: 99 } },
        { id: "e_3", kind: "husk", behavior: "weird", x: 7, y: 8, hp: 30 }, // no maxHp field at all
        { id: "e_4", kind: "husk", behavior: "passive", x: 9, y: 10, hp: Number.NaN, maxHp: 10 }, // hp is the must-have
        { id: "e_5", kind: "husk", behavior: "passive", x: 11, y: 12, hp: 25, maxHp: 0 }, // a zero ceiling must not hide hp
        { id: 7, kind: "husk" },
        null,
      ],
      ack: {},
    });
    expect(handlers.onSnapshot).toHaveBeenCalledTimes(1);
    const snapshot = (handlers.onSnapshot.mock.calls[0] as [{ enemies: unknown[] }])[0];
    expect(snapshot.enemies).toEqual([
      { id: "e_1", kind: "husk", behavior: "hostile", x: 1, y: 2, hp: 50, maxHp: 100, strike: { x: 3, y: 4, atTick: 99 } },
      // Malformed strike and maxHp are dropped/fall back; the enemy is kept.
      { id: "e_2", kind: "husk", behavior: "passive", x: 5, y: 6, hp: 40, maxHp: 40 },
      { id: "e_3", kind: "husk", behavior: "hostile", x: 7, y: 8, hp: 30, maxHp: 30 }, // unknown behaviour reads as hostile; missing ceiling falls back to hp
      { id: "e_5", kind: "husk", behavior: "passive", x: 11, y: 12, hp: 25, maxHp: 25 }, // zero ceiling falls back to hp too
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

  it("sets authenticated false as soon as connect() starts a new socket", () => {
    const { client } = connectAndWelcome();
    expect(client.authenticated).toBe(true);
    client.connect();
    expect(client.authenticated).toBe(false);
  });

  it("reports a throwing WebSocket constructor and retries instead of throwing", () => {
    vi.useFakeTimers();
    let attempts = 0;
    class ThrowingWebSocket {
      static readonly OPEN = 1;
      constructor() {
        attempts += 1;
        throw new Error("blocked");
      }
    }
    vi.stubGlobal("WebSocket", ThrowingWebSocket);
    const client = new RoomClient("ws://server.test:8787", handlers);
    expect(() => client.connect()).not.toThrow();
    expect(attempts).toBe(1);
    expect(handlers.onStatus).toHaveBeenCalledWith("connection error");
    vi.advanceTimersByTime(1000);
    expect(attempts).toBe(2);
  });

  it("ignores late open/message/error events from a superseded socket", () => {
    const { client, ws: first } = connectAndWelcome();
    client.connect();
    const second = latestSocket();
    vi.clearAllMocks();
    expect(first.sent).toHaveLength(1); // the first socket's original hello only

    first.simulateOpen(); // late onopen must not send a second hello
    expect(first.sent).toHaveLength(1);
    first.simulateMessage({ v: PROTOCOL_VERSION, t: "chat", from: "p_2", text: "late", tick: 1 });
    first.simulateMessage({ v: 999, t: "snapshot", tick: 1, players: [] });
    first.onerror?.();

    expect(handlers.onChat).not.toHaveBeenCalled();
    expect(handlers.onStatus).not.toHaveBeenCalledWith("protocol mismatch");
    expect(handlers.onStatus).not.toHaveBeenCalledWith("connection error");
    expect(second.closed).toBe(false); // the stale version mismatch did not close the new socket
  });

  it("closes the socket that sent a version mismatch", () => {
    const { ws } = connectAndWelcome();
    ws.simulateMessage({ v: 999, t: "snapshot", tick: 1, players: [], ack: {} });
    expect(ws.closed).toBe(true);
    expect(handlers.onStatus).toHaveBeenCalledWith("protocol mismatch");
  });

  it("gives up on a silent server after HELLO_TIMEOUT_MS and lets onclose retry", () => {
    vi.useFakeTimers();
    const client = new RoomClient("ws://server.test:8787", handlers);
    client.connect();
    const ws = latestSocket();
    ws.simulateOpen();
    expect(ws.sent).toHaveLength(1);
    vi.advanceTimersByTime(HELLO_TIMEOUT_MS - 1);
    expect(ws.closed).toBe(false);
    vi.advanceTimersByTime(1);
    expect(ws.closed).toBe(true);
    expect(handlers.onStatus).toHaveBeenCalledWith("connection error");
    ws.simulateClose(); // the browser fires close after ws.close()
    vi.advanceTimersByTime(1000);
    expect(FakeWebSocket.instances).toHaveLength(2);
  });

  it("clears the hello timeout on welcome and on stop", () => {
    vi.useFakeTimers();
    const { ws } = connectAndWelcome();
    vi.advanceTimersByTime(HELLO_TIMEOUT_MS + 1000);
    expect(ws.closed).toBe(false);
    expect(handlers.onStatus).not.toHaveBeenCalledWith("connection error");

    const client2 = new RoomClient("ws://server.test:8787", handlers);
    client2.connect();
    const ws2 = latestSocket();
    ws2.simulateOpen();
    client2.stop();
    expect(ws2.closed).toBe(true);
    vi.advanceTimersByTime(HELLO_TIMEOUT_MS + 1000);
    expect(handlers.onStatus).not.toHaveBeenCalledWith("connection error");
  });
});

describe("RoomClient error classification", () => {
  it("clears the token only for the token error codes and stops retry only for terminal ones", () => {
    for (const code of ["invalid_token", "token_expired"]) expect(clearsToken(code)).toBe(true);
    for (const code of ["session_replaced", "origin", "version", "server_outdated", "bad_json", "room_full", "internal"]) {
      expect(clearsToken(code)).toBe(false);
    }
    for (const code of ["session_replaced", "origin", "version", "server_outdated"]) expect(stopsRetry(code)).toBe(true);
    for (const code of ["invalid_token", "token_expired", "bad_json", "room_full", "internal"]) expect(stopsRetry(code)).toBe(false);
  });

  it("keeps retrying and keeps the token after a transient error", () => {
    vi.useFakeTimers();
    const { ws } = connectAndWelcome("tok-1");
    ws.simulateMessage({ v: PROTOCOL_VERSION, t: "error", code: "room_full", message: "busy" });
    expect(handlers.onStatus).toHaveBeenLastCalledWith("error: room_full");
    expect(handlers.onServerError).toHaveBeenLastCalledWith("room_full", "busy");
    expect(storage.peek(TOKEN_KEY)).toBe("tok-1");
    const before = FakeWebSocket.instances.length;
    ws.simulateClose();
    vi.advanceTimersByTime(1000);
    expect(FakeWebSocket.instances.length).toBe(before + 1);
  });

  it("passes the server message to onServerError while keeping onStatus's error code", () => {
    const { ws } = connectAndWelcome("tok-1");
    ws.simulateMessage({ v: PROTOCOL_VERSION, t: "error", code: "room_full", message: "the field is full" });
    expect(handlers.onServerError).toHaveBeenCalledWith("room_full", "the field is full");
    expect(handlers.onStatus).toHaveBeenCalledWith("error: room_full");
    ws.simulateMessage({ v: PROTOCOL_VERSION, t: "error", code: "bad_input", message: "bad direction" });
    expect(handlers.onServerError).toHaveBeenLastCalledWith("bad_input", "bad direction");
    expect(handlers.onStatus).toHaveBeenLastCalledWith("error: bad_input");
  });

  it("stops retrying after server_outdated, keeps the token and keeps the error status", () => {
    vi.useFakeTimers();
    const { ws } = connectAndWelcome("tok-1");
    ws.simulateMessage({ v: PROTOCOL_VERSION, t: "error", code: "server_outdated", message: "update" });
    expect(handlers.onStatus).toHaveBeenLastCalledWith("error: server_outdated");
    expect(storage.peek(TOKEN_KEY)).toBe("tok-1");
    const before = FakeWebSocket.instances.length;
    ws.simulateClose();
    vi.advanceTimersByTime(20_000);
    expect(FakeWebSocket.instances.length).toBe(before);
    expect(handlers.onStatus).toHaveBeenLastCalledWith("error: server_outdated");
    expect(storage.peek(TOKEN_KEY)).toBe("tok-1");
  });

  it("stops retrying after origin and version errors", () => {
    vi.useFakeTimers();
    for (const code of ["origin", "version"]) {
      const { ws } = connectAndWelcome("tok-1");
      ws.simulateMessage({ v: PROTOCOL_VERSION, t: "error", code, message: "no" });
      const before = FakeWebSocket.instances.length;
      ws.simulateClose();
      vi.advanceTimersByTime(20_000);
      expect(FakeWebSocket.instances.length).toBe(before);
    }
  });
});
