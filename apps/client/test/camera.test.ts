import { describe, expect, it } from "vitest";
import { cameraDistance } from "../src/camera";

const FOV = 55;
const Y = 1150;
const Z = 520;
const HALF = 500;
const BASE = Math.hypot(Y, Z);

describe("camera distance", () => {
  it("keeps the base framing for square and wide viewports", () => {
    expect(cameraDistance(1, FOV, Y, Z, HALF)).toBe(BASE);
    expect(cameraDistance(2, FOV, Y, Z, HALF)).toBe(BASE);
  });

  it("backs off in portrait until the near arena corner fits the horizontal view", () => {
    for (const aspect of [0.8, 0.5, 0.3]) {
      const d = cameraDistance(aspect, FOV, Y, Z, HALF);
      expect(d).toBeGreaterThan(BASE);
      const depth = d - (Z / BASE) * HALF; // depth of the near edge
      const halfWidth = Math.tan((FOV * Math.PI) / 360) * aspect * depth;
      expect(halfWidth).toBeGreaterThanOrEqual(HALF);
    }
  });

  it("gets farther as the viewport narrows", () => {
    expect(cameraDistance(0.3, FOV, Y, Z, HALF)).toBeGreaterThan(cameraDistance(0.6, FOV, Y, Z, HALF));
  });

  it("falls back to a usable aspect instead of returning NaN", () => {
    expect(cameraDistance(0, FOV, Y, Z, HALF)).toBe(BASE);
    expect(cameraDistance(Number.NaN, FOV, Y, Z, HALF)).toBe(BASE);
    expect(cameraDistance(Number.POSITIVE_INFINITY, FOV, Y, Z, HALF)).toBe(BASE);
  });
});
