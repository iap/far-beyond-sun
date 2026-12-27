import { describe, expect, it } from "vitest";
import { ATTACK_COOLDOWN_MS, ZOOM_MAX, ZOOM_MIN, clampZoom, inputAllowed, intentFor, isTextEntry, nextZoom, ownsSpace, shouldAttack } from "../src/controls";

describe("intent map", () => {
  it("maps the documented keys and nothing else", () => {
    expect(intentFor(" ")).toBe("attack");
    expect(intentFor("W")).toBeUndefined(); // movement is the Keyboard's, not an intent
    expect(intentFor("p")).toBe("pause");
    expect(intentFor("P")).toBe("pause");
    expect(intentFor("1")).toBe("skill1");
    expect(intentFor("4")).toBe("skill4");
    expect(intentFor("+")).toBe("zoomIn");
    expect(intentFor("=")).toBe("zoomIn");
    expect(intentFor("-")).toBe("zoomOut");
    expect(intentFor("w")).toBeUndefined(); // movement is the Keyboard's, not an intent
  });

  it("does not answer Object.prototype members", () => {
    expect(intentFor("__proto__")).toBeUndefined();
    expect(intentFor("constructor")).toBeUndefined();
    expect(intentFor("toString")).toBeUndefined();
  });
});

describe("zoom", () => {
  it("clamps to the documented range and rejects nonsense", () => {
    expect(clampZoom(1)).toBe(1);
    expect(clampZoom(0.1)).toBe(ZOOM_MIN);
    expect(clampZoom(9)).toBe(ZOOM_MAX);
    expect(clampZoom(Number.NaN)).toBe(1);
    expect(clampZoom(Number.POSITIVE_INFINITY)).toBe(1);
  });

  it("steps one notch per wheel direction and stops at the bounds", () => {
    expect(nextZoom(1, -1)).toBeCloseTo(1.1);
    expect(nextZoom(1, 1)).toBeCloseTo(0.9);
    expect(nextZoom(1, 0)).toBe(1); // a horizontal or idle wheel does nothing
    expect(nextZoom(Number.NaN, -1)).toBeCloseTo(1.1); // a bad value clamps to 1 first, then the notch applies
    expect(nextZoom(ZOOM_MAX, -1)).toBe(ZOOM_MAX);
    expect(nextZoom(ZOOM_MIN, 1)).toBe(ZOOM_MIN);
  });
});

describe("attack gating", () => {
  it("only when held and past the cooldown", () => {
    expect(shouldAttack(false, 1000, 0)).toBe(false);
    expect(shouldAttack(true, 1000, 900)).toBe(false);
    expect(shouldAttack(true, 1000, 1000 - ATTACK_COOLDOWN_MS)).toBe(true);
    expect(shouldAttack(true, 1000, 0)).toBe(true);
  });
});

describe("keyboard ownership", () => {
  it("text entry owns movement keys, and Space also belongs to a focused button", () => {
    for (const tag of ["INPUT", "SELECT", "TEXTAREA"]) {
      expect(isTextEntry(tag)).toBe(true);
      expect(ownsSpace(tag)).toBe(true);
    }
    expect(isTextEntry("BUTTON")).toBe(false); // still lets WASD move after a click
    expect(ownsSpace("BUTTON")).toBe(true); // Space activates it
    expect(isTextEntry("CANVAS")).toBe(false);
    expect(ownsSpace(undefined)).toBe(false);
  });
});

describe("gameplay input gate", () => {
  it("allows input only after Enter, outside pause and with a live session", () => {
    expect(inputAllowed({ entered: false, paused: false, sessionReplaced: false })).toBe(false);
    expect(inputAllowed({ entered: true, paused: false, sessionReplaced: false })).toBe(true);
    expect(inputAllowed({ entered: true, paused: true, sessionReplaced: false })).toBe(false);
    expect(inputAllowed({ entered: true, paused: false, sessionReplaced: true })).toBe(false);
  });
});
