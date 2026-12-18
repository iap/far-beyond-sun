/**
 * Desktop control map and its pure rules: one intent per action, so bindings
 * are data and the frame loop asks for intents instead of inspecting raw keys.
 *
 * Skills 1-4 are reserved. The engine has one melee ability today, so the
 * intents exist and are tested, but nothing consumes them until abilities do.
 */

export type GameIntent = "attack" | "skill1" | "skill2" | "skill3" | "skill4" | "zoomIn" | "zoomOut" | "pause";

/** Lower-case `KeyboardEvent.key` -> intent. */
const KEYMAP: Readonly<Record<string, GameIntent>> = {
  " ": "attack",
  "1": "skill1",
  "2": "skill2",
  "3": "skill3",
  "4": "skill4",
  "+": "zoomIn",
  "=": "zoomIn",
  "-": "zoomOut",
  p: "pause",
};

/** The intent a key means, or undefined. Own keys only: "__proto__" is not a binding. */
export function intentFor(key: string): GameIntent | undefined {
  const k = key.toLowerCase();
  return Object.hasOwn(KEYMAP, k) ? KEYMAP[k] : undefined;
}

export const ZOOM_MIN = 0.6;
export const ZOOM_MAX = 1.8;
const ZOOM_STEP = 0.1;

/** Clamp a zoom factor; a non-finite value falls back to 1 (the fitted view). */
export function clampZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return 1;
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, zoom));
}

/** One wheel notch: scrolling down (deltaY > 0) zooms out, up zooms in. */
export function nextZoom(current: number, wheelDeltaY: number): number {
  if (!Number.isFinite(wheelDeltaY) || wheelDeltaY === 0) return clampZoom(current);
  return clampZoom(clampZoom(current) + (wheelDeltaY > 0 ? -ZOOM_STEP : ZOOM_STEP));
}

/** Mirrors the server's 30-tick melee cooldown at 60 Hz; the server still decides. */
export const ATTACK_COOLDOWN_MS = 500;

/** Whether a held attack may be sent now. The server enforces the real cooldown. */
export function shouldAttack(held: boolean, now: number, lastAttackAt: number, cooldownMs: number = ATTACK_COOLDOWN_MS): boolean {
  return held && now - lastAttackAt >= cooldownMs;
}

/**
 * Attack is held by two independent sources. They are tracked separately so a
 * release from one (or a touch/pen release on the canvas) cannot cancel the
 * other, and so focus can silence the keyboard without silencing the mouse.
 */
export interface AttackState {
  keyboard: boolean;
  mouse: boolean;
}

export const NO_ATTACK: AttackState = { keyboard: false, mouse: false };

export function pressAttack(state: AttackState, source: keyof AttackState): AttackState {
  return { ...state, [source]: true };
}

export function releaseAttack(state: AttackState, source: keyof AttackState): AttackState {
  return { ...state, [source]: false };
}

/** The effective held state: Space stands down while a control owns it; the mouse does not. */
export function wantsAttack(state: AttackState, focusedTagName: string | undefined): boolean {
  return state.mouse || (state.keyboard && !ownsSpace(focusedTagName));
}

/** Text entry owns the keyboard: movement and game keys must stand down. */
export function isTextEntry(tagName: string | undefined): boolean {
  return tagName === "INPUT" || tagName === "SELECT" || tagName === "TEXTAREA";
}

/** Space also activates a focused button, so an attack must not steal it. */
export function ownsSpace(tagName: string | undefined): boolean {
  return isTextEntry(tagName) || tagName === "BUTTON";
}
