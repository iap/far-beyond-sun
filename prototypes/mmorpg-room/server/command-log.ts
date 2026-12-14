import type { PlayerId } from "../shared/protocol";

export const LOG_VERSION = 1;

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
}

export function createCommandLog(simVersion: string, tickHz: number): CommandLog {
  return { v: LOG_VERSION, simVersion, tickHz, events: [] };
}

/**
 * Append one applied command. `tick` must be the room tick at the moment of
 * mutation - never a wall clock - because the tick is the only clock shared
 * with replay.
 */
export function record(log: CommandLog, input: LogInput): void {
  log.events.push({ ...input, index: log.events.length });
}
