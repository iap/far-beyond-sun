/**
 * Toy authoritative arena shared by the server and its clients.
 *
 * It is deliberately tiny but it has the property the real engine needs:
 * the same pure step runs on both sides, with no DOM, no wall clock and no
 * randomness. `stepRoom` is a pure function of the room state.
 */
import type { PlayerId, PlayerSnapshot, Snapshot } from "./protocol";

export const TICK_HZ = 60;
export const DT = 1 / TICK_HZ;
export const ARENA = 1000;
export const PLAYER_RADIUS = 16;
export const SPEED = 220;

/** Bumped whenever the step or a constant changes, so replay logs fail loudly when stale. */
export const SIM_VERSION = 1;

export interface PlayerState {
  id: PlayerId;
  x: number;
  y: number;
  dirX: number;
  dirY: number;
}

export interface RoomState {
  tick: number;
  players: Map<PlayerId, PlayerState>;
  /** Monotonic spawn slot; keeps the two spawn sides stable without using an id. */
  nextSlot: number;
}

function clamp(v: number, a: number, b: number): number {
  return v < a ? a : v > b ? b : v;
}

export function createRoom(): RoomState {
  return { tick: 0, players: new Map(), nextSlot: 0 };
}

export function addPlayer(room: RoomState, id: PlayerId): PlayerState {
  // Idempotent: a repeated add (replay, reconnect) must not reset the player's
  // position or consume another spawn slot.
  const existing = room.players.get(id);
  if (existing) return existing;
  const slot = room.nextSlot++;
  const p: PlayerState = {
    id,
    x: ARENA / 2 + (slot % 2 === 0 ? -60 : 60),
    y: ARENA / 2,
    dirX: 0,
    dirY: 0,
  };
  room.players.set(id, p);
  return p;
}

export function removePlayer(room: RoomState, id: PlayerId): void {
  room.players.delete(id);
}

/** Normalise and store the latest direction. Returns false for invalid input. */
export function setDirection(room: RoomState, id: PlayerId, dx: number, dy: number): boolean {
  const p = room.players.get(id);
  if (!p) return false;
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return false;
  const len = Math.hypot(dx, dy);
  if (len > 1) {
    dx /= len;
    dy /= len;
  }
  p.dirX = dx;
  p.dirY = dy;
  return true;
}

/** One fixed step of the whole room. Deterministic and allocation-light. */
export function stepRoom(room: RoomState): void {
  room.tick++;
  for (const p of room.players.values()) {
    p.x = clamp(p.x + p.dirX * SPEED * DT, PLAYER_RADIUS, ARENA - PLAYER_RADIUS);
    p.y = clamp(p.y + p.dirY * SPEED * DT, PLAYER_RADIUS, ARENA - PLAYER_RADIUS);
  }
}

export function snapshot(room: RoomState): Snapshot {
  const players: PlayerSnapshot[] = [];
  for (const p of room.players.values()) players.push({ id: p.id, x: p.x, y: p.y });
  return { tick: room.tick, players };
}
