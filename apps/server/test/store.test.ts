import { mkdtempSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Character, Session } from "@far-beyond-the-sun/engine";
import { InMemoryStore, SqliteStore, hashToken, type Store } from "../src/store";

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

  it("stores sessions by hash only, touches and revokes them", () => {
    const store = make();
    const hash = hashToken("secret-token-value");
    store.createSession(hash, session(), 1234);
    const found = store.findSession(hash)!;
    expect(found.expiresAt).toBe(1234);
    expect(found.session.playerId).toBe("p_1");
    expect(found.session.token).toBe("");
    expect(JSON.stringify(store.listSessions())).not.toContain("secret-token-value");

    store.touchSession(hash, 5678, "act-3");
    expect(store.findSession(hash)).toEqual({ session: { ...session(), token: "", roomId: "act-3" }, expiresAt: 5678 });

    store.revokeSession(hash);
    expect(store.findSession(hash)).toBeUndefined();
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
});
