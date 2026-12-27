import { describe, expect, it } from "vitest";
import {
  ARENA,
  ENEMY_COOLDOWN_TICKS,
  ENEMY_DAMAGE,
  ENEMY_RADIUS,
  MAX_HP,
  TELEGRAPH_WINDUP_TICKS,
  addPlayer,
  attack,
  createRoom,
  setDirection,
  snapshot,
  spawnEnemy,
  stepRoom,
} from "../src";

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

  it("clamps an enemy to its own radius bounds on spawn and while chasing", () => {
    const room = createRoom();
    const p = addPlayer(room, "p_a");
    p.x = 984;
    p.y = 300;
    const low = spawnEnemy(room, "e_low", "drone", { x: 1, y: 1 });
    expect(low.x).toBe(ENEMY_RADIUS); // not PLAYER_RADIUS
    expect(low.y).toBe(ENEMY_RADIUS);

    const high = spawnEnemy(room, "e_high", "drone", { x: ARENA - 1, y: 100 });
    expect(high.x).toBe(ARENA - ENEMY_RADIUS);
    expect(high.y).toBe(100);
    stepRoom(room); // chases the player near the right wall
    expect(high.x).toBeLessThanOrEqual(ARENA - ENEMY_RADIUS);
    expect(high.y).toBeGreaterThan(100);
  });

  it("validates enemy config and names the field and value", () => {
    const room = createRoom();
    const at = { x: 100, y: 100 };
    expect(() => spawnEnemy(room, "e_1", "bad", at, { hp: 0 })).toThrow(/hp.*0/);
    expect(() => spawnEnemy(room, "e_1", "bad", at, { hp: Number.NaN })).toThrow(/hp/);
    expect(() => spawnEnemy(room, "e_1", "bad", at, { speed: -5 })).toThrow(/speed.*-5/);
    expect(() => spawnEnemy(room, "e_1", "bad", at, { damage: -1 })).toThrow(/damage.*-1/);
    expect(() => spawnEnemy(room, "e_1", "bad", at, { aggroRadius: 0 })).toThrow(/aggroRadius.*0/);
    expect(() => spawnEnemy(room, "e_1", "bad", at, { attackRange: 0 })).toThrow(/attackRange.*0/);
    expect(() => spawnEnemy(room, "e_1", "bad", at, { attackCooldownTicks: 0 })).toThrow(/attackCooldownTicks.*0/);
    expect(() => spawnEnemy(room, "e_1", "bad", at, { speed: Number.POSITIVE_INFINITY })).toThrow(/speed/);
    expect(() => spawnEnemy(room, "e_1", "bad", { x: Number.NaN, y: 100 })).toThrow(/at\.x/);
    expect(() => spawnEnemy(room, "e_1", "bad", { x: 100, y: Number.POSITIVE_INFINITY })).toThrow(/at\.y/);
    expect(room.enemies.size).toBe(0);
    // damage 0 is legal (a harmless training dummy).
    expect(() => spawnEnemy(room, "e_ok", "dummy", at, { damage: 0 })).not.toThrow();
  });

  it("initialises the cooldown from the enemy's own attackCooldownTicks", () => {
    const room = createRoom();
    const p = addPlayer(room, "p_a");
    const enemy = spawnEnemy(room, "e_1", "drone", { x: p.x + 30, y: p.y }, { attackCooldownTicks: 120 });
    expect(enemy.lastAttackTick).toBe(-120);
    expect(enemy.attackCooldownTicks).toBe(120);
    stepRoom(room); // in range at spawn: telegraph is immediately available
    expect(enemy.strikeAtTick).toBe(room.tick + TELEGRAPH_WINDUP_TICKS);
  });

  it("spaces default strikes by windup + cooldown (105 ticks)", () => {
    const room = createRoom();
    const p = addPlayer(room, "p_a");
    const enemy = spawnEnemy(room, "e_1", "drone", { x: p.x + 30, y: p.y });
    const strikes: number[] = [];
    let winding = false;
    for (let i = 0; i < 400 && strikes.length < 3; i++) {
      stepRoom(room);
      p.hp = MAX_HP; // survive so the cadence is not perturbed by a down state
      p.respawnAtTick = undefined;
      const now = enemy.strikeAtTick !== undefined;
      if (winding && !now) strikes.push(room.tick);
      winding = now;
    }
    expect(strikes).toHaveLength(3);
    expect(strikes[1] - strikes[0]).toBe(TELEGRAPH_WINDUP_TICKS + ENEMY_COOLDOWN_TICKS);
    expect(strikes[2] - strikes[1]).toBe(105);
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
