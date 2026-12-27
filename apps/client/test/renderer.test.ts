import { describe, expect, it } from "vitest";
import { hpFraction, pickSnapshot, type RenderSnapshot } from "../src/renderer";

const snap = (receivedAt: number, tick = 0): RenderSnapshot => ({ tick, players: [], enemies: [], receivedAt });

describe("hpFraction", () => {
  it("uses the snapshot's own maxHp so a first-seen damaged enemy shows the right fraction", () => {
    expect(hpFraction(30, 100)).toBeCloseTo(0.3);
    expect(hpFraction(50, 100)).toBeCloseTo(0.5);
    expect(hpFraction(25, 100)).toBeCloseTo(0.25);
  });

  it("clamps to [0, 1]", () => {
    expect(hpFraction(100, 100)).toBe(1);
    expect(hpFraction(120, 100)).toBe(1);
    expect(hpFraction(0, 100)).toBe(0);
    expect(hpFraction(-5, 100)).toBe(0);
  });

  it("falls back to the current hp when the ceiling is missing or non-positive", () => {
    expect(hpFraction(30, 0)).toBe(1);
    expect(hpFraction(30, -10)).toBe(1);
    expect(hpFraction(30, Number.NaN)).toBe(1);
    expect(hpFraction(30, Number.POSITIVE_INFINITY)).toBe(1);
    expect(hpFraction(0, 0)).toBe(0);
  });

  it("shows an empty ring for non-finite hp instead of NaN", () => {
    expect(hpFraction(Number.NaN, 100)).toBe(0);
    expect(hpFraction(Number.POSITIVE_INFINITY, 100)).toBe(0);
    expect(hpFraction(Number.NEGATIVE_INFINITY, 100)).toBe(0);
    expect(hpFraction(Number.NaN, Number.NaN)).toBe(0);
  });
});

describe("pickSnapshot interpolation pair", () => {
  it("returns the empty pair for no snapshots", () => {
    const { prev, next, alpha } = pickSnapshot([], 1000);
    expect(prev.players).toEqual([]);
    expect(next.players).toEqual([]);
    expect(alpha).toBe(0);
  });

  it("holds a single snapshot still at alpha 1", () => {
    const only = snap(500);
    const { prev, next, alpha } = pickSnapshot([only], 0);
    expect(prev).toBe(only);
    expect(next).toBe(only);
    expect(alpha).toBe(1);
  });

  it("interpolates halfway between the bracketing snapshots", () => {
    const a = snap(100);
    const b = snap(200);
    const c = snap(300);
    const { prev, next, alpha } = pickSnapshot([a, b, c], 250);
    expect(prev).toBe(b);
    expect(next).toBe(c);
    expect(alpha).toBe(0.5);
  });

  it("holds the first snapshot before the first arrival", () => {
    const a = snap(100);
    const b = snap(200);
    const { prev, alpha } = pickSnapshot([a, b], 0);
    expect(prev).toBe(a);
    expect(alpha).toBe(0);
  });

  it("holds the last snapshot after the last arrival", () => {
    const a = snap(100);
    const b = snap(200);
    const { prev, next, alpha } = pickSnapshot([a, b], 9999);
    expect(prev).toBe(b);
    expect(next).toBe(b);
    expect(alpha).toBe(1);
  });

  it("lands exactly on a snapshot boundary", () => {
    const a = snap(100);
    const b = snap(200);
    const c = snap(300);
    const { prev, next, alpha } = pickSnapshot([a, b, c], 200);
    expect(prev).toBe(b);
    expect(next).toBe(c);
    expect(alpha).toBe(0);
  });

  it("treats duplicate timestamps as alpha 1 instead of dividing by zero", () => {
    const a = snap(100);
    const b = snap(100);
    const { alpha } = pickSnapshot([a, b], 100);
    expect(alpha).toBe(1);
  });
});
