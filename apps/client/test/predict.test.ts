import { describe, expect, it } from "vitest";
import { ARENA, PLAYER_RADIUS, SPEED } from "@far-beyond-the-sun/engine";
import { LocalPredictor, VISIBLE_ROLLBACK, integrate } from "../src/predict";

describe("integrate", () => {
  it("moves at engine speed and clamps inside the arena", () => {
    expect(integrate({ x: 100, y: 100 }, 1, 0, 0.5)).toEqual({ x: 100 + SPEED * 0.5, y: 100 });
    expect(integrate({ x: ARENA - PLAYER_RADIUS - 1, y: 100 }, 1, 0, 10).x).toBe(ARENA - PLAYER_RADIUS);
  });

  it("normalises over-length directions like the engine step", () => {
    const diag = integrate({ x: 100, y: 100 }, 1, 1, 1);
    expect(diag.x).toBeCloseTo(100 + SPEED / Math.SQRT2);
    expect(diag.y).toBeCloseTo(100 + SPEED / Math.SQRT2);
  });

  it("survives huge finite directions (no hypot overflow) and non-finite input", () => {
    const huge = integrate({ x: 100, y: 100 }, 1.5e308, 1.5e308, 0.1);
    expect(huge.x).toBeCloseTo(100 + (SPEED * 0.1) / Math.SQRT2);
    expect(huge.y).toBeCloseTo(100 + (SPEED * 0.1) / Math.SQRT2);

    expect(integrate({ x: 100, y: 100 }, Number.POSITIVE_INFINITY, 0, 0.1)).toEqual({ x: 100, y: 100 });
    expect(integrate({ x: 100, y: 100 }, Number.NaN, Number.NaN, 0.1)).toEqual({ x: 100, y: 100 });
  });
});

describe("LocalPredictor", () => {
  it("has no prediction before the first snapshot", () => {
    const p = new LocalPredictor();
    p.onSent(1, 1, 0, 0);
    expect(p.advance(100)).toBeUndefined();
  });

  it("advances with the latest sent direction between snapshots", () => {
    const p = new LocalPredictor();
    p.onSnapshot(100, 100, 0, 0);
    p.onSent(1, 0, 1, 10);
    expect(p.advance(110)).toEqual({ x: 100, y: 100 + SPEED * 0.1 });
    expect(p.advance(210)).toEqual({ x: 100, y: 100 + SPEED * 0.2 });
  });

  it("replays only unacked inputs from the authoritative position", () => {
    const p = new LocalPredictor();
    p.onSent(1, 1, 0, 900); // acked by the snapshot below: dropped
    p.onSent(2, 1, 0, 1000); // active 1000 -> 1100
    p.onSent(3, 0, 1, 1100); // active 1100 -> arrival 1200
    p.onSnapshot(100, 100, 1, 1200);
    expect(p.position).toEqual({ x: 100 + SPEED * 0.1, y: 100 + SPEED * 0.1 });
    // And prediction continues from there with the latest direction.
    expect(p.advance(1300)).toEqual({ x: 100 + SPEED * 0.1, y: 100 + SPEED * 0.2 });
  });

  it("snaps to the authoritative position when everything is acked", () => {
    const p = new LocalPredictor();
    p.onSnapshot(100, 100, 0, 0);
    p.onSent(1, 1, 0, 0);
    p.advance(500);
    p.onSnapshot(150, 100, 1, 600);
    expect(p.position).toEqual({ x: 150, y: 100 });
  });

  it("caps a long frame gap instead of teleporting", () => {
    const p = new LocalPredictor();
    p.onSnapshot(100, 100, 0, 0);
    p.onSent(1, 1, 0, 0);
    expect(p.advance(10_000)?.x).toBe(100 + SPEED * 0.25);
  });

  it("stop halts integration even when no stop input could be sent", () => {
    const p = new LocalPredictor();
    p.onSnapshot(100, 100, 0, 0);
    p.onSent(1, 1, 0, 10);
    p.advance(110);
    p.stop(110); // e.g. host pause while reconnecting: nothing was sent
    const a = p.advance(200);
    const b = p.advance(300);
    expect(a).toEqual(b); // no sliding after stop
  });

  it("reset clears prediction and pending inputs (room change, reconnect)", () => {
    const p = new LocalPredictor();
    p.onSnapshot(100, 100, 0, 0);
    p.onSent(1, 1, 0, 0);
    p.reset();
    expect(p.position).toBeUndefined();
    expect(p.advance(100)).toBeUndefined();
    p.onSnapshot(500, 500, 0, 200);
    expect(p.advance(300)).toEqual({ x: 500, y: 500 }); // direction was cleared too
  });

  it("counts visible corrections against advanced frames, not snapshots", () => {
    const p = new LocalPredictor();
    p.onSnapshot(100, 100, 0, 0); // no prediction yet: not counted
    expect(p.counters.frames).toBe(0);
    p.onSent(1, 1, 0, 10);
    p.advance(110); // predicted 100 + 22 (100 ms at engine speed)
    p.advance(120); // two rendered frames so far
    expect(p.counters.frames).toBe(2);
    p.onSnapshot(150, 100, 1, 200); // everything acked: snaps forward, a visible correction
    expect(p.counters.reconciles).toBe(1);
    expect(p.counters.corrections).toBe(1);
    expect(p.counters.frames).toBe(2);
    expect(p.counters.lastCorrection).toBeCloseTo(150 - (100 + SPEED * 0.11));
    expect(p.counters.lastCorrection).toBeGreaterThan(VISIBLE_ROLLBACK);

    p.onSent(2, 0, 0, 200); // direction released after the correction
    p.advance(300); // the correction frame and after are new frames too
    p.onSnapshot(150, 100, 1, 300); // direction was released: no correction
    expect(p.counters.frames).toBe(3);
    expect(p.counters.reconciles).toBe(2);
    expect(p.counters.corrections).toBe(1);
    expect(p.counters.lastCorrection).toBe(0);

    p.reset(); // the counters are for the session, not one room
    expect(p.counters.frames).toBe(3);
    expect(p.counters.reconciles).toBe(2);
  });
});
