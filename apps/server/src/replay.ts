import { TICK_HZ, addPlayer, createRoom, removePlayer, setDirection, snapshot, stepRoom } from "@far-beyond-the-sun/engine";
import { hashSnapshot } from "./canonical";
import { LOG_VERSION, SIM_TAG, type CommandLog, type LogEvent } from "./command-log";

export interface ReplayResult {
  /** Hash of the state right after each step, i.e. exactly what the server broadcast at that tick. */
  broadcastHashes: Map<number, string>;
  /** Hash of the final state, including commands applied at the final tick. */
  finalHash: string;
}

/**
 * Re-run a recorded command log from an empty room.
 *
 * Events recorded at tick T were applied after the broadcast for T and before
 * the step to T+1, so replay applies them in that same order. The log is
 * tick-indexed: wall-clock pacing and catch-up steps are deliberately not
 * reproduced.
 *
 * A log from another simulation version, tick rate or a truncated log is
 * refused: replaying it would produce a plausible but wrong result.
 */
export function replay(log: CommandLog, finalTick: number): ReplayResult {
  if (log.v !== LOG_VERSION) throw new Error(`unsupported command log version ${log.v}`);
  if (log.simVersion !== SIM_TAG) throw new Error(`stale command log: recorded with ${log.simVersion}, engine is ${SIM_TAG}`);
  if (log.tickHz !== TICK_HZ) throw new Error(`command log tick rate ${log.tickHz} does not match ${TICK_HZ}`);
  if (log.truncated) throw new Error("command log is truncated; replay would silently diverge");

  const room = createRoom();
  const broadcastHashes = new Map<number, string>();
  let cursor = 0;

  const applyAt = (tick: number): void => {
    while (cursor < log.events.length && log.events[cursor].tick === tick) {
      apply(room, log.events[cursor]);
      cursor++;
    }
  };

  for (let t = 0; t < finalTick; t++) {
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
  else setDirection(room, event.player, event.dx, event.dy);
}
