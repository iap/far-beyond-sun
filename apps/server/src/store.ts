/**
 * Durable world-layer store (ADR 0003).
 *
 * One writer (this server process), one seam: the room code talks to `Store`,
 * never to storage directly. `InMemoryStore` is the default (tests, dev);
 * `SqliteStore` persists characters, hashed sessions and id counters across
 * restarts behind the same interface. Rooms, groups, chat and command logs
 * stay ephemeral in the room code and are never stored here.
 *
 * Tokens are bearer secrets: callers pass a SHA-256 hash (`hashToken`) as the
 * key and the stored session copy has its token blanked, so plaintext tokens
 * never reach disk. Loads return copies, so a mutation only persists when
 * the caller saves it back.
 */
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { Character, CharacterId, Session } from "@far-beyond-the-sun/engine";

export type IdKind = "player" | "character" | "activity" | "group";

/** A persisted session. `token` is always blank: the hash is the key. */
export interface StoredSession {
  session: Session;
  expiresAt: number;
}

export interface Store {
  /** Monotonic id counter per kind, starting at 1. Survives restarts when durable. */
  nextId(kind: IdKind): number;
  loadCharacter(id: CharacterId): Character | undefined;
  saveCharacter(character: Character): void;
  deleteCharacter(id: CharacterId): void;
  createSession(tokenHash: string, session: Session, expiresAt: number): void;
  findSession(tokenHash: string): StoredSession | undefined;
  /** Refresh expiry and room hint at a boundary (hello, move, disconnect). */
  touchSession(tokenHash: string, expiresAt: number, roomId: Session["roomId"]): void;
  revokeSession(tokenHash: string): void;
  /** Every persisted session, for expiry sweeps and capacity eviction. */
  listSessions(): Array<StoredSession & { tokenHash: string }>;
  close(): void;
}

/** The at-rest key for a bearer token. The plaintext is never stored. */
export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("base64url");
}

function blankToken(session: Session): Session {
  return { ...session, token: "" };
}

function cloneCharacter(character: Character): Character {
  return { ...character, items: [...character.items], stats: { ...character.stats } };
}

export class InMemoryStore implements Store {
  private counters = new Map<IdKind, number>();
  private characters = new Map<CharacterId, Character>();
  private sessions = new Map<string, StoredSession>();

  nextId(kind: IdKind): number {
    const next = (this.counters.get(kind) ?? 0) + 1;
    this.counters.set(kind, next);
    return next;
  }

  loadCharacter(id: CharacterId): Character | undefined {
    const found = this.characters.get(id);
    return found ? cloneCharacter(found) : undefined;
  }

  saveCharacter(character: Character): void {
    this.characters.set(character.id, cloneCharacter(character));
  }

  deleteCharacter(id: CharacterId): void {
    this.characters.delete(id);
  }

  createSession(tokenHash: string, session: Session, expiresAt: number): void {
    this.sessions.set(tokenHash, { session: blankToken(session), expiresAt });
  }

  findSession(tokenHash: string): StoredSession | undefined {
    const found = this.sessions.get(tokenHash);
    return found ? { session: { ...found.session }, expiresAt: found.expiresAt } : undefined;
  }

  touchSession(tokenHash: string, expiresAt: number, roomId: Session["roomId"]): void {
    const found = this.sessions.get(tokenHash);
    if (found) this.sessions.set(tokenHash, { session: { ...found.session, roomId }, expiresAt });
  }

  revokeSession(tokenHash: string): void {
    this.sessions.delete(tokenHash);
  }

  listSessions(): Array<StoredSession & { tokenHash: string }> {
    return [...this.sessions.entries()].map(([tokenHash, stored]) => ({
      tokenHash,
      session: { ...stored.session },
      expiresAt: stored.expiresAt,
    }));
  }

  close(): void {
    // Nothing to flush: in-memory state dies with the process by design.
  }
}

const SCHEMA_VERSION = 1;

export class SqliteStore implements Store {
  private db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    const version = (this.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
    if (version > SCHEMA_VERSION) {
      this.db.close();
      throw new Error(`unsupported store schema version ${version} (this server speaks ${SCHEMA_VERSION})`);
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS counters (kind TEXT PRIMARY KEY, value INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS characters (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, data TEXT NOT NULL, expires_at INTEGER NOT NULL);
    `);
    if (version === 0) this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  }

  nextId(kind: IdKind): number {
    const row = this.db
      .prepare("INSERT INTO counters (kind, value) VALUES (?, 1) ON CONFLICT(kind) DO UPDATE SET value = value + 1 RETURNING value")
      .get(kind) as { value: number };
    return Number(row.value);
  }

  loadCharacter(id: CharacterId): Character | undefined {
    const row = this.db.prepare("SELECT data FROM characters WHERE id = ?").get(id) as { data: string } | undefined;
    return row ? (JSON.parse(row.data) as Character) : undefined;
  }

  saveCharacter(character: Character): void {
    this.db
      .prepare("INSERT INTO characters (id, data) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data")
      .run(character.id, JSON.stringify(character));
  }

  deleteCharacter(id: CharacterId): void {
    this.db.prepare("DELETE FROM characters WHERE id = ?").run(id);
  }

  createSession(tokenHash: string, session: Session, expiresAt: number): void {
    this.db
      .prepare(
        "INSERT INTO sessions (token_hash, data, expires_at) VALUES (?, ?, ?) ON CONFLICT(token_hash) DO UPDATE SET data = excluded.data, expires_at = excluded.expires_at",
      )
      .run(tokenHash, JSON.stringify(blankToken(session)), expiresAt);
  }

  findSession(tokenHash: string): StoredSession | undefined {
    const row = this.db.prepare("SELECT data, expires_at FROM sessions WHERE token_hash = ?").get(tokenHash) as
      { data: string; expires_at: number } | undefined;
    return row ? { session: JSON.parse(row.data) as Session, expiresAt: Number(row.expires_at) } : undefined;
  }

  touchSession(tokenHash: string, expiresAt: number, roomId: Session["roomId"]): void {
    const row = this.db.prepare("SELECT data FROM sessions WHERE token_hash = ?").get(tokenHash) as { data: string } | undefined;
    if (!row) return;
    const session = { ...(JSON.parse(row.data) as Session), roomId };
    this.db.prepare("UPDATE sessions SET data = ?, expires_at = ? WHERE token_hash = ?").run(JSON.stringify(session), expiresAt, tokenHash);
  }

  revokeSession(tokenHash: string): void {
    this.db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(tokenHash);
  }

  listSessions(): Array<StoredSession & { tokenHash: string }> {
    return (
      this.db.prepare("SELECT token_hash, data, expires_at FROM sessions").all() as Array<{
        token_hash: string;
        data: string;
        expires_at: number;
      }>
    ).map((row) => ({ tokenHash: row.token_hash, session: JSON.parse(row.data) as Session, expiresAt: Number(row.expires_at) }));
  }

  close(): void {
    this.db.close();
  }
}
