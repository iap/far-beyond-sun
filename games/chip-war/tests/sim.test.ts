import { describe, expect, it } from "vitest";
import { CORE_POS, buyItem, castAbility, createWorld, findEnt, isInvulnerable, stepWorld } from "../src/sim/sim";
import type { Ent, World } from "../src/sim/sim";

const DT = 1 / 30;

function runFor(world: ReturnType<typeof createWorld>, seconds: number): void {
  const steps = Math.round(seconds / DT);
  for (let i = 0; i < steps; i++) stepWorld(world, DT);
}

describe("Chip War sim", () => {
  it("drafts 3v3 unique heroes with the player on blue", () => {
    const w = createWorld({ seed: 7, playerHeroId: "vector", difficulty: 1 });
    expect(w.heroes).toHaveLength(6);
    expect(new Set(w.heroes.map((h) => h.def!.id)).size).toBe(6);
    expect(w.heroes.filter((h) => h.team === 0)).toHaveLength(3);
    expect(w.heroes.filter((h) => h.team === 1)).toHaveLength(3);
    const p = w.heroes.find((h) => h.id === w.playerHeroId);
    expect(p?.def?.id).toBe("vector");
    expect(p?.control).toBe("player");
    // one hero per lane per team
    for (const team of [0, 1]) {
      expect(new Set(w.heroes.filter((h) => h.team === team).map((h) => h.lane)).size).toBe(3);
    }
  });

  it("core starts invulnerable and exposes after 3 turrets fall", () => {
    const w = createWorld({ seed: 7, playerHeroId: "atlas", difficulty: 1 });
    const core = w.structures.find((s) => s.kind === "core" && s.team === 1)!;
    expect(isInvulnerable(w, core)).toBe(true);
    const turrets = w.structures.filter((s) => s.kind === "turret" && s.team === 1);
    turrets[0].alive = false;
    turrets[1].alive = false;
    expect(isInvulnerable(w, core)).toBe(true);
    turrets[2].alive = false;
    expect(isInvulnerable(w, core)).toBe(false);
  });

  it("back turret is protected by the forward turret in its lane", () => {
    const w = createWorld({ seed: 7, playerHeroId: "atlas", difficulty: 1 });
    const back = w.structures.find((s) => s.kind === "turret" && s.team === 1 && s.order === 1)!;
    expect(isInvulnerable(w, back)).toBe(true);
    const fwd = w.structures.find((s) => s.kind === "turret" && s.team === 1 && s.lane === back.lane && s.order === 0)!;
    fwd.alive = false;
    expect(isInvulnerable(w, back)).toBe(false);
  });

  it("soldering consumes components and applies merged stats, once only", () => {
    const w = createWorld({ seed: 7, playerHeroId: "atlas", difficulty: 1 });
    const p = w.heroes.find((h) => h.id === w.playerHeroId)!;
    p.x = CORE_POS[0].x;
    p.y = CORE_POS[0].y;
    p.gold = 5000;
    const dmgBefore = p.damage;
    expect(buyItem(w, p, "spark")).toBe(true);
    expect(buyItem(w, p, "chain")).toBe(true);
    const goldAfterComponents = p.gold;
    expect(buyItem(w, p, "overclock-blade")).toBe(true);
    expect(p.items.map((i) => i.id)).toEqual(["overclock-blade"]);
    expect(p.gold).toBe(goldAfterComponents - 650);
    expect(p.damage).toBeGreaterThan(dmgBefore + 20);
    // unique: cannot solder a second copy
    p.gold = 5000;
    expect(buyItem(w, p, "spark")).toBe(true);
    expect(buyItem(w, p, "chain")).toBe(true);
    expect(buyItem(w, p, "overclock-blade")).toBe(false);
  });

  it("heat builds with casts and throttles at 100", () => {
    const w = createWorld({ seed: 7, playerHeroId: "vector", difficulty: 1 });
    const p = w.heroes.find((h) => h.id === w.playerHeroId)!;
    for (let i = 0; i < 14 && !p.throttled; i++) {
      p.cds[0] = 0;
      expect(castAbility(w, p, 0, p.x + 400, p.y)).toBe(true);
    }
    expect(p.heat).toBeGreaterThanOrEqual(100);
    expect(p.throttled).toBe(true);
  });

  it("ult requires 30 heat", () => {
    const w = createWorld({ seed: 7, playerHeroId: "atlas", difficulty: 1 });
    const p = w.heroes.find((h) => h.id === w.playerHeroId)!;
    p.level = 6;
    p.heat = 10;
    expect(castAbility(w, p, 3, p.x + 100, p.y)).toBe(false);
    p.heat = 50;
    expect(castAbility(w, p, 3, p.x + 100, p.y)).toBe(true);
    expect(p.heat).toBe(0);
  });

  it("runs a minute of bot combat without NaN or crashes", () => {
    const w = createWorld({ seed: 42, playerHeroId: "atlas", difficulty: 1, allBots: true });
    runFor(w, 60);
    expect(w.time).toBeGreaterThan(59);
    expect(w.minions.length).toBeGreaterThan(10);
    for (const h of w.heroes) {
      expect(Number.isFinite(h.x)).toBe(true);
      expect(Number.isFinite(h.y)).toBe(true);
      expect(Number.isFinite(h.hp)).toBe(true);
      expect(h.x).toBeGreaterThanOrEqual(0);
      expect(h.x).toBeLessThanOrEqual(3200);
    }
    const p = findEnt(w, w.playerHeroId)!;
    expect(p.level).toBeGreaterThanOrEqual(2);
  });

  it("recycles projectile slots per world, not through a shared cursor", () => {
    const saturate = (w: World): void => {
      // a full pool of live projectiles forces spawnProjectile onto its recycling path
      for (let i = 0; i < 340; i++) w.projectiles.push({ id: 10_000 + i, alive: true, x: -1, y: -1 } as Ent);
    };
    const a = createWorld({ seed: 7, playerHeroId: "vector", difficulty: 1 });
    const b = createWorld({ seed: 7, playerHeroId: "vector", difficulty: 1 });
    saturate(a);
    saturate(b);
    const pa = a.heroes.find((h) => h.id === a.playerHeroId)!;
    const pb = b.heroes.find((h) => h.id === b.playerHeroId)!;
    expect(castAbility(a, pa, 0, pa.x + 100, pa.y)).toBe(true);
    expect(castAbility(b, pb, 0, pb.x + 100, pb.y)).toBe(true);
    const recycledSlot = (w: World) => w.projectiles.findIndex((p) => p.x !== -1);
    expect(recycledSlot(a)).toBe(0);
    // a cursor shared between worlds would hand b the next slot (1)
    expect(recycledSlot(b)).toBe(0);
  });

  it("full bot-vs-bot match finishes with a winner", () => {
    const w = createWorld({ seed: 12345, playerHeroId: "atlas", difficulty: 1, allBots: true });
    runFor(w, 18 * 60);
    expect(w.finished).toBe(true);
    expect([0, 1]).toContain(w.winner);
    expect(w.finishTime).toBeGreaterThan(240);
    expect(w.finishTime).toBeLessThan(18 * 60);
  }, 180_000);
});
