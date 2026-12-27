import {
  TICK_HZ,
  addPlayer,
  attack,
  createRoom,
  removePlayer,
  restorePlayer,
  setDirection,
  setPlayerPower,
  snapshot,
  stepRoom,
  type EnemyState,
} from "@far-beyond-the-sun/engine";
import { hashSnapshot } from "./canonical";
import { LOG_VERSION, SIM_TAG, type CommandLog, type LogBaseEnemy, type LogBasePlayer, type LogEvent } from "./command-log";

/** Every event type the replay understands; an unknown type is a malformed log, not a no-op. */
const KNOWN_EVENT_TYPES = new Set<string>([
  "join",
  "leave",
  "restore",
  "input",
  "attack",
  "power",
  "activity_created",
  "spawn",
  "kill",
  "chat",
  "group",
  "group_accept",
  "group_decline",
  "enter",
]);

export interface ReplayResult {
  /** Hash of the state right after each step, i.e. exactly what the server broadcast at that tick. */
  broadcastHashes: Map<number, string>;
  /** Hash of the final state, including commands applied at the final tick. */
  finalHash: string;
}

/**
 * Re-run a recorded command log from its checkpoint (`log.base`; genesis logs
 * start from an empty room at tick 0, as before).
 *
 * Events recorded at tick T were applied after the broadcast for T and before
 * the step to T+1, so replay applies them in that same order. World commands
 * (`join`/`leave`/`restore`/`input`/`attack`/`power`) are re-executed, and
 * the field's enemies are rebuilt from `activity_created` and `spawn` events;
 * `chat`/group/`enter`/`kill` events are audit-only and do not affect world
 * state. The log is tick-indexed: wall-clock pacing and catch-up steps are
 * deliberately not reproduced. Broadcast hashes cover the ticks after the
 * checkpoint, which for a rotated log is the segment the server still holds.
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
    checkPlayerState(p, "command log base");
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
    if (!KNOWN_EVENT_TYPES.has((event as { type?: unknown }).type as string)) {
      throw new Error(`unknown command log event type ${JSON.stringify((event as { type?: unknown }).type)} at tick ${event.tick}`);
    }
    if (event.type === "power") checkPower(event, `command log power event at tick ${event.tick}`);
    if (event.type === "activity_created" && event.enemies) checkEnemies(event.enemies, `command log activity_created event at tick ${event.tick}`);
    if (event.type === "spawn") checkEnemies([event.enemy], `command log spawn event at tick ${event.tick}`);
    if (event.type === "restore") checkPlayerState(event.state, `command log restore event at tick ${event.tick}`);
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

  // The loop steps base..finalTick-1 and applies finalTick's events without
  // a final step, so finalHash is the state after finalTick's commands but
  // before finalTick's simulation step. This matches the server's
  // apply-then-broadcast ordering; a caller that needs a post-step hash
  // should step once more.
  for (let t = log.base.tick; t < finalTick; t++) {
    applyAt(t);
    stepRoom(room);
    broadcastHashes.set(room.tick, hashSnapshot(snapshot(room)));
  }
  applyAt(finalTick);

  return { broadcastHashes, finalHash: hashSnapshot(snapshot(room)) };
}

function apply(room: ReturnType<typeof createRoom>, event: LogEvent): void {
  if (event.type === "join") addPlayer(room, event.player);
  else if (event.type === "leave") removePlayer(room, event.player);
  else if (event.type === "restore") restorePlayer(room, { ...event.state, id: event.player });
  else if (event.type === "input") setDirection(room, event.player, event.dx, event.dy);
  else if (event.type === "power") setPlayerPower(room, event.player, { maxHp: event.maxHp, damage: event.damage }, { heal: event.heal !== false });
  else if (event.type === "attack") attack(room, event.player, event.target);
  else if (event.type === "activity_created") {
    // Rebuild what the content spawned (idempotent, like spawnEnemy): the
    // enemies then live through the same deterministic step as live ones.
    for (const e of event.enemies ?? []) if (!room.enemies.has(e.id)) room.enemies.set(e.id, enemyState(e));
  } else if (event.type === "spawn") {
    // A respawned creature returns at its spawn point, exactly as recorded.
    if (!room.enemies.has(event.enemy.id)) room.enemies.set(event.enemy.id, enemyState(event.enemy));
  }
  // kill, chat, group*, enter: audit-only, no world effect to replay.
}

/** The full enemy state a log stores, back in the engine's shape. */
function enemyState(e: LogBaseEnemy): EnemyState {
  return {
    id: e.id,
    kind: e.kind,
    behavior: e.behavior,
    homeX: e.homeX,
    homeY: e.homeY,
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
    ...(e.fleeUntil !== undefined ? { fleeUntil: e.fleeUntil } : {}),
    ...(e.strikeAtTick !== undefined ? { strikeAtTick: e.strikeAtTick } : {}),
    ...(e.strikeX !== undefined ? { strikeX: e.strikeX } : {}),
    ...(e.strikeY !== undefined ? { strikeY: e.strikeY } : {}),
  };
}

/**
 * Validate one logged player state (a checkpoint row or a restore event)
 * before it is replayed: a malformed state must fail loudly here, never
 * poison the room with NaN positions.
 */
function checkPlayerState(p: LogBasePlayer, where: string): void {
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
    throw new Error(`${where} has an invalid player ${JSON.stringify(p)}`);
  }
}

/**
 * Validate a logged power event before replay: a non-finite or non-positive
 * maxHp, a negative/non-finite damage or a non-boolean `heal` would poison the
 * player's combat state (and every later hash). An absent `heal` means the
 * default (heal), exactly as `setPlayerPower` treats it.
 */
function checkPower(event: Extract<LogEvent, { type: "power" }>, where: string): void {
  if (
    typeof event.player !== "string" ||
    event.player.length === 0 ||
    typeof event.maxHp !== "number" ||
    !Number.isFinite(event.maxHp) ||
    event.maxHp <= 0 ||
    typeof event.damage !== "number" ||
    !Number.isFinite(event.damage) ||
    event.damage < 0 ||
    (event.heal !== undefined && typeof event.heal !== "boolean")
  ) {
    throw new Error(`${where} is invalid: ${JSON.stringify(event)}`);
  }
}

/**
 * Validate one logged enemy list (a checkpoint's, an area's spawns, or one
 * respawn) before any of it is replayed: a malformed enemy must fail loudly,
 * never poison the room with NaN positions.
 */
function checkEnemies(enemies: LogBaseEnemy[], where: string): LogBaseEnemy[] {
  const ids = new Set<string>();
  for (const e of enemies) {
    if (
      !e ||
      typeof e.id !== "string" ||
      e.id.length === 0 ||
      typeof e.kind !== "string" ||
      (e.behavior !== "passive" && e.behavior !== "hostile") ||
      ![
        e.homeX,
        e.homeY,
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
        e.fleeUntil ?? 0,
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
