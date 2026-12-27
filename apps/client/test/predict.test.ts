import { describe, expect, it } from "vitest";
import { ARENA, PLAYER_RADIUS, SPEED } from "@far-beyond-the-sun/engine";
import { LocalPredictor, ROLLBACK_EPSILON, integrate, percentile } from "../src/predict";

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

  it("counts one reconciliation and no rollback when the snapshot matches the prediction", () => {
    const p = new LocalPredictor();
    p.onSnapshot(100, 100, 0, 0);
    p.onSent(1, 1, 0, 10);
    const predicted = p.advance(110)!;
    p.onSnapshot(predicted.x, predicted.y, 1, 110);
    expect(p.stats()).toEqual({ reconciliations: 1, rollbacks: 0, frames: 1, maxCorrection: 0, meanCorrection: 0 });
  });

  it("does not count forward motion between the last frame and the snapshot as a rollback", () => {
    const p = new LocalPredictor();
    p.onSnapshot(100, 100, 0, 0);
    p.onSent(1, 1, 0, 0);
    p.advance(16); // the last rendered frame
    p.onSnapshot(100 + SPEED * 0.02, 100, 1, 20); // the server agrees at arrival time
    const stats = p.stats();
    expect(stats.reconciliations).toBe(1);
    expect(stats.rollbacks).toBe(0);
    expect(stats.maxCorrection).toBeCloseTo(0);
  });

  it("does not count a purely forward correction (network delay) as a rollback", () => {
    const p = new LocalPredictor();
    p.onSnapshot(100, 100, 0, 0);
    p.onSent(1, 1, 0, 10);
    const predicted = p.advance(110)!;
    // The server position is ahead because the acked input was processed late:
    // a forward snap, not a visible rollback.
    p.onSnapshot(predicted.x + ROLLBACK_EPSILON + 5, predicted.y, 1, 110);
    const stats = p.stats();
    expect(stats.reconciliations).toBe(1);
    expect(stats.rollbacks).toBe(0);
    expect(stats.maxCorrection).toBe(0);
  });

  it("counts a lateral correction as a rollback", () => {
    const p = new LocalPredictor();
    p.onSnapshot(100, 100, 0, 0);
    p.onSent(1, 1, 0, 10);
    const predicted = p.advance(110)!;
    const divergence = ROLLBACK_EPSILON + 5;
    p.onSnapshot(predicted.x, predicted.y + divergence, 1, 110);
    const stats = p.stats();
    expect(stats.reconciliations).toBe(1);
    expect(stats.rollbacks).toBe(1);
    expect(stats.maxCorrection).toBeCloseTo(divergence);
    expect(stats.meanCorrection).toBeCloseTo(divergence);
  });

  it("counts a stationary correction in full (no direction ever sent)", () => {
    const p = new LocalPredictor();
    p.onSnapshot(100, 100, 0, 1000);
    // No input at all: normalizeDirection(0, 0) is truthy but not moving, so
    // the 100u correction must not be measured as zero.
    p.onSnapshot(200, 100, 0, 1016);
    const stats = p.stats();
    expect(stats.reconciliations).toBe(1);
    expect(stats.rollbacks).toBe(1);
    expect(stats.maxCorrection).toBeCloseTo(100);
    expect(stats.meanCorrection).toBeCloseTo(100);
  });

  it("counts a stationary correction in full after an explicit zero direction", () => {
    const p = new LocalPredictor();
    p.onSnapshot(100, 100, 0, 1000);
    p.onSent(1, 0, 0, 1000);
    p.advance(1010);
    p.onSnapshot(100, 200, 1, 1016);
    const stats = p.stats();
    expect(stats.reconciliations).toBe(1);
    expect(stats.rollbacks).toBe(1);
    expect(stats.maxCorrection).toBeCloseTo(100);
  });

  it("caps a replay segment so a long unacked gap cannot teleport", () => {
    const p = new LocalPredictor();
    p.onSent(1, 1, 0, 1000);
    // The input is never acked and the next snapshot arrives 60s later: the
    // replay may move at most MAX_ADVANCE_MS (250ms) worth of travel.
    p.onSnapshot(100, 100, 0, 1000 + 60_000);
    expect(p.position?.x).toBeCloseTo(100 + SPEED * 0.25);
    expect(p.position?.y).toBe(100);
  });

  it("replays a multi-frame ack delay in full instead of snapping backward", () => {
    const p = new LocalPredictor();
    p.onSnapshot(100, 100, 0, 1000);
    p.onSent(1, 1, 0, 1000);
    // Frames keep running for 500 ms while the input is unacked: the player
    // has already seen the hero move 500 ms worth.
    for (let t = 1016; t <= 1500; t += 16) p.advance(t);
    p.onSnapshot(100, 100, 0, 1500);
    expect(p.position?.x).toBeCloseTo(100 + SPEED * 0.5);
    expect(p.position?.y).toBe(100);
    const stats = p.stats();
    expect(stats.rollbacks).toBe(0);
    expect(stats.maxCorrection).toBeCloseTo(0);
  });

  it("caps the total replay across multiple pending inputs during a stall", () => {
    const p = new LocalPredictor();
    p.onSnapshot(100, 100, 0, 0);
    p.onSent(1, 1, 0, 0);
    p.onSent(2, 1, 0, 100);
    // No frames for 60s and two unacked inputs: together they still replay at
    // most MAX_ADVANCE_MS (250ms), not 250ms per input.
    p.onSnapshot(100, 100, 0, 60_000);
    expect(p.position?.x).toBeCloseTo(100 + SPEED * 0.25);
    expect(p.position?.y).toBe(100);
  });

  it("counts a backward correction as a rollback", () => {
    const p = new LocalPredictor();
    p.onSnapshot(100, 100, 0, 0);
    p.onSent(1, 1, 0, 10);
    const predicted = p.advance(110)!;
    const divergence = ROLLBACK_EPSILON + 5;
    p.onSnapshot(predicted.x - divergence, predicted.y, 1, 110);
    const stats = p.stats();
    expect(stats.rollbacks).toBe(1);
    expect(stats.maxCorrection).toBeCloseTo(divergence);
  });

  it("counts a reconciliation but not a rollback below ROLLBACK_EPSILON", () => {
    const p = new LocalPredictor();
    p.onSnapshot(100, 100, 0, 0);
    p.onSent(1, 1, 0, 10);
    const predicted = p.advance(110)!;
    const divergence = ROLLBACK_EPSILON / 2;
    p.onSnapshot(predicted.x, predicted.y + divergence, 1, 110);
    const stats = p.stats();
    expect(stats.reconciliations).toBe(1);
    expect(stats.rollbacks).toBe(0);
    expect(stats.maxCorrection).toBeCloseTo(divergence);
    expect(stats.meanCorrection).toBeCloseTo(divergence);
  });

  it("reset clears reconciliation stats", () => {
    const p = new LocalPredictor();
    p.onSnapshot(100, 100, 0, 0);
    p.onSent(1, 1, 0, 10);
    const predicted = p.advance(110)!;
    p.onSnapshot(predicted.x, predicted.y + 10, 1, 110);
    expect(p.stats().rollbacks).toBe(1);
    p.reset();
    expect(p.stats()).toEqual({ reconciliations: 0, rollbacks: 0, frames: 0, maxCorrection: 0, meanCorrection: 0 });
  });

  it("counts rendered frames, not the snapshot's catch-up", () => {
    const p = new LocalPredictor();
    p.onSnapshot(100, 100, 0, 0);
    p.onSent(1, 1, 0, 0);
    p.advance(16); // one rendered frame
    p.advance(32); // a second
    p.onSnapshot(110, 100, 1, 40); // catches up internally: not a frame
    expect(p.stats().frames).toBe(2);
  });
});

describe("percentile", () => {
  it("is the nearest rank, tolerates any p and never mutates the samples", () => {
    const samples = [5, 1, 4, 2, 3];
    expect(percentile(samples, 0.95)).toBe(5);
    expect(percentile(samples, 0.5)).toBe(3);
    expect(percentile(samples, 0)).toBe(1);
    expect(percentile(samples, 1)).toBe(5);
    expect(percentile(samples, 2)).toBe(5); // clamped
    expect(samples).toEqual([5, 1, 4, 2, 3]);
    expect(percentile([], 0.95)).toBeUndefined();
  });
});
