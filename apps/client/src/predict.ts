import { ARENA, PLAYER_RADIUS, SPEED, normalizeDirection } from "@far-beyond-the-sun/engine";

/**
 * Local-player prediction (MMORPG-RUNTIME Phase 3, ADR 0001).
 *
 * Remote players are interpolated in the renderer; the local hero is not:
 * waiting 100 ms behind the newest snapshot plus the 50 ms input throttle
 * put input-to-visual well past the concept's 150 ms kill criterion.
 *
 * This module predicts only the local player, render-side only — the server
 * stays authoritative and the snapshot always wins on reconciliation:
 * confirmed inputs (seq <= ack) are dropped, still-unconfirmed inputs are
 * replayed from the authoritative position over their sent durations, and
 * between snapshots the latest sent direction is integrated per frame.
 * Integration mirrors the engine step exactly (normalise over-length
 * directions, clamp inside the arena), so prediction matches the server's
 * arithmetic whenever the input stream matches. It models free movement and
 * the arena clamp only — not body separation, the down state or respawn —
 * because those are authority decisions the snapshot reconciles anyway.
 */

export interface Position {
  x: number;
  y: number;
}

interface SentInput {
  seq: number;
  dx: number;
  dy: number;
  /** performance.now() timestamp when the input was sent. */
  at: number;
}

/**
 * One integration segment, using the engine's own constants, normaliser and
 * clamps. A non-finite direction or dt moves nothing (the engine rejects it;
 * the predictor must not produce NaN from it).
 */
export function integrate(pos: Position, dx: number, dy: number, dtSeconds: number): Position {
  const clamp = (v: number) => Math.min(Math.max(v, PLAYER_RADIUS), ARENA - PLAYER_RADIUS);
  const dir = normalizeDirection(dx, dy);
  if (!dir) return { x: clamp(pos.x), y: clamp(pos.y) };
  // A non-finite or negative dt must never poison the position: treat it as
  // no movement instead of multiplying by NaN/Infinity.
  const dt = Number.isFinite(dtSeconds) ? Math.max(0, dtSeconds) : 0;
  if (dt === 0) return { x: clamp(pos.x), y: clamp(pos.y) };
  return { x: clamp(pos.x + dir.x * SPEED * dt), y: clamp(pos.y + dir.y * SPEED * dt) };
}

/**
 * Correction distance (world units) below which a reconciliation is not
 * visible to the player. Kill criterion 2 counts a reconciliation as a
 * rollback only when it exceeds this threshold, so a sub-pixel snap does not
 * inflate the rollback rate.
 */
export const ROLLBACK_EPSILON = 0.5;

/** Per-predictor reconciliation counters, read by the ?debug HUD. */
export interface PredictorStats {
  /** Snapshots reconciled against an existing prediction. */
  reconciliations: number;
  /** Reconciliations whose correction exceeded {@link ROLLBACK_EPSILON}. */
  rollbacks: number;
  /**
   * Rendered frames the prediction advanced. The kill criterion is a share of
   * frames, so a rollback (one visible snap) is compared against this, not
   * against the 20 Hz snapshot count.
   */
  frames: number;
  /** Largest correction distance seen, in world units. */
  maxCorrection: number;
  /** Mean correction distance over every reconciliation, in world units. */
  meanCorrection: number;
}

/**
 * Nearest-rank percentile of `samples` (0-1), or undefined when empty or
 * when the percentile itself is not a finite number. It copies and sorts, so
 * the caller's sample buffer is untouched.
 */
export function percentile(samples: readonly number[], p: number): number | undefined {
  if (samples.length === 0 || !Number.isFinite(p)) return undefined;
  const sorted = [...samples].sort((a, b) => a - b);
  const rank = Math.ceil(Math.min(Math.max(p, 0), 1) * sorted.length) - 1;
  return sorted[Math.min(Math.max(rank, 0), sorted.length - 1)];
}

/** Upper bound on one advance, so a backgrounded tab cannot teleport on return. */
const MAX_ADVANCE_MS = 250;

/** Upper bound on unacknowledged inputs kept for replay; the oldest are dropped first. */
export const MAX_PENDING_INPUTS = 128;

/**
 * A correction smaller than this many world units is a fraction of a body
 * (radius 16) and not a visible rollback. The kill criterion asks for the
 * share of rendered frames with a visible rollback, so the counter divides
 * corrections by frames advanced, not by snapshots reconciled.
 */
export const VISIBLE_ROLLBACK = 2;

/** Cumulative prediction quality counters, kept for the session and shown in ?debug. */
export interface PredictionCounters {
  /** Rendered frames that advanced an existing prediction. */
  frames: number;
  /** Snapshots that reconciled an existing prediction. */
  reconciles: number;
  /** Of those, how many moved the drawn hero by more than VISIBLE_ROLLBACK. */
  corrections: number;
  /** |reconciled - predicted| of the most recent reconcile, in world units. */
  lastCorrection: number;
}

export class LocalPredictor {
  private predicted: Position | undefined;
  private pending: SentInput[] = [];
  private dir = { dx: 0, dy: 0 };
  private lastAdvance: number | undefined;
  /**
   * Time of the last rendered frame that advanced a prediction. Unlike
   * lastAdvance, snapshots do not update it: a hidden tab keeps receiving
   * snapshots while rAF is stopped, and the stall must stay detected until a
   * frame actually renders again.
   */
  private lastFrameAt: number | undefined;
  /** Not cleared by reset(): the metric is for the whole session, not one room. */
  readonly counters: PredictionCounters = { frames: 0, reconciles: 0, corrections: 0, lastCorrection: 0 };
  private reconciliations = 0;
  private rollbacks = 0;
  private frames = 0;
  private maxCorrection = 0;
  private totalCorrection = 0;

  reset(): void {
    this.predicted = undefined;
    this.pending = [];
    this.dir = { dx: 0, dy: 0 };
    this.lastAdvance = undefined;
    this.lastFrameAt = undefined;
    this.reconciliations = 0;
    this.rollbacks = 0;
    this.frames = 0;
    this.maxCorrection = 0;
    this.totalCorrection = 0;
  }

  /** Record an input that was actually sent (seq assigned by the transport). */
  onSent(seq: number, dx: number, dy: number, at: number): void {
    // Catch the prediction up to the send time with the previous direction,
    // so the new direction is never credited for time before it existed.
    if (this.predicted && this.lastAdvance !== undefined && at > this.lastAdvance) {
      const dtMs = Math.min(at - this.lastAdvance, MAX_ADVANCE_MS);
      this.predicted = integrate(this.predicted, this.dir.dx, this.dir.dy, dtMs / 1000);
      this.lastAdvance = at;
    }
    this.pending.push({ seq, dx, dy, at });
    // Bound the replay buffer: a long-lived unacked stream (or a reconnect
    // storm) must not grow it forever. Dropping the oldest keeps the newest
    // inputs, the ones still in flight.
    if (this.pending.length > MAX_PENDING_INPUTS) {
      this.pending.splice(0, this.pending.length - MAX_PENDING_INPUTS);
    }
    this.dir = { dx, dy };
  }

  /**
   * Reconcile against an authoritative snapshot: drop acked inputs, replay
   * the rest from the authoritative position up to the arrival time.
   */
  onSnapshot(x: number, y: number, ackSeq: number, receivedAt: number): void {
    const before = this.predicted;
    this.pending = this.pending.filter((i) => i.seq > ackSeq);
    // Stalled-only cap: a gap with no rendered frames (a backgrounded tab)
    // has no prediction to explain the whole replay, so integrate at most
    // MAX_ADVANCE_MS of it and collapse the pending inputs onto that window:
    // a later snapshot cannot replay the hidden gap once frames resume. With
    // frames running, the replay mirrors what those frames already showed.
    const stalled = this.lastFrameAt === undefined || receivedAt - this.lastFrameAt > MAX_ADVANCE_MS;
    if (stalled) {
      // Shift the pending timeline onto the last MAX_ADVANCE_MS window so the
      // order and spacing of inputs inside the window stay exactly as sent.
      const first = this.pending[0];
      if (first) {
        const shift = Math.max(0, receivedAt - MAX_ADVANCE_MS - first.at);
        for (const input of this.pending) input.at += shift;
      }
    }
    let budget = MAX_ADVANCE_MS;
    let pos: Position = { x, y };
    for (let i = 0; i < this.pending.length; i++) {
      const input = this.pending[i];
      const end = i + 1 < this.pending.length ? this.pending[i + 1].at : receivedAt;
      let dtMs = Math.max(0, end - input.at);
      if (stalled) {
        dtMs = Math.min(dtMs, budget);
        budget -= dtMs;
      }
      pos = integrate(pos, input.dx, input.dy, dtMs / 1000);
      if (stalled && budget <= 0) break;
    }
    // Measure only once a prediction existed and frames were actually running:
    // the first snapshot establishes the prediction rather than correcting one
    // (kill criterion 2), and a stalled snapshot has no rendered frames to
    // compare against, so its correction is not a visible rollback. The
    // prediction is brought to the snapshot's arrival time first, because the
    // gap since the last rendered frame is ordinary forward motion: comparing
    // against the frame-time position would count a perfect server as a
    // rollback (0.88u at a 4 ms gap, well past the threshold).
    let expected: Position | undefined;
    if (before && !stalled) {
      expected = this.advanceTo(receivedAt) ?? before;
      const dx = pos.x - expected.x;
      const dy = pos.y - expected.y;
      // Only backward or lateral displacement is a visible rollback. A purely
      // forward correction is ordinary network delay: the server applied the
      // acked input later than the client sent it, so its position is ahead,
      // not a snap the player perceives as a rollback.
      // normalizeDirection returns the truthy zero vector for (0, 0) and clamps
      // an analog stick to length <= 1: test the vector itself and normalise it
      // to unit length so a partial deflection does not shrink the correction.
      const dir = normalizeDirection(this.dir.dx, this.dir.dy);
      const length = dir ? Math.hypot(dir.x, dir.y) : 0;
      const ux = dir && length > 0 ? dir.x / length : 0;
      const uy = dir && length > 0 ? dir.y / length : 0;
      const moving = ux !== 0 || uy !== 0;
      const along = moving ? dx * ux + dy * uy : 0;
      const lateral = moving ? Math.abs(dx * -uy + dy * ux) : Math.hypot(dx, dy);
      const correction = Math.hypot(lateral, Math.max(0, -along));
      this.reconciliations++;
      this.totalCorrection += correction;
      if (correction > this.maxCorrection) this.maxCorrection = correction;
      if (correction > ROLLBACK_EPSILON) this.rollbacks++;
    }
    this.predicted = pos;
    // Monotonic like advanceTo(): a reconciliation timestamp older than the
    // last advanced frame must not rewind the clock.
    this.lastAdvance = this.lastAdvance === undefined ? receivedAt : Math.max(this.lastAdvance, receivedAt);
    if (before && expected) {
      // Same-time comparison (the `expected` position above): comparing to
      // the last drawn frame would count ordinary forward motion since that
      // frame as a correction -- at 220 u/s one 16 ms frame is already 3.5u,
      // past VISIBLE_ROLLBACK, with zero prediction error.
      const correction = Math.hypot(pos.x - expected.x, pos.y - expected.y);
      this.counters.reconciles++;
      this.counters.lastCorrection = correction;
      if (correction > VISIBLE_ROLLBACK) this.counters.corrections++;
    }
  }

  /** Reconciliation counters for the ?debug HUD (kill criterion 2). */
  stats(): PredictorStats {
    return {
      reconciliations: this.reconciliations,
      rollbacks: this.rollbacks,
      frames: this.frames,
      maxCorrection: this.maxCorrection,
      meanCorrection: this.reconciliations === 0 ? 0 : this.totalCorrection / this.reconciliations,
    };
  }

  /**
   * Stop integrating from `at` without dropping pending inputs: used on host
   * pause even when the stop input could not be sent (reconnecting), so the
   * prediction never keeps sliding while the player is paused. Sent inputs
   * stay pending, so reconciliation still replays what the server may ack.
   */
  stop(at: number): void {
    if (!Number.isFinite(at)) {
      this.dir = { dx: 0, dy: 0 };
      return;
    }
    if (this.predicted && this.lastAdvance !== undefined && at > this.lastAdvance) {
      const dtMs = Math.min(at - this.lastAdvance, MAX_ADVANCE_MS);
      this.predicted = integrate(this.predicted, this.dir.dx, this.dir.dy, dtMs / 1000);
    }
    // lastAdvance is monotonic: a stale timestamp must not rewind it.
    if (this.lastAdvance === undefined || at > this.lastAdvance) this.lastAdvance = at;
    this.dir = { dx: 0, dy: 0 };
  }

  /** Advance the prediction to `now`, integrating the latest sent direction. */
  advance(now: number): Position | undefined {
    // A non-finite clock reading is not a frame: no counters, no state change.
    if (!Number.isFinite(now)) return this.predicted;
    // Frames count only with a prediction to advance: title/connecting
    // frames before the first snapshot have no hero to roll back, and
    // counting them would dilute the rollback share (kill criterion 2).
    if (this.predicted !== undefined) {
      this.frames++;
      this.counters.frames++;
      this.lastFrameAt = now;
    }
    return this.advanceTo(now);
  }

  /**
   * Integration shared by the render loop and reconciliation. Reconciliation
   * catches the prediction up to the snapshot's arrival time but does not
   * render, so it must not count as a frame (the frame share is the criterion).
   */
  private advanceTo(now: number): Position | undefined {
    if (!this.predicted) return undefined;
    if (!Number.isFinite(now)) return this.predicted; // no-op on a bad clock reading
    if (this.lastAdvance === undefined) {
      this.lastAdvance = now;
      return this.predicted;
    }
    // Never rewind the clock: a frame stamp earlier than the last one must
    // not re-integrate the same interval on the next in-order frame.
    if (now <= this.lastAdvance) return this.predicted;
    const dtMs = Math.min(now - this.lastAdvance, MAX_ADVANCE_MS);
    this.lastAdvance = now;
    this.predicted = integrate(this.predicted, this.dir.dx, this.dir.dy, dtMs / 1000);
    return this.predicted;
  }

  /** The current predicted position, if a snapshot has ever reconciled one. */
  get position(): Position | undefined {
    return this.predicted;
  }
}
