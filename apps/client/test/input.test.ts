import { describe, expect, it } from "vitest";
import { Keyboard, shouldSendInput } from "../src/input";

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

type Listener = (event: { key?: string }) => void;

class FakeEventTarget {
  private listeners = new Map<string, Listener[]>();

  addEventListener(type: string, fn: Listener): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }

  dispatch(type: string, event: { key?: string } = {}): void {
    for (const fn of this.listeners.get(type) ?? []) fn(event);
  }
}

class FakeDocument extends FakeEventTarget {
  visibilityState: DocumentVisibilityState = "visible";
}

function fakeKeyboard() {
  const win = new FakeEventTarget();
  const doc = new FakeDocument();
  const keyboard = new Keyboard(win as unknown as Window, doc as unknown as Pick<Document, "addEventListener" | "visibilityState">);
  return { win, doc, keyboard };
}

describe("Keyboard held-key lifecycle", () => {
  it("tracks held keys and releases them on keyup", () => {
    const { win, keyboard } = fakeKeyboard();
    win.dispatch("keydown", { key: "ArrowRight" });
    expect(keyboard.dx()).toBe(1);
    win.dispatch("keyup", { key: "ArrowRight" });
    expect(keyboard.dx()).toBe(0);
  });

  it("clears held keys on blur and pagehide (keyup may land elsewhere)", () => {
    const { win, keyboard } = fakeKeyboard();
    win.dispatch("keydown", { key: "d" });
    win.dispatch("blur");
    expect(keyboard.dx()).toBe(0);

    win.dispatch("keydown", { key: "s" });
    expect(keyboard.dy()).toBe(1);
    win.dispatch("pagehide");
    expect(keyboard.dy()).toBe(0);
  });

  it("clears held keys when the tab hides, but not when it shows again", () => {
    const { win, doc, keyboard } = fakeKeyboard();
    win.dispatch("keydown", { key: "ArrowDown" });
    doc.visibilityState = "visible";
    doc.dispatch("visibilitychange");
    expect(keyboard.dy()).toBe(1);

    doc.visibilityState = "hidden";
    doc.dispatch("visibilitychange");
    expect(keyboard.dy()).toBe(0);
  });

  it("clear() forgets every held key on demand (host pause)", () => {
    const { win, keyboard } = fakeKeyboard();
    win.dispatch("keydown", { key: "ArrowLeft" });
    keyboard.clear();
    expect(keyboard.dx()).toBe(0);
  });
});
