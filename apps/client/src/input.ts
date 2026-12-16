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
