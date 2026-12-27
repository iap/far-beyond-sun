import { describe, expect, it } from "vitest";
import { GamepadInput, Keyboard, PointerStick, STICK_RADIUS, shouldSendInput, type PadState } from "../src/input";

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

type Listener = (event: never) => void;

class FakeEventTarget {
  private listeners = new Map<string, Array<{ fn: Listener; signal?: AbortSignal }>>();

  addEventListener(type: string, fn: Listener, options?: { signal?: AbortSignal }): void {
    const list = this.listeners.get(type) ?? [];
    list.push({ fn, signal: options?.signal });
    this.listeners.set(type, list);
  }

  dispatch(type: string, event: unknown = {}): void {
    for (const { fn, signal } of this.listeners.get(type) ?? []) if (!signal?.aborted) fn(event as never);
  }
}

class FakeDocument extends FakeEventTarget {
  visibilityState: DocumentVisibilityState = "visible";
  activeElement: unknown = null;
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

  it("reads the physical code first so AZERTY still moves with WASD", () => {
    const { win, keyboard } = fakeKeyboard();
    win.dispatch("keydown", { key: "z", code: "KeyW" }); // AZERTY: the W key reports key 'z'
    expect(keyboard.dy()).toBe(-1);
    win.dispatch("keyup", { key: "z", code: "KeyW" });
    expect(keyboard.dy()).toBe(0);
    win.dispatch("keydown", { key: "q", code: "KeyA" }); // AZERTY A key
    expect(keyboard.dx()).toBe(-1);
  });

  it("ignores movement while Ctrl, Meta or Alt is held", () => {
    const { win, keyboard } = fakeKeyboard();
    win.dispatch("keydown", { key: "ArrowRight", code: "ArrowRight", ctrlKey: true });
    expect(keyboard.dx()).toBe(0);
    win.dispatch("keydown", { key: "ArrowRight", code: "ArrowRight", metaKey: true });
    expect(keyboard.dx()).toBe(0);
    win.dispatch("keydown", { key: "ArrowRight", code: "ArrowRight", altKey: true });
    expect(keyboard.dx()).toBe(0);
    win.dispatch("keydown", { key: "ArrowRight", code: "ArrowRight" });
    expect(keyboard.dx()).toBe(1);
    win.dispatch("keyup", { key: "ArrowRight", code: "ArrowRight" });
    expect(keyboard.dx()).toBe(0);
  });

  it("releases a held movement key even when a modifier is held at keyup", () => {
    const { win, keyboard } = fakeKeyboard();
    win.dispatch("keydown", { key: "ArrowRight", code: "ArrowRight" });
    expect(keyboard.dx()).toBe(1);
    // Pressing Ctrl after the movement key and releasing the movement key
    // first must still stop the character (no stuck input).
    win.dispatch("keyup", { key: "ArrowRight", code: "ArrowRight", ctrlKey: true });
    expect(keyboard.dx()).toBe(0);

    win.dispatch("keydown", { key: "d", code: "KeyD" });
    expect(keyboard.dx()).toBe(1);
    win.dispatch("keyup", { key: "d", code: "KeyD", altKey: true });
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

  it("dispose stops listening, so a hot reload cannot double-apply input", () => {
    const { win, keyboard } = fakeKeyboard();
    win.dispatch("keydown", { key: "ArrowRight" });
    expect(keyboard.dx()).toBe(1);
    keyboard.dispose();
    expect(keyboard.dx()).toBe(0);
    win.dispatch("keydown", { key: "ArrowRight" }); // the aborted listener does not run
    expect(keyboard.dx()).toBe(0);
  });
});

function fakeStick() {
  const target = new FakeEventTarget();
  const win = new FakeEventTarget();
  const doc = new FakeDocument();
  const stick = new PointerStick(
    target as unknown as HTMLElement,
    win as unknown as Window,
    doc as unknown as Pick<Document, "addEventListener" | "visibilityState" | "activeElement">,
  );
  return { target, win, doc, stick };
}

const pointer = (fields: Record<string, unknown>) => ({ preventDefault: () => {}, button: 0, pointerId: 1, ...fields });

describe("PointerStick", () => {
  it("maps a drag to an analog direction, clamped at the stick radius", () => {
    const { target, stick } = fakeStick();
    target.dispatch("pointerdown", pointer({ clientX: 100, clientY: 100 }));
    expect(stick.active()).toBe(true);
    expect([stick.dx(), stick.dy()]).toEqual([0, 0]);

    target.dispatch("pointermove", pointer({ clientX: 124, clientY: 100 }));
    expect(stick.dx()).toBeCloseTo(24 / STICK_RADIUS);
    expect(stick.dy()).toBe(0);

    target.dispatch("pointermove", pointer({ clientX: 100 + 480, clientY: 100 })); // far past the radius
    expect(stick.dx()).toBe(1);
    expect(stick.dy()).toBe(0);

    target.dispatch("pointermove", pointer({ clientX: 100 + 48, clientY: 100 + 48 })); // diagonal clamps to unit
    expect(Math.hypot(stick.dx(), stick.dy())).toBeCloseTo(1);
    expect(stick.dx()).toBeCloseTo(Math.SQRT1_2);
  });

  it("releases on pointerup, pointercancel, blur and hidden", () => {
    const cases: Array<(ctx: ReturnType<typeof fakeStick>) => void> = [
      ({ target }) => target.dispatch("pointerup", pointer({})),
      ({ target }) => target.dispatch("pointercancel", pointer({})),
      ({ win }) => win.dispatch("blur"),
      ({ doc }) => {
        doc.visibilityState = "hidden";
        doc.dispatch("visibilitychange");
      },
    ];
    for (const release of cases) {
      const ctx = fakeStick();
      ctx.target.dispatch("pointerdown", pointer({ clientX: 10, clientY: 10 }));
      ctx.target.dispatch("pointermove", pointer({ clientX: 40, clientY: 10 }));
      expect(ctx.stick.dx()).toBeGreaterThan(0);
      release(ctx);
      expect(ctx.stick.active()).toBe(false);
      expect([ctx.stick.dx(), ctx.stick.dy()]).toEqual([0, 0]);
    }
  });

  it("reports a tap (no drag) but not a drag, with the release point", () => {
    const taps: Array<[number, number]> = [];
    const target = new FakeEventTarget();
    const win = new FakeEventTarget();
    const doc = new FakeDocument();
    new PointerStick(
      target as unknown as HTMLElement,
      win as unknown as Window,
      doc as unknown as Pick<Document, "addEventListener" | "visibilityState" | "activeElement">,
      (x, y) => taps.push([x, y]),
    );
    target.dispatch("pointerdown", pointer({ clientX: 10, clientY: 10 }));
    target.dispatch("pointerup", pointer({ clientX: 12, clientY: 11 }));
    expect(taps).toEqual([[12, 11]]);

    target.dispatch("pointerdown", pointer({ clientX: 10, clientY: 10 }));
    target.dispatch("pointermove", pointer({ clientX: 40, clientY: 10 }));
    target.dispatch("pointerup", pointer({ clientX: 40, clientY: 10 }));
    expect(taps).toHaveLength(1); // a drag is movement, not an attack

    target.dispatch("pointerdown", pointer({ clientX: 10, clientY: 10 }));
    target.dispatch("pointercancel", pointer({ clientX: 10, clientY: 10 }));
    expect(taps).toHaveLength(1); // a cancelled pointer never taps
  });

  it("tells a hold (attack) from a drag (move)", () => {
    const { target, stick } = fakeStick();
    target.dispatch("pointerdown", pointer({ clientX: 10, clientY: 10 }));
    expect(stick.holding()).toBe(true);
    expect(stick.dragged()).toBe(false);
    target.dispatch("pointermove", pointer({ clientX: 14, clientY: 12 })); // inside the tap slop
    expect(stick.holding()).toBe(true);
    target.dispatch("pointermove", pointer({ clientX: 20, clientY: 10 })); // jitter: past the tap slop, inside the hold slop
    expect(stick.holding()).toBe(true);
    expect(stick.dragged()).toBe(false);
    target.dispatch("pointermove", pointer({ clientX: 40, clientY: 10 })); // past the hold slop
    expect(stick.dragged()).toBe(true);
    expect(stick.holding()).toBe(false);
    target.dispatch("pointerup", pointer({}));
    expect(stick.holding()).toBe(false);
    expect(stick.dragged()).toBe(false);
  });

  it("keeps the first pointer and ignores a second one or a right-click", () => {
    const { target, stick } = fakeStick();
    target.dispatch("pointerdown", pointer({ pointerId: 7, clientX: 0, clientY: 0 }));
    target.dispatch("pointerdown", pointer({ pointerId: 8, clientX: 50, clientY: 50 }));
    target.dispatch("pointermove", pointer({ pointerId: 8, clientX: 96, clientY: 0 })); // not the owner
    expect(stick.dx()).toBe(0);
    target.dispatch("pointermove", pointer({ pointerId: 7, clientX: 48, clientY: 0 }));
    expect(stick.dx()).toBe(1);

    const rightClick = fakeStick();
    rightClick.target.dispatch("pointerdown", pointer({ button: 2 }));
    expect(rightClick.stick.active()).toBe(false);
  });

  it("dispose releases the pointer and stops listening", () => {
    const { target, stick } = fakeStick();
    target.dispatch("pointerdown", pointer({ clientX: 10, clientY: 10 }));
    target.dispatch("pointermove", pointer({ clientX: 40, clientY: 10 }));
    expect(stick.dx()).toBeGreaterThan(0);
    stick.dispose();
    expect(stick.active()).toBe(false);
    target.dispatch("pointerdown", pointer({ clientX: 10, clientY: 10 }));
    expect(stick.active()).toBe(false);
  });

  it("gives the mouse to the stick too: drag moves, a held press attacks (field model)", () => {
    // Deliberate divergence from the activity line, which reserved the mouse
    // for its desktop controls (Space attack + wheel zoom): the field line
    // dropped Space and made the held left button the attack, so the mouse
    // must own the stick on desktop as touch does on mobile.
    const { target, stick } = fakeStick();
    target.dispatch("pointerdown", pointer({ pointerType: "mouse", clientX: 10, clientY: 10 }));
    expect(stick.active()).toBe(true);
    expect(stick.holding()).toBe(true); // a held press is an attack hold until dragged
  });

  it("blurs a focused form control or button on pointerdown so the keyboard returns to the game", () => {
    for (const tagName of ["INPUT", "TEXTAREA", "SELECT", "BUTTON"]) {
      const { target, doc } = fakeStick();
      let blurred = 0;
      doc.activeElement = {
        tagName,
        blur: () => {
          blurred += 1;
        },
      };
      target.dispatch("pointerdown", pointer({ clientX: 10, clientY: 10 }));
      expect(blurred).toBe(1);
    }
    // A non-form active element is left alone.
    const { target, doc } = fakeStick();
    let blurred = 0;
    doc.activeElement = {
      tagName: "CANVAS",
      blur: () => {
        blurred += 1;
      },
    };
    target.dispatch("pointerdown", pointer({ clientX: 10, clientY: 10 }));
    expect(blurred).toBe(0);
  });
});

function pad(over: { axes?: number[]; pressed?: number[] } = {}): PadState {
  const pressed = new Set(over.pressed ?? []);
  return {
    axes: over.axes ?? [0, 0],
    buttons: Array.from({ length: 16 }, (_, i) => ({ pressed: pressed.has(i) })),
  };
}

describe("GamepadInput", () => {
  it("reads nothing without a pad, and survives a missing or throwing API", () => {
    expect(new GamepadInput(() => [null]).poll()).toEqual({ dx: 0, dy: 0 });
    const throwing = new GamepadInput(() => {
      throw new Error("no gamepad api");
    });
    expect(throwing.poll()).toEqual({ dx: 0, dy: 0 });
  });

  it("applies a radial deadzone and rescales the first movement past it", () => {
    let state = pad({ axes: [0.1, 0.1] }); // inside the deadzone
    const input = new GamepadInput(() => [state]);
    expect(input.poll()).toEqual({ dx: 0, dy: 0 });

    state = pad({ axes: [1, 0] });
    expect(input.poll()).toEqual({ dx: 1, dy: 0 });

    state = pad({ axes: [0.575, 0] }); // half past the deadzone: (0.575-0.15)/0.85
    expect(input.poll().dx).toBeCloseTo(0.5);
  });

  it("clamps a diagonal to unit length", () => {
    const input = new GamepadInput(() => [pad({ axes: [1, 1] })]);
    const { dx, dy } = input.poll();
    expect(Math.hypot(dx, dy)).toBeCloseTo(1);
    expect(dx).toBeCloseTo(Math.SQRT1_2);
  });

  it("adds D-pad buttons to the stick", () => {
    expect(new GamepadInput(() => [pad({ pressed: [14] })]).poll()).toEqual({ dx: -1, dy: 0 }); // left
    const diagonal = new GamepadInput(() => [pad({ pressed: [12, 15] })]).poll(); // up + right
    expect(diagonal.dx).toBeCloseTo(Math.SQRT1_2);
    expect(diagonal.dy).toBeCloseTo(-Math.SQRT1_2);
  });

  it("reports the A button as attack, released with the button or the pad", () => {
    let state: PadState | null = pad({ pressed: [0] });
    const input = new GamepadInput(() => [state]);
    input.poll();
    expect(input.attacking()).toBe(true);

    state = pad({});
    input.poll();
    expect(input.attacking()).toBe(false);

    state = pad({ pressed: [0] });
    input.poll();
    expect(input.attacking()).toBe(true);
    state = null; // pad disconnected
    input.poll();
    expect(input.attacking()).toBe(false);
  });
});
