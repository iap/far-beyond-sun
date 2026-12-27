import { describe, expect, it } from "vitest";
import {
  ARENA,
  ENEMY_COOLDOWN_TICKS,
  ENEMY_DAMAGE,
  ENEMY_RADIUS,
  FLEE_TICKS,
  MAX_HP,
  TELEGRAPH_WINDUP_TICKS,
  WANDER_RADIUS,
  addPlayer,
  attack,
  createRoom,
  setDirection,
  snapshot,
  spawnEnemy,
  stepRoom,
  type EnemyConfig,
} from "../src";

describe("enemy AI", () => {
  it("separation clamps an enemy by its own radius, not the player's", () => {
    // Regression: bodies were clamped with PLAYER_RADIUS (16), so a pushed
    // enemy (r=18) could be held 2 units inside the arena wall.
    const room = createRoom();
    const p = addPlayer(room, "p_a");
    p.x = 40;
    p.y = 500;
    const enemy = spawnEnemy(room, "e_1", "drone", { x: 17, y: 500 }, { aggroRadius: 1, speed: 1 });
    stepRoom(room);
    expect(enemy.x).toBe(ENEMY_RADIUS);
  });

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
      spawnEnemy(room, "c_1", "mossling", { x: 200, y: 200 }, { behavior: "passive" });
      setDirection(room, "p_a", 1, 1);
      for (let i = 0; i < 500; i++) stepRoom(room);
      return snapshot(room);
    };
    expect(run()).toEqual(run());
  });
});

describe("enemy spawning", () => {
  it("rejects every invalid config field and coordinate, naming the field and value", () => {
    const cases: Array<{ name: string; at?: { x: number; y: number }; config?: EnemyConfig; message: string }> = [
      { name: "hp 0", config: { hp: 0 }, message: "spawnEnemy: hp must be a finite integer > 0, got 0" },
      { name: "hp NaN", config: { hp: Number.NaN }, message: "spawnEnemy: hp must be a finite integer > 0, got NaN" },
      { name: "hp fractional", config: { hp: 1.5 }, message: "spawnEnemy: hp must be a finite integer > 0, got 1.5" },
      { name: "speed 0", config: { speed: 0 }, message: "spawnEnemy: speed must be a finite number > 0, got 0" },
      { name: "damage -1", config: { damage: -1 }, message: "spawnEnemy: damage must be a finite number >= 0, got -1" },
      { name: "aggroRadius 0", config: { aggroRadius: 0 }, message: "spawnEnemy: aggroRadius must be a finite number > 0, got 0" },
      { name: "attackRange -5", config: { attackRange: -5 }, message: "spawnEnemy: attackRange must be a finite number > 0, got -5" },
      {
        name: "attackCooldownTicks 0",
        config: { attackCooldownTicks: 0 },
        message: "spawnEnemy: attackCooldownTicks must be a finite integer >= 1, got 0",
      },
      {
        name: "attackCooldownTicks fractional",
        config: { attackCooldownTicks: 1.5 },
        message: "spawnEnemy: attackCooldownTicks must be a finite integer >= 1, got 1.5",
      },
      {
        name: "at.x NaN",
        at: { x: Number.NaN, y: 500 },
        message: "spawnEnemy: at.x must be a finite number, got NaN",
      },
      {
        name: "at.y Infinity",
        at: { x: 500, y: Number.POSITIVE_INFINITY },
        message: "spawnEnemy: at.y must be a finite number, got Infinity",
      },
      {
        name: "home.x NaN",
        config: { home: { x: Number.NaN, y: 500 } },
        message: "spawnEnemy: home.x must be a finite number, got NaN",
      },
      {
        name: "home.y -Infinity",
        config: { home: { x: 500, y: Number.NEGATIVE_INFINITY } },
        message: "spawnEnemy: home.y must be a finite number, got -Infinity",
      },
      {
        name: "behavior bogus",
        config: { behavior: "bogus" as EnemyConfig["behavior"] },
        message: 'spawnEnemy: behavior must be "passive" or "hostile", got bogus',
      },
    ];
    for (const c of cases) {
      const room = createRoom();
      expect(() => spawnEnemy(room, "e_1", "drone", c.at ?? { x: 500, y: 500 }, c.config), `case: ${c.name}`).toThrow(c.message);
      expect(room.enemies.size, `case: ${c.name}`).toBe(0);
    }
  });

  it("clamps an out-of-bounds spawn and home into the enemy radius bounds", () => {
    const room = createRoom();
    const e = spawnEnemy(room, "e_1", "drone", { x: -50, y: 1250 });
    expect(e.x).toBe(ENEMY_RADIUS);
    expect(e.y).toBe(ARENA - ENEMY_RADIUS);
    expect(e.homeX).toBe(ENEMY_RADIUS);
    expect(e.homeY).toBe(ARENA - ENEMY_RADIUS);

    const e2 = spawnEnemy(room, "e_2", "drone", { x: 500, y: 500 }, { home: { x: 2000, y: -10 } });
    expect(e2.x).toBe(500);
    expect(e2.y).toBe(500);
    expect(e2.homeX).toBe(ARENA - ENEMY_RADIUS);
    expect(e2.homeY).toBe(ENEMY_RADIUS);

    const e3 = spawnEnemy(room, "e_3", "drone", { x: 500, y: 500 }, { home: { x: 250, y: 750 } });
    expect(e3.homeX).toBe(250);
    expect(e3.homeY).toBe(750);
  });

  it("initialises lastAttackTick from its own cooldown, and the default strike spacing stays 105 ticks", () => {
    const room = createRoom();
    const custom = spawnEnemy(room, "e_custom", "drone", { x: 500, y: 500 }, { attackCooldownTicks: 120 });
    expect(custom.attackCooldownTicks).toBe(120);
    expect(custom.lastAttackTick).toBe(-120);

    const room2 = createRoom();
    const plain = spawnEnemy(room2, "e_plain", "drone", { x: 500, y: 500 });
    expect(plain.attackCooldownTicks).toBe(ENEMY_COOLDOWN_TICKS);
    expect(plain.lastAttackTick).toBe(-ENEMY_COOLDOWN_TICKS);

    // Default cadence: windup (45) + cooldown (60) = 105 ticks between strikes.
    const p = addPlayer(room2, "p_a");
    p.x = plain.x - 30;
    p.y = plain.y;
    const hitTicks: number[] = [];
    let lastHp = p.hp;
    for (let i = 0; i < 300; i++) {
      stepRoom(room2);
      if (p.hp < lastHp) {
        hitTicks.push(room2.tick);
        lastHp = p.hp;
      }
    }
    expect(hitTicks.length).toBeGreaterThanOrEqual(2);
    expect(hitTicks[1] - hitTicks[0]).toBe(TELEGRAPH_WINDUP_TICKS + ENEMY_COOLDOWN_TICKS);
    expect(hitTicks[1] - hitTicks[0]).toBe(105);
  });

  it("rejects an empty id or kind, and validates before the idempotent early return", () => {
    const room = createRoom();
    expect(() => spawnEnemy(room, "", "drone", { x: 500, y: 500 })).toThrow('spawnEnemy: id must be a non-empty string, got ""');
    expect(() => spawnEnemy(room, "e_1", "", { x: 500, y: 500 })).toThrow('spawnEnemy: kind must be a non-empty string, got ""');
    expect(room.enemies.size).toBe(0);

    const existing = spawnEnemy(room, "e_1", "drone", { x: 500, y: 500 }, { hp: 50 });
    expect(spawnEnemy(room, "e_1", "drone", { x: 900, y: 900 }, { hp: 50 })).toBe(existing);
    // An invalid config throws even when the id already exists.
    expect(() => spawnEnemy(room, "e_1", "drone", { x: 500, y: 500 }, { hp: 0 })).toThrow(/hp must be a finite integer > 0/);
    expect(() => spawnEnemy(room, "e_1", "drone", { x: 500, y: 500 }, { hp: 10.5 })).toThrow(/hp must be a finite integer > 0/);
    expect(() => spawnEnemy(room, "e_1", "drone", { x: 500, y: 500 }, { attackCooldownTicks: 0 })).toThrow(/attackCooldownTicks must be a finite integer >= 1/);
    expect(() => spawnEnemy(room, "e_1", "drone", { x: 500, y: 500 }, { attackCooldownTicks: 2.5 })).toThrow(
      /attackCooldownTicks must be a finite integer >= 1/,
    );
    expect(() => spawnEnemy(room, "e_1", "drone", { x: 500, y: 500 }, { damage: -1 })).toThrow(/damage must be a finite number >= 0/);
    expect(existing.hp).toBe(50);
    expect(room.enemies.size).toBe(1);
  });
});

describe("passive creatures", () => {
  it("amble near home and never attack, however close the player stands", () => {
    const room = createRoom();
    const p = addPlayer(room, "p_a");
    // A hostile config (range, damage, aggro) must lose to the passive behaviour.
    spawnEnemy(room, "c_1", "mossling", { x: p.x + 30, y: p.y }, { behavior: "passive", damage: 10, aggroRadius: 400, attackRange: 60 });
    const creature = room.enemies.get("c_1")!;
    const start = { x: creature.x, y: creature.y };
    for (let i = 0; i < 1200; i++) stepRoom(room);
    expect(p.hp).toBe(MAX_HP); // never struck
    expect(creature.strikeAtTick).toBeUndefined();
    expect(Math.hypot(creature.x - start.x, creature.y - start.y)).toBeGreaterThan(0); // it is alive
    expect(Math.hypot(creature.x - creature.homeX, creature.y - creature.homeY)).toBeLessThanOrEqual(WANDER_RADIUS + 1);
  });

  it("flees from the blow it takes, then calms down", () => {
    const room = createRoom();
    const p = addPlayer(room, "p_a");
    const creature = spawnEnemy(room, "c_1", "mossling", { x: p.x + 40, y: p.y }, { behavior: "passive", hp: 100 });
    expect(attack(room, "p_a", "c_1")).toBe(true);
    const before = creature.x;
    stepRoom(room);
    expect(creature.x).toBeGreaterThan(before); // ran away from the player
    for (let i = 0; i < FLEE_TICKS; i++) stepRoom(room);
    expect(creature.fleeUntil).toBeUndefined(); // calm again
  });

  it("stays attackable like any enemy", () => {
    const room = createRoom();
    addPlayer(room, "p_a");
    spawnEnemy(room, "c_1", "mossling", { x: 500, y: 500 }, { behavior: "passive", hp: 25 });
    expect(attack(room, "p_a", "c_1")).toBe(true);
    expect(room.enemies.size).toBe(0);
  });
});
