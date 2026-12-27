/**
 * Desktop control map and its pure rules: one intent per action, so bindings
 * are data and the frame loop asks for intents instead of inspecting raw keys.
 *
 * Skills 1-4 are reserved. The engine has one melee ability today, so the
 * intents exist and are tested, but nothing consumes them until abilities do.
 *
 * Attack is bound to F (in addition to the held pointer button and gamepad A)
 * so a desktop player can strike without the mouse. It is intentionally not
 * Space: Space activates a focused button, so an "attack" key there steals
 * clicks from the HUD. This map owns the discrete desktop actions: attack,
 * zoom and pause.
 */

export type GameIntent = "attack" | "skill1" | "skill2" | "skill3" | "skill4" | "zoomIn" | "zoomOut" | "pause";

/** Lower-case `KeyboardEvent.key` -> intent. */
const KEYMAP: Readonly<Record<string, GameIntent>> = {
  f: "attack",
  "1": "skill1",
  "2": "skill2",
  "3": "skill3",
  "4": "skill4",
  "+": "zoomIn",
  "=": "zoomIn",
  "-": "zoomOut",
  p: "pause",
};

/**
 * Physical `KeyboardEvent.code` -> the key token KEYMAP uses. Movement and
 * game keys read the physical key first so an AZERTY layout does not turn W
 * into Z; the logical key remains the fallback for synthetic events (tests,
 * virtual keyboards) that carry no usable code.
 */
const CODE_KEYS: Readonly<Record<string, string>> = {
  KeyF: "f",
  KeyP: "p",
  Digit1: "1",
  Digit2: "2",
  Digit3: "3",
  Digit4: "4",
  Equal: "+",
  NumpadAdd: "+",
  Minus: "-",
  NumpadSubtract: "-",
};

/** A key event with the fields the bindings read (structural, so tests need no DOM). */
export interface KeyLike {
  key: string;
  code?: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
}

/** True when an OS/browser modifier is held: shortcuts (Ctrl+P, Ctrl+Arrow) must not play the game. */
export function isModifiedKey(event: Pick<KeyLike, "ctrlKey" | "metaKey" | "altKey">): boolean {
  return event.ctrlKey === true || event.metaKey === true || event.altKey === true;
}

/** The logical key token for an event: physical `code` first, then `key`. */
export function keyToken(event: Pick<KeyLike, "key" | "code">): string | undefined {
  if (typeof event.code === "string" && Object.hasOwn(CODE_KEYS, event.code)) return CODE_KEYS[event.code];
  if (typeof event.key === "string" && event.key.length > 0) return event.key.toLowerCase();
  return undefined;
}

/** The intent a key means, or undefined. Own keys only: "__proto__" is not a binding. */
export function intentFor(key: string): GameIntent | undefined {
  const k = key.toLowerCase();
  return Object.hasOwn(KEYMAP, k) ? KEYMAP[k] : undefined;
}

/**
 * The intent a keyboard event means. Uses the physical key when known (so
 * layouts and modifiers behave), falls back to `event.key`, and ignores any
 * event with Ctrl/Meta/Alt held so browser shortcuts stay browser shortcuts.
 */
export function intentForEvent(event: KeyLike): GameIntent | undefined {
  if (isModifiedKey(event)) return undefined;
  const token = keyToken(event);
  return token === undefined ? undefined : intentFor(token);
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

/** Text entry owns the keyboard: movement and game keys must stand down. */
export function isTextEntry(tagName: string | undefined): boolean {
  return tagName === "INPUT" || tagName === "SELECT" || tagName === "TEXTAREA";
}

/**
 * Whether gameplay input may act this frame: only after pressing Play, outside
 * a pause dialog or host pause, and only while this tab still owns the
 * character (a replaced session must not send inputs).
 */
export function inputAllowed(state: { entered: boolean; paused: boolean; sessionReplaced: boolean }): boolean {
  return state.entered && !state.paused && !state.sessionReplaced;
}
