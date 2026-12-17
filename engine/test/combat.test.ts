import { describe, expect, it } from "vitest";
import {
  ATTACK_COOLDOWN_TICKS,
  ATTACK_RANGE,
  MAX_HP,
  MELEE_DAMAGE,
  RESPAWN_TICKS,
  addPlayer,
  attack,
  createRoom,
  isDown,
  levelFor,
  setDirection,
  setPlayerPower,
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

  it("derives level and stats from xp with one shared curve", () => {
    expect(levelFor(0)).toBe(1);
    expect(levelFor(99)).toBe(1);
    expect(levelFor(149)).toBe(1);
    expect(levelFor(150)).toBe(2);
    expect(levelFor(300)).toBe(3);
    expect(levelFor(-5)).toBe(1);
    expect(statsForLevel(1)).toEqual({ hp: MAX_HP, damage: MELEE_DAMAGE, speed: 220 });
    expect(statsForLevel(2)).toEqual({ hp: MAX_HP + 10, damage: MELEE_DAMAGE + 3, speed: 220 });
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
