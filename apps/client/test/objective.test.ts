import { describe, expect, it } from "vitest";
import { objectiveFor, inBeacon, type ObjectiveInput } from "../src/objective";

/** A spar room with 15 seconds left (300 ticks at 20 Hz). */
const base: ObjectiveInput = { activity: "spar", endsAtTick: 1200, tick: 900, hz: 20, enemies: [] };

const enemy = (id: string, kind: string, hp = 10, maxHp = 10) => ({ id, kind, hp, maxHp });

describe("objectiveFor presence", () => {
  it("shows nothing in the hub", () => {
    expect(objectiveFor({ ...base, activity: undefined })).toBeUndefined();
  });

  it("treats an empty activity name as the hub", () => {
    expect(objectiveFor({ ...base, activity: "" })).toBeUndefined();
  });

  it("shows nothing when the tick or the end is missing", () => {
    expect(objectiveFor({ ...base, tick: undefined })).toBeUndefined();
    expect(objectiveFor({ ...base, endsAtTick: undefined })).toBeUndefined();
  });

  it("shows nothing for a tick rate that cannot make a clock", () => {
    expect(objectiveFor({ ...base, hz: 0 })).toBeUndefined();
    expect(objectiveFor({ ...base, hz: Number.NaN })).toBeUndefined();
  });
});

describe("objectiveFor clock", () => {
  it("counts down from the end tick", () => {
    expect(objectiveFor(base)?.clock).toBe("0:15");
    expect(objectiveFor({ ...base, tick: 1200 })?.clock).toBe("0:00");
  });

  it("clamps at zero once the end has passed", () => {
    expect(objectiveFor({ ...base, tick: 1500 })?.clock).toBe("0:00");
  });

  it("rounds a partial second up, like the HUD clock", () => {
    expect(objectiveFor({ ...base, tick: 1199 })?.clock).toBe("0:01"); // 0.05s
    expect(objectiveFor({ ...base, tick: 899 })?.clock).toBe("0:16"); // 15.05s
    expect(objectiveFor({ ...base, endsAtTick: 2580 })?.clock).toBe("1:24"); // 84s
  });
});

describe("objectiveFor spar", () => {
  it("asks for the beacon", () => {
    expect(objectiveFor(base)).toEqual({ mode: "Spar", clock: "0:15", detail: "Hold the beacon" });
  });

  it("says whether the player is holding it", () => {
    expect(objectiveFor({ ...base, inBeacon: true })?.detail).toBe("Hold the beacon · holding");
    expect(objectiveFor({ ...base, inBeacon: false })?.detail).toBe("Hold the beacon · outside");
  });
});

describe("objectiveFor dungeon", () => {
  const dungeon: ObjectiveInput = { ...base, activity: "dungeon" };

  it("counts the enemies left, plural", () => {
    const enemies = [enemy("e1", "grunt"), enemy("e2", "grunt"), enemy("e3", "grunt")];
    expect(objectiveFor({ ...dungeon, enemies })).toEqual({ mode: "Dungeon", clock: "0:15", detail: "3 enemies left" });
  });

  it("uses the singular for one enemy", () => {
    expect(objectiveFor({ ...dungeon, enemies: [enemy("e1", "grunt")] })?.detail).toBe("1 enemy left");
  });

  it("marks a cleared dungeon", () => {
    expect(objectiveFor({ ...dungeon, enemies: [] })?.detail).toBe("0 enemies left · cleared");
  });

  it("shows the first warden's health", () => {
    const enemies = [enemy("e1", "grunt"), enemy("w1", "warden", 40, 60), enemy("w2", "warden", 1, 2)];
    expect(objectiveFor({ ...dungeon, enemies })?.detail).toBe("3 enemies left · Warden 40/60");
  });

  it("never shows more health than the pool, and never hides hp behind a bad ceiling", () => {
    expect(objectiveFor({ ...dungeon, enemies: [enemy("w1", "warden", 30, 0)] })?.detail).toBe("1 enemy left · Warden 30/30");
    expect(objectiveFor({ ...dungeon, enemies: [enemy("w1", "warden", 90, 40)] })?.detail).toBe("1 enemy left · Warden 40/40");
    expect(objectiveFor({ ...dungeon, enemies: [enemy("w1", "warden", -5, 40)] })?.detail).toBe("1 enemy left · Warden 0/40");
  });
});

describe("inBeacon", () => {
  const beacon = { x: 100, y: 100, radius: 40 };

  it("is true only inside the radius, and false for a downed player", () => {
    expect(inBeacon({ x: 120, y: 100, hp: 10 }, beacon)).toBe(true);
    expect(inBeacon({ x: 141, y: 100, hp: 10 }, beacon)).toBe(false);
    // Downed players are not scored by the server, so they hold nothing.
    expect(inBeacon({ x: 100, y: 100, hp: 0 }, beacon)).toBe(false);
  });

  it("stays unknown when the player or the beacon is missing", () => {
    expect(inBeacon(undefined, beacon)).toBeUndefined();
    expect(inBeacon({ x: 100, y: 100, hp: 10 }, undefined)).toBeUndefined();
  });
});

describe("objectiveFor other kinds", () => {
  it("capitalises the kind and shows no detail", () => {
    expect(objectiveFor({ ...base, activity: "raid" })).toEqual({ mode: "Raid", clock: "0:15", detail: "" });
  });
});
