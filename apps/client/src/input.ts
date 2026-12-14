/** Keyboard state sampled once per frame; the caller decides when to send. */
export class Keyboard {
  private readonly keys = new Set<string>();

  constructor(target: Window) {
    target.addEventListener("keydown", (e) => this.keys.add(e.key.toLowerCase()));
    target.addEventListener("keyup", (e) => this.keys.delete(e.key.toLowerCase()));
    target.addEventListener("blur", () => this.keys.clear());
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
