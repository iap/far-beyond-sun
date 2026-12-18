import { describe, expect, it } from "vitest";
import { XP_PER_LEVEL, levelFor, reconcileProgress, statsForLevel } from "../src";

/**
 * A curve change must never delete a level a player already earned: the old
 * stored level is the floor, and xp is raised to what the current curve needs.
 */
describe("progression reconciliation", () => {
  it("keeps a level earned under a cheaper curve", () => {
    // Old curve: 100 xp per level, so level 2 at 100 xp. New curve: 150.
    const p = reconcileProgress(100, 2);
    expect(p.level).toBe(2);
    expect(p.xp).toBe(XP_PER_LEVEL);
    expect(p.stats).toEqual(statsForLevel(2));
  });

  it("leaves current data unchanged", () => {
    const xp = 3 * XP_PER_LEVEL + 20;
    const p = reconcileProgress(xp, levelFor(xp));
    expect(p).toEqual({ xp, level: levelFor(xp), stats: statsForLevel(levelFor(xp)) });
  });

  it("never lowers a level even when xp is far below it", () => {
    expect(reconcileProgress(0, 9).level).toBe(9);
  });

  it("treats corrupt values as level 1 with zero xp", () => {
    const p = reconcileProgress(Number.NaN, Number.NaN);
    expect(p).toEqual({ xp: 0, level: 1, stats: statsForLevel(1) });
  });

  it("is monotonic in xp", () => {
    let last = 0;
    for (let xp = 0; xp < 2000; xp += 7) {
      const level = reconcileProgress(xp, 1).level;
      expect(level).toBeGreaterThanOrEqual(last);
      last = level;
    }
  });
});
