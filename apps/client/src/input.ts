/**
 * Whether this frame's direction must be sent to the server.
 *
 * A change must always be sent - including the release to (0, 0) - or the
 * server keeps the last direction and the player never stops. While moving the
 * direction is resent, so a release lost during a reconnect cannot strand the
 * player either.
 */
export function shouldSendInput(dx: number, dy: number, lastDx: number, lastDy: number): boolean {
  return dx !== lastDx || dy !== lastDy || dx !== 0 || dy !== 0;
}

/** Physical movement keys -> the same tokens the logical-key fallback uses. */
const MOVE_CODES: Readonly<Record<string, string>> = {
  KeyW: "w",
  KeyA: "a",
  KeyS: "s",
  KeyD: "d",
  ArrowUp: "arrowup",
  ArrowLeft: "arrowleft",
  ArrowDown: "arrowdown",
  ArrowRight: "arrowright",
};

interface KeyboardEventLike {
  key?: string;
  code?: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
}

function movementToken(event: KeyboardEventLike): string | undefined {
  if (typeof event.code === "string" && Object.hasOwn(MOVE_CODES, event.code)) return MOVE_CODES[event.code];
  if (typeof event.key === "string" && event.key.length > 0) return event.key.toLowerCase();
  return undefined;
}

function modified(event: KeyboardEventLike): boolean {
  return event.ctrlKey === true || event.metaKey === true || event.altKey === true;
}

/**
 * Held-key state sampled once per frame; the caller decides when to send.
 *
 * Keys are read by physical `code` first (KeyW/KeyA/KeyS/KeyD, arrows) with
 * `event.key` as the fallback, so a non-QWERTY layout still moves where the
 * player sees WASD. Ctrl/Meta/Alt combinations are ignored entirely: browser
 * shortcuts (Ctrl+P, Ctrl+Arrow) must never move the character or stick.
 *
 * A keyup delivered while the tab is hidden, the window blurred, or the host
 * paused lands nowhere, so the held set is dropped on blur, pagehide and
 * visibility-to-hidden as well — a phantom held key must never resurrect on
 * return. Callers additionally `clear()` on host pause.
 */
export class Keyboard {
  private readonly keys = new Set<string>();
  private readonly listeners = new AbortController();

  constructor(target: Window, doc: Pick<Document, "addEventListener" | "visibilityState"> = document) {
    const { signal } = this.listeners;
    target.addEventListener(
      "keydown",
      (e) => {
        if (modified(e)) return;
        const token = movementToken(e);
        if (token !== undefined) this.keys.add(token);
      },
      { signal },
    );
    target.addEventListener(
      "keyup",
      (e) => {
        // No modifier guard here: a movement key pressed plainly and then
        // released while Ctrl/Meta/Alt is held must still leave the held set,
        // or the character would keep moving until a blur or pause.
        const token = movementToken(e);
        if (token !== undefined) this.keys.delete(token);
      },
      { signal },
    );
    target.addEventListener("blur", () => this.clear(), { signal });
    target.addEventListener("pagehide", () => this.clear(), { signal });
    doc.addEventListener(
      "visibilitychange",
      () => {
        if (doc.visibilityState === "hidden") this.clear();
      },
      { signal },
    );
  }

  /** Stop listening (hot reload, teardown): an aborted listener is removed by the browser. */
  dispose(): void {
    this.listeners.abort();
    this.keys.clear();
  }

  /** Forget every held key (blur/pagehide/hidden, host pause, caller reset). */
  clear(): void {
    this.keys.clear();
  }

  dx(): number {
    const right = this.keys.has("arrowright") || this.keys.has("d") ? 1 : 0;
    const left = this.keys.has("arrowleft") || this.keys.has("a") ? 1 : 0;
    return right - left;
  }

  dy(): number {
    const down = this.keys.has("arrowdown") || this.keys.has("s") ? 1 : 0;
    const up = this.keys.has("arrowup") || this.keys.has("w") ? 1 : 0;
    return down - up;
  }
}

/** Form controls that own the keyboard while focused: a canvas press releases them. */
const FOCUSABLE_TAGS = new Set(["INPUT", "TEXTAREA", "SELECT", "BUTTON"]);

/** Drag distance that maps to full speed; shorter drags move proportionally. */
export const STICK_RADIUS = 48;
/** Pointer travel (px) below which a press-release is a tap (attack), not a drag (move). */
export const TAP_SLOP = 6;
/**
 * Pointer travel (px) below which a held press is still an attack hold. Larger
 * than the tap slop: a hand jitters a few pixels while holding, and that must
 * not silently turn the hold into movement.
 */
export const HOLD_SLOP = 16;

/**
 * On-screen virtual stick for touch and mouse (no hardware needed): press
 * anywhere on the target, drag, and the offset from the press point is the
 * direction, with its length (clamped to `STICK_RADIUS`) as the speed. The
 * engine already accepts analog vectors, so this needs no protocol change.
 *
 * Like the keyboard, the stick is released on pointerup/cancel and on
 * blur/pagehide/hidden, and callers `release()` it on host pause: a phantom
 * direction must never survive a tab switch.
 */
export class PointerStick {
  private pointerId: number | undefined;
  private origin = { x: 0, y: 0 };
  private dir = { dx: 0, dy: 0 };
  /** Furthest the pointer went from the press point, to tell a tap from a drag. */
  private moved = 0;
  private readonly listeners = new AbortController();

  constructor(
    target: HTMLElement,
    win: Window = window,
    doc: Pick<Document, "addEventListener" | "visibilityState" | "activeElement"> = document,
    /** Called on a tap (press and release without a drag), with the page point. */
    private readonly onTap?: (x: number, y: number) => void,
  ) {
    const { signal } = this.listeners;
    target.addEventListener(
      "pointerdown",
      (e) => {
        if (this.pointerId !== undefined) return; // the first pointer owns the stick
        if (e.button > 0) return; // right/middle mouse button is not a drag
        this.pointerId = e.pointerId;
        this.origin = { x: e.clientX, y: e.clientY };
        this.dir = { dx: 0, dy: 0 };
        this.moved = 0;
        // preventDefault below stops the browser's default focus change, so a
        // focused chat input (or any HUD control) would keep the keyboard and
        // swallow drag movement and Enter-to-chat. Hand focus back explicitly.
        const active = doc.activeElement as (Element & { blur?: () => void }) | null | undefined;
        if (active && typeof active.blur === "function" && FOCUSABLE_TAGS.has(active.tagName)) active.blur();
        // Capture keeps move/up coming to the target even when the drag leaves it.
        (target as HTMLElement & { setPointerCapture?: (id: number) => void }).setPointerCapture?.(e.pointerId);
        e.preventDefault();
      },
      { signal },
    );
    target.addEventListener(
      "pointermove",
      (e) => {
        if (e.pointerId !== this.pointerId) return;
        this.moved = Math.max(this.moved, Math.hypot(e.clientX - this.origin.x, e.clientY - this.origin.y));
        let dx = e.clientX - this.origin.x;
        let dy = e.clientY - this.origin.y;
        const len = Math.hypot(dx, dy);
        if (len > STICK_RADIUS) {
          dx *= STICK_RADIUS / len;
          dy *= STICK_RADIUS / len;
        }
        this.dir = { dx: dx / STICK_RADIUS, dy: dy / STICK_RADIUS };
      },
      { signal },
    );
    target.addEventListener(
      "pointerup",
      (e) => {
        if (e.pointerId !== this.pointerId) return;
        if (this.moved <= TAP_SLOP) this.onTap?.(e.clientX, e.clientY);
        this.release();
      },
      { signal },
    );
    target.addEventListener(
      "pointercancel",
      (e) => {
        if (e.pointerId === this.pointerId) this.release();
      },
      { signal },
    );
    win.addEventListener("blur", () => this.release(), { signal });
    win.addEventListener("pagehide", () => this.release(), { signal });
    doc.addEventListener(
      "visibilitychange",
      () => {
        if (doc.visibilityState === "hidden") this.release();
      },
      { signal },
    );
  }

  /** Stop listening (hot reload, teardown) and forget the held pointer. */
  dispose(): void {
    this.listeners.abort();
    this.release();
  }

  /** True while a pointer is held (even before it moves). */
  active(): boolean {
    return this.pointerId !== undefined;
  }

  /** True once the held pointer has moved past the hold slop: it is a drag now. */
  dragged(): boolean {
    return this.pointerId !== undefined && this.moved > HOLD_SLOP;
  }

  /** True while the pointer is held without a real drag: an attack hold. */
  holding(): boolean {
    return this.pointerId !== undefined && this.moved <= HOLD_SLOP;
  }

  /** Forget the held pointer (release, host pause, caller reset). */
  release(): void {
    this.pointerId = undefined;
    this.dir = { dx: 0, dy: 0 };
  }

  dx(): number {
    return this.dir.dx;
  }

  dy(): number {
    return this.dir.dy;
  }
}

/** Below this stick deflection the pad reads as neutral (drift, worn sticks). */
export const PAD_DEADZONE = 0.15;
/** Standard-mapping D-pad button indexes. */
const DPAD = { up: 12, down: 13, left: 14, right: 15 } as const;
/** Standard-mapping face buttons: A (bottom) is the attack button on this client. */
export const PAD_ATTACK_BUTTON = 0;

/** The slice of a DOM Gamepad this input reads (structural, so tests need no DOM). */
export interface PadState {
  axes: ArrayLike<number>;
  buttons: ArrayLike<{ pressed: boolean }>;
}

/**
 * Gamepad input, polled once per frame: left analog stick plus D-pad, with a
 * radial deadzone rescaled so the first movement past it is slow, not a jump.
 * The result is an analog vector of at most unit length - the same shape the
 * pointer stick produces - so the engine's normaliser handles it unchanged.
 *
 * `getPads` is injectable for tests; the default guards environments without
 * the Gamepad API (it is not implemented everywhere).
 */
export class GamepadInput {
  private dir = { dx: 0, dy: 0 };
  private attack = false;

  constructor(
    private readonly getPads: () => ArrayLike<PadState | null> = () =>
      typeof navigator !== "undefined" && typeof navigator.getGamepads === "function" ? navigator.getGamepads() : [],
  ) {}

  /** Read the first connected pad; call once per frame and read dx()/dy()/attacking() after. */
  poll(): { dx: number; dy: number } {
    let pad: PadState | null | undefined;
    try {
      pad = Array.from(this.getPads()).find((p) => p !== null);
    } catch {
      pad = undefined; // a throwing implementation is a missing one
    }
    if (!pad) {
      this.dir = { dx: 0, dy: 0 };
      this.attack = false;
      return this.dir;
    }
    const p = pad;
    let dx = p.axes[0] ?? 0;
    let dy = p.axes[1] ?? 0;
    const pressed = (index: number): boolean => p.buttons[index]?.pressed === true;
    this.attack = pressed(PAD_ATTACK_BUTTON);
    if (pressed(DPAD.left)) dx -= 1;
    if (pressed(DPAD.right)) dx += 1;
    if (pressed(DPAD.up)) dy -= 1;
    if (pressed(DPAD.down)) dy += 1;

    const len = Math.hypot(dx, dy);
    if (!(len >= PAD_DEADZONE)) {
      this.dir = { dx: 0, dy: 0 }; // inside the deadzone, or no usable axes
    } else {
      const magnitude = Math.min(1, (len - PAD_DEADZONE) / (1 - PAD_DEADZONE));
      this.dir = { dx: (dx / len) * magnitude, dy: (dy / len) * magnitude };
    }
    return this.dir;
  }

  dx(): number {
    return this.dir.dx;
  }

  dy(): number {
    return this.dir.dy;
  }

  /** True when the pad's attack button was held at the last poll(). */
  attacking(): boolean {
    return this.attack;
  }
}
