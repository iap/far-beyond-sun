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
import { createHash, randomUUID } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Character, CharacterId, Session } from "@far-beyond-the-sun/engine";

export type IdKind = "player" | "character" | "activity" | "group";

export type CharacterState = "ok" | "missing" | "corrupt" | "future";

/** Bound on id-collision skips before nextId gives up. */
const MAX_ID_ATTEMPTS = 10_000;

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
  /**
   * Classify a character row without mutating it: `ok` when it loads,
   * `missing` when there is no row, `corrupt` when it cannot be parsed,
   * `future` when a newer server wrote a shape version this one cannot read.
   */
  characterState(id: CharacterId): CharacterState;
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
    const current = this.counters.get(kind) ?? 0;
    for (let attempt = 1; attempt <= MAX_ID_ATTEMPTS; attempt++) {
      const candidate = current + attempt;
      if (this.idInUse(kind, candidate)) continue;
      this.counters.set(kind, candidate);
      return candidate;
    }
    this.counters.set(kind, current + MAX_ID_ATTEMPTS);
    throw new Error(`nextId(${kind}): no free id after ${MAX_ID_ATTEMPTS} attempts`);
  }

  /** Whether an id derived from `n` is already occupied by a character or session. */
  private idInUse(kind: IdKind, n: number): boolean {
    if (kind === "character") return this.characters.has(`c_${n}`);
    if (kind === "player") {
      const playerId = `p_${n}`;
      for (const stored of this.sessions.values()) if (stored.session.playerId === playerId) return true;
    }
    return false;
  }

  loadCharacter(id: CharacterId): Character | undefined {
    const found = this.characters.get(id);
    return found ? cloneCharacter(found) : undefined;
  }

  characterState(id: CharacterId): CharacterState {
    return this.characters.has(id) ? "ok" : "missing";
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
 *
 * The lock is created atomically: the pid is written to a unique temp file
 * and hard-linked onto the lock path, so a competitor can never observe the
 * lock file existing but empty (pid 0) and mistake a live lock for a stale
 * one. Takeover of a stale lock is single-winner: the stale file is renamed
 * to a unique name first, and rename is atomic, so exactly one competitor
 * claims it.
 */
function readLock(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return undefined;
    throw error;
  }
}

function createLockFile(lockPath: string): void {
  const temp = `${lockPath}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temp, `${process.pid}\n`, { flag: "wx" });
  try {
    // link is atomic and fails with EEXIST when the lock is held: the lock
    // path only ever appears with its pid already written.
    linkSync(temp, lockPath);
  } finally {
    try {
      unlinkSync(temp);
    } catch {
      // Already gone.
    }
  }
}

function acquireStoreLock(path: string): string | undefined {
  if (path === ":memory:") return undefined;
  const lockPath = `${path}.lock`;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      createLockFile(lockPath);
      return lockPath;
    } catch (error) {
      if ((error as { code?: string }).code !== "EEXIST") throw error;
    }
    const content = readLock(lockPath);
    if (content === undefined) continue; // released between our attempts: retry
    const pid = Number(content.trim());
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
    // Stale lock from a dead process. Claim it by renaming it away: only one
    // competitor's rename can succeed, the losers see ENOENT and retry.
    const claim = `${lockPath}.stale.${process.pid}.${randomUUID()}`;
    try {
      renameSync(lockPath, claim);
    } catch (error) {
      if ((error as { code?: string }).code === "ENOENT") continue;
      throw error;
    }
    const claimed = readLock(claim);
    if (claimed !== content) {
      // The lock changed between our read and the rename: we did not claim
      // what we judged stale, so put it back best-effort and retry.
      try {
        linkSync(claim, lockPath);
      } catch {
        // Another lock already took the path; dropping ours cannot leak one.
      }
    }
    try {
      unlinkSync(claim);
    } catch {
      // Already gone.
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

const SCHEMA_VERSION = 3;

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
    // The store owns its directory: a fresh DATA_FILE path (e.g.
    // data/world.sqlite) used to fail with a raw mkdir/lock temp path error.
    if (path !== ":memory:") {
      const dir = dirname(path);
      try {
        mkdirSync(dir, { recursive: true });
      } catch (error) {
        throw new Error(`SqliteStore: could not create the directory for DATA_FILE ${path} (${dir}): ${String(error)}`);
      }
    }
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
        if (version < 2) {
          // v2 adds created_at (absolute session lifetime). Checked, not assumed:
          // a crash between ALTER and the version bump must not wedge the next
          // start on "duplicate column name".
          const columns = (this.db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>).map((c) => c.name);
          if (!columns.includes("created_at")) this.db.exec("ALTER TABLE sessions ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0");
          // Legacy rows have no known age: give them a fresh window rather than
          // expiring every live player on upgrade.
          this.db.prepare("UPDATE sessions SET created_at = ? WHERE created_at = 0").run(Date.now());
        }
        if (version < 3) {
          // v3 keeps unreadable rows instead of deleting them: quarantine is a
          // recovery shelf (raw payload, key, reason, time), not a live table.
          this.db.exec(`
            CREATE TABLE IF NOT EXISTS quarantine (
              kind TEXT NOT NULL,
              id TEXT NOT NULL,
              data TEXT NOT NULL,
              reason TEXT NOT NULL,
              at INTEGER NOT NULL
            );
          `);
        }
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
    for (let attempt = 0; attempt < MAX_ID_ATTEMPTS; attempt++) {
      const row = this.db
        .prepare("INSERT INTO counters (kind, value) VALUES (?, 1) ON CONFLICT(kind) DO UPDATE SET value = value + 1 RETURNING value")
        .get(kind) as { value: number };
      const candidate = Number(row.value);
      if (!this.idInUse(kind, candidate)) return candidate;
    }
    throw new Error(`nextId(${kind}): no free id after ${MAX_ID_ATTEMPTS} attempts`);
  }

  /** Whether an id derived from `n` already exists in the characters or sessions table. */
  private idInUse(kind: IdKind, n: number): boolean {
    if (kind === "character") {
      return this.db.prepare("SELECT 1 AS found FROM characters WHERE id = ?").get(`c_${n}`) !== undefined;
    }
    if (kind === "player") {
      // Stored session JSON is compact: the playerId field reads exactly
      // `"playerId":"p_<n>"`, and the closing quote keeps p_5 from matching p_50.
      return this.db.prepare("SELECT 1 AS found FROM sessions WHERE instr(data, ?) > 0 LIMIT 1").get(`"playerId":"p_${n}"`) !== undefined;
    }
    return false;
  }

  /**
   * Move an unreadable row off the live table without destroying it: the raw
   * payload, its key, a reason and the time land in `quarantine` in the SAME
   * transaction as the delete, so a crash can never lose the data between the
   * two. Inside a caller's transaction they commit or roll back together.
   */
  private quarantineRow(kind: "character" | "session", id: string, data: string, reason: string): void {
    const table = kind === "character" ? "characters" : "sessions";
    const column = kind === "character" ? "id" : "token_hash";
    this.transaction(() => {
      this.db.prepare("INSERT INTO quarantine (kind, id, data, reason, at) VALUES (?, ?, ?, ?, ?)").run(kind, id, data, reason, Date.now());
      this.db.prepare(`DELETE FROM ${table} WHERE ${column} = ?`).run(id);
    });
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
      this.quarantineRow("character", id, row.data, "unreadable character record: invalid JSON or not the current shape");
    }
    return character;
  }

  characterState(id: CharacterId): CharacterState {
    const row = this.db.prepare("SELECT data FROM characters WHERE id = ?").get(id) as { data: string } | undefined;
    if (!row) return "missing";
    const parsed = parseCharacter(row.data);
    if (parsed === "future") return "future";
    if (parsed === undefined) return "corrupt";
    return "ok";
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
      this.quarantineRow("session", tokenHash, row.data, "unreadable session record: invalid JSON or not the current shape");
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
      this.quarantineRow("session", tokenHash, row.data, "unreadable session record: invalid JSON or not the current shape");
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
        this.quarantineRow("session", row.token_hash, row.data, "unreadable session record: invalid JSON or not the current shape");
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
