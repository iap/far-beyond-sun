/**
 * Shared wire protocol. Versioned from the first message: a server and client
 * that disagree on `v` must refuse to talk rather than half-work.
 *
 * v2 adds the `hello` handshake: the server no longer welcomes on connect, it
 * waits for the client's first message and answers with a session.
 *
 * v3 turns `group` into an invite the target must accept (`group_accept`),
 * carries pending invites in `RoomInfo`, and sends the updated character with a
 * result.
 *
 * v4 adds combat: player snapshots carry `hp` (down players stay listed at
 * hp 0 until they respawn) and snapshots carry the room's enemies.
 *
 * v5 adds the attack command and character-driven power: player snapshots
 * carry `maxHp` too, so a client can draw an hp bar without guessing.
 *
 * v6 exposes an enemy's telegraphed strike (locked point and landing tick) so
 * a client can draw the warning it must dodge.
 *
 * v7 (field line) reshapes the world around the field area: the room kind is
 * `hub | area`, a player enters and returns (`enter`/`return`) instead of
 * launching rounds, kills award xp (`xp` replaces the round `result`), the
 * room info drops the round clock and beacon, and enemy snapshots carry their
 * behaviour so the client can draw a passive creature differently.
 *
 * v8 (reconciled) merges the two divergent v7s: enemy snapshots carry BOTH
 * `behavior` (field line) and `maxHp` (activity-HUD line, so a bar shows a
 * fraction), and `PROTOCOL_VERSION` bumps to 8 because the field line's v7
 * and the activity line's v7 were never wire-compatible.
 *
 * `server_outdated` is an additive error code added without bumping
 * `PROTOCOL_VERSION`: older clients already treat any `error` status as fatal.
 */
export const PROTOCOL_VERSION = 8 as const;

/** Server-issued identifiers. Never key anything by a client-supplied string. */
export type PlayerId = string;
export type CharacterId = string;
export type RoomId = string;
export type EnemyId = string;

export interface PlayerSnapshot {
  id: PlayerId;
  x: number;
  y: number;
  /** Current hit points; 0 while down (respawn is the engine's). */
  hp: number;
  /** Hit-point ceiling from the character's stats. */
  maxHp: number;
}

/** How a non-player actor behaves: `passive` creatures never attack on their own. */
export type EnemyBehavior = "passive" | "hostile";

/** One non-player actor; `kind` names the content (e.g. a boss), hp 0 never ships. */
export interface EnemySnapshot {
  id: EnemyId;
  kind: string;
  /** Drawn differently by the client: a passive creature is not a threat. */
  behavior: EnemyBehavior;
  x: number;
  y: number;
  hp: number;
  /** Hit-point ceiling, so the bar's fraction is (hp / maxHp). */
  maxHp: number;
  /** Present while a strike winds up: the locked danger point and when it lands. */
  strike?: { x: number; y: number; atTick: number };
}

export interface Snapshot {
  tick: number;
  players: PlayerSnapshot[];
  enemies: EnemySnapshot[];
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

export type RoomKind = "hub" | "area";

/** Social state of a room, sent whenever it changes (join, leave, group, enter). */
export interface RoomInfo {
  id: RoomId;
  kind: RoomKind;
  players: PlayerId[];
  /** Groups as member id lists; empty when nobody is grouped. */
  groups: PlayerId[][];
  /** Pending group invites; a player joins a group only by accepting one. */
  invites: { from: PlayerId; to: PlayerId }[];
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
  | "server_outdated"
  | "room_full"
  | "bad_input"
  | "session_replaced"
  | "internal";

/** Every ErrorCode literal, in one runtime list the server and tests can exhaust. */
export const ERROR_CODES = [
  "version",
  "origin",
  "bad_json",
  "bad_message",
  "hello_timeout",
  "not_authenticated",
  "already_authenticated",
  "invalid_token",
  "token_expired",
  "server_outdated",
  "room_full",
  "bad_input",
  "session_replaced",
  "internal",
] as const satisfies readonly ErrorCode[];

/** 32 random bytes base64url is 43 characters; the cap leaves room for a future format. */
export const MAX_TOKEN_LENGTH = 64;
/** Cap for client-supplied ids in group/enter messages; they are validated against the server's own ids. */
export const MAX_ID_LENGTH = 64;
export const MAX_CHAT_LENGTH = 200;

export type ClientMessage =
  | { v: typeof PROTOCOL_VERSION; t: "hello"; token?: string }
  | { v: typeof PROTOCOL_VERSION; t: "input"; seq: number; dx: number; dy: number }
  | { v: typeof PROTOCOL_VERSION; t: "chat"; text: string }
  | { v: typeof PROTOCOL_VERSION; t: "group"; with: PlayerId }
  | { v: typeof PROTOCOL_VERSION; t: "group_accept"; from: PlayerId }
  | { v: typeof PROTOCOL_VERSION; t: "group_decline"; from: PlayerId }
  | { v: typeof PROTOCOL_VERSION; t: "enter" }
  | { v: typeof PROTOCOL_VERSION; t: "return" }
  | { v: typeof PROTOCOL_VERSION; t: "attack"; target: string }
  | { v: typeof PROTOCOL_VERSION; t: "ping"; ts: number };

export type ServerMessage =
  | { v: typeof PROTOCOL_VERSION; t: "welcome"; session: Session; character: Character; tick: number; snapshot: Snapshot }
  | { v: typeof PROTOCOL_VERSION; t: "room"; room: RoomInfo; tick: number; snapshot: Snapshot }
  | { v: typeof PROTOCOL_VERSION; t: "snapshot"; tick: number; players: PlayerSnapshot[]; enemies: EnemySnapshot[]; ack: Record<PlayerId, number> }
  | { v: typeof PROTOCOL_VERSION; t: "chat"; from: PlayerId; text: string; tick: number }
  | { v: typeof PROTOCOL_VERSION; t: "xp"; gained: number; xp: number; level: number }
  | { v: typeof PROTOCOL_VERSION; t: "pong"; ts: number }
  | { v: typeof PROTOCOL_VERSION; t: "error"; code: ErrorCode; message: string };

export function isClientMessage(value: unknown): value is ClientMessage {
  // Arrays are objects but never messages, and `v`/`t` must be the message's
  // own properties: a prototype-inherited version or type is not a message.
  // Extra unknown keys are deliberately allowed and ignored (forward
  // compatibility for additive fields).
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  if (!Object.hasOwn(value, "v") || !Object.hasOwn(value, "t")) return false;
  const m = value as Record<string, unknown>;
  if (m.v !== PROTOCOL_VERSION) return false;
  if (m.t === "hello") {
    return m.token === undefined || (typeof m.token === "string" && m.token.length > 0 && m.token.length <= MAX_TOKEN_LENGTH);
  }
  if (m.t === "input") {
    // A number that is not a safe integer or not finite would poison the
    // monotonic sequence or the direction for the rest of the session.
    return (
      typeof m.seq === "number" &&
      Number.isSafeInteger(m.seq) &&
      m.seq > 0 &&
      typeof m.dx === "number" &&
      Number.isFinite(m.dx) &&
      typeof m.dy === "number" &&
      Number.isFinite(m.dy)
    );
  }
  if (m.t === "chat") {
    return typeof m.text === "string" && m.text.length > 0 && m.text.length <= MAX_CHAT_LENGTH;
  }
  if (m.t === "group") {
    return typeof m.with === "string" && m.with.length > 0 && m.with.length <= MAX_ID_LENGTH;
  }
  if (m.t === "group_accept") {
    return typeof m.from === "string" && m.from.length > 0 && m.from.length <= MAX_ID_LENGTH;
  }
  if (m.t === "group_decline") {
    return typeof m.from === "string" && m.from.length > 0 && m.from.length <= MAX_ID_LENGTH;
  }
  if (m.t === "enter" || m.t === "return") return true;
  if (m.t === "attack") {
    return typeof m.target === "string" && m.target.length > 0 && m.target.length <= MAX_ID_LENGTH;
  }
  if (m.t === "ping") return typeof m.ts === "number" && Number.isFinite(m.ts);
  return false;
}

/** The `v` of a parsed message, so a version mismatch can be named instead of guessed. */
export function messageVersion(value: unknown): number | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const v = (value as Record<string, unknown>).v;
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}
