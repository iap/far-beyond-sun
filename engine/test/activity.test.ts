import { describe, expect, it } from "vitest";
import { AREA_CONTENT, creatureKind, createRoom, populateArea, snapshot, spawnCreature, stepRoom, type AreaContent } from "../src";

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
});
