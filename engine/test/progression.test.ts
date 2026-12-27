import { describe, expect, it } from "vitest";
import { MAX_LEVEL, XP_PER_LEVEL, levelFor, reconcileProgress, statsForLevel } from "../src";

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

describe("progression bounds", () => {
  it("caps levelFor at MAX_LEVEL and always returns an integer in [1, MAX_LEVEL]", () => {
    const inputs = [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      -1000,
      -0.5,
      0,
      0.5,
      149.9,
      150,
      1e6,
      1e308,
      Number.MAX_VALUE,
      Number.MIN_VALUE,
    ];
    for (const xp of inputs) {
      const level = levelFor(xp);
      expect(Number.isInteger(level), `levelFor(${xp})`).toBe(true);
      expect(level, `levelFor(${xp})`).toBeGreaterThanOrEqual(1);
      expect(level, `levelFor(${xp})`).toBeLessThanOrEqual(MAX_LEVEL);
    }
    expect(MAX_LEVEL).toBe(100);
    expect(levelFor(Number.NaN)).toBe(1);
    expect(levelFor(Number.POSITIVE_INFINITY)).toBe(1);
    expect(levelFor(Number.NEGATIVE_INFINITY)).toBe(1);
    expect(levelFor(-1)).toBe(1);
    expect(levelFor(0)).toBe(1);
    expect(levelFor((MAX_LEVEL - 1) * XP_PER_LEVEL)).toBe(MAX_LEVEL);
    expect(levelFor(MAX_LEVEL * XP_PER_LEVEL)).toBe(MAX_LEVEL);
    expect(levelFor(1e308)).toBe(MAX_LEVEL);
    expect(levelFor(Number.MAX_VALUE)).toBe(MAX_LEVEL);
  });

  it("clamps statsForLevel to [1, MAX_LEVEL] and never returns Infinity or NaN", () => {
    const inputs = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1e308, 0, -5, 1.9, MAX_LEVEL, MAX_LEVEL + 50, 1e308, Number.MAX_VALUE];
    for (const level of inputs) {
      const stats = statsForLevel(level);
      expect(Number.isFinite(stats.hp), `statsForLevel(${level}).hp`).toBe(true);
      expect(Number.isFinite(stats.damage), `statsForLevel(${level}).damage`).toBe(true);
      expect(Number.isFinite(stats.speed), `statsForLevel(${level}).speed`).toBe(true);
    }
    expect(statsForLevel(0)).toEqual(statsForLevel(1));
    expect(statsForLevel(-10)).toEqual(statsForLevel(1));
    expect(statsForLevel(Number.NaN)).toEqual(statsForLevel(1));
    expect(statsForLevel(MAX_LEVEL)).toEqual({ hp: 100 + (MAX_LEVEL - 1) * 10, damage: 25 + (MAX_LEVEL - 1) * 3, speed: 220 });
    expect(statsForLevel(MAX_LEVEL + 50)).toEqual(statsForLevel(MAX_LEVEL));
    expect(statsForLevel(1e308)).toEqual(statsForLevel(MAX_LEVEL));
  });

  it("reconciles huge, non-finite, negative and fractional inputs without overflow", () => {
    const cases: Array<[number, number]> = [
      [0, 1e308],
      [0, Number.MAX_VALUE],
      [Number.MAX_VALUE, 1],
      [1e308, 1e308],
      [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY],
      [Number.NaN, Number.NaN],
      [-100, -5],
      [-0.5, 0.5],
      [149.9, 2.9],
      [123.9, 2.9],
    ];
    for (const [xp, level] of cases) {
      const p = reconcileProgress(xp, level);
      expect(Number.isFinite(p.xp), `xp for (${xp}, ${level})`).toBe(true);
      expect(p.xp).toBeGreaterThanOrEqual(0);
      expect(Number.isInteger(p.level)).toBe(true);
      expect(p.level).toBeGreaterThanOrEqual(1);
      expect(p.level).toBeLessThanOrEqual(MAX_LEVEL);
      expect(Number.isFinite(p.stats.hp)).toBe(true);
      expect(Number.isFinite(p.stats.damage)).toBe(true);
      expect(Number.isFinite(p.stats.speed)).toBe(true);
      expect(p.stats).toEqual(statsForLevel(p.level));
    }
  });

  it("pins the corrupt-record values that used to overflow to Infinity", () => {
    expect(reconcileProgress(0, 1e308)).toEqual({
      xp: (MAX_LEVEL - 1) * XP_PER_LEVEL,
      level: MAX_LEVEL,
      stats: statsForLevel(MAX_LEVEL),
    });
    expect(reconcileProgress(0, Number.MAX_VALUE)).toEqual({
      xp: (MAX_LEVEL - 1) * XP_PER_LEVEL,
      level: MAX_LEVEL,
      stats: statsForLevel(MAX_LEVEL),
    });
    expect(reconcileProgress(Number.MAX_VALUE, 1)).toEqual({
      xp: Number.MAX_SAFE_INTEGER,
      level: MAX_LEVEL,
      stats: statsForLevel(MAX_LEVEL),
    });
    expect(reconcileProgress(Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY)).toEqual({
      xp: 0,
      level: 1,
      stats: statsForLevel(1),
    });
    expect(reconcileProgress(Number.NaN, 1e308).level).toBe(MAX_LEVEL);
    expect(reconcileProgress(-50, -5)).toEqual({ xp: 0, level: 1, stats: statsForLevel(1) });
    expect(reconcileProgress(123.9, 2.9)).toEqual({ xp: XP_PER_LEVEL, level: 2, stats: statsForLevel(2) });
    expect(Number.isFinite(reconcileProgress(0, 1e308).xp)).toBe(true);
    expect(Number.isFinite(statsForLevel(1e308).hp)).toBe(true);
    expect(Number.isFinite(statsForLevel(1e308).damage)).toBe(true);
  });
});
