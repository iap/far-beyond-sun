import { describe, expect, it } from "vitest";
import { ENEMY_DAMAGE, MAX_HP, TELEGRAPH_WINDUP_TICKS, addPlayer, attack, createRoom, setDirection, snapshot, spawnEnemy, stepRoom } from "../src";

describe("enemy AI", () => {
  it("chases the nearest up player instead of teleporting", () => {
    const room = createRoom();
    const p = addPlayer(room, "p_a");
    const enemy = spawnEnemy(room, "e_1", "drone", { x: p.x + 200, y: p.y });
    const before = enemy.x;
    stepRoom(room);
    expect(enemy.x).toBeLessThan(before);
    expect(enemy.x).toBeGreaterThan(p.x);
  });

  it("telegraphs a strike and hits whoever stands in it", () => {
    const room = createRoom();
    const p = addPlayer(room, "p_a");
    const enemy = spawnEnemy(room, "e_1", "drone", { x: p.x + 30, y: p.y }); // inside attack range
    stepRoom(room);
    expect(enemy.strikeAtTick).toBeDefined(); // wind-up started, point locked
    // The snapshot exposes the warning a client must draw to make dodging possible.
    const strike = snapshot(room).enemies[0].strike;
    expect(strike).toEqual({ x: p.x, y: p.y, atTick: enemy.strikeAtTick });
    for (let i = 0; i < TELEGRAPH_WINDUP_TICKS + 1; i++) stepRoom(room);
    expect(p.hp).toBe(MAX_HP - ENEMY_DAMAGE);
    expect(snapshot(room).enemies[0].strike).toBeUndefined(); // consumed by the strike
  });

  it("lets a player dodge by leaving the locked circle", () => {
    const room = createRoom();
    const p = addPlayer(room, "p_a");
    spawnEnemy(room, "e_1", "drone", { x: p.x + 30, y: p.y });
    stepRoom(room); // strike locked on the current position
    setDirection(room, "p_a", 1, 0);
    for (let i = 0; i < TELEGRAPH_WINDUP_TICKS + 1; i++) stepRoom(room);
    expect(p.hp).toBe(MAX_HP);
  });

  it("can be killed by players and leaves the room", () => {
    const room = createRoom();
    const p = addPlayer(room, "p_a");
    spawnEnemy(room, "e_1", "drone", { x: p.x + 30, y: p.y }, { hp: 50 });
    expect(attack(room, "p_a", "e_1")).toBe(true);
    for (let i = 0; i < 30; i++) stepRoom(room); // cooldown (the enemy may strike meanwhile)
    expect(attack(room, "p_a", "e_1")).toBe(true);
    expect(room.enemies.size).toBe(0);
  });

  it("snapshots the enemy hp ceiling alongside hp", () => {
    const room = createRoom();
    addPlayer(room, "p_a");
    spawnEnemy(room, "e_1", "drone", { x: 500, y: 500 }, { hp: 300 });
    room.enemies.get("e_1")!.hp = 120; // damaged: the ceiling must not follow hp down
    const e = snapshot(room).enemies[0];
    expect(e.hp).toBe(120);
    expect(e.maxHp).toBe(300);
  });

  it("is deterministic: the same setup steps to the same snapshot", () => {
    const run = () => {
      const room = createRoom();
      addPlayer(room, "p_a");
      addPlayer(room, "p_b");
      spawnEnemy(room, "e_2", "boss", { x: 520, y: 480 }, { hp: 300, attackRange: 90 });
      spawnEnemy(room, "e_1", "drone", { x: 460, y: 520 });
      setDirection(room, "p_a", 1, 1);
      for (let i = 0; i < 500; i++) stepRoom(room);
      return snapshot(room);
    };
    expect(run()).toEqual(run());
  });
});
