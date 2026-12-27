import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  utimesSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Character, Session } from "@far-beyond-the-sun/engine";
import { CHARACTER_VERSION, InMemoryStore, SqliteStore, hashToken, type Store } from "../src/store";

/**
 * Interleaving hook for the lock tests: `beforeRename` runs once, just before
 * the store's first claim-rename, so a test can act as the competitor that
 * refreshed the lock between this process's stale read and its takeover.
 */
const lockHooks: { beforeRename?: () => void; beforeLink?: (to: string) => void; beforePidWrite?: (pidPath: string) => void } = {};

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    renameSync: (from: string, to: string) => {
      lockHooks.beforeRename?.();
      lockHooks.beforeRename = undefined;
      return actual.renameSync(from, to);
    },
    linkSync: (from: string, to: string) => {
      lockHooks.beforeLink?.(to);
      return actual.linkSync(from, to);
    },
    writeFileSync: (path: unknown, data: unknown, options?: unknown) => {
      if (typeof path === "string" && path.endsWith(".takeover/pid")) lockHooks.beforePidWrite?.(path);
      return (actual.writeFileSync as (p: unknown, d: unknown, o?: unknown) => void)(path, data, options);
    },
  };
});

const character = (over: Partial<Character> = {}): Character => ({
  id: "c_1",
  name: "Wanderer-1",
  archetype: "spark",
  level: 2,
  xp: 150,
  items: ["spark-cache"],
  stats: { hp: 100, damage: 10, speed: 220 },
  ...over,
});

const session = (over: Partial<Session> = {}): Session => ({
  token: "secret-token-value",
  playerId: "p_1",
  characterId: "c_1",
  roomId: "hub-1",
  ...over,
});

function exerciseStore(make: () => Store): void {
  it("hands out monotonic per-kind counters starting at 1", () => {
    const store = make();
    expect(store.nextId("player")).toBe(1);
    expect(store.nextId("player")).toBe(2);
    expect(store.nextId("character")).toBe(1);
    store.close();
  });

  it("skips character and player ids already occupied in the store", () => {
    const store = make();
    store.saveCharacter(character({ id: "c_5" }));
    expect([1, 2, 3, 4].map(() => store.nextId("character"))).toEqual([1, 2, 3, 4]);
    expect(store.nextId("character")).toBe(6); // c_5 is taken, so skip to c_6
    store.createSession(hashToken("p5-token"), session({ playerId: "p_5", characterId: "c_5" }), 1234);
    expect([1, 2, 3, 4].map(() => store.nextId("player"))).toEqual([1, 2, 3, 4]);
    expect(store.nextId("player")).toBe(6); // p_5 is taken, so skip to p_6
    store.close();
  });

  it("reports character state without mutating the stored row", () => {
    const store = make();
    expect(store.characterState("c_1")).toBe("missing");
    store.saveCharacter(character());
    expect(store.characterState("c_1")).toBe("ok");
    store.deleteCharacter("c_1");
    expect(store.characterState("c_1")).toBe("missing");
    store.close();
  });

  it("round-trips characters and isolates loads until save", () => {
    const store = make();
    store.saveCharacter(character());
    const loaded = store.loadCharacter("c_1")!;
    expect(loaded).toEqual(character());
    loaded.xp = 999; // mutating a load must not persist without saveCharacter
    loaded.items.push("unsaved");
    expect(store.loadCharacter("c_1")).toEqual(character());
    loaded.xp = 200;
    store.saveCharacter(loaded);
    expect(store.loadCharacter("c_1")!.xp).toBe(200);
    store.deleteCharacter("c_1");
    expect(store.loadCharacter("c_1")).toBeUndefined();
    store.close();
  });

  it("stores sessions by hash only, touches and revokes them", () => {
    const store = make();
    const hash = hashToken("secret-token-value");
    store.createSession(hash, session(), 1234, 1000);
    const found = store.findSession(hash)!;
    expect(found.expiresAt).toBe(1234);
    expect(found.createdAt).toBe(1000);
    expect(found.session.playerId).toBe("p_1");
    expect(found.session.token).toBe("");
    expect(JSON.stringify(store.listSessions())).not.toContain("secret-token-value");

    store.touchSession(hash, 5678, "act-3");
    // A touch slides the expiry but never the creation time (absolute lifetime).
    expect(store.findSession(hash)).toEqual({ session: { ...session(), token: "", roomId: "act-3" }, expiresAt: 5678, createdAt: 1000 });

    store.revokeSession(hash);
    expect(store.findSession(hash)).toBeUndefined();
    store.close();
  });

  it("keeps createdAt when a session is re-created for a stored token hash", () => {
    const store = make();
    const hash = hashToken("rotating-token");
    store.createSession(hash, session(), 1234, 1000);
    // A rotation path that forgets the original value must not restart the
    // absolute age cap: only expiry and the room hint may move.
    store.createSession(hash, session({ roomId: "act-9" }), 9999, 5000);
    const expected = { session: { ...session(), token: "", roomId: "act-9" }, expiresAt: 9999, createdAt: 1000 };
    expect(store.findSession(hash)).toEqual(expected);
    expect(store.listSessions()).toEqual([{ tokenHash: hash, ...expected }]);
    store.close();
  });

  it("commits transactions whole and rolls them back whole on throw", () => {
    const store = make();
    store.saveCharacter(character());

    const committed = store.transaction(() => {
      store.saveCharacter(character({ xp: 200 }));
      store.createSession(hashToken("tx-token"), session({ playerId: "p_tx" }), 42);
      return "done";
    });
    expect(committed).toBe("done");
    expect(store.loadCharacter("c_1")!.xp).toBe(200);
    expect(store.findSession(hashToken("tx-token"))?.expiresAt).toBe(42);

    // A throw anywhere rolls back every write in the unit, counters included.
    expect(() =>
      store.transaction(() => {
        store.saveCharacter(character({ xp: 999 }));
        store.revokeSession(hashToken("tx-token"));
        expect(store.nextId("player")).toBe(1);
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(store.loadCharacter("c_1")!.xp).toBe(200);
    expect(store.findSession(hashToken("tx-token"))?.expiresAt).toBe(42);
    expect(store.nextId("player")).toBe(1); // the rolled-back allocation never happened

    // Nested calls join the outer transaction instead of committing early.
    store.transaction(() => {
      store.transaction(() => store.saveCharacter(character({ xp: 300 })));
    });
    expect(store.loadCharacter("c_1")!.xp).toBe(300);
    store.close();
  });
}

describe("InMemoryStore", () => {
  exerciseStore(() => new InMemoryStore());
});

describe("SqliteStore", () => {
  const path = () => join(mkdtempSync(join(tmpdir(), "fbts-store-")), "world.db");
  exerciseStore(() => new SqliteStore(path()));

  it("survives a reopen: counters, characters and sessions", () => {
    const file = path();
    const first = new SqliteStore(file);
    expect(first.nextId("player")).toBe(1);
    first.saveCharacter(character());
    first.createSession(hashToken("secret-token-value"), session(), 1234);
    first.close();

    const second = new SqliteStore(file);
    expect(second.nextId("player")).toBe(2); // no id collision across restarts
    expect(second.loadCharacter("c_1")).toEqual(character());
    expect(second.findSession(hashToken("secret-token-value"))?.session.playerId).toBe("p_1");
    second.close();
  });

  it("creates missing parent directories for DATA_FILE and reopens", () => {
    const root = mkdtempSync(join(tmpdir(), "fbts-store-"));
    const file = join(root, "nested", "deeper", "world.sqlite");
    const first = new SqliteStore(file);
    first.saveCharacter(character());
    first.close();
    expect(existsSync(file)).toBe(true);

    const second = new SqliteStore(file);
    expect(second.loadCharacter("c_1")).toEqual(character());
    second.close();
  });

  it("explains a DATA_FILE directory it cannot create", () => {
    const root = mkdtempSync(join(tmpdir(), "fbts-store-"));
    const blocker = join(root, "blocked");
    writeFileSync(blocker, "not a directory");
    const file = join(blocker, "world.sqlite");
    expect(() => new SqliteStore(file)).toThrow("SqliteStore: could not create the directory for DATA_FILE " + file + " (" + blocker + "): ");
  });

  it("classifies future and corrupt rows without mutating them", () => {
    const file = path();
    const first = new SqliteStore(file);
    first.saveCharacter(character());
    first.saveCharacter(character({ id: "c_corrupt" }));
    first.close();

    const raw = new DatabaseSync(file);
    raw.prepare("UPDATE characters SET data = ? WHERE id = ?").run(JSON.stringify({ ...character(), v: CHARACTER_VERSION + 1 }), "c_1");
    raw.prepare("UPDATE characters SET data = ? WHERE id = ?").run("{not json", "c_corrupt");
    raw.close();

    const reopened = new SqliteStore(file);
    expect(reopened.characterState("c_1")).toBe("future");
    expect(reopened.characterState("c_corrupt")).toBe("corrupt");
    expect(reopened.characterState("c_missing")).toBe("missing");
    reopened.close();

    const check = new DatabaseSync(file);
    const corrupt = check.prepare("SELECT data FROM characters WHERE id = ?").get("c_corrupt") as { data: string } | undefined;
    const future = check.prepare("SELECT data FROM characters WHERE id = ?").get("c_1") as { data: string } | undefined;
    const quarantined = check.prepare("SELECT COUNT(*) AS n FROM quarantine").get() as { n: number };
    check.close();
    expect(corrupt?.data).toBe("{not json");
    expect(JSON.parse(future!.data).v).toBe(CHARACTER_VERSION + 1);
    expect(quarantined.n).toBe(0);
  });

  it("skips an occupied player id encoded as non-canonical JSON", () => {
    const file = path();
    const first = new SqliteStore(file);
    first.close();

    // A valid session row written with whitespace and a reset counter: the id
    // is still occupied even though the text does not read `"playerId":"p_5"`.
    const raw = new DatabaseSync(file);
    raw
      .prepare("INSERT INTO sessions (token_hash, data, expires_at, created_at) VALUES (?, ?, ?, ?)")
      .run(hashToken("pretty-token"), JSON.stringify(session({ playerId: "p_5", characterId: "c_5" }), null, 2), Date.now() + 60_000, Date.now());
    raw.exec("INSERT OR REPLACE INTO counters (kind, value) VALUES ('player', 4)");
    raw.close();

    const store = new SqliteStore(file);
    expect(store.nextId("player")).toBe(6); // p_5 is taken, so skip to p_6
    store.close();
  });

  it("quarantines corrupt and drifted rows instead of throwing", () => {
    const file = path();
    const goodHash = hashToken("good-token");
    const corruptHash = hashToken("secret-token-value");
    const first = new SqliteStore(file);
    first.saveCharacter(character());
    first.saveCharacter(character({ id: "c_2", name: "Wanderer-2" }));
    first.createSession(goodHash, session({ token: "good-token", characterId: "c_2" }), 1234);
    first.createSession(corruptHash, session(), 1234);
    first.close();

    const raw = new DatabaseSync(file);
    raw.prepare("UPDATE characters SET data = ? WHERE id = ?").run("{not json", "c_1");
    raw.prepare("UPDATE characters SET data = ? WHERE id = ?").run(JSON.stringify({ id: "c_2", name: 42 }), "c_2");
    raw.prepare("UPDATE sessions SET data = ? WHERE token_hash = ?").run('{"playerId":"p_1"}', corruptHash);
    raw.close();

    const store = new SqliteStore(file);
    expect(store.loadCharacter("c_1")).toBeUndefined(); // invalid JSON: quarantined, no throw
    expect(store.loadCharacter("c_2")).toBeUndefined(); // valid JSON, drifted shape: quarantined
    expect(store.findSession(corruptHash)).toBeUndefined();
    expect(() => store.touchSession(corruptHash, 9999, "hub-1")).not.toThrow();
    // Good rows survive the sweep that meets the corrupt ones.
    expect(store.listSessions().map((s) => s.tokenHash)).toEqual([goodHash]);
    expect(store.findSession(goodHash)?.session.characterId).toBe("c_2");
    store.close();
  });

  it("refuses a newer schema version instead of guessing", () => {
    const file = path();
    const store: SqliteStore = new SqliteStore(file);
    store.close();
    const db = new SqliteStore(file);
    // Bump the version behind the store's back via a second handle is not
    // possible through the API; simulate by reopening after an exec below.
    db.close();
    const raw = new DatabaseSync(file);
    raw.exec("PRAGMA user_version = 99");
    raw.close();
    expect(() => new SqliteStore(file)).toThrow(/schema version 99/);
  });

  it("runs in WAL mode, refuses a second writer, and releases the lock on close", () => {
    const file = path();
    const first = new SqliteStore(file);
    first.saveCharacter(character());
    expect(() => new SqliteStore(file)).toThrow(/already in use/);
    first.close();
    expect(() => first.close()).not.toThrow(); // idempotent

    const raw = new DatabaseSync(file);
    const mode = raw.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
    expect(mode.journal_mode).toBe("wal");
    raw.close();

    const reopened = new SqliteStore(file); // lock was released by close()
    expect(reopened.loadCharacter("c_1")).toEqual(character());
    reopened.close();
  });

  it("migrates a v1 file in place: adds created_at, backfills, bumps the version", () => {
    const file = path();
    // A store as written before absolute lifetimes existed.
    const legacy = new DatabaseSync(file);
    legacy.exec(`
      CREATE TABLE counters (kind TEXT PRIMARY KEY, value INTEGER NOT NULL);
      CREATE TABLE characters (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE sessions (token_hash TEXT PRIMARY KEY, data TEXT NOT NULL, expires_at INTEGER NOT NULL);
      PRAGMA user_version = 1;
    `);
    legacy
      .prepare("INSERT INTO sessions (token_hash, data, expires_at) VALUES (?, ?, ?)")
      .run(hashToken("legacy-token"), JSON.stringify({ token: "", playerId: "p_1", characterId: "c_1", roomId: "hub-1" }), Date.now() + 60_000);
    legacy.close();

    const migrated = new SqliteStore(file);
    const found = migrated.findSession(hashToken("legacy-token"))!;
    expect(found.session.playerId).toBe("p_1");
    expect(found.createdAt).toBeGreaterThan(0); // backfilled with upgrade time, not 0 (instantly ancient)
    migrated.close();

    const raw = new DatabaseSync(file);
    const version = (raw.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
    raw.close();
    expect(version).toBe(3);
    // The v3 shelf exists after a v1 file migrates, so a corrupt row is never deleted.
    const migratedDb = new DatabaseSync(file);
    const shelf = migratedDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'quarantine'").get();
    migratedDb.close();
    expect(shelf).toBeDefined();
  });

  it("quarantines an unreadable row instead of deleting it: the raw payload stays recoverable", () => {
    const file = path();
    const corruptCharacter = '{"id":"c_1","name":';
    const corruptSession = '{"playerId":"p_1"}';
    const tokenHash = hashToken("secret-token-value");
    const first = new SqliteStore(file);
    first.saveCharacter(character());
    first.createSession(tokenHash, session(), 1234);
    first.close();

    const raw = new DatabaseSync(file);
    raw.prepare("UPDATE characters SET data = ? WHERE id = ?").run(corruptCharacter, "c_1");
    raw.prepare("UPDATE sessions SET data = ? WHERE token_hash = ?").run(corruptSession, tokenHash);
    raw.close();

    const store = new SqliteStore(file);
    // Same external behavior for callers: the row is unreadable, so it is gone.
    expect(store.loadCharacter("c_1")).toBeUndefined();
    expect(store.findSession(tokenHash)).toBeUndefined();
    store.close();

    const check = new DatabaseSync(file);
    const rows = check.prepare("SELECT kind, id, data, reason, at FROM quarantine ORDER BY kind, id").all() as Array<{
      kind: string;
      id: string;
      data: string;
      reason: string;
      at: number;
    }>;
    const liveCharacters = check.prepare("SELECT COUNT(*) AS n FROM characters").get() as { n: number };
    const liveSessions = check.prepare("SELECT COUNT(*) AS n FROM sessions").get() as { n: number };
    check.close();

    expect(liveCharacters.n).toBe(0); // moved out of the live table...
    expect(liveSessions.n).toBe(0);
    expect(rows).toHaveLength(2); // ...not destroyed
    expect(rows.find((row) => row.kind === "character")).toMatchObject({ id: "c_1", data: corruptCharacter });
    expect(rows.find((row) => row.kind === "session")).toMatchObject({ id: tokenHash, data: corruptSession });
    for (const row of rows) {
      expect(row.reason).not.toBe("");
      expect(row.at).toBeGreaterThan(0);
    }
  });

  it("versions saved characters: newer rows are preserved, legacy rows still load", () => {
    const file = path();
    const store = new SqliteStore(file);
    store.saveCharacter(character());
    store.close();

    const raw = new DatabaseSync(file);
    const saved = JSON.parse((raw.prepare("SELECT data FROM characters WHERE id = ?").get("c_1") as { data: string }).data);
    expect(saved.v).toBe(CHARACTER_VERSION);
    // A newer server's row, and a legacy row from before versioning existed.
    raw.prepare("UPDATE characters SET data = ? WHERE id = ?").run(JSON.stringify({ ...character(), v: CHARACTER_VERSION + 1 }), "c_1");
    raw.prepare("INSERT INTO characters (id, data) VALUES (?, ?)").run("c_legacy", JSON.stringify(character({ id: "c_legacy", xp: 42 })));
    raw.close();

    const reopened = new SqliteStore(file);
    expect(reopened.loadCharacter("c_1")).toBeUndefined(); // not interpreted by an older server
    expect(reopened.loadCharacter("c_legacy")?.xp).toBe(42); // legacy shape loads
    reopened.close();

    const check = new DatabaseSync(file);
    const kept = check.prepare("SELECT data FROM characters WHERE id = ?").get("c_1") as { data: string } | undefined;
    check.close();
    expect(kept).toBeDefined(); // preserved, NOT quarantined
    expect(JSON.parse(kept!.data).v).toBe(CHARACTER_VERSION + 1);
  });

  it("takes over a stale lock left by a dead process", () => {
    const file = path();
    writeFileSync(`${file}.lock`, "999999\n"); // no such process on this machine
    const store = new SqliteStore(file);
    // The lock only ever appears with its owner metadata already written (atomic create).
    const lock = JSON.parse(readFileSync(`${file}.lock`, "utf8").trim()) as { pid: number; startedAt: number };
    expect(lock.pid).toBe(process.pid);
    expect(Number.isFinite(lock.startedAt)).toBe(true);
    store.saveCharacter(character());
    expect(store.loadCharacter("c_1")).toEqual(character());
    store.close();
    expect(existsSync(`${file}.lock`)).toBe(false);
    // No temp or claim files leak from the create/takeover dance.
    expect(readdirSync(join(file, "..")).filter((name) => name.includes(".tmp") || name.includes(".stale"))).toEqual([]);
  });

  it("never takes over a lock that a competitor refreshed between read and rename", () => {
    const file = path();
    const lockPath = `${file}.lock`;
    writeFileSync(lockPath, "999999\n"); // stale: no such process
    // Interleaving: right after this process reads the lock as stale and
    // before it claims it, another process takes the lock over.
    lockHooks.beforeRename = () => writeFileSync(lockPath, `${process.pid}\n`);
    try {
      expect(() => new SqliteStore(file)).toThrow(/already in use/);
    } finally {
      lockHooks.beforeRename = undefined;
    }
    // The loser never unlinked the competitor's live lock.
    expect(readFileSync(lockPath, "utf8").trim()).toBe(String(process.pid));
    unlinkSync(lockPath);
  });

  it("fails closed instead of deleting a live lock when a third writer takes the path during restore", () => {
    const file = path();
    const lockPath = `${file}.lock`;
    writeFileSync(lockPath, "999999\n"); // stale: no such process
    // Interleaving: the lock is refreshed by a live competitor before the
    // claim-rename, and a third writer acquires the vacant path before the
    // restore link. The restore now fails with EEXIST.
    lockHooks.beforeRename = () => writeFileSync(lockPath, `${process.pid}\n`);
    lockHooks.beforeLink = (to) => {
      if (to !== lockPath || existsSync(lockPath)) return;
      writeFileSync(lockPath, "999998\n");
      lockHooks.beforeLink = undefined;
    };
    try {
      expect(() => new SqliteStore(file)).toThrow(/changed hands/);
    } finally {
      lockHooks.beforeRename = undefined;
      lockHooks.beforeLink = undefined;
    }
    // The live owner's claimed lock was preserved (not unlinked) and the
    // third writer's lock is untouched.
    expect(readFileSync(lockPath, "utf8").trim()).toBe("999998");
    const claims = readdirSync(join(file, "..")).filter((name) => name.includes(".stale."));
    expect(claims).toHaveLength(1);
    unlinkSync(lockPath);
    unlinkSync(join(file, "..", claims[0]));
  });

  it("takes over a takeover mutex left by a crashed process and releases it", () => {
    const file = path();
    const mutex = `${file}.lock.takeover`;
    mkdirSync(mutex);
    writeFileSync(`${mutex}/pid`, "999999\n"); // crashed holder: no such process
    const store = new SqliteStore(file); // must not deadlock on the stale mutex
    expect(store).toBeDefined();
    expect(existsSync(mutex)).toBe(false); // released after acquisition
    store.close();
  });
  it("recovers a pidless takeover mutex abandoned by a crashed creator", () => {
    // Crash between mkdir and the pid write leaves an empty mutex dir. A
    // FRESH empty dir is a live contender mid-create (pid write is the next
    // statement), so only an old pidless dir counts as abandoned.
    const file = path();
    const mutex = `${file}.lock.takeover`;
    mkdirSync(mutex);
    const longAgo = new Date(Date.now() - 60_000);
    utimesSync(mutex, longAgo, longAgo);
    const store = new SqliteStore(file); // would time out after 5s before the fix
    expect(existsSync(mutex)).toBe(false);
    store.close();
  });
  it("removes a takeover mutex left with a partial pid file when the pid write fails", () => {
    // Qodo: a failed exclusive pid write can leave a parseable pid behind;
    // rmdir on a non-empty directory would then keep a dead creator's mutex
    // and block the next starter. Clean the pid before removing the directory.
    const file = path();
    const mutex = `${file}.lock.takeover`;
    lockHooks.beforePidWrite = (pidPath) => {
      lockHooks.beforePidWrite = undefined; // once, before re-entrant writes
      const dir = pidPath.slice(0, -"/pid".length);
      mkdirSync(dir, { recursive: true });
      writeFileSync(pidPath, `${process.pid}\n`); // parseable, looks owned by this process
      throw new Error("simulated pid write failure");
    };
    try {
      expect(() => new SqliteStore(file)).toThrow(/simulated pid write failure/);
    } finally {
      lockHooks.beforePidWrite = undefined;
    }
    expect(existsSync(mutex)).toBe(false);
    const store = new SqliteStore(file); // must recover, not block on the stale mutex
    expect(store).toBeDefined();
    store.close();
  });

  it("fails closed when a contender takes the takeover mutex during creation", () => {
    // Creator pauses after mkdir; a contender renames its directory away and
    // recreates it (the >1s pidless path). The creator's inode+token verify
    // must reject the recreated directory instead of entering as a second
    // holder, and must not remove the contender's mutex on the way out.
    const file = path();
    const mutex = `${file}.lock.takeover`;
    lockHooks.beforePidWrite = (pidPath) => {
      lockHooks.beforePidWrite = undefined; // once, and before re-entrant writes
      const dir = pidPath.slice(0, -"/pid".length);
      renameSync(dir, `${dir}.stolen`);
      mkdirSync(dir);
      writeFileSync(pidPath, "999999\nother-token\n");
    };
    try {
      expect(() => new SqliteStore(file)).toThrow(/ownership lost/);
    } finally {
      lockHooks.beforePidWrite = undefined;
    }
    expect(readFileSync(`${mutex}/pid`, "utf8")).toContain("999999");
    rmSync(mutex, { recursive: true, force: true });
    rmSync(`${mutex}.stolen`, { recursive: true, force: true });
  });

  it("rejects blank DATA_FILE paths but keeps :memory:", () => {
    expect(() => new SqliteStore("")).toThrow(/DATA_FILE must not be blank/);
    expect(() => new SqliteStore("   ")).toThrow(/DATA_FILE must not be blank/);
    const memory = new SqliteStore(":memory:");
    memory.saveCharacter(character());
    expect(memory.loadCharacter("c_1")).toEqual(character());
    memory.close();
  });

  it("refuses a second writer through a symlink to the same file", () => {
    const root = mkdtempSync(join(tmpdir(), "fbts-store-"));
    const file = join(root, "world.db");
    const link = join(root, "link.db");
    const first = new SqliteStore(file);
    try {
      try {
        symlinkSync(file, link, "file");
      } catch {
        // Symlink creation needs privileges on some Windows configurations.
        first.close();
        return;
      }
      expect(() => new SqliteStore(link)).toThrow(/already in use/);
    } finally {
      first.close();
    }
  });

  it("refuses a second writer through a dangling symlink and its target", () => {
    const root = mkdtempSync(join(tmpdir(), "fbts-store-"));
    const file = join(root, "world.db");
    const link = join(root, "link.db");
    try {
      symlinkSync(file, link, "file");
    } catch {
      // Symlink creation needs privileges on some Windows configurations.
      return;
    }
    // The link's target does not exist yet: opening the link creates it, and
    // the lock must still be the target's lock, not one beside the link.
    const first = new SqliteStore(link);
    try {
      expect(() => new SqliteStore(file)).toThrow(/already in use/);
      expect(existsSync(`${file}.lock`)).toBe(true);
      expect(existsSync(`${link}.lock`)).toBe(false);
    } finally {
      first.close();
    }
    expect(existsSync(`${file}.lock`)).toBe(false);
    expect(existsSync(file)).toBe(true);
  });

  it("refuses a second writer through a non-normalized path", () => {
    const root = mkdtempSync(join(tmpdir(), "fbts-store-"));
    const file = join(root, "world.db");
    mkdirSync(join(root, "sub"), { recursive: true });
    const weird = join(root, "sub", "..", "world.db");
    const first = new SqliteStore(file);
    try {
      expect(() => new SqliteStore(weird)).toThrow(/already in use/);
    } finally {
      first.close();
    }
    // Lock lives at the canonical path, not beside the non-normalized spelling.
    const second = new SqliteStore(weird);
    expect(existsSync(`${file}.lock`)).toBe(true);
    second.close();
    expect(existsSync(`${file}.lock`)).toBe(false);
  });

  it("takes over a recycled-pid JSON lock whose start time differs from this process", () => {
    const file = path();
    const lockPath = `${file}.lock`;
    const ownStart = Date.now() - process.uptime() * 1000;
    // E.g. PID 1 after a container restart: same pid, different process.
    writeFileSync(lockPath, `${JSON.stringify({ pid: process.pid, startedAt: ownStart - 60_000 })}\n`);
    const store = new SqliteStore(file);
    const lock = JSON.parse(readFileSync(lockPath, "utf8").trim()) as { pid: number; startedAt: number };
    expect(lock.pid).toBe(process.pid);
    expect(Math.abs(lock.startedAt - ownStart)).toBeLessThan(5000);
    store.saveCharacter(character());
    store.close();
    expect(existsSync(lockPath)).toBe(false);
  });

  it("takes over a legacy plain-pid lock with an old mtime for this same pid", () => {
    const file = path();
    const lockPath = `${file}.lock`;
    writeFileSync(lockPath, `${process.pid}\n`); // legacy format: no start time
    const old = new Date(Date.now() - 60_000);
    utimesSync(lockPath, old, old);
    const store = new SqliteStore(file);
    expect(store.loadCharacter("c_1")).toBeUndefined();
    store.close();
    expect(existsSync(lockPath)).toBe(false);
  });

  it("still refuses a second store in the same process (same pid and start time)", () => {
    const file = path();
    const first = new SqliteStore(file);
    try {
      expect(() => new SqliteStore(file)).toThrow(new RegExp(`already in use by process ${process.pid}`));
    } finally {
      first.close();
    }
  });

  it("cleans up a stale takeover mutex left by the same pid with a different start time", () => {
    const file = path();
    const mutex = `${file}.lock.takeover`;
    mkdirSync(mutex);
    const ownStart = Date.now() - process.uptime() * 1000;
    // A previous process that was also this pid crashed holding the mutex.
    writeFileSync(`${mutex}/pid`, `${JSON.stringify({ pid: process.pid, startedAt: ownStart - 60_000 })}\nrecycled-token\n`);
    const store = new SqliteStore(file);
    expect(existsSync(mutex)).toBe(false); // stale mutex cleaned up, not waited out
    expect(store).toBeDefined();
    store.close();
  });

  it("reports a DATA_FILE it cannot write and releases the lock", () => {
    const root = mkdtempSync(join(tmpdir(), "fbts-store-"));
    const file = join(root, "world.db");
    const first = new SqliteStore(file);
    first.close();
    chmodSync(file, 0o444);
    let second: SqliteStore | undefined;
    try {
      let refused = false;
      try {
        second = new SqliteStore(file);
      } catch (error) {
        refused = true;
        expect((error as Error).message).toMatch(/^SqliteStore: DATA_FILE .+ is not writable$/);
      }
      // On a platform/filesystem that ignores read-only bits this cannot be exercised.
      if (refused) expect(existsSync(`${file}.lock`)).toBe(false);
      else expect(second).toBeDefined();
    } finally {
      second?.close();
      chmodSync(file, 0o666);
    }
  });

  it("quarantines characters with empty ids or non-integer/negative level or xp", () => {
    const file = path();
    const first = new SqliteStore(file);
    first.close();
    const raw = new DatabaseSync(file);
    const insert = raw.prepare("INSERT INTO characters (id, data) VALUES (?, ?)");
    insert.run("c_empty_id", JSON.stringify(character({ id: "" })));
    insert.run("c_empty_name", JSON.stringify(character({ id: "c_empty_name", name: "" })));
    insert.run("c_zero_level", JSON.stringify(character({ id: "c_zero_level", level: 0 })));
    insert.run("c_fractional_level", JSON.stringify(character({ id: "c_fractional_level", level: 1.5 })));
    insert.run("c_negative_xp", JSON.stringify(character({ id: "c_negative_xp", xp: -1 })));
    insert.run("c_fractional_xp", JSON.stringify(character({ id: "c_fractional_xp", xp: 10.5 })));
    raw.close();

    const store = new SqliteStore(file);
    for (const id of ["c_empty_id", "c_empty_name", "c_zero_level", "c_fractional_level", "c_negative_xp", "c_fractional_xp"]) {
      expect(store.characterState(id)).toBe("corrupt");
      expect(store.loadCharacter(id)).toBeUndefined(); // quarantined, never returned
    }
    expect(store.characterState("c_empty_id")).toBe("missing"); // moved to quarantine
    store.close();
  });

  it("quarantines sessions with empty playerId, characterId or roomId", () => {
    const file = path();
    const first = new SqliteStore(file);
    first.close();
    const raw = new DatabaseSync(file);
    const insert = raw.prepare("INSERT INTO sessions (token_hash, data, expires_at, created_at) VALUES (?, ?, ?, ?)");
    const at = Date.now() + 60_000;
    insert.run(hashToken("empty-player"), JSON.stringify({ ...session({ playerId: "" }), token: "" }), at, Date.now());
    insert.run(hashToken("empty-character"), JSON.stringify({ ...session({ characterId: "" }), token: "" }), at, Date.now());
    insert.run(hashToken("empty-room"), JSON.stringify({ ...session({ roomId: "" }), token: "" }), at, Date.now());
    raw.close();

    const store = new SqliteStore(file);
    for (const token of ["empty-player", "empty-character", "empty-room"]) {
      expect(store.findSession(hashToken(token))).toBeUndefined();
    }
    expect(store.listSessions()).toHaveLength(0);
    store.close();
  });
});
