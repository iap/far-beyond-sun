import { describe, expect, it } from "vitest";
import {
  ARENA,
  AREA_CONTENT,
  ENEMY_RADIUS,
  SAFE_RING_RADIUS,
  WANDER_RADIUS,
  creatureKind,
  createRoom,
  populateArea,
  snapshot,
  spawnCreature,
  spawnPoint,
  stepRoom,
  type AreaContent,
} from "../src";

describe("area content", () => {
  it("populates a room with passive creatures anchored at their homes", () => {
    const room = createRoom();
    populateArea(room);
    const enemies = snapshot(room).enemies;
    expect(enemies.map((e) => e.id).sort()).toEqual(AREA_CONTENT.spawns.map((s) => s.id).sort());
    expect(enemies.every((e) => e.behavior === "passive")).toBe(true);
    for (const spawn of AREA_CONTENT.spawns) {
      const enemy = room.enemies.get(spawn.id)!;
      expect({ x: enemy.x, y: enemy.y }).toEqual({ x: spawn.x, y: spawn.y });
      expect({ x: enemy.homeX, y: enemy.homeY }).toEqual({ x: spawn.x, y: spawn.y });
      expect(enemy.hp).toBe(creatureKind(AREA_CONTENT, spawn.kind)!.hp);
    }
  });

  it("honours a content override and skips spawns of unknown creature kinds", () => {
    const room = createRoom();
    const content: AreaContent = {
      creatures: [{ kind: "mossling", hp: 7, speed: 10, xp: 1 }],
      spawns: [
        { id: "c_a", kind: "mossling", x: 100, y: 200 },
        { id: "c_b", kind: "unknown", x: 300, y: 400 },
      ],
      respawnTicks: 5,
    };
    populateArea(room, content);
    expect([...room.enemies.keys()]).toEqual(["c_a"]);
    expect(room.enemies.get("c_a")!.hp).toBe(7);
    expect(creatureKind(content, "unknown")).toBeUndefined();
  });

  it("a spawn point is idempotent and stays put while the world runs", () => {
    const room = createRoom();
    const spawn = AREA_CONTENT.spawns[0];
    expect(spawnCreature(room, AREA_CONTENT, spawn)).toBe(true);
    const first = room.enemies.get(spawn.id)!;
    for (let i = 0; i < 30; i++) stepRoom(room);
    expect(spawnCreature(room, AREA_CONTENT, spawn)).toBe(true);
    expect(room.enemies.get(spawn.id)).toBe(first); // not reset
  });

  it("keeps every spawn outside the safe ring around both entry points, in bounds, unique and valid", () => {
    expect(SAFE_RING_RADIUS).toBe(100);
    expect(AREA_CONTENT.spawns.length).toBe(21);
    expect(new Set(AREA_CONTENT.spawns.map((s) => s.id)).size).toBe(AREA_CONTENT.spawns.length);
    const entries = [spawnPoint(0), spawnPoint(1)];
    const safeDistance = SAFE_RING_RADIUS + WANDER_RADIUS;
    for (const spawn of AREA_CONTENT.spawns) {
      expect(spawn.id.length, "spawn id").toBeGreaterThan(0);
      expect(creatureKind(AREA_CONTENT, spawn.kind), `${spawn.id} kind`).toBeDefined();
      expect(spawn.x, `${spawn.id} x`).toBeGreaterThanOrEqual(ENEMY_RADIUS);
      expect(spawn.x, `${spawn.id} x`).toBeLessThanOrEqual(ARENA - ENEMY_RADIUS);
      expect(spawn.y, `${spawn.id} y`).toBeGreaterThanOrEqual(ENEMY_RADIUS);
      expect(spawn.y, `${spawn.id} y`).toBeLessThanOrEqual(ARENA - ENEMY_RADIUS);
      for (const entry of entries) {
        const distance = Math.hypot(spawn.x - entry.x, spawn.y - entry.y);
        expect(distance, `${spawn.id} distance to (${entry.x}, ${entry.y})`).toBeGreaterThanOrEqual(safeDistance);
      }
    }
  });
});
