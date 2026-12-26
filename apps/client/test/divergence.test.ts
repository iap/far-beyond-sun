/**
 * Seeded divergence sweep (concept kill criterion 3): for any seed, the
 * client's prediction of the local player must track the authoritative
 * simulation.
 *
 * The server's movement authority is the shared engine step: it receives an
 * input, normalises it, and integrates it once per 60 Hz tick with the arena
 * clamp. The client predicts the same player in continuous time and reconciles
 * on every snapshot. This sweep runs the engine step as the authority, sends a
 * seeded input stream with a whole-tick pipeline latency (input applied and
 * snapshotted `latency` ticks later), and drives the real `LocalPredictor` with
 * tick-aligned timestamps. It asserts:
 *
 * - with nothing pending, reconciliation lands exactly on the snapshot
 *   (ack filtering and replay leave no residue),
 * - with inputs in flight, the prediction leads the snapshot by at most the
 *   pipeline (two ticks per latency tick), never more, at every reconcile,
 * - the sweep actually exercised both cases and several latencies.
 *
 * A failure names its seed, so it is reproducible from the message alone.
 * Transport jitter and frame pacing are the browser session's business
 * (`?debug`), not this sweep's: here the clock is exact.
 */
import { describe, expect, it } from "vitest";
import { SPEED, TICK_HZ, addPlayer, createRoom, setDirection, stepRoom, type RoomState } from "@far-beyond-the-sun/engine";
import { LocalPredictor } from "../src/predict";

const DT_MS = 1000 / TICK_HZ;
const SNAPSHOT_EVERY = 3; // 20 Hz broadcasts, like the server
const SEEDS = 40;
const TICKS = 900;

/** mulberry32: tiny seeded PRNG, so one seed reproduces one run exactly. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Directions worth sweeping: axis, diagonal, over-length, fractional and stop. */
const DIRECTIONS = [
  { dx: 1, dy: 0 },
  { dx: 0, dy: 1 },
  { dx: -1, dy: 0 },
  { dx: 0, dy: -1 },
  { dx: 1, dy: 1 },
  { dx: 3, dy: -4 },
  { dx: 0.3, dy: -0.7 },
  { dx: 0, dy: 0 },
];

interface Delivery {
  tick: number;
  x: number;
  y: number;
  ack: number;
  at: number;
}

interface SweepStats {
  maxLead: number;
  exactReconciles: number;
  pendingReconciles: number;
}

/**
 * One seeded run. `latency` is the whole-tick pipeline: an input sent at tick
 * k is applied by the authority at k + latency, and a snapshot taken at tick T
 * reaches the client at T + latency.
 */
function runSweep(seed: number, latency: number): SweepStats {
  const random = mulberry32(seed);
  const room: RoomState = createRoom();
  addPlayer(room, "p_1");
  const predictor = new LocalPredictor();

  interface Sent {
    seq: number;
    at: number;
  }
  const sent: Sent[] = [];
  const arrivals: Delivery[] = [];
  const queue: Array<{ applyAt: number; seq: number; dx: number; dy: number }> = [];
  let seq = 0;
  let received = 0;
  let cursor = 0;
  const stats: SweepStats = { maxLead: 0, exactReconciles: 0, pendingReconciles: 0 };

  for (let tick = 0; tick < TICKS; tick++) {
    const now = tick * DT_MS;
    // Seeded sends: a gap of `latency` ticks drains the pipeline, which is
    // what makes the exact case reachable.
    if (random() < 0.5) {
      const dir = DIRECTIONS[Math.floor(random() * DIRECTIONS.length)];
      seq++;
      predictor.onSent(seq, dir.dx, dir.dy, now);
      sent.push({ seq, at: now });
      queue.push({ applyAt: tick + latency, seq, dx: dir.dx, dy: dir.dy });
    }
    predictor.advance(now); // one rendered frame per tick
    while (queue.length > 0 && queue[0].applyAt === tick) {
      const input = queue.shift()!;
      setDirection(room, "p_1", input.dx, input.dy);
      received = input.seq;
    }
    stepRoom(room);
    if (room.tick % SNAPSHOT_EVERY === 0) {
      const me = room.players.get("p_1")!;
      arrivals.push({ tick: room.tick, x: me.x, y: me.y, ack: received, at: (room.tick + latency) * DT_MS });
    }
    while (cursor < arrivals.length && arrivals[cursor].at <= now) {
      const delivery = arrivals[cursor++];
      predictor.onSnapshot(delivery.x, delivery.y, delivery.ack, delivery.at);
      const position = predictor.position!;
      const lead = Math.hypot(position.x - delivery.x, position.y - delivery.y);
      const pending = sent.filter((input) => input.seq > delivery.ack).length;
      if (pending === 0) {
        // Every sent input was acked: the prediction must be the authority.
        if (lead > 1e-9) throw new Error(`seed-${seed} diverged at tick ${delivery.tick}: lead ${lead} with nothing pending`);
        stats.exactReconciles++;
      } else {
        stats.pendingReconciles++;
      }
      // First pending input was sent after tick T - latency, the snapshot
      // arrived at T + latency: the replay covers at most 2 * latency - 1
      // ticks of movement. Never more, at any reconcile, for any seed.
      const bound = 2 * latency * SPEED * (DT_MS / 1000) + 1e-6;
      if (lead > bound) throw new Error(`seed-${seed} diverged at tick ${delivery.tick}: lead ${lead.toFixed(6)} > ${bound.toFixed(6)}`);
      stats.maxLead = Math.max(stats.maxLead, lead);
    }
  }
  return stats;
}

describe("seeded client/server divergence sweep", () => {
  it("never diverges from the shared step beyond the input pipeline, for any seed", () => {
    let maxLead = 0;
    let exact = 0;
    let withPending = 0;
    for (let seed = 0; seed < SEEDS; seed++) {
      const stats = runSweep(seed, 1 + (seed % 4)); // latencies 1..4 ticks
      maxLead = Math.max(maxLead, stats.maxLead);
      exact += stats.exactReconciles;
      withPending += stats.pendingReconciles;
    }
    // The sweep proved both sides of the assertion, not just one.
    expect(exact).toBeGreaterThan(0);
    expect(withPending).toBeGreaterThan(0);
    expect(maxLead).toBeGreaterThan(0);
  });
});
