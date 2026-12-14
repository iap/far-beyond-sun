import { describe, expect, it } from "vitest";
import { ARENA, DT, PLAYER_RADIUS, SPEED, addPlayer, createRoom, setDirection, snapshot, stepRoom } from "../src";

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

  it("normalises diagonal input to one speed", () => {
    const room = createRoom();
    const p = addPlayer(room, "p_1");
    const x0 = p.x;
    const y0 = p.y;
    setDirection(room, "p_1", 1, 1);
    stepRoom(room);
    expect(Math.hypot(p.x - x0, p.y - y0)).toBeCloseTo(SPEED * DT, 10);
  });

  it("stops on release and rejects invalid or unknown input", () => {
    const room = createRoom();
    const p = addPlayer(room, "p_1");
    setDirection(room, "p_1", 1, 0);
    stepRoom(room);
    const moved = p.x;
    setDirection(room, "p_1", 0, 0);
    stepRoom(room);
    expect(p.x).toBe(moved);

    expect(setDirection(room, "p_1", Number.NaN, 0)).toBe(false);
    expect(setDirection(room, "p_1", Number.POSITIVE_INFINITY, 0)).toBe(false);
    expect(setDirection(room, "p_2", 1, 0)).toBe(false);
  });
});
