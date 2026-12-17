import { describe, expect, it } from "vitest";
import { formatClock } from "../src/ui";

describe("formatClock", () => {
  it("formats m:ss with a fixed two-digit second", () => {
    expect(formatClock(0)).toBe("0:00");
    expect(formatClock(9)).toBe("0:09");
    expect(formatClock(84)).toBe("1:24");
    expect(formatClock(599.2)).toBe("10:00"); // ceil: the last partial second shows
    expect(formatClock(3599)).toBe("59:59");
  });

  it("never shows negative time", () => {
    expect(formatClock(-5)).toBe("0:00");
  });
});
