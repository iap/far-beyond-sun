import { describe, expect, it } from "vitest";
import { AREA_CONTENT } from "@far-beyond-the-sun/engine";
import { MAX_ENEMIES, pickSnapshot, type RenderSnapshot } from "../src/renderer";

const snap = (receivedAt: number, tick = 0): RenderSnapshot => ({ tick, players: [], enemies: [], receivedAt });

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

describe("enemy instance capacity", () => {
  it("covers every creature the field can spawn at once", () => {
    // Regression: the cap was 16 while AREA_CONTENT spawned 21, so the last
    // five creatures were simulated and targetable but never drawn.
    expect(AREA_CONTENT.spawns.length).toBeLessThanOrEqual(MAX_ENEMIES);
  });
});
