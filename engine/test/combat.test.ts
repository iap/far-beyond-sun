import { describe, expect, it } from "vitest";
import {
  ATTACK_COOLDOWN_TICKS,
  ATTACK_RANGE,
  ENEMY_RADIUS,
  MAX_HP,
  MELEE_DAMAGE,
  PLAYER_RADIUS,
  RESPAWN_TICKS,
  addPlayer,
  attack,
  createRoom,
  isDown,
  levelFor,
  restorePlayer,
  setDirection,
  setPlayerPower,
  spawnEnemy,
  statsForLevel,
  snapshot,
  spawnPoint,
  stepRoom,
} from "../src";

function roomWithTwo() {
  const room = createRoom();
  const a = addPlayer(room, "p_a");
  const b = addPlayer(room, "p_b");
  return { room, a, b };
}

describe("combat primitives", () => {
  it("lands a melee hit only in range, and honours the cooldown", () => {
    const { room, a, b } = roomWithTwo();
    // Spawn points are 120 apart (alternating slots): out of range.
    expect(attack(room, "p_a", "p_b")).toBe(false);

    b.x = a.x + ATTACK_RANGE; // exactly at the edge
    b.y = a.y;
    expect(attack(room, "p_a", "p_b")).toBe(true);
    expect(b.hp).toBe(MAX_HP - MELEE_DAMAGE);
    expect(attack(room, "p_a", "p_b")).toBe(false); // same tick: still cooling

    for (let i = 0; i < ATTACK_COOLDOWN_TICKS; i++) stepRoom(room);
    expect(attack(room, "p_a", "p_b")).toBe(true);
    expect(b.hp).toBe(MAX_HP - 2 * MELEE_DAMAGE);
  });

  it("refuses self, unknown and down targets", () => {
    const { room, a, b } = roomWithTwo();
    expect(attack(room, "p_a", "p_a")).toBe(false);
    expect(attack(room, "p_a", "p_nope")).toBe(false);
    b.x = a.x + 10;
    b.y = a.y;
    b.respawnAtTick = room.tick + 10;
    expect(attack(room, "p_a", "p_b")).toBe(false);
  });

  it("goes down on a killing blow, cannot move, and respawns whole at its spawn point", () => {
    const { room, a, b } = roomWithTwo();
    const spawn = spawnPoint(b.slot);
    b.x = a.x + 10;
    b.y = a.y;
    for (let hit = 0; hit < 4; hit++) {
      expect(attack(room, "p_a", "p_b")).toBe(true);
      for (let k = 0; k < ATTACK_COOLDOWN_TICKS; k++) stepRoom(room);
    }
    expect(b.hp).toBe(0);
    expect(isDown(b, room.tick)).toBe(true);

    setDirection(room, "p_b", 1, 0);
    const x = b.x;
    const y = b.y;
    stepRoom(room);
    expect(b.x).toBe(x); // down players do not move
    expect(b.y).toBe(y);

    for (let i = 0; i < RESPAWN_TICKS; i++) stepRoom(room);
    expect(b.respawnAtTick).toBeUndefined();
    expect(b.hp).toBe(MAX_HP);
    expect({ x: b.x, y: b.y }).toEqual(spawn); // death costs position, never progression
  });

  it("uses character power: damage from stats, respawn at the character's ceiling", () => {
    const room = createRoom();
    const a = addPlayer(room, "p_a");
    const b = addPlayer(room, "p_b");
    expect(setPlayerPower(room, "p_a", { maxHp: 120, damage: 60 })).toBe(true);
    expect(a.maxHp).toBe(120);
    expect(a.hp).toBe(120);
    expect(a.damage).toBe(60);
    b.x = a.x + 10;
    b.y = a.y;
    expect(attack(room, "p_a", "p_b")).toBe(true);
    expect(b.hp).toBe(MAX_HP - 60);
    for (let i = 0; i < ATTACK_COOLDOWN_TICKS; i++) stepRoom(room);
    expect(attack(room, "p_a", "p_b")).toBe(true);
    expect(b.hp).toBe(0);
    expect(b.respawnAtTick).toBeDefined();
    for (let i = 0; i < RESPAWN_TICKS; i++) stepRoom(room);
    expect(b.hp).toBe(b.maxHp);
    expect(setPlayerPower(room, "p_a", { maxHp: 0, damage: 1 })).toBe(false); // invalid power refused
  });

  it("a full heal ends a down state instead of leaving the respawn timer armed", () => {
    const room = createRoom();
    const a = addPlayer(room, "p_a");
    a.hp = 0;
    a.respawnAtTick = room.tick + RESPAWN_TICKS;
    expect(setPlayerPower(room, "p_a", { maxHp: 140, damage: 30 })).toBe(true);
    expect(a.hp).toBe(140);
    expect(a.respawnAtTick).toBeUndefined();
  });

  it("setPlayerPower with heal:false keeps a downed player down and its respawn timer", () => {
    const room = createRoom();
    const a = addPlayer(room, "p_a");
    a.hp = 0;
    a.respawnAtTick = room.tick + RESPAWN_TICKS;
    expect(setPlayerPower(room, "p_a", { maxHp: 140, damage: 30 }, { heal: false })).toBe(true);
    expect(a.maxHp).toBe(140);
    expect(a.damage).toBe(30);
    expect(a.hp).toBe(0);
    expect(a.respawnAtTick).toBe(RESPAWN_TICKS);
    // The down state survives a step: still no revive and no movement.
    stepRoom(room);
    expect(a.hp).toBe(0);
    expect(isDown(a, room.tick)).toBe(true);
  });

  it("setPlayerPower with heal:false keeps a damaged player's hp", () => {
    const room = createRoom();
    const a = addPlayer(room, "p_a");
    a.hp = 40;
    expect(setPlayerPower(room, "p_a", { maxHp: 120, damage: 30 }, { heal: false })).toBe(true);
    expect(a.maxHp).toBe(120);
    expect(a.hp).toBe(40);
    expect(a.damage).toBe(30);
    expect(a.respawnAtTick).toBeUndefined();
  });

  it("setPlayerPower with heal:false clamps hp when the ceiling shrinks", () => {
    const room = createRoom();
    const a = addPlayer(room, "p_a");
    a.hp = 120;
    a.maxHp = 120;
    expect(setPlayerPower(room, "p_a", { maxHp: 80, damage: 10 }, { heal: false })).toBe(true);
    expect(a.maxHp).toBe(80);
    expect(a.hp).toBe(80);
  });

  it("setPlayerPower still validates power when heal:false", () => {
    const room = createRoom();
    const a = addPlayer(room, "p_a");
    a.hp = 50;
    expect(setPlayerPower(room, "p_a", { maxHp: 0, damage: 10 }, { heal: false })).toBe(false);
    expect(setPlayerPower(room, "p_a", { maxHp: 100, damage: -1 }, { heal: false })).toBe(false);
    expect(setPlayerPower(room, "p_a", { maxHp: Number.NaN, damage: 10 }, { heal: false })).toBe(false);
    expect(setPlayerPower(room, "p_a", { maxHp: 100, damage: 10 }, { heal: false })).toBe(true);
    expect(a.hp).toBe(50);
  });

  it("restorePlayer restores saved state, clears direction, and survives a step", () => {
    const room = createRoom();
    const saved = {
      id: "p_a",
      x: 321,
      y: 456,
      dirX: 1,
      dirY: 0,
      hp: 37,
      maxHp: 140,
      damage: 33,
      slot: 7,
      lastAttackTick: 12,
      respawnAtTick: 500,
    };
    const restored = restorePlayer(room, saved);
    expect(restored).toBe(room.players.get("p_a"));
    expect(restored).not.toBe(saved);
    expect(restored.id).toBe("p_a");
    expect(restored.x).toBe(321);
    expect(restored.y).toBe(456);
    expect(restored.hp).toBe(37);
    expect(restored.maxHp).toBe(140);
    expect(restored.damage).toBe(33);
    expect(restored.slot).toBe(7);
    expect(restored.lastAttackTick).toBe(12);
    expect(restored.respawnAtTick).toBe(500);
    expect(restored.dirX).toBe(0);
    expect(restored.dirY).toBe(0);
    expect(saved.dirX).toBe(1); // the saved state is not mutated

    // The restored down state stays put (never snapped back to its spawn point).
    stepRoom(room);
    expect(restored.x).toBe(321);
    expect(restored.y).toBe(456);
    expect(restored.hp).toBe(37);
    expect(restored.respawnAtTick).toBe(500);
  });

  it("restorePlayer keeps an up player at its saved spot instead of a spawn point", () => {
    const room = createRoom();
    const saved = {
      id: "p_a",
      x: 222,
      y: 333,
      dirX: 1,
      dirY: 1,
      hp: 55,
      maxHp: 100,
      damage: 25,
      slot: 3,
      lastAttackTick: 4,
    };
    const restored = restorePlayer(room, saved);
    expect(restored.dirX).toBe(0);
    expect(restored.dirY).toBe(0);
    expect(restored.x).not.toBe(spawnPoint(3).x);
    expect(restored.y).not.toBe(spawnPoint(3).y);
    stepRoom(room);
    expect(restored.x).toBe(222);
    expect(restored.y).toBe(333);
    expect(restored.hp).toBe(55);
    expect(restored.slot).toBe(3);
    expect(restored.respawnAtTick).toBeUndefined();
  });

  it("refuses to spawn a different kind under an existing enemy id", () => {
    const room = createRoom();
    spawnEnemy(room, "e_1", "husk", { x: 50, y: 50 }, { hp: 50 });
    expect(() => spawnEnemy(room, "e_1", "warden", { x: 900, y: 900 }, { hp: 999 })).toThrow(/already a husk/);
    // The same kind stays idempotent: the existing state is authoritative.
    expect(spawnEnemy(room, "e_1", "husk", { x: 900, y: 900 }).x).toBe(50);
  });

  it("damages enemies with character power, not the melee constant", () => {
    const room = createRoom();
    const a = addPlayer(room, "p_a");
    const e = spawnEnemy(room, "e_1", "husk", { x: a.x + 10, y: a.y }, { hp: 500 });
    expect(setPlayerPower(room, "p_a", { maxHp: 120, damage: 60 })).toBe(true);
    expect(a.damage).not.toBe(MELEE_DAMAGE); // the two paths must be distinguishable
    expect(attack(room, "p_a", "e_1")).toBe(true);
    expect(e.hp).toBe(500 - 60);

    // Default power still deals the melee constant.
    const room2 = createRoom();
    const b = addPlayer(room2, "p_b");
    const e2 = spawnEnemy(room2, "e_2", "husk", { x: b.x + 10, y: b.y }, { hp: 500 });
    expect(attack(room2, "p_b", "e_2")).toBe(true);
    expect(e2.hp).toBe(500 - MELEE_DAMAGE);
  });

  it("derives level and stats from xp with one shared curve", () => {
    expect(levelFor(0)).toBe(1);
    expect(levelFor(99)).toBe(1);
    expect(levelFor(149)).toBe(1);
    expect(levelFor(150)).toBe(2);
    expect(levelFor(300)).toBe(3);
    expect(levelFor(-5)).toBe(1);
    expect(levelFor(Number.NaN)).toBe(1);
    expect(levelFor(Number.POSITIVE_INFINITY)).toBe(1);
    expect(levelFor(Number.NEGATIVE_INFINITY)).toBe(1);
    expect(statsForLevel(levelFor(Number.NaN))).toEqual(statsForLevel(1));
    expect(statsForLevel(1)).toEqual({ hp: MAX_HP, damage: MELEE_DAMAGE, speed: 220 });
    expect(statsForLevel(2)).toEqual({ hp: MAX_HP + 10, damage: MELEE_DAMAGE + 3, speed: 220 });
  });

  it("applies character damage to enemies, not only to players", () => {
    // Enemies are the only target the server lets a client attack, so a level's
    // damage must reach them; it used to be the constant melee damage.
    const room = createRoom();
    const a = addPlayer(room, "p_a");
    const enemy = spawnEnemy(room, "e_1", "husk", { x: a.x + 10, y: a.y }, { hp: 100 });
    expect(setPlayerPower(room, "p_a", { maxHp: 120, damage: 60 })).toBe(true);
    expect(attack(room, "p_a", "e_1")).toBe(true);
    expect(enemy.hp).toBe(40);
    for (let i = 0; i < ATTACK_COOLDOWN_TICKS; i++) stepRoom(room);
    expect(attack(room, "p_a", "e_1")).toBe(true);
    expect(enemy.hp).toBe(0);
    expect(room.enemies.has("e_1")).toBe(false); // a killed enemy leaves the room
  });

  it("separates exactly stacked bodies deterministically", () => {
    const run = () => {
      const room = createRoom();
      const a = addPlayer(room, "p_a");
      const b = addPlayer(room, "p_b");
      b.x = a.x;
      b.y = a.y; // force a stack
      stepRoom(room);
      return { a: { x: a.x, y: a.y }, b: { x: b.x, y: b.y } };
    };
    const one = run();
    expect(one).toEqual(run()); // same input, same split
    expect(Math.hypot(one.a.x - one.b.x, one.a.y - one.b.y)).toBeGreaterThanOrEqual(PLAYER_RADIUS * 2 - 1e-9);
  });

  it("separates a stack of four players, every pair", () => {
    const room = createRoom();
    const players = [addPlayer(room, "p_a"), addPlayer(room, "p_b"), addPlayer(room, "p_c"), addPlayer(room, "p_d")];
    for (const p of players.slice(1)) {
      p.x = players[0].x;
      p.y = players[0].y;
    }
    stepRoom(room);
    for (let i = 0; i < players.length; i++)
      for (let j = i + 1; j < players.length; j++) {
        const d = Math.hypot(players[i].x - players[j].x, players[i].y - players[j].y);
        // Bounded passes converge geometrically: the residual is sub-pixel
        // (here < 0.01 units), not exactly zero.
        expect(d).toBeGreaterThanOrEqual(PLAYER_RADIUS * 2 - 0.01);
      }
  });

  it("separates a coincident player and enemy at a wall by their own radii", () => {
    const room = createRoom();
    const p = addPlayer(room, "p_a");
    const e = spawnEnemy(room, "e_1", "drone", { x: p.x, y: p.y });
    p.x = PLAYER_RADIUS; // both pinned to the left wall
    p.y = 500;
    e.x = PLAYER_RADIUS;
    e.y = 500;
    stepRoom(room);
    expect(Math.hypot(p.x - e.x, p.y - e.y)).toBeGreaterThanOrEqual(PLAYER_RADIUS + ENEMY_RADIUS - 1e-9);
  });

  it("keeps players out of enemies, and a down player is no obstacle", () => {
    const room = createRoom();
    const p = addPlayer(room, "p_a");
    const e = spawnEnemy(room, "e_1", "drone", { x: p.x, y: p.y });
    stepRoom(room);
    expect(Math.hypot(p.x - e.x, p.y - e.y)).toBeGreaterThanOrEqual(PLAYER_RADIUS + ENEMY_RADIUS - 1e-9);

    const down = addPlayer(room, "p_b");
    down.respawnAtTick = room.tick + 100;
    down.x = p.x;
    down.y = p.y;
    const before = { x: down.x, y: down.y };
    stepRoom(room);
    expect({ x: down.x, y: down.y }).toEqual(before); // not pushed, not a collider
  });

  it("snapshots carry hp, so replay hashes cover combat state", () => {
    const { room, a, b } = roomWithTwo();
    b.x = a.x + 10;
    b.y = a.y;
    attack(room, "p_a", "p_b");
    const snap = snapshot(room);
    expect(snap.players.find((p) => p.id === "p_b")?.hp).toBe(MAX_HP - MELEE_DAMAGE);
    expect(snap.players.find((p) => p.id === "p_a")?.hp).toBe(MAX_HP);
  });
});
