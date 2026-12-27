import { describe, expect, it } from "vitest";
import { ZOOM_MAX, ZOOM_MIN, clampZoom, inputAllowed, intentFor, intentForEvent, isModifiedKey, isTextEntry, nextZoom } from "../src/controls";

describe("intent map", () => {
  it("maps the documented keys and nothing else", () => {
    expect(intentFor(" ")).toBeUndefined(); // no Space attack: it activates focused buttons (see controls.ts)
    expect(intentFor("W")).toBeUndefined(); // movement is the Keyboard's, not an intent
    expect(intentFor("f")).toBe("attack");
    expect(intentFor("F")).toBe("attack");
    expect(intentFor("p")).toBe("pause");
    expect(intentFor("P")).toBe("pause");
    expect(intentFor("1")).toBe("skill1");
    expect(intentFor("4")).toBe("skill4");
    expect(intentFor("+")).toBe("zoomIn");
    expect(intentFor("=")).toBe("zoomIn");
    expect(intentFor("-")).toBe("zoomOut");
    expect(intentFor("w")).toBeUndefined(); // movement is the Keyboard's, not an intent
  });

  it("resolves events by physical code with a key fallback, and ignores modified shortcuts", () => {
    expect(intentForEvent({ key: "f", code: "KeyF" })).toBe("attack");
    expect(intentForEvent({ key: "z", code: "KeyF" })).toBe("attack"); // layout-independent
    expect(intentForEvent({ key: "p", code: "KeyP" })).toBe("pause");
    expect(intentForEvent({ key: "p", code: "KeyP", ctrlKey: true })).toBeUndefined(); // Ctrl+P stays browser print
    expect(intentForEvent({ key: "+", code: "Equal", metaKey: true })).toBeUndefined();
    expect(intentForEvent({ key: "+", code: "Equal", altKey: true })).toBeUndefined();
    expect(intentForEvent({ key: "+", code: "NumpadAdd" })).toBe("zoomIn");
    expect(intentForEvent({ key: "-", code: "NumpadSubtract" })).toBe("zoomOut");
    expect(intentForEvent({ key: "w", code: "KeyW" })).toBeUndefined();
    expect(isModifiedKey({ ctrlKey: true })).toBe(true);
    expect(isModifiedKey({ metaKey: true })).toBe(true);
    expect(isModifiedKey({ altKey: true })).toBe(true);
    expect(isModifiedKey({})).toBe(false);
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

describe("keyboard ownership", () => {
  it("text entry owns movement and game keys", () => {
    for (const tag of ["INPUT", "SELECT", "TEXTAREA"]) expect(isTextEntry(tag)).toBe(true);
    expect(isTextEntry("BUTTON")).toBe(false); // still lets WASD move after a click
    expect(isTextEntry("CANVAS")).toBe(false);
    expect(isTextEntry(undefined)).toBe(false);
  });
});

describe("inputAllowed", () => {
  it("allows gameplay only after Play, outside pause and while the session owns the character", () => {
    expect(inputAllowed({ entered: true, paused: false, sessionReplaced: false })).toBe(true);
    expect(inputAllowed({ entered: false, paused: false, sessionReplaced: false })).toBe(false);
    expect(inputAllowed({ entered: true, paused: true, sessionReplaced: false })).toBe(false);
    expect(inputAllowed({ entered: true, paused: false, sessionReplaced: true })).toBe(false);
  });
});
