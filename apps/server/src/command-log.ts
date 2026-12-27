import { SIM_VERSION, TICK_HZ, type EnemyState, type PlayerId, type RoomId, type RoomState } from "@far-beyond-the-sun/engine";

/**
 * v2: rotated checkpoint segments (`base`).
 * v3: `activity_created` carries the enemies the activity spawned, so replay
 *     rebuilds an activity room instead of only its outcome.
 * v4: the field area: `spawn` (a creature returned) replays, `kill` (xp award)
 *     and `enter` (hub -> area) are audit-only, and the round events
 *     (`activity_result`, `launch`) are gone.
 * v5: enemies carry their pending flee (the struck-creature reaction).
 */
export const LOG_VERSION = 6; // v6: power events (reconciled); later events: restore, power.heal
/** Tag of the simulation that produced a log; replay refuses anything else. */
export const SIM_TAG = `mmorpg-room-sim-${SIM_VERSION}`;
export const DEFAULT_MAX_EVENTS = 1_000_000;
/**
 * Approximate retained bytes before rotation. The event bound alone is not a
 * memory bound: a chat event carries up to MAX_CHAT_LENGTH text, so a million
 * of them is hundreds of megabytes.
 */
export const DEFAULT_MAX_BYTES = 8 * 1024 * 1024;

/**
 * One applied command in a room. Rejected input is not recorded.
 *
 * `join`/`leave`/`input`/`attack`/`power`/`restore` are the world commands
 * replay re-executes (a `restore` puts a field player's kept state back after
 * a reconnect, like a join with saved state); `activity_created` and `spawn`
 * add enemies to the world, so replay rebuilds the field from them.
 * `chat`/`group`/`enter`/`kill` are recorded for audit only - replay does not
 * rebuild social state or xp from them, and the docs must not claim otherwise.
 */
export type LogInput =
  | { tick: number; type: "join"; player: PlayerId }
  | { tick: number; type: "leave"; player: PlayerId }
  | { tick: number; type: "restore"; player: PlayerId; state: LogBasePlayer }
  | { tick: number; type: "input"; player: PlayerId; seq: number; dx: number; dy: number }
  | { tick: number; type: "attack"; player: PlayerId; target: string }
  | { tick: number; type: "power"; player: PlayerId; maxHp: number; damage: number; heal?: boolean }
  | { tick: number; type: "activity_created"; activity: string; enemies?: LogBaseEnemy[] }
  | { tick: number; type: "spawn"; enemy: LogBaseEnemy }
  | { tick: number; type: "kill"; player: PlayerId; enemy: string; xp: number }
  | { tick: number; type: "chat"; player: PlayerId; text: string }
  | { tick: number; type: "group"; player: PlayerId; with: PlayerId }
  | { tick: number; type: "group_accept"; player: PlayerId; from: PlayerId }
  | { tick: number; type: "group_decline"; player: PlayerId; from: PlayerId }
  | { tick: number; type: "enter"; player: PlayerId; target: RoomId };

export type LogEvent = LogInput & { index: number };

/** One player's full physics state at the checkpoint tick. */
export interface LogBasePlayer {
  id: PlayerId;
  x: number;
  y: number;
  dirX: number;
  dirY: number;
  hp: number;
  maxHp: number;
  damage: number;
  slot: number;
  lastAttackTick: number;
  respawnAtTick?: number;
}

/** One enemy's full state at the checkpoint tick. */
export interface LogBaseEnemy {
  id: string;
  kind: string;
  behavior: "passive" | "hostile";
  homeX: number;
  homeY: number;
  x: number;
  y: number;
  hp: number;
  maxHp: number;
  speed: number;
  damage: number;
  aggroRadius: number;
  attackRange: number;
  attackCooldownTicks: number;
  lastAttackTick: number;
  fleeUntil?: number;
  strikeAtTick?: number;
  strikeX?: number;
  strikeY?: number;
}

/**
 * The checkpoint a log segment replays from: the world state at the start of
 * the segment. `nextSlot` is part of it — spawn positions depend on it, so a
 * join after rotation must spawn exactly where the live room spawns it.
 * Genesis logs carry the empty checkpoint at tick 0.
 */
export interface LogBase {
  tick: number;
  nextSlot: number;
  players: LogBasePlayer[];
  /** Enemies at the checkpoint; optional so hand-built logs stay valid. */
  enemies?: LogBaseEnemy[];
}

export interface CommandLog {
  v: typeof LOG_VERSION;
  simVersion: string;
  tickHz: number;
  /** Events applied at or after `base.tick`, in application order. */
  events: LogEvent[];
  base: LogBase;
  /** How many times this log has rotated its checkpoint forward. */
  rotations: number;
  /** Soft bounds: rotation happens at the next tick boundary once either is reached. */
  maxEvents: number;
  maxBytes: number;
  /** Approximate JSON bytes of the retained events (see `eventWeight`). */
  bytes: number;
}

export function createCommandLog(
  simVersion: string = SIM_TAG,
  tickHz: number = TICK_HZ,
  maxEvents: number = DEFAULT_MAX_EVENTS,
  maxBytes: number = DEFAULT_MAX_BYTES,
): CommandLog {
  return { v: LOG_VERSION, simVersion, tickHz, events: [], base: { tick: 0, nextSlot: 0, players: [] }, rotations: 0, maxEvents, maxBytes, bytes: 0 };
}

/** One enemy's full state as the log stores it (checkpoint or field spawn). */
export function logEnemy(e: EnemyState): LogBaseEnemy {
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
 * Approximate serialized size of one event: a fixed overhead for the field
 * names and punctuation, plus each string's length (the dominant cost) and a
 * number's worst-case text. Exact JSON length is not needed for a budget;
 * it only has to be monotone and close.
 */
function eventWeight(input: LogInput): number {
  let weight = 48;
  for (const value of Object.values(input)) {
    if (typeof value === "string") weight += value.length;
    else if (typeof value === "number") weight += 16;
    else if (value !== null && typeof value === "object") weight += JSON.stringify(value).length;
  }
  return weight;
}

/**
 * Append one applied command. `tick` must be the room tick at the moment of
 * mutation - never a wall clock - because the tick is the only clock shared
 * with replay.
 *
 * Recording itself is unbounded; the bound is enforced by rotating the
 * checkpoint (see `rotateCommandLog`), which the server does at tick
 * boundaries. A rotated log stays replayable: the checkpoint plus the events
 * after it reproduce the live room exactly, where the old behaviour marked
 * the log truncated and replay refused it forever.
 */
export function record(log: CommandLog, input: LogInput): void {
  log.events.push({ ...input, index: log.events.length });
  log.bytes += eventWeight(input);
}

/**
 * Fold everything up to the world's current tick into the checkpoint and drop
 * those events, keeping only events at or after the checkpoint tick (events
 * recorded at tick T apply after tick T's broadcast, so they belong to the
 * new segment). Callers must invoke this at a tick boundary — after the
 * broadcast for `world.tick`, before anything else records at that tick —
 * which is where the server's tick loop calls it.
 *
 * Returns false (and changes nothing) while the log is below its bound.
 */
export function rotateCommandLog(log: CommandLog, world: RoomState): boolean {
  if (log.events.length < log.maxEvents && log.bytes < log.maxBytes) return false;
  const players: LogBasePlayer[] = [...world.players.values()]
    .map((p) => ({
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
    }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const enemies: LogBaseEnemy[] = [...world.enemies.values()].map(logEnemy).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  log.base = { tick: world.tick, nextSlot: world.nextSlot, players, enemies };
  log.events = log.events.filter((e) => e.tick >= world.tick).map((e, index) => ({ ...e, index }));
  // Recompute exactly from what is kept: the running estimate is approximate.
  log.bytes = log.events.reduce((sum, e) => sum + eventWeight(e), 0);
  log.rotations++;
  return true;
}
