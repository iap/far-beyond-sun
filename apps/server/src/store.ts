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
import {
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Character, CharacterId, Session } from "@far-beyond-the-sun/engine";

export type IdKind = "player" | "character";

/**
 * What a character id currently resolves to in the store: a loadable
 * character, no row at all, a row this version cannot interpret, or a row a
 * newer server wrote (kept untouched for that server).
 */
export type CharacterState = "ok" | "missing" | "corrupt" | "future";

/** Bounded retries when an allocated id is already occupied by a stored row. */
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
  /** Read-only classification of a character row; never mutates or quarantines it. */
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
  if (typeof id !== "string" || id.length === 0) return undefined;
  if (typeof name !== "string" || name.length === 0) return undefined;
  if (typeof archetype !== "string" || archetype.length === 0) return undefined;
  // Level and xp are whole numbers: a fractional/negative level would poison
  // statsForLevel and the xp curve, and a NaN xp would never compare equal.
  if (typeof level !== "number" || !Number.isInteger(level) || level < 1) return undefined;
  if (typeof xp !== "number" || !Number.isInteger(xp) || xp < 0) return undefined;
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
  // `token` is legitimately blank at rest (the hash is the key); the ids are
  // keys or lookups elsewhere and must never be empty strings.
  if (typeof token !== "string") return undefined;
  if (typeof playerId !== "string" || playerId.length === 0) return undefined;
  if (typeof characterId !== "string" || characterId.length === 0) return undefined;
  if (typeof roomId !== "string" || roomId.length === 0) return undefined;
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

  private isIdTaken(kind: IdKind, n: number): boolean {
    if (kind === "character") return this.characters.has(`c_${n}`);
    const playerId = `p_${n}`;
    for (const stored of this.sessions.values()) if (stored.session.playerId === playerId) return true;
    return false;
  }

  nextId(kind: IdKind): number {
    let next = this.counters.get(kind) ?? 0;
    for (let attempt = 0; attempt < MAX_ID_ATTEMPTS; attempt++) {
      next++;
      if (!this.isIdTaken(kind, next)) {
        this.counters.set(kind, next);
        return next;
      }
    }
    throw new Error(`nextId(${kind}): no free id found after ${MAX_ID_ATTEMPTS} attempts`);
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
 * The lock is created atomically: the owner metadata is written to a unique
 * temp file and hard-linked onto the lock path, so a competitor can never
 * observe the lock file existing but empty and mistake a live lock for a
 * stale one. Takeover of a stale lock is single-winner: the stale file is
 * renamed to a unique name first, and rename is atomic, so exactly one
 * competitor claims it.
 *
 * The owner is stored as one line of JSON `{ pid, startedAt }` (startedAt is
 * the process start time derived from `Date.now() - process.uptime() * 1000`),
 * not just a pid: a pid alone cannot tell a dead owner from a recycled pid.
 * Legacy plain-integer lock files are still read; their owner start time is
 * approximated from the lock file's mtime.
 */
interface LockOwner {
  pid: number;
  startedAt?: number;
}

/** Approximate wall-clock start of this process, used to distinguish our own live lock from a recycled pid. */
const PROCESS_STARTED_AT = Date.now() - process.uptime() * 1000;
/** Same-pid owners whose recorded start times agree within this are the same live process. */
const SAME_PROCESS_START_TOLERANCE_MS = 5000;
/** A legacy plain-pid lock from this pid counts as live only if it is not older than this before our start. */
const LEGACY_LOCK_MTIME_GRACE_MS = 1000;

function lockOwnerContent(): string {
  return `${JSON.stringify({ pid: process.pid, startedAt: PROCESS_STARTED_AT })}\n`;
}

function readLock(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return undefined;
    throw error;
  }
}

function lockMtimeMs(path: string): number | undefined {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return undefined;
  }
}

/**
 * Parse the owner from a lock file (or the first line of a takeover mutex's
 * pid file). Accepts the JSON format and the legacy plain-integer format.
 */
function parseLockOwner(content: string | undefined): LockOwner | undefined {
  // First line only: the takeover pid file carries a second ownership-token line.
  const firstLine = (content ?? "").split("\n")[0].trim();
  if (firstLine.length === 0) return undefined;
  if (firstLine.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(firstLine);
      if (!isRecord(parsed) || typeof parsed.pid !== "number" || !Number.isInteger(parsed.pid) || parsed.pid <= 0) return undefined;
      const startedAt = typeof parsed.startedAt === "number" && Number.isFinite(parsed.startedAt) ? parsed.startedAt : undefined;
      return { pid: parsed.pid, startedAt };
    } catch {
      return undefined;
    }
  }
  const pid = Number(firstLine);
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  return { pid };
}

/**
 * Whether the owner named in a lock file still exists. A pid alone is not
 * enough (pids are recycled, e.g. PID 1 after a container restart):
 * - another pid: `process.kill(pid, 0)` (EPERM means it exists, ESRCH means dead);
 * - the current pid with a recorded start time: alive only if it matches this
 *   process's start time (two stores in one process still refuse each other);
 * - the current pid without a start time (legacy lock): alive only if the lock
 *   was modified at or after this process started (minus 1 s of clock slack),
 *   so an old lock left by a previous process that held this pid is taken over.
 */
function isLockOwnerAlive(content: string | undefined, mtimeMs: number | undefined): boolean {
  const owner = parseLockOwner(content);
  if (!owner) return false;
  if (owner.pid === process.pid) {
    if (owner.startedAt !== undefined) return Math.abs(owner.startedAt - PROCESS_STARTED_AT) <= SAME_PROCESS_START_TOLERANCE_MS;
    return mtimeMs !== undefined && mtimeMs >= PROCESS_STARTED_AT - LEGACY_LOCK_MTIME_GRACE_MS;
  }
  try {
    process.kill(owner.pid, 0);
    return true;
  } catch (probe) {
    return (probe as { code?: string }).code === "EPERM";
  }
}

function createLockFile(lockPath: string): void {
  const temp = `${lockPath}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temp, lockOwnerContent(), { flag: "wx" });
  try {
    // link is atomic and fails with EEXIST when the lock is held: the lock
    // path only ever appears with its owner metadata already written.
    linkSync(temp, lockPath);
  } finally {
    try {
      unlinkSync(temp);
    } catch {
      // Already gone.
    }
  }
}

/**
 * Takeover mutex: stale-lock takeover renames the lock path away, which
 * briefly leaves it vacant -- a fresh writer could claim the vacancy while
 * the original (just-refreshed, live) owner's lock sits in our claim file,
 * giving two writers. Serializing every acquisition (fresh create AND
 * takeover) under an mkdir mutex closes that window: mkdir is the atomic
 * test-and-set, and no contender can be inside the rename window at once.
 * A mutex left by a crashed holder is taken over when its pid is dead.
 */
interface TakeoverMutex {
  dir: string;
  /** Inode captured at mkdir: detects our directory being renamed away and recreated by a takeover. */
  ino: number;
  /** Random ownership token written beside the pid: detects another holder's recreated directory. */
  token: string;
}

function ownsMutex(mutex: TakeoverMutex): boolean {
  try {
    if (statSync(mutex.dir).ino !== mutex.ino) return false;
  } catch {
    return false;
  }
  const content = readLock(`${mutex.dir}/pid`);
  return content !== undefined && content.split("\n")[1]?.trim() === mutex.token;
}

function acquireTakeoverMutex(lockPath: string): TakeoverMutex {
  const mutex = `${lockPath}.takeover`;
  const pidPath = `${mutex}/pid`;
  const deadline = Date.now() + 5000;
  for (;;) {
    try {
      mkdirSync(mutex);
    } catch (error) {
      if ((error as { code?: string }).code !== "EEXIST") throw error;
      const holder = readLock(pidPath);
      // A pidless mutex is a crashed holder ONLY once it is old: a live
      // contender mkdirs and writes its pid in the next statement, so a
      // fresh empty dir is in-flight, not abandoned. Older than the grace
      // with still no pid means the writer died (or failed) mid-create.
      let abandoned = false;
      if (holder !== undefined) {
        abandoned = !isLockOwnerAlive(holder, lockMtimeMs(pidPath));
      } else {
        try {
          abandoned = Date.now() - statSync(mutex).mtimeMs > 1000;
        } catch (statError) {
          // The holder released the mutex between our mkdir failure and the
          // stat: nothing is abandoned, just retry the acquisition.
          if ((statError as { code?: string }).code !== "ENOENT") throw statError;
          continue;
        }
      }
      if (abandoned) {
        // Stale mutex from a crashed holder: claim it by renaming away
        // (exactly one contender wins the rename), then retry mkdir.
        const claim = `${mutex}.stale.${process.pid}.${randomUUID()}`;
        try {
          renameSync(mutex, claim);
          rmSync(claim, { recursive: true, force: true });
        } catch (renameError) {
          if ((renameError as { code?: string }).code !== "ENOENT") throw renameError;
        }
        continue;
      }
      if (Date.now() > deadline) throw new Error(`timed out waiting for the store lock takeover mutex ${mutex}`);
      // Brief sync-tool wait: acquisition is startup-only and synchronous.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      continue;
    }
    const mine: TakeoverMutex = { dir: mutex, ino: statSync(mutex).ino, token: randomUUID() };
    try {
      // Exclusive create: if a contender recreated this directory and already
      // published its pid, we must not overwrite theirs.
      writeFileSync(pidPath, `${lockOwnerContent()}${mine.token}\n`, { flag: "wx" });
    } catch (error) {
      if (!ownsMutexDir(mutex, mine.ino)) {
        // Our directory was taken over mid-creation: theirs now, not ours to remove.
        throw new Error(`store lock takeover mutex ${mutex} ownership lost during creation; refusing to continue`);
      }
      // A failed exclusive write can leave a partial pid file behind. Remove
      // it before rmdir: a parseable pid would make later starters treat the
      // failed creator as a live owner and block on a mutex nobody holds.
      try {
        unlinkSync(pidPath);
      } catch {
        // Already gone.
      }
      try {
        rmdirSync(mutex);
      } catch {
        // Already gone.
      }
      throw error;
    }
    // Verify ownership before entering the locked section: if we were paused
    // after mkdir and a contender took the directory over (rename + recreate),
    // our inode/token no longer match and we must fail closed, not proceed
    // as a second holder inside the other contender's mutex.
    if (!ownsMutex(mine)) {
      throw new Error(`store lock takeover mutex ${mutex} ownership lost during creation; refusing to continue`);
    }
    return mine;
  }
}

function ownsMutexDir(dir: string, ino: number): boolean {
  try {
    return statSync(dir).ino === ino;
  } catch {
    return false;
  }
}

function releaseTakeoverMutex(mutex: TakeoverMutex): void {
  // Release only a mutex that is still ours: a recreated directory belongs
  // to its new holder, and removing it would defeat the single-writer lock.
  if (!ownsMutex(mutex)) return;
  try {
    unlinkSync(`${mutex.dir}/pid`);
  } catch {
    // Already gone.
  }
  try {
    rmdirSync(mutex.dir);
  } catch {
    // Already gone.
  }
}

function acquireStoreLock(path: string): string | undefined {
  if (path === ":memory:") return undefined;
  const mutex = acquireTakeoverMutex(`${path}.lock`);
  try {
    return acquireStoreLockLocked(path);
  } finally {
    releaseTakeoverMutex(mutex);
  }
}

function acquireStoreLockLocked(path: string): string | undefined {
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
    const owner = parseLockOwner(content);
    if (isLockOwnerAlive(content, lockMtimeMs(lockPath))) {
      throw new Error(`store file ${path} is already in use by process ${owner?.pid ?? "unknown"} (one writer only, ADR 0003)`);
    }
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
      let restored = true;
      try {
        linkSync(claim, lockPath);
      } catch (error) {
        if ((error as { code?: string }).code !== "EEXIST") throw error;
        restored = false;
      }
      if (!restored && isLockOwnerAlive(claimed, lockMtimeMs(claim))) {
        // A competitor holds the path and the lock we renamed away belongs to
        // a live process: unlinking the claim would destroy that owner's only
        // lock while it keeps writing. Fail closed and keep the claim.
        throw new Error(`store lock ${lockPath} changed hands during takeover; refusing to continue`);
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
    if (parseLockOwner(readFileSync(lockPath, "utf8"))?.pid === process.pid) unlinkSync(lockPath);
  } catch {
    // Already gone.
  }
}

const SCHEMA_VERSION = 3;

/**
 * Canonical path for DATA_FILE, used for both the lock file and the SQLite
 * handle: a symlink (even a dangling one whose target does not exist yet), a
 * relative link target or a non-normalized path must resolve to the same
 * `name` the real path would, or two servers could open one database as two
 * writers with two different locks.
 */
function canonicalDataFilePath(requested: string): string {
  let current = requested;
  for (let depth = 0; depth < 40; depth++) {
    try {
      return realpathSync(current);
    } catch (error) {
      if ((error as { code?: string }).code !== "ENOENT") throw error;
    }
    const stats = lstatSync(current, { throwIfNoEntry: false });
    if (stats?.isSymbolicLink()) {
      // Resolve the link even when its target does not exist yet: the link's
      // own parent exists, so the target's parent is made now (SQLite needs
      // it too) and the loop canonicalizes whatever it lands on.
      const target = resolve(dirname(current), readlinkSync(current));
      mkdirSync(dirname(target), { recursive: true });
      current = target;
      continue;
    }
    return join(realpathSync(dirname(current)), basename(current));
  }
  throw new Error(`too many levels of symbolic links: ${requested}`);
}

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
    if (path !== ":memory:") {
      if (path.trim().length === 0) {
        throw new Error("SqliteStore: DATA_FILE must not be blank");
      }
      const requested = path;
      const dir = dirname(requested);
      try {
        mkdirSync(dir, { recursive: true });
      } catch (error) {
        throw new Error("SqliteStore: could not create the directory for DATA_FILE " + requested + " (" + dir + "): " + String(error));
      }
      try {
        // Canonicalize after the parent exists: a symlink (dangling or not),
        // a relative link target or a non-normalized path (dir/sub/../world.db)
        // must name the same lock and database as the real path, or one of
        // them could bypass the single-writer lock.
        path = canonicalDataFilePath(requested);
      } catch (error) {
        throw new Error("SqliteStore: could not resolve DATA_FILE " + requested + ": " + String(error));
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
      // Verify writability at startup: a read-only file must fail here with a
      // clear message instead of every hello failing later as `internal`.
      // A bare BEGIN IMMEDIATE + ROLLBACK does not touch any page, so it can
      // pass on a read-only file (notably on Windows); creating a table inside
      // the transaction and rolling it back forces a real write attempt
      // without changing the database.
      try {
        this.db.exec("BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS __fbts_writability_probe (v INTEGER); ROLLBACK;");
      } catch {
        throw new Error(`SqliteStore: DATA_FILE ${path} is not writable`);
      }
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

  private isIdTaken(kind: IdKind, n: number): boolean {
    if (kind === "character") {
      return this.db.prepare("SELECT 1 FROM characters WHERE id = ? LIMIT 1").get(`c_${n}`) !== undefined;
    }
    const playerId = `p_${n}`;
    // Read the stored JSON structurally instead of matching text: a valid row
    // may carry whitespace or escapes (`{ "playerId": "p_1" }`) and still
    // decode to the same id. Session rows are bounded by the sweep, so a scan
    // here (only on hello) is cheap and exact.
    const rows = this.db.prepare("SELECT data FROM sessions").all() as Array<{ data: string }>;
    for (const row of rows) {
      try {
        if ((JSON.parse(row.data) as { playerId?: unknown }).playerId === playerId) return true;
      } catch {
        // Unreadable rows are quarantined by the session reader; not an id hit.
      }
    }
    return false;
  }

  nextId(kind: IdKind): number {
    for (let attempt = 0; attempt < MAX_ID_ATTEMPTS; attempt++) {
      const row = this.db
        .prepare("INSERT INTO counters (kind, value) VALUES (?, 1) ON CONFLICT(kind) DO UPDATE SET value = value + 1 RETURNING value")
        .get(kind) as { value: number };
      const next = Number(row.value);
      if (!this.isIdTaken(kind, next)) return next;
    }
    throw new Error(`nextId(${kind}): no free id found after ${MAX_ID_ATTEMPTS} attempts`);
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
    const character = parseCharacter(row.data);
    if (character === "future") return "future";
    if (character === undefined) return "corrupt";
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
