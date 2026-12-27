import { describe, expect, it } from "vitest";
import { ACTIVITY_KINDS, ARENA_CENTER, BEACON_RADIUS, activityDefinition, addPlayer, createRoom, dungeon, snapshot, spar } from "../src";

describe("activity registry", () => {
  it("registers every declared kind and nothing for unknown kinds", () => {
    for (const kind of ACTIVITY_KINDS) expect(activityDefinition(kind)?.kind).toBe(kind);
    expect(activityDefinition("nope")).toBeUndefined();
    // A plain object registry answered these with Object.prototype members.
    expect(activityDefinition("__proto__")).toBeUndefined();
    expect(activityDefinition("constructor")).toBeUndefined();
  });
});

describe("spar definition", () => {
  it("scores only contested beacon ticks, not down players, and finishes on the timer", () => {
    const room = createRoom();
    const a = addPlayer(room, "p_a");
    const activity = spar.create(room, 10);
    spar.step(room, activity); // the spawn is outside the beacon
    expect(activity.scores.get("p_a")).toBe(0); // on the board from the start, no points yet

    a.x = ARENA_CENTER;
    a.y = ARENA_CENTER;
    spar.step(room, activity);
    expect(activity.scores.get("p_a")).toBe(1);

    a.respawnAtTick = room.tick + 100; // down: holds nothing
    spar.step(room, activity);
    expect(activity.scores.get("p_a")).toBe(1);

    room.tick = 10;
    expect(spar.finished(room, activity)).toBe(true);
    expect(spar.info(room, activity).beacon).toEqual({ x: ARENA_CENTER, y: ARENA_CENTER, radius: BEACON_RADIUS });
  });

  it("breaks ties by sorted player id", () => {
    const room = createRoom();
    addPlayer(room, "p_b");
    addPlayer(room, "p_a");
    const activity = spar.create(room, 10);
    activity.scores.set("p_b", 5);
    activity.scores.set("p_a", 5);
    expect(spar.winner(room, activity)).toBe("p_a");
  });

  it("has no winner when every score is zero (a draw)", () => {
    const room = createRoom();
    addPlayer(room, "p_a");
    addPlayer(room, "p_b");
    const activity = spar.create(room, 10);
    activity.scores.set("p_a", 0);
    activity.scores.set("p_b", 0);
    expect(spar.winner(room, activity)).toBeUndefined();
  });

  it("requires an opponent: a solo scorer has no winner", () => {
    const room = createRoom();
    addPlayer(room, "p_a");
    const activity = spar.create(room, 10);
    activity.scores.set("p_a", 42);
    expect(spar.winner(room, activity)).toBeUndefined();
  });

  it("seeds every joined player, so a lone scorer beats an idle opponent", () => {
    const room = createRoom();
    const a = addPlayer(room, "p_a");
    addPlayer(room, "p_b");
    const activity = spar.create(room, 10);
    a.x = ARENA_CENTER;
    a.y = ARENA_CENTER;
    spar.step(room, activity);
    expect(activity.scores.get("p_a")).toBe(1);
    expect(activity.scores.get("p_b")).toBe(0);
    expect(spar.winner(room, activity)).toBe("p_a");
  });

  it("awards the win to the highest scorer when two players score", () => {
    const room = createRoom();
    addPlayer(room, "p_a");
    addPlayer(room, "p_b");
    const activity = spar.create(room, 10);
    activity.scores.set("p_a", 3);
    activity.scores.set("p_b", 8);
    expect(spar.winner(room, activity)).toBe("p_b");
  });
});

describe("dungeon definition", () => {
  it("spawns its content, advertises no beacon, and is cleared when empty", () => {
    const room = createRoom();
    const activity = dungeon.create(room, 100, { wardenHp: 123 });
    const enemies = snapshot(room).enemies;
    expect(enemies.map((e) => e.id).sort()).toEqual(["e_husk_1", "e_husk_2", "e_warden"]);
    expect(enemies.find((e) => e.id === "e_warden")?.hp).toBe(123); // content override applied
    expect(dungeon.info(room, activity).beacon).toBeUndefined(); // the objective is the enemies
    expect(dungeon.cleared?.(room, activity)).toBe(false);
    expect(dungeon.finished(room, activity)).toBe(false);
    expect(dungeon.winner(room, activity)).toBeUndefined(); // cooperative: cleared decides

    room.enemies.clear();
    expect(dungeon.cleared?.(room, activity)).toBe(true);
    expect(dungeon.finished(room, activity)).toBe(true);
  });

  it("re-creating the encounter starts from fresh enemies", () => {
    const room = createRoom();
    dungeon.create(room, 100);
    room.enemies.get("e_warden")!.hp = 1;
    const again = dungeon.create(room, 100);
    expect(snapshot(room).enemies.find((e) => e.id === "e_warden")?.hp).toBe(800);
    expect(dungeon.cleared?.(room, again)).toBe(false);
  });

  it("rejects invalid content overrides through spawnEnemy", () => {
    expect(() => dungeon.create(createRoom(), 100, { huskHp: 0 })).toThrow(/hp.*0/);
    expect(() => dungeon.create(createRoom(), 100, { wardenRange: -10 })).toThrow(/attackRange.*-10/);
    expect(() => dungeon.create(createRoom(), 100, { wardenSpeed: Number.NaN })).toThrow(/speed/);
  });
});
