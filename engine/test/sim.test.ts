import { describe, expect, it } from "vitest";
import { ARENA, PLAYER_RADIUS, addPlayer, createRoom, setDirection, snapshot, stepRoom } from "../src";

describe("shared sim", () => {
  it("is deterministic and clamps to the arena", () => {
    const run = () => {
      const room = createRoom();
      addPlayer(room, "p_1");
      setDirection(room, "p_1", 1, 0);
      for (let i = 0; i < 10_000; i++) stepRoom(room);
      return snapshot(room);
    };
    const one = run();
    const two = run();
    expect(one).toEqual(two);
    expect(one.players[0].x).toBeLessThanOrEqual(ARENA - PLAYER_RADIUS);
  });
});
