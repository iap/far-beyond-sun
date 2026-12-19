import {
  TICK_HZ,
  addPlayer,
  attack,
  createRoom,
  removePlayer,
  setDirection,
  snapshot,
  stepRoom,
  type EnemyState,
  type PlayerId,
} from "@far-beyond-the-sun/engine";
import { hashSnapshot } from "./canonical";
import { LOG_VERSION, SIM_TAG, type CommandLog, type LogBaseEnemy, type LogEvent } from "./command-log";

/** One completed activity, as recorded by its created/result event pair. */
export interface ActivityOutcome {
  activity: string;
  /** Absent when rotation dropped the created event before the result. */
  endsAtTick?: number;
  winner: PlayerId | null;
  scores: Record<PlayerId, number>;
  xp: Record<PlayerId, number>;
}

export interface ReplayResult {
  /** Hash of the state right after each step, i.e. exactly what the server broadcast at that tick. */
  broadcastHashes: Map<number, string>;
  /** Hash of the final state, including commands applied at the final tick. */
  finalHash: string;
  /** Completed activities in the retained segment, in result-event order. */
  activities: ActivityOutcome[];
}

/**
 * Re-run a recorded command log from its checkpoint (`log.base`; genesis logs
 * start from an empty room at tick 0, as before).
 *
 * Events recorded at tick T were applied after the broadcast for T and before
 * the step to T+1, so replay applies them in that same order. World commands
 * (`join`/`leave`/`input`) are re-executed; `activity_result` outcomes are
 * reproduced from the recorded created/result pair; `chat`/group/`launch`
 * events are audit-only and do not affect world state. The log is
 * tick-indexed: wall-clock pacing and catch-up steps are deliberately not
 * reproduced. Broadcast hashes cover the ticks after the checkpoint, which
 * for a rotated log is the segment the server still holds.
 *
 * A log from another simulation version or tick rate, with events before
 * its checkpoint, out of tick order, or beyond `finalTick`, is refused:
 * replaying it would produce a plausible but wrong result (applyAt would
 * silently skip or misapply such events).
 */
export function replay(log: CommandLog, finalTick: number): ReplayResult {
  if (log.v !== LOG_VERSION) throw new Error(`unsupported command log version ${log.v}`);
  if (log.simVersion !== SIM_TAG) throw new Error(`stale command log: recorded with ${log.simVersion}, engine is ${SIM_TAG}`);
  if (log.tickHz !== TICK_HZ) throw new Error(`command log tick rate ${log.tickHz} does not match ${TICK_HZ}`);
  if (!log.base || !Number.isInteger(log.base.tick) || log.base.tick < 0 || !Number.isInteger(log.base.nextSlot) || log.base.nextSlot < 0) {
    throw new Error("command log base is malformed");
  }
  // Ticks are integers everywhere they are produced (room.world.tick). A
  // fractional, NaN or infinite value would make applyAt skip events forever
  // (it matches tick === t), return empty hashes, or hang the step loop.
  if (!Number.isInteger(finalTick) || finalTick < 0) throw new Error(`final tick must be a non-negative integer, got ${finalTick}`);
  if (finalTick < log.base.tick) throw new Error(`final tick ${finalTick} is before the log checkpoint at ${log.base.tick}`);
  if (!Array.isArray(log.base.players)) throw new Error("command log base players must be an array");
  const baseIds = new Set<string>();
  for (const p of log.base.players) {
    if (
      !p ||
      typeof p.id !== "string" ||
      p.id.length === 0 ||
      !Number.isFinite(p.x) ||
      !Number.isFinite(p.y) ||
      !Number.isFinite(p.dirX) ||
      !Number.isFinite(p.dirY) ||
      !Number.isFinite(p.hp) ||
      !Number.isFinite(p.maxHp) ||
      !Number.isFinite(p.damage) ||
      !Number.isInteger(p.slot) ||
      !Number.isFinite(p.lastAttackTick) ||
      (p.respawnAtTick !== undefined && !Number.isFinite(p.respawnAtTick))
    ) {
      throw new Error(`command log base has an invalid player ${JSON.stringify(p)}`);
    }
    if (baseIds.has(p.id)) throw new Error(`command log base has a duplicate player id ${p.id}`);
    baseIds.add(p.id);
  }
  const baseEnemies = checkEnemies(log.base.enemies ?? [], "command log base");
  if (log.events.some((e) => e.tick < log.base.tick)) throw new Error("command log segment starts before its checkpoint");
  let previousTick = log.base.tick;
  for (const event of log.events) {
    if (!Number.isInteger(event.tick)) throw new Error(`command log event tick must be an integer, got ${event.tick}`);
    if (event.tick < previousTick) {
      throw new Error(`command log events out of order: tick ${event.tick} after ${previousTick}`);
    }
    if (event.tick > finalTick) {
      throw new Error(`command log event at tick ${event.tick} is beyond final tick ${finalTick}`);
    }
    if (event.type === "activity_created" && event.enemies) checkEnemies(event.enemies, `command log activity_created event at tick ${event.tick}`);
    previousTick = event.tick;
  }

  const room = createRoom();
  room.tick = log.base.tick;
  room.nextSlot = log.base.nextSlot;
  for (const p of log.base.players) {
    room.players.set(p.id, {
      id: p.id,
      x: p.x,
      y: p.y,
      dirX: p.dirX,
      dirY: p.dirY,
      hp: p.hp,
      maxHp: p.maxHp,
      damage: p.damage,
      slot: p.slot,
      lastAttackTick: p.lastAttackTick,
      ...(p.respawnAtTick !== undefined ? { respawnAtTick: p.respawnAtTick } : {}),
    });
    room.nextSlot = Math.max(room.nextSlot, p.slot + 1); // a respawn after the checkpoint keeps its spawn point
  }
  for (const e of baseEnemies) room.enemies.set(e.id, enemyState(e));
  const broadcastHashes = new Map<number, string>();
  let cursor = 0;

  const applyAt = (tick: number): void => {
    while (cursor < log.events.length && log.events[cursor].tick === tick) {
      apply(room, log.events[cursor]);
      cursor++;
    }
  };

  for (let t = log.base.tick; t < finalTick; t++) {
    applyAt(t);
    stepRoom(room);
    broadcastHashes.set(room.tick, hashSnapshot(snapshot(room)));
  }
  applyAt(finalTick);

  return { broadcastHashes, finalHash: hashSnapshot(snapshot(room)), activities: activityOutcomes(log) };
}

/**
 * Pair each result event with the created event it belongs to: the newest
 * same-kind activity that had already ended by the result's tick, falling
 * back to the earliest match when none has ended yet.
 */
function activityOutcomes(log: CommandLog): ActivityOutcome[] {
  const pending: Array<{ activity: string; endsAtTick: number }> = [];
  const outcomes: ActivityOutcome[] = [];
  for (const event of log.events) {
    if (event.type === "activity_created") {
      pending.push({ activity: event.activity, endsAtTick: event.endsAtTick });
    } else if (event.type === "activity_result") {
      // Several same-kind activities can be in flight: pair with the newest
      // created event that has already ended by the result's tick (the one
      // this result belongs to), falling back to the earliest match when
      // none has ended yet. Pairing the first match misattributed endsAtTick.
      const matches = pending.map((c, i) => ({ c, i })).filter(({ c }) => c.activity === event.activity);
      const ended = matches.filter(({ c }) => c.endsAtTick <= event.tick);
      const chosen = ended.length > 0 ? ended[ended.length - 1] : matches[0];
      const index = chosen ? chosen.i : -1;
      const created = index >= 0 ? pending.splice(index, 1)[0] : undefined;
      outcomes.push({
        activity: event.activity,
        ...(created ? { endsAtTick: created.endsAtTick } : {}),
        winner: event.winner,
        scores: { ...event.scores },
        xp: { ...event.xp },
      });
    }
  }
  return outcomes;
}

function apply(room: ReturnType<typeof createRoom>, event: LogEvent): void {
  if (event.type === "join") addPlayer(room, event.player);
  else if (event.type === "leave") removePlayer(room, event.player);
  else if (event.type === "input") setDirection(room, event.player, event.dx, event.dy);
  else if (event.type === "attack") attack(room, event.player, event.target);
  else if (event.type === "activity_created") {
    // Rebuild what the activity's content spawned (idempotent, like spawnEnemy):
    // the enemies then live through the same deterministic step as live ones.
    for (const e of event.enemies ?? []) if (!room.enemies.has(e.id)) room.enemies.set(e.id, enemyState(e));
  }
  // activity_result, chat, group*, launch: audit-only, no world effect to replay.
}

/** The full enemy state a log stores, back in the engine's shape. */
function enemyState(e: LogBaseEnemy): EnemyState {
  return {
    id: e.id,
    kind: e.kind,
    x: e.x,
    y: e.y,
    hp: e.hp,
    maxHp: e.maxHp,
    speed: e.speed,
    damage: e.damage,
    aggroRadius: e.aggroRadius,
    attackRange: e.attackRange,
    attackCooldownTicks: e.attackCooldownTicks,
    lastAttackTick: e.lastAttackTick,
    ...(e.strikeAtTick !== undefined ? { strikeAtTick: e.strikeAtTick } : {}),
    ...(e.strikeX !== undefined ? { strikeX: e.strikeX } : {}),
    ...(e.strikeY !== undefined ? { strikeY: e.strikeY } : {}),
  };
}

/**
 * Validate one logged enemy list (a checkpoint's or an activity's spawns)
 * before any of it is replayed: a malformed enemy must fail loudly, never
 * poison the room with NaN positions.
 */
function checkEnemies(enemies: LogBaseEnemy[], where: string): LogBaseEnemy[] {
  const ids = new Set<string>();
  for (const e of enemies) {
    if (
      !e ||
      typeof e.id !== "string" ||
      e.id.length === 0 ||
      typeof e.kind !== "string" ||
      ![
        e.x,
        e.y,
        e.hp,
        e.maxHp,
        e.speed,
        e.damage,
        e.aggroRadius,
        e.attackRange,
        e.attackCooldownTicks,
        e.lastAttackTick,
        e.strikeAtTick ?? 0,
        e.strikeX ?? 0,
        e.strikeY ?? 0,
      ].every((n) => typeof n === "number" && Number.isFinite(n))
    ) {
      throw new Error(`${where} has an invalid enemy ${JSON.stringify(e)}`);
    }
    if (ids.has(e.id)) throw new Error(`${where} has a duplicate enemy id ${e.id}`);
    ids.add(e.id);
  }
  return enemies;
}
