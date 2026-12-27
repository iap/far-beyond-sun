import { existsSync, mkdtempSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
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
const lockHooks: { beforeRename?: () => void } = {};

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    renameSync: (from: string, to: string) => {
      lockHooks.beforeRename?.();
      lockHooks.beforeRename = undefined;
      return actual.renameSync(from, to);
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
    expect(store.nextId("activity")).toBe(1);
    expect(store.nextId("group")).toBe(1);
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

  it("classifies character state without mutating or loading it", () => {
    const store = make();
    expect(store.characterState("c_missing")).toBe("missing");
    store.saveCharacter(character());
    expect(store.characterState("c_1")).toBe("ok");
    store.deleteCharacter("c_1");
    expect(store.characterState("c_1")).toBe("missing");
    store.close();
  });

  it("skips ids already taken by an existing character or stored session", () => {
    const store = make();
    store.saveCharacter(character({ id: "c_5" }));
    store.createSession(hashToken("token-p5"), session({ playerId: "p_5", characterId: "c_5" }), Date.now() + 60_000);
    for (let i = 1; i <= 4; i++) {
      expect(store.nextId("character")).toBe(i);
      expect(store.nextId("player")).toBe(i);
    }
    expect(store.nextId("character")).toBe(6); // c_5 exists: skip it
    expect(store.nextId("player")).toBe(6); // p_5 exists in a session: skip it
    // Kinds without collision mapping keep their plain monotonic counters.
    expect(store.nextId("activity")).toBe(1);
    expect(store.nextId("group")).toBe(1);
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
      store.createSession(hashToken("tx-token"), session(), 42);
      return "done";
    });
    expect(committed).toBe("done");
    expect(store.loadCharacter("c_1")!.xp).toBe(200);
    expect(store.findSession(hashToken("tx-token"))?.expiresAt).toBe(42);

    // A throw anywhere rolls back every write in the unit, counters included.
    // Use `group` (no character/session collision mapping) so the assertion
    // measures the rollback itself.
    expect(() =>
      store.transaction(() => {
        store.saveCharacter(character({ xp: 999 }));
        store.revokeSession(hashToken("tx-token"));
        expect(store.nextId("group")).toBe(1);
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(store.loadCharacter("c_1")!.xp).toBe(200);
    expect(store.findSession(hashToken("tx-token"))?.expiresAt).toBe(42);
    expect(store.nextId("group")).toBe(1); // the rolled-back allocation never happened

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

  it("creates missing parent directories for the store file", () => {
    const root = mkdtempSync(join(tmpdir(), "fbts-store-"));
    const file = join(root, "nested", "deeper", "world.sqlite");
    expect(existsSync(join(root, "nested"))).toBe(false);

    const first = new SqliteStore(file);
    first.saveCharacter(character());
    first.createSession(hashToken("nested-token"), session(), Date.now() + 60_000);
    first.close();
    expect(existsSync(file)).toBe(true);

    const second = new SqliteStore(file);
    expect(second.loadCharacter("c_1")).toEqual(character());
    expect(second.findSession(hashToken("nested-token"))?.session.playerId).toBe("p_1");
    second.close();
  });

  it("names DATA_FILE and the directory when the parent directory cannot be created", () => {
    const root = mkdtempSync(join(tmpdir(), "fbts-store-"));
    const blocker = join(root, "not-a-directory");
    writeFileSync(blocker, "file, not a dir");
    const file = join(blocker, "world.sqlite");
    let message = "";
    try {
      new SqliteStore(file);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("DATA_FILE");
    expect(message).toContain(file);
    expect(message).toContain(blocker);
    expect(message).not.toMatch(/\.lock\./);
    expect(message).not.toMatch(/\.tmp/);
    expect(existsSync(file)).toBe(false);
  });

  it("classifies ok, missing, corrupt and future character rows", () => {
    const file = path();
    const first = new SqliteStore(file);
    first.saveCharacter(character());
    first.saveCharacter(character({ id: "c_2" }));
    first.close();

    const raw = new DatabaseSync(file);
    raw.prepare("UPDATE characters SET data = ? WHERE id = ?").run(JSON.stringify({ ...character(), v: CHARACTER_VERSION + 1 }), "c_1");
    raw.prepare("UPDATE characters SET data = ? WHERE id = ?").run("{not json", "c_2");
    raw.close();

    const store = new SqliteStore(file);
    expect(store.characterState("c_1")).toBe("future");
    expect(store.characterState("c_2")).toBe("corrupt");
    expect(store.characterState("c_missing")).toBe("missing");
    store.close();
  });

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
    // The lock only ever appears with its pid already written (atomic create).
    expect(readFileSync(`${file}.lock`, "utf8").trim()).toBe(String(process.pid));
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
});
