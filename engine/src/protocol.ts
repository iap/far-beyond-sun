/**
 * Shared wire protocol. Versioned from the first message: a server and client
 * that disagree on `v` must refuse to talk rather than half-work.
 *
 * v2 adds the `hello` handshake: the server no longer welcomes on connect, it
 * waits for the client's first message and answers with a session.
 */
export const PROTOCOL_VERSION = 2 as const;

/** Server-issued identifiers. Never key anything by a client-supplied string. */
export type PlayerId = string;
export type CharacterId = string;
export type RoomId = string;

export interface PlayerSnapshot {
  id: PlayerId;
  x: number;
  y: number;
}

export interface Snapshot {
  tick: number;
  players: PlayerSnapshot[];
}

/** The character the player carries through the world (concept data contract). */
export interface Character {
  id: CharacterId;
  name: string;
  archetype: string;
  level: number;
  xp: number;
  items: string[];
  stats: { hp: number; damage: number; speed: number };
}

export type RoomKind = "hub" | "activity";

/** Social state of a room, sent whenever it changes (join, leave, group, launch). */
export interface RoomInfo {
  id: RoomId;
  kind: RoomKind;
  players: PlayerId[];
  /** Groups as member id lists; empty when nobody is grouped. */
  groups: PlayerId[][];
  /** Activities only: the tick at which the activity ends. */
  endsAtTick?: number;
  /** Activities only: the objective area, so the client does not duplicate its radius. */
  beacon?: { x: number; y: number; radius: number };
}

/** The server's answer to a successful hello. The token is a bearer secret. */
export interface Session {
  token: string;
  playerId: PlayerId;
  characterId: CharacterId;
  roomId: RoomId;
}

export type ErrorCode =
  | "version"
  | "origin"
  | "bad_json"
  | "bad_message"
  | "hello_timeout"
  | "not_authenticated"
  | "already_authenticated"
  | "invalid_token"
  | "token_expired"
  | "room_full"
  | "bad_input"
  | "session_replaced"
  | "internal";

/** 32 random bytes base64url is 43 characters; the cap leaves room for a future format. */
export const MAX_TOKEN_LENGTH = 64;
/** Cap for client-supplied ids in group/launch messages; they are validated against the server's own ids. */
export const MAX_ID_LENGTH = 64;
export const MAX_CHAT_LENGTH = 200;

export type ClientMessage =
  | { v: 2; t: "hello"; token?: string }
  | { v: 2; t: "input"; seq: number; dx: number; dy: number }
  | { v: 2; t: "chat"; text: string }
  | { v: 2; t: "group"; with: PlayerId }
  | { v: 2; t: "launch"; activity: string }
  | { v: 2; t: "ping"; ts: number };

export type ServerMessage =
  | { v: 2; t: "welcome"; session: Session; character: Character; tick: number; snapshot: Snapshot }
  | { v: 2; t: "room"; room: RoomInfo; tick: number; snapshot: Snapshot }
  | { v: 2; t: "snapshot"; tick: number; players: PlayerSnapshot[]; ack: Record<PlayerId, number> }
  | { v: 2; t: "chat"; from: PlayerId; text: string; tick: number }
  | { v: 2; t: "result"; activity: string; won: boolean; xp: number; score: number }
  | { v: 2; t: "pong"; ts: number }
  | { v: 2; t: "error"; code: ErrorCode; message: string };

export function isClientMessage(value: unknown): value is ClientMessage {
  if (typeof value !== "object" || value === null) return false;
  const m = value as Record<string, unknown>;
  if (m.v !== PROTOCOL_VERSION) return false;
  if (m.t === "hello") {
    return m.token === undefined || (typeof m.token === "string" && m.token.length > 0 && m.token.length <= MAX_TOKEN_LENGTH);
  }
  if (m.t === "input") {
    return typeof m.seq === "number" && Number.isInteger(m.seq) && m.seq > 0 && typeof m.dx === "number" && typeof m.dy === "number";
  }
  if (m.t === "chat") {
    return typeof m.text === "string" && m.text.length > 0 && m.text.length <= MAX_CHAT_LENGTH;
  }
  if (m.t === "group") {
    return typeof m.with === "string" && m.with.length > 0 && m.with.length <= MAX_ID_LENGTH;
  }
  if (m.t === "launch") {
    return typeof m.activity === "string" && m.activity.length > 0 && m.activity.length <= MAX_ID_LENGTH;
  }
  if (m.t === "ping") return typeof m.ts === "number";
  return false;
}

/** The `v` of a parsed message, so a version mismatch can be named instead of guessed. */
export function messageVersion(value: unknown): number | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const v = (value as Record<string, unknown>).v;
  return typeof v === "number" ? v : undefined;
}
