import { describe, expect, it } from "vitest";
import { ARENA, PLAYER_RADIUS, SPEED } from "@far-beyond-the-sun/engine";
import { LocalPredictor, MAX_PENDING_INPUTS, ROLLBACK_EPSILON, VISIBLE_ROLLBACK, integrate, percentile } from "../src/predict";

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

  it("does not poison the position with a non-finite or negative dt", () => {
    expect(integrate({ x: 100, y: 100 }, 1, 0, Number.NaN)).toEqual({ x: 100, y: 100 });
    expect(integrate({ x: 100, y: 100 }, 1, 0, Number.POSITIVE_INFINITY)).toEqual({ x: 100, y: 100 });
    expect(integrate({ x: 100, y: 100 }, 1, 0, Number.NEGATIVE_INFINITY)).toEqual({ x: 100, y: 100 });
    expect(integrate({ x: 100, y: 100 }, 1, 0, -0.1)).toEqual({ x: 100, y: 100 });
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
    // Same-time comparison: expected at t=200 is 100 + SPEED*0.19 (the
    // prediction advanced to the snapshot's arrival), so the correction is
    // 150 - 141.8, not the distance from the last drawn frame.
    expect(p.counters.lastCorrection).toBeCloseTo(150 - (100 + SPEED * 0.19));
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

  it("counts a stationary correction (the zero direction is not moving)", () => {
    const p = new LocalPredictor();
    p.onSnapshot(100, 100, 0, 0);
    p.onSent(1, 0, 0, 10); // normalizeDirection(0, 0) is truthy, not movement
    const predicted = p.advance(110)!;
    expect(predicted).toEqual({ x: 100, y: 100 });
    p.onSnapshot(200, 100, 1, 110);
    expect(p.counters.reconciles).toBe(1);
    expect(p.counters.corrections).toBe(1);
    expect(p.counters.lastCorrection).toBeCloseTo(100);
    expect(p.stats().rollbacks).toBe(1);
    expect(p.stats().maxCorrection).toBeCloseTo(100);
  });

  it("does not count a purely forward moving correction as a rollback", () => {
    // Existing coverage above: forward snap, stats rollbacks/maxCorrection stay 0
    // while the raw visible-correction counter still sees the jump.
    const p = new LocalPredictor();
    p.onSnapshot(100, 100, 0, 0);
    p.onSent(1, 1, 0, 10);
    const predicted = p.advance(110)!;
    p.onSnapshot(predicted.x + ROLLBACK_EPSILON + 5, predicted.y, 1, 110);
    expect(p.stats().rollbacks).toBe(0);
    expect(p.stats().maxCorrection).toBe(0);
  });

  it("caps the replay after a 60 s no-frame gap instead of teleporting", () => {
    const p = new LocalPredictor();
    p.onSnapshot(100, 100, 0, 0);
    p.onSent(1, 1, 0, 0);
    p.onSnapshot(100, 100, 0, 60_000); // pending input spans a hidden-tab gap
    expect(p.position?.x).toBeCloseTo(100 + SPEED * 0.25);
  });

  it("does not cap the replay while frames are running (500 ms ack delay)", () => {
    const p = new LocalPredictor();
    p.onSnapshot(100, 100, 0, 1000);
    p.onSent(1, 1, 0, 1000);
    p.advance(1250);
    p.advance(1500); // frames kept the prediction current
    p.onSnapshot(100, 100, 0, 1500); // server acks nothing yet, 500 ms late
    expect(p.position?.x).toBeCloseTo(100 + SPEED * 0.5, 6);
    expect(p.counters.reconciles).toBe(1);
    expect(p.counters.corrections).toBe(0);
    expect(p.counters.lastCorrection).toBeCloseTo(0);
  });

  it("keeps multiple pending inputs during a stall within one MAX_ADVANCE_MS total", () => {
    const p = new LocalPredictor();
    p.onSnapshot(100, 100, 0, 0);
    p.onSent(1, 1, 0, 0);
    p.onSent(2, 0, 1, 100);
    p.onSnapshot(100, 100, 0, 60_000);
    expect(p.position?.x).toBeCloseTo(100 + SPEED * 0.1);
    expect(p.position?.y).toBeCloseTo(100 + SPEED * 0.15);
    // Total displacement equals one MAX_ADVANCE_MS of movement (100 ms x + 150 ms y).
    expect((p.position?.x ?? 0) - 100 + ((p.position?.y ?? 0) - 100)).toBeCloseTo(SPEED * 0.25, 6);
  });

  it("keeps the stall cap across several snapshots while no frame renders", () => {
    const p = new LocalPredictor();
    p.onSnapshot(100, 100, 0, 0);
    p.onSent(1, 1, 0, 0);
    // Hidden tab: snapshots keep arriving (every 16 ms) but rAF is stopped.
    for (let t = 60_000; t <= 60_032; t += 16) {
      p.onSnapshot(100, 100, 0, t);
      expect(p.position?.x).toBeCloseTo(100 + SPEED * 0.25, 6);
      expect(p.position?.y).toBe(100);
    }
  });

  it("does not count a rollback on a stalled snapshot (no rendered frames)", () => {
    const p = new LocalPredictor();
    p.onSnapshot(100, 100, 0, 0);
    p.onSent(1, 1, 0, 0);
    p.onSent(2, 0, 1, 100);
    p.onSnapshot(100, 100, 0, 60_000);
    expect(p.stats().frames).toBe(0);
    expect(p.stats().reconciliations).toBe(0);
    expect(p.stats().rollbacks).toBe(0);
    expect(p.counters.reconciles).toBe(0);
  });

  it("counts a partial analog direction with its full magnitude", () => {
    const p = new LocalPredictor();
    p.onSnapshot(100, 100, 0, 0);
    p.onSent(1, 0.5, 0, 10); // half-deflected stick pointing right: 11u by t=110
    const predicted = p.advance(110)!;
    expect(predicted.x).toBeCloseTo(111);
    // The snapshot is 10u behind the prediction: snapshot 90 + 11u replay = 101
    // against the 111 the frames showed. At 0.5 deflection the old projection
    // reported 5u instead of 10u.
    p.onSnapshot(90, 100, 0, 110);
    expect(p.stats().rollbacks).toBe(1);
    expect(p.stats().maxCorrection).toBeCloseTo(10);
  });

  it("treats a non-finite frame clock as a no-op", () => {
    const p = new LocalPredictor();
    p.onSnapshot(100, 100, 0, 0);
    p.onSent(1, 1, 0, 0);
    expect(p.advance(Number.NaN)).toEqual({ x: 100, y: 100 });
    expect(p.advance(Number.POSITIVE_INFINITY)).toEqual({ x: 100, y: 100 });
    expect(p.counters.frames).toBe(0);
    expect(p.advance(100)).toEqual({ x: 100 + SPEED * 0.1, y: 100 }); // clock not poisoned
  });

  it("never moves lastAdvance backwards, so a late frame cannot double-integrate", () => {
    const p = new LocalPredictor();
    p.onSnapshot(100, 100, 0, 0);
    p.onSent(1, 1, 0, 0);
    expect(p.advance(1050)?.x).toBe(100 + SPEED * 0.25); // capped at MAX_ADVANCE_MS
    expect(p.advance(1030)?.x).toBe(100 + SPEED * 0.25); // late frame: no movement, no rewind
    expect(p.advance(1050)?.x).toBe(100 + SPEED * 0.25); // the next in-order frame is a no-op too
    expect(p.advance(1070)?.x).toBe(100 + SPEED * 0.27); // only the new 20 ms integrates
  });

  it("caps pending inputs at MAX_PENDING_INPUTS, dropping the oldest", () => {
    const p = new LocalPredictor();
    p.onSnapshot(100, 100, 0, 0);
    for (let seq = 1; seq <= MAX_PENDING_INPUTS + 5; seq += 1) p.onSent(seq, 1, 0, seq);
    const pending = (p as unknown as { pending: Array<{ seq: number }> }).pending;
    expect(pending).toHaveLength(MAX_PENDING_INPUTS);
    expect(pending[0].seq).toBe(6);
    expect(pending[pending.length - 1].seq).toBe(MAX_PENDING_INPUTS + 5);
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

  it("returns undefined for a non-finite percentile", () => {
    expect(percentile([1, 2, 3], Number.NaN)).toBeUndefined();
    expect(percentile([1, 2, 3], Number.POSITIVE_INFINITY)).toBeUndefined();
    expect(percentile([1, 2, 3], Number.NEGATIVE_INFINITY)).toBeUndefined();
  });
});
