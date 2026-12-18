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
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import type { Character, CharacterId, Session } from "@far-beyond-the-sun/engine";

export type IdKind = "player" | "character" | "activity" | "group";

/** A persisted session. `token` is always blank: the hash is the key. */
export interface StoredSession {
  session: Session;
  expiresAt: number;
  /** When the session first issued a token; rotation preserves it (absolute lifetime). */
  createdAt: number;
}

export interface Store {
  /** Monotonic id counter per kind, starting at 1. Survives restarts when durable. */
  nextId(kind: IdKind): number;
  loadCharacter(id: CharacterId): Character | undefined;
  saveCharacter(character: Character): void;
  deleteCharacter(id: CharacterId): void;
  /**
   * `createdAt` defaults to now; on conflict with a stored hash the stored
   * value wins, so rotation can never restart the absolute lifetime.
   */
  createSession(tokenHash: string, session: Session, expiresAt: number, createdAt?: number): void;
  findSession(tokenHash: string): StoredSession | undefined;
  /** Refresh expiry and room hint at a boundary (hello, move, disconnect). */
  touchSession(tokenHash: string, expiresAt: number, roomId: Session["roomId"]): void;
  revokeSession(tokenHash: string): void;
  /** Every persisted session, for expiry sweeps and capacity eviction. */
  listSessions(): Array<StoredSession & { tokenHash: string }>;
  /**
   * Run `fn` atomically: either every write inside commits, or (on throw)
   * none of them do, and the error propagates. Nested calls join the outer
   * transaction (no savepoints). `fn` must be synchronous.
   */
  transaction<T>(fn: () => T): T;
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function finiteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * Shape version of a persisted character record. Every save stamps it; a row
 * from a NEWER version is preserved untouched (see `parseCharacter`) instead of
 * being quarantined, so a downgrade or a rolling deploy can never destroy real
 * players' characters. Rows without a version are legacy v1-shape and load.
 */
export const CHARACTER_VERSION = 1;

/** `future`: written by a newer server - keep the row, do not interpret it. */
type ParsedCharacter = Character | "future" | undefined;

/**
 * Decode a persisted character: the record, `"future"` for a newer shape
 * version, or undefined when the row is not valid JSON or does not match the
 * current shape. A corrupt row quarantines (one player fails cleanly) rather
 * than throwing inside a socket handler or the sweeper.
 */
function parseCharacter(data: string): ParsedCharacter {
  let value: unknown;
  try {
    value = JSON.parse(data);
  } catch {
    return undefined;
  }
  if (!isRecord(value)) return undefined;
  const { id, name, archetype, level, xp, items, stats } = value;
  if (typeof value.v === "number" && value.v > CHARACTER_VERSION) return "future";
  if (typeof id !== "string" || typeof name !== "string" || typeof archetype !== "string") return undefined;
  if (!finiteNumber(level) || !finiteNumber(xp)) return undefined;
  if (!Array.isArray(items) || !items.every((item) => typeof item === "string")) return undefined;
  if (!isRecord(stats) || !finiteNumber(stats.hp) || !finiteNumber(stats.damage) || !finiteNumber(stats.speed)) return undefined;
  return {
    id,
    name,
    archetype,
    level,
    xp,
    items: [...items],
    stats: { hp: stats.hp, damage: stats.damage, speed: stats.speed },
  };
}

/** Decode a persisted session; same quarantine contract as `parseCharacter`. */
function parseSession(data: string): Session | undefined {
  let value: unknown;
  try {
    value = JSON.parse(data);
  } catch {
    return undefined;
  }
  if (!isRecord(value)) return undefined;
  const { token, playerId, characterId, roomId } = value;
  if (typeof token !== "string" || typeof playerId !== "string" || typeof characterId !== "string" || typeof roomId !== "string") {
    return undefined;
  }
  return { token, playerId, characterId, roomId };
}

export class InMemoryStore implements Store {
  private counters = new Map<IdKind, number>();
  private characters = new Map<CharacterId, Character>();
  private sessions = new Map<string, StoredSession>();
  private txDepth = 0;

  transaction<T>(fn: () => T): T {
    if (this.txDepth > 0) return fn(); // nested calls join the outer transaction
    // Shallow map snapshots are sound: every mutator replaces values with
    // fresh copies and loads hand out clones, so nothing mutates through a
    // snapshot reference.
    const counters = new Map(this.counters);
    const characters = new Map(this.characters);
    const sessions = new Map(this.sessions);
    this.txDepth++;
    try {
      const result = fn();
      this.txDepth--;
      return result;
    } catch (error) {
      this.counters = counters;
      this.characters = characters;
      this.sessions = sessions;
      this.txDepth--;
      throw error;
    }
  }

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

  createSession(tokenHash: string, session: Session, expiresAt: number, createdAt: number = Date.now()): void {
    // createdAt anchors the absolute age cap: re-creating a session for a
    // stored hash keeps the original lifetime instead of restarting it.
    const existing = this.sessions.get(tokenHash);
    this.sessions.set(tokenHash, { session: blankToken(session), expiresAt, createdAt: existing?.createdAt ?? createdAt });
  }

  findSession(tokenHash: string): StoredSession | undefined {
    const found = this.sessions.get(tokenHash);
    return found ? { session: { ...found.session }, expiresAt: found.expiresAt, createdAt: found.createdAt } : undefined;
  }

  touchSession(tokenHash: string, expiresAt: number, roomId: Session["roomId"]): void {
    const found = this.sessions.get(tokenHash);
    // Keep createdAt: a touch slides the idle expiry, never the session's age.
    if (found) this.sessions.set(tokenHash, { ...found, session: { ...found.session, roomId }, expiresAt });
  }

  revokeSession(tokenHash: string): void {
    this.sessions.delete(tokenHash);
  }

  listSessions(): Array<StoredSession & { tokenHash: string }> {
    return [...this.sessions.entries()].map(([tokenHash, stored]) => ({
      tokenHash,
      session: { ...stored.session },
      expiresAt: stored.expiresAt,
      createdAt: stored.createdAt,
    }));
  }

  close(): void {
    // Nothing to flush: in-memory state dies with the process by design.
  }
}

/**
 * Exclusive single-writer lock for a durable store file (ADR 0003: one
 * writer). A second live process naming the same file fails fast with a
 * clear message instead of split-braining two room states over one store;
 * a lock left by a dead process is taken over. In-memory paths skip locking.
 */
function acquireStoreLock(path: string): string | undefined {
  if (path === ":memory:") return undefined;
  const lockPath = `${path}.lock`;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(lockPath, `${process.pid}\n`, { flag: "wx" });
      return lockPath;
    } catch (error) {
      if ((error as { code?: string }).code !== "EEXIST") throw error;
      const pid = Number(readFileSync(lockPath, "utf8").trim());
      let alive = false;
      if (Number.isInteger(pid) && pid > 0) {
        try {
          process.kill(pid, 0);
          alive = true;
        } catch (probe) {
          alive = (probe as { code?: string }).code === "EPERM";
        }
      }
      if (alive) throw new Error(`store file ${path} is already in use by process ${pid} (one writer only, ADR 0003)`);
      unlinkSync(lockPath); // stale lock from a dead process
    }
  }
  throw new Error(`could not acquire store lock ${lockPath}`);
}

function releaseStoreLock(lockPath: string | undefined): void {
  if (!lockPath) return;
  try {
    if (Number(readFileSync(lockPath, "utf8").trim()) === process.pid) unlinkSync(lockPath);
  } catch {
    // Already gone.
  }
}

const SCHEMA_VERSION = 2;

export class SqliteStore implements Store {
  private db: DatabaseSync;
  private txDepth = 0;
  private closed = false;
  private lockPath: string | undefined;

  transaction<T>(fn: () => T): T {
    if (this.txDepth > 0) return fn(); // nested calls join the outer transaction
    this.db.exec("BEGIN IMMEDIATE");
    this.txDepth++;
    try {
      const result = fn();
      this.db.exec("COMMIT");
      this.txDepth--;
      return result;
    } catch (error) {
      this.txDepth--;
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Already rolled back (e.g. COMMIT itself failed first): keep the original error.
      }
      throw error;
    }
  }

  constructor(path: string) {
    this.lockPath = acquireStoreLock(path);
    try {
      this.db = new DatabaseSync(path);
    } catch (error) {
      releaseStoreLock(this.lockPath);
      this.lockPath = undefined;
      throw error;
    }
    try {
      // WAL: readers never block the writer. busy_timeout: a locked database
      // waits briefly instead of throwing SQLITE_BUSY into a socket handler.
      this.db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;");
      const integrity = this.db.prepare("PRAGMA quick_check").get() as { quick_check?: string } | undefined;
      if (integrity?.quick_check !== "ok") {
        throw new Error(`store file ${path} failed its integrity check (${integrity?.quick_check ?? "no result"})`);
      }
      const version = (this.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
      if (version > SCHEMA_VERSION) {
        throw new Error(`unsupported store schema version ${version} (this server speaks ${SCHEMA_VERSION})`);
      }
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS counters (kind TEXT PRIMARY KEY, value INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS characters (id TEXT PRIMARY KEY, data TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, data TEXT NOT NULL, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL DEFAULT 0);
      `);
      if (version < SCHEMA_VERSION) {
        // v2 adds created_at (absolute session lifetime). Checked, not assumed:
        // a crash between ALTER and the version bump must not wedge the next
        // start on "duplicate column name".
        const columns = (this.db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>).map((c) => c.name);
        if (!columns.includes("created_at")) this.db.exec("ALTER TABLE sessions ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0");
        // Legacy rows have no known age: give them a fresh window rather than
        // expiring every live player on upgrade.
        this.db.prepare("UPDATE sessions SET created_at = ? WHERE created_at = 0").run(Date.now());
        this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      }
    } catch (error) {
      try {
        this.db.close();
      } catch {
        // Already closed.
      }
      releaseStoreLock(this.lockPath);
      this.lockPath = undefined;
      throw error;
    }
  }

  nextId(kind: IdKind): number {
    const row = this.db
      .prepare("INSERT INTO counters (kind, value) VALUES (?, 1) ON CONFLICT(kind) DO UPDATE SET value = value + 1 RETURNING value")
      .get(kind) as { value: number };
    return Number(row.value);
  }

  loadCharacter(id: CharacterId): Character | undefined {
    const row = this.db.prepare("SELECT data FROM characters WHERE id = ?").get(id) as { data: string } | undefined;
    if (!row) return undefined;
    const character = parseCharacter(row.data);
    if (character === "future") {
      // A newer server wrote this shape. Preserve it for that server rather
      // than deleting data this one cannot read.
      console.warn(`SqliteStore: character ${id} has a newer record version; keeping the row untouched`);
      return undefined;
    }
    if (!character) {
      console.error(`SqliteStore: quarantining corrupt character row ${id}`);
      this.db.prepare("DELETE FROM characters WHERE id = ?").run(id);
    }
    return character;
  }

  saveCharacter(character: Character): void {
    this.db
      .prepare("INSERT INTO characters (id, data) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data")
      .run(character.id, JSON.stringify({ ...character, v: CHARACTER_VERSION }));
  }

  deleteCharacter(id: CharacterId): void {
    this.db.prepare("DELETE FROM characters WHERE id = ?").run(id);
  }

  createSession(tokenHash: string, session: Session, expiresAt: number, createdAt: number = Date.now()): void {
    this.db
      .prepare(
        // On conflict keep the stored created_at: it anchors the absolute age
        // cap, so a rotation that forgets the original value cannot restart it.
        "INSERT INTO sessions (token_hash, data, expires_at, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(token_hash) DO UPDATE SET data = excluded.data, expires_at = excluded.expires_at, created_at = sessions.created_at",
      )
      .run(tokenHash, JSON.stringify(blankToken(session)), expiresAt, createdAt);
  }

  findSession(tokenHash: string): StoredSession | undefined {
    const row = this.db.prepare("SELECT data, expires_at, created_at FROM sessions WHERE token_hash = ?").get(tokenHash) as
      { data: string; expires_at: number; created_at: number } | undefined;
    if (!row) return undefined;
    const session = parseSession(row.data);
    if (!session) {
      console.error(`SqliteStore: quarantining corrupt session row ${tokenHash}`);
      this.db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(tokenHash);
      return undefined;
    }
    return { session, expiresAt: Number(row.expires_at), createdAt: Number(row.created_at) };
  }

  touchSession(tokenHash: string, expiresAt: number, roomId: Session["roomId"]): void {
    const row = this.db.prepare("SELECT data FROM sessions WHERE token_hash = ?").get(tokenHash) as { data: string } | undefined;
    if (!row) return;
    const parsed = parseSession(row.data);
    if (!parsed) {
      console.error(`SqliteStore: quarantining corrupt session row ${tokenHash}`);
      this.db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(tokenHash);
      return;
    }
    const session = { ...parsed, roomId };
    this.db.prepare("UPDATE sessions SET data = ?, expires_at = ? WHERE token_hash = ?").run(JSON.stringify(session), expiresAt, tokenHash);
  }

  revokeSession(tokenHash: string): void {
    this.db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(tokenHash);
  }

  listSessions(): Array<StoredSession & { tokenHash: string }> {
    const rows = this.db.prepare("SELECT token_hash, data, expires_at, created_at FROM sessions").all() as Array<{
      token_hash: string;
      data: string;
      expires_at: number;
      created_at: number;
    }>;
    const sessions: Array<StoredSession & { tokenHash: string }> = [];
    for (const row of rows) {
      const session = parseSession(row.data);
      if (!session) {
        console.error(`SqliteStore: quarantining corrupt session row ${row.token_hash}`);
        this.db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(row.token_hash);
        continue;
      }
      sessions.push({ tokenHash: row.token_hash, session, expiresAt: Number(row.expires_at), createdAt: Number(row.created_at) });
    }
    return sessions;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.close();
    } finally {
      releaseStoreLock(this.lockPath);
      this.lockPath = undefined;
    }
  }
}
