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

/**
 * Bumped whenever the step or a constant changes, so replay logs fail loudly
 * when stale. v2: direction normalisation no longer collapses huge finite
 * inputs to (0, 0) (hypot overflow) and is shared with the client predictor.
 * v3: combat primitives (hp, attacks, down/respawn) in the shared step.
 */
export const SIM_VERSION = 3;

/** Combat constants: one melee ability, activity-scoped death. */
export const MAX_HP = 100;
export const MELEE_DAMAGE = 25;
export const ATTACK_RANGE = 70;
/** 0.5 s at 60 Hz: one attacker, one attack per cooldown. */
export const ATTACK_COOLDOWN_TICKS = 30;
/** 3 s down before respawning at the spawn point, hp full. */
export const RESPAWN_TICKS = 180;

/**
 * Clamp a direction to at most unit length, or undefined when it holds a
 * non-finite component. Overflow-safe: for huge-but-finite components
 * `Math.hypot` returns Infinity, which would make dx/len zero and silently
 * stop the player; rescaling by the largest component first keeps the result
 * exact for every input the protocol accepts.
 */
export function normalizeDirection(dx: number, dy: number): { x: number; y: number } | undefined {
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return undefined;
  let len = Math.hypot(dx, dy);
  if (!Number.isFinite(len)) {
    const scale = Math.max(Math.abs(dx), Math.abs(dy));
    dx /= scale;
    dy /= scale;
    len = Math.hypot(dx, dy);
  }
  return len > 1 ? { x: dx / len, y: dy / len } : { x: dx, y: dy };
}

export interface PlayerState {
  id: PlayerId;
  x: number;
  y: number;
  dirX: number;
  dirY: number;
  hp: number;
  /** Spawn slot, kept so a respawn returns to the same spawn point. */
  slot: number;
  /** Tick of the last accepted attack (cooldown). */
  lastAttackTick: number;
  /** Set while down: no movement, no attacks, until this tick. */
  respawnAtTick?: number;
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

/** The (deterministic) spawn point for a slot. */
export function spawnPoint(slot: number): { x: number; y: number } {
  return { x: ARENA / 2 + (slot % 2 === 0 ? -60 : 60), y: ARENA / 2 };
}

export function addPlayer(room: RoomState, id: PlayerId): PlayerState {
  // Idempotent: a repeated add (replay, reconnect) must not reset the player's
  // position or consume another spawn slot.
  const existing = room.players.get(id);
  if (existing) return existing;
  const slot = room.nextSlot++;
  const p: PlayerState = {
    id,
    ...spawnPoint(slot),
    dirX: 0,
    dirY: 0,
    hp: MAX_HP,
    slot,
    lastAttackTick: -ATTACK_COOLDOWN_TICKS,
  };
  room.players.set(id, p);
  return p;
}

/** Down (between death and respawn): cannot move, attack or be attacked. */
export function isDown(player: PlayerState, tick: number): boolean {
  return player.respawnAtTick !== undefined && tick < player.respawnAtTick;
}

/**
 * One melee attack from `attackerId` at `targetId`: same room, both up, in
 * range, and the attacker's cooldown elapsed. Applies fixed melee damage and
 * starts a respawn timer on a killing blow. Returns whether it landed, so the
 * server can log exactly the accepted attacks for replay.
 */
export function attack(room: RoomState, attackerId: PlayerId, targetId: PlayerId): boolean {
  if (attackerId === targetId) return false;
  const attacker = room.players.get(attackerId);
  const target = room.players.get(targetId);
  if (!attacker || !target) return false;
  if (isDown(attacker, room.tick) || isDown(target, room.tick)) return false;
  if (room.tick - attacker.lastAttackTick < ATTACK_COOLDOWN_TICKS) return false;
  if (Math.hypot(target.x - attacker.x, target.y - attacker.y) > ATTACK_RANGE) return false;
  attacker.lastAttackTick = room.tick;
  target.hp = Math.max(0, target.hp - MELEE_DAMAGE);
  if (target.hp === 0) {
    target.respawnAtTick = room.tick + RESPAWN_TICKS;
    target.dirX = 0;
    target.dirY = 0;
  }
  return true;
}

export function removePlayer(room: RoomState, id: PlayerId): void {
  room.players.delete(id);
}

/** Normalise and store the latest direction. Returns false for invalid input. */
export function setDirection(room: RoomState, id: PlayerId, dx: number, dy: number): boolean {
  const p = room.players.get(id);
  if (!p) return false;
  const dir = normalizeDirection(dx, dy);
  if (!dir) return false;
  p.dirX = dir.x;
  p.dirY = dir.y;
  return true;
}

/** One fixed step of the whole room. Deterministic and allocation-light. */
export function stepRoom(room: RoomState): void {
  room.tick++;
  for (const p of room.players.values()) {
    if (p.respawnAtTick !== undefined) {
      if (room.tick >= p.respawnAtTick) {
        // Back at the spawn point, whole again: death never costs progression.
        p.respawnAtTick = undefined;
        p.hp = MAX_HP;
        p.dirX = 0;
        p.dirY = 0;
        Object.assign(p, spawnPoint(p.slot));
      }
      continue; // down players neither move nor act
    }
    p.x = clamp(p.x + p.dirX * SPEED * DT, PLAYER_RADIUS, ARENA - PLAYER_RADIUS);
    p.y = clamp(p.y + p.dirY * SPEED * DT, PLAYER_RADIUS, ARENA - PLAYER_RADIUS);
  }
}

export function snapshot(room: RoomState): Snapshot {
  const players: PlayerSnapshot[] = [];
  for (const p of room.players.values()) players.push({ id: p.id, x: p.x, y: p.y, hp: p.hp });
  return { tick: room.tick, players };
}
