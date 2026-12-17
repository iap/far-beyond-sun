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
 * arithmetic whenever the input stream matches.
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
 * clamps. A non-finite direction moves nothing (the engine rejects it; the
 * predictor must not produce NaN from it).
 */
export function integrate(pos: Position, dx: number, dy: number, dtSeconds: number): Position {
  const clamp = (v: number) => Math.min(Math.max(v, PLAYER_RADIUS), ARENA - PLAYER_RADIUS);
  const dir = normalizeDirection(dx, dy);
  if (!dir) return { x: clamp(pos.x), y: clamp(pos.y) };
  return { x: clamp(pos.x + dir.x * SPEED * dtSeconds), y: clamp(pos.y + dir.y * SPEED * dtSeconds) };
}

/** Upper bound on one advance, so a backgrounded tab cannot teleport on return. */
const MAX_ADVANCE_MS = 250;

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
  /** Not cleared by reset(): the metric is for the whole session, not one room. */
  readonly counters: PredictionCounters = { frames: 0, reconciles: 0, corrections: 0, lastCorrection: 0 };

  reset(): void {
    this.predicted = undefined;
    this.pending = [];
    this.dir = { dx: 0, dy: 0 };
    this.lastAdvance = undefined;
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
    this.dir = { dx, dy };
  }

  /**
   * Reconcile against an authoritative snapshot: drop acked inputs, replay
   * the rest from the authoritative position up to the arrival time.
   */
  onSnapshot(x: number, y: number, ackSeq: number, receivedAt: number): void {
    const before = this.predicted;
    this.pending = this.pending.filter((i) => i.seq > ackSeq);
    let pos: Position = { x, y };
    for (let i = 0; i < this.pending.length; i++) {
      const input = this.pending[i];
      const end = i + 1 < this.pending.length ? this.pending[i + 1].at : receivedAt;
      pos = integrate(pos, input.dx, input.dy, Math.max(0, end - input.at) / 1000);
    }
    this.predicted = pos;
    this.lastAdvance = receivedAt;
    if (before) {
      // How far reconciliation moved the drawn hero: the rollback magnitude.
      const correction = Math.hypot(pos.x - before.x, pos.y - before.y);
      this.counters.reconciles++;
      this.counters.lastCorrection = correction;
      if (correction > VISIBLE_ROLLBACK) this.counters.corrections++;
    }
  }

  /**
   * Stop integrating from `at` without dropping pending inputs: used on host
   * pause even when the stop input could not be sent (reconnecting), so the
   * prediction never keeps sliding while the player is paused. Sent inputs
   * stay pending, so reconciliation still replays what the server may ack.
   */
  stop(at: number): void {
    if (this.predicted && this.lastAdvance !== undefined && at > this.lastAdvance) {
      const dtMs = Math.min(at - this.lastAdvance, MAX_ADVANCE_MS);
      this.predicted = integrate(this.predicted, this.dir.dx, this.dir.dy, dtMs / 1000);
    }
    this.lastAdvance = at;
    this.dir = { dx: 0, dy: 0 };
  }

  /** Advance the prediction to `now`, integrating the latest sent direction. */
  advance(now: number): Position | undefined {
    if (!this.predicted) return undefined;
    this.counters.frames++;
    if (this.lastAdvance === undefined) this.lastAdvance = now;
    const dtMs = Math.min(Math.max(0, now - this.lastAdvance), MAX_ADVANCE_MS);
    this.lastAdvance = now;
    this.predicted = integrate(this.predicted, this.dir.dx, this.dir.dy, dtMs / 1000);
    return this.predicted;
  }

  /** The current predicted position, if a snapshot has ever reconciled one. */
  get position(): Position | undefined {
    return this.predicted;
  }
}
