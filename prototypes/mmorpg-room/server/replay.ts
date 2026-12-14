import { addPlayer, createRoom, removePlayer, setDirection, snapshot, stepRoom } from "../shared/sim";
import { hashSnapshot } from "./canonical";
import type { CommandLog, LogEvent } from "./command-log";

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
 */
export function replay(log: CommandLog, finalTick: number): ReplayResult {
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
