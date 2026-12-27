import { describe, expect, it } from "vitest";
import { ARENA, DT, PLAYER_RADIUS, SPEED, addPlayer, createRoom, normalizeDirection, removePlayer, setDirection, snapshot, stepRoom } from "../src";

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

  it("adds a player idempotently: no position reset, no extra spawn slot", () => {
    const room = createRoom();
    const first = addPlayer(room, "p_1");
    first.x = 123;
    const again = addPlayer(room, "p_1");
    expect(again).toBe(first);
    expect(again.x).toBe(123);
    expect(room.nextSlot).toBe(1);
    expect(room.players.size).toBe(1);
  });

  it("normalises huge finite directions instead of collapsing them to (0, 0)", () => {
    const room = createRoom();
    const p = addPlayer(room, "p_1");
    const x0 = p.x;
    // hypot(1.5e308, 1.5e308) overflows to Infinity; dx/Infinity would be 0.
    expect(setDirection(room, "p_1", 1.5e308, 1.5e308)).toBe(true);
    expect(p.dirX).toBeCloseTo(Math.SQRT1_2);
    expect(p.dirY).toBeCloseTo(Math.SQRT1_2);
    stepRoom(room);
    expect(p.x).toBeGreaterThan(x0);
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

  it("removes a player without rewinding the spawn slot counter", () => {
    const room = createRoom();
    const first = addPlayer(room, "p_1");
    const second = addPlayer(room, "p_2");
    removePlayer(room, "p_1");
    expect(room.players.has("p_1")).toBe(false);
    expect(room.players.get("p_2")).toBe(second);
    expect(room.nextSlot).toBe(2);

    const third = addPlayer(room, "p_3");
    expect(third.slot).toBe(2);
    expect(third.slot).not.toBe(first.slot);
    expect(room.players.size).toBe(2);

    removePlayer(room, "p_missing"); // removing an absent id is a no-op
    expect(room.players.size).toBe(2);
    stepRoom(room);
    expect(room.players.size).toBe(2);
  });

  it("normalises directions to at most unit length and rejects non-finite ones", () => {
    expect(normalizeDirection(0, 0)).toEqual({ x: 0, y: 0 });
    expect(normalizeDirection(0.3, 0.4)).toEqual({ x: 0.3, y: 0.4 });
    const diagonal = normalizeDirection(3, 4);
    expect(diagonal?.x).toBeCloseTo(0.6);
    expect(diagonal?.y).toBeCloseTo(0.8);
    expect(normalizeDirection(Number.NaN, 0)).toBeUndefined();
    expect(normalizeDirection(0, Number.NaN)).toBeUndefined();
    expect(normalizeDirection(Number.POSITIVE_INFINITY, 0)).toBeUndefined();
    expect(normalizeDirection(0, Number.NEGATIVE_INFINITY)).toBeUndefined();
  });
});
