import { describe, expect, it } from "vitest";
import {
  ARENA,
  AREA_CONTENT,
  ENEMY_DAMAGE,
  ENEMY_RADIUS,
  SAFE_RING_RADIUS,
  WANDER_RADIUS,
  addPlayer,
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
  it("populates a room with creatures anchored at their homes, passive prey and hostile thorncaps", () => {
    const room = createRoom();
    populateArea(room);
    const enemies = snapshot(room).enemies;
    expect(enemies.map((e) => e.id).sort()).toEqual(AREA_CONTENT.spawns.map((s) => s.id).sort());
    for (const spawn of AREA_CONTENT.spawns) {
      const enemy = room.enemies.get(spawn.id)!;
      const kind = creatureKind(AREA_CONTENT, spawn.kind)!;
      expect({ x: enemy.x, y: enemy.y }).toEqual({ x: spawn.x, y: spawn.y });
      expect({ x: enemy.homeX, y: enemy.homeY }).toEqual({ x: spawn.x, y: spawn.y });
      expect(enemy.hp).toBe(kind.hp);
      expect(enemy.behavior, `${spawn.id} behavior`).toBe(spawn.kind === "thorncap" ? "hostile" : "passive");
      expect(enemy.damage, `${spawn.id} damage`).toBe(spawn.kind === "thorncap" ? ENEMY_DAMAGE : 0);
    }
    expect(AREA_CONTENT.spawns.some((s) => s.kind === "mossling")).toBe(true);
    expect(AREA_CONTENT.spawns.some((s) => s.kind === "thorncap")).toBe(true);
  });

  it("lets a hostile kind strike a nearby player while a passive kind never hurts one", () => {
    const passive: AreaContent = {
      creatures: [{ kind: "mossling", hp: 100, speed: 90, xp: 25 }],
      spawns: [{ id: "c_a", kind: "mossling", x: 500, y: 500 }],
      respawnTicks: 5,
    };
    const calm = createRoom();
    populateArea(calm, passive);
    addPlayer(calm, "p_1");
    calm.players.get("p_1")!.x = 520;
    calm.players.get("p_1")!.y = 500;
    for (let i = 0; i < 240; i++) stepRoom(calm);
    expect(calm.players.get("p_1")!.hp).toBe(100);

    const hostile: AreaContent = {
      creatures: [{ kind: "thorncap", hp: 240, speed: 70, xp: 60, behavior: "hostile", damage: ENEMY_DAMAGE }],
      spawns: [{ id: "c_b", kind: "thorncap", x: 500, y: 500 }],
      respawnTicks: 5,
    };
    const dangerous = createRoom();
    populateArea(dangerous, hostile);
    addPlayer(dangerous, "p_1");
    dangerous.players.get("p_1")!.x = 520;
    dangerous.players.get("p_1")!.y = 500;
    for (let i = 0; i < 240; i++) stepRoom(dangerous);
    expect(dangerous.players.get("p_1")!.hp).toBeLessThan(100);
    expect(dangerous.players.get("p_1")!.hp).toBeGreaterThanOrEqual(0);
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
