import { SIM_VERSION, TICK_HZ, type PlayerId, type RoomId, type RoomState } from "@far-beyond-the-sun/engine";

export const LOG_VERSION = 2;
/** Tag of the simulation that produced a log; replay refuses anything else. */
export const SIM_TAG = `mmorpg-room-sim-${SIM_VERSION}`;
export const DEFAULT_MAX_EVENTS = 1_000_000;

/**
 * One applied command in a room. Rejected input is not recorded.
 *
 * `join`/`leave`/`input` are the world commands replay re-executes.
 * `activity_created`/`activity_result` make activity outcomes (scores,
 * winner, xp awards) reproducible from the log. `chat`/`group`/`launch`
 * and friends are recorded for audit only — replay does not rebuild social
 * state from them, and the docs must not claim otherwise.
 */
export type LogInput =
  | { tick: number; type: "join"; player: PlayerId }
  | { tick: number; type: "leave"; player: PlayerId }
  | { tick: number; type: "input"; player: PlayerId; seq: number; dx: number; dy: number }
  | { tick: number; type: "activity_created"; activity: string; endsAtTick: number }
  | {
      tick: number;
      type: "activity_result";
      activity: string;
      winner: PlayerId | null;
      scores: Record<PlayerId, number>;
      xp: Record<PlayerId, number>;
    }
  | { tick: number; type: "chat"; player: PlayerId; text: string }
  | { tick: number; type: "group"; player: PlayerId; with: PlayerId }
  | { tick: number; type: "group_accept"; player: PlayerId; from: PlayerId }
  | { tick: number; type: "group_decline"; player: PlayerId; from: PlayerId }
  | { tick: number; type: "launch"; player: PlayerId; activity: string; target: RoomId };

export type LogEvent = LogInput & { index: number };

/** One player's full physics state at the checkpoint tick. */
export interface LogBasePlayer {
  id: PlayerId;
  x: number;
  y: number;
  dirX: number;
  dirY: number;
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
  /** Soft bound: rotation happens at the next tick boundary once reached. */
  maxEvents: number;
}

export function createCommandLog(simVersion: string = SIM_TAG, tickHz: number = TICK_HZ, maxEvents: number = DEFAULT_MAX_EVENTS): CommandLog {
  return { v: LOG_VERSION, simVersion, tickHz, events: [], base: { tick: 0, nextSlot: 0, players: [] }, rotations: 0, maxEvents };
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
  if (log.events.length < log.maxEvents) return false;
  const players: LogBasePlayer[] = [...world.players.values()]
    .map((p) => ({ id: p.id, x: p.x, y: p.y, dirX: p.dirX, dirY: p.dirY }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  log.base = { tick: world.tick, nextSlot: world.nextSlot, players };
  log.events = log.events.filter((e) => e.tick >= world.tick).map((e, index) => ({ ...e, index }));
  log.rotations++;
  return true;
}
