import { SIM_VERSION, TICK_HZ } from "../shared/sim";
import type { PlayerId } from "../shared/protocol";

export const LOG_VERSION = 1;
/** Tag of the simulation that produced a log; replay refuses anything else. */
export const SIM_TAG = `mmorpg-room-sim-${SIM_VERSION}`;
export const DEFAULT_MAX_EVENTS = 1_000_000;

/** One state-mutating command that the room applied. Rejected input is not recorded. */
export type LogInput =
  | { tick: number; type: "join"; player: PlayerId }
  | { tick: number; type: "leave"; player: PlayerId }
  | { tick: number; type: "input"; player: PlayerId; seq: number; dx: number; dy: number };

export type LogEvent = LogInput & { index: number };

export interface CommandLog {
  v: typeof LOG_VERSION;
  simVersion: string;
  tickHz: number;
  events: LogEvent[];
  /** True once the bound was hit: replay must refuse this log. */
  truncated: boolean;
  maxEvents: number;
}

export function createCommandLog(simVersion: string = SIM_TAG, tickHz: number = TICK_HZ, maxEvents: number = DEFAULT_MAX_EVENTS): CommandLog {
  return { v: LOG_VERSION, simVersion, tickHz, events: [], truncated: false, maxEvents };
}

/**
 * Append one applied command. `tick` must be the room tick at the moment of
 * mutation - never a wall clock - because the tick is the only clock shared
 * with replay.
 *
 * Recording is bounded: past `maxEvents` the log is marked truncated instead of
 * growing without limit, and replay refuses it rather than silently diverging.
 */
export function record(log: CommandLog, input: LogInput): void {
  if (log.events.length >= log.maxEvents) {
    log.truncated = true;
    return;
  }
  log.events.push({ ...input, index: log.events.length });
}
