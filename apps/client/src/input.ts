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

/**
 * Held-key state sampled once per frame; the caller decides when to send.
 *
 * A keyup delivered while the tab is hidden, the window blurred, or the host
 * paused lands nowhere, so the held set is dropped on blur, pagehide and
 * visibility-to-hidden as well — a phantom held key must never resurrect on
 * return. Callers additionally `clear()` on host pause.
 */
export class Keyboard {
  private readonly keys = new Set<string>();

  constructor(target: Window, doc: Pick<Document, "addEventListener" | "visibilityState"> = document) {
    target.addEventListener("keydown", (e) => this.keys.add(e.key.toLowerCase()));
    target.addEventListener("keyup", (e) => this.keys.delete(e.key.toLowerCase()));
    target.addEventListener("blur", () => this.clear());
    target.addEventListener("pagehide", () => this.clear());
    doc.addEventListener("visibilitychange", () => {
      if (doc.visibilityState === "hidden") this.clear();
    });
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

/** Drag distance that maps to full speed; shorter drags move proportionally. */
export const STICK_RADIUS = 48;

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

  constructor(
    private readonly target: HTMLElement,
    win: Window = window,
    doc: Pick<Document, "addEventListener" | "visibilityState"> = document,
  ) {
    target.addEventListener("pointerdown", (e) => {
      if (this.pointerId !== undefined) return; // the first pointer owns the stick
      if (e.button > 0) return; // right/middle mouse button is not a drag
      this.pointerId = e.pointerId;
      this.origin = { x: e.clientX, y: e.clientY };
      this.dir = { dx: 0, dy: 0 };
      // Capture keeps move/up coming to the target even when the drag leaves it.
      (target as HTMLElement & { setPointerCapture?: (id: number) => void }).setPointerCapture?.(e.pointerId);
      e.preventDefault();
    });
    target.addEventListener("pointermove", (e) => {
      if (e.pointerId !== this.pointerId) return;
      let dx = e.clientX - this.origin.x;
      let dy = e.clientY - this.origin.y;
      const len = Math.hypot(dx, dy);
      if (len > STICK_RADIUS) {
        dx *= STICK_RADIUS / len;
        dy *= STICK_RADIUS / len;
      }
      this.dir = { dx: dx / STICK_RADIUS, dy: dy / STICK_RADIUS };
    });
    target.addEventListener("pointerup", (e) => {
      if (e.pointerId === this.pointerId) this.release();
    });
    target.addEventListener("pointercancel", (e) => {
      if (e.pointerId === this.pointerId) this.release();
    });
    win.addEventListener("blur", () => this.release());
    win.addEventListener("pagehide", () => this.release());
    doc.addEventListener("visibilitychange", () => {
      if (doc.visibilityState === "hidden") this.release();
    });
  }

  /** True while a pointer is held (even before it moves): the stick owns direction. */
  active(): boolean {
    return this.pointerId !== undefined;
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
