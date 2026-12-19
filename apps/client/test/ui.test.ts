import { describe, expect, it } from "vitest";
import { chatAuthor, groupLabel } from "../src/ui";

describe("chatAuthor", () => {
  it("marks your own lines and leaves other players' ids alone", () => {
    expect(chatAuthor("p_2", "p_1")).toBe("p_2");
    expect(chatAuthor("p_1", "p_1")).toBe("you");
    expect(chatAuthor("p_1", undefined)).toBe("p_1");
  });
});

describe("groupLabel", () => {
  it("names your group by its other members, sorted", () => {
    expect(groupLabel([["bot_1", "p_1"]], "p_1")).toBe("Group: bot_1");
    expect(groupLabel([["p_2", "p_1", "bot_1"]], "p_1")).toBe("Group: bot_1, p_2");
  });

  it("is undefined when you are not grouped", () => {
    expect(groupLabel([], "p_1")).toBeUndefined();
    expect(groupLabel([["bot_1", "p_2"]], "p_1")).toBeUndefined();
    expect(groupLabel([["p_1"]], "p_1")).toBeUndefined(); // a group of one is no group
    expect(groupLabel([["bot_1", "p_1"]], undefined)).toBeUndefined();
  });

  it("finds the one group that holds you among several", () => {
    expect(
      groupLabel(
        [
          ["p_2", "p_3"],
          ["bot_1", "p_1"],
        ],
        "p_1",
      ),
    ).toBe("Group: bot_1");
  });
});
