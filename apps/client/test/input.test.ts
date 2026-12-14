import { describe, expect, it } from "vitest";
import { shouldSendInput } from "../src/input";

describe("input send policy", () => {
  it("sends a direction change, including the release", () => {
    expect(shouldSendInput(0, 0, 1, 0)).toBe(true);
    expect(shouldSendInput(0, -1, 0, 0)).toBe(true);
    expect(shouldSendInput(1, 1, 1, 0)).toBe(true);
  });

  it("keeps resending while moving so a lost release cannot strand the player", () => {
    expect(shouldSendInput(1, 0, 1, 0)).toBe(true);
  });

  it("stays quiet when nothing changed and nothing is held", () => {
    expect(shouldSendInput(0, 0, 0, 0)).toBe(false);
  });
});
