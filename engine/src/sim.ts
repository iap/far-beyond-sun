/**
 * Toy authoritative arena shared by the server and its clients.
 *
 * It is deliberately tiny but it has the property the real engine needs:
 * the same pure step runs on both sides, with no DOM, no wall clock and no
 * randomness. `stepRoom` is a pure function of the room state.
 */
import type { EnemyId, EnemySnapshot, PlayerId, PlayerSnapshot, Snapshot } from "./protocol";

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
 * v4: enemies (spawn, chase/attack AI, telegraphed strikes) in the shared step.
 * v5: character-driven combat power (maxHp, damage) on players.
 * v6: deterministic body separation (players and enemies no longer stack).
 * v7: melee damage against enemies comes from the attacker's character stats
 * (was the MELEE_DAMAGE constant).
 * v8: setPlayerPower ends a down state (a full heal used to leave the respawn
 * timer set, discarding it).
 * v9: fixed-point body separation with per-body clamps, ENEMY_RADIUS clamps
 * for enemies, validated enemy config, cadence initialised from the enemy's
 * own cooldown.
 */
export const SIM_VERSION = 9;

/** Combat constants: one melee ability, activity-scoped death. */
export const MAX_HP = 100;
export const MELEE_DAMAGE = 25;
export const ATTACK_RANGE = 70;
/** 0.5 s at 60 Hz: one attacker, one attack per cooldown. */
export const ATTACK_COOLDOWN_TICKS = 30;
/** 3 s down before respawning at the spawn point, hp full. */
export const RESPAWN_TICKS = 180;

/** Enemy body radius, for separation against players and each other. */
export const ENEMY_RADIUS = 18;

/** Enemy defaults: one generic chaser; each spawn may override them. */
export const ENEMY_SPEED = 120;
export const ENEMY_DAMAGE = 10;
export const ENEMY_AGGRO_RADIUS = 300;
export const ENEMY_ATTACK_RANGE = 40;
export const ENEMY_COOLDOWN_TICKS = 60;
/** A telegraphed strike locks its point, then lands this many ticks later. */
export const TELEGRAPH_WINDUP_TICKS = 45;
export const TELEGRAPH_RADIUS = 60;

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
  /** Character-derived ceiling; respawn restores exactly this. */
  maxHp: number;
  /** Character-derived damage per landed attack. */
  damage: number;
  /** Spawn slot, kept so a respawn returns to the same spawn point. */
  slot: number;
  /** Tick of the last accepted attack (cooldown). */
  lastAttackTick: number;
  /** Set while down: no movement, no attacks, until this tick. */
  respawnAtTick?: number;
}

export interface EnemyState {
  id: EnemyId;
  kind: string;
  x: number;
  y: number;
  hp: number;
  maxHp: number;
  speed: number;
  damage: number;
  aggroRadius: number;
  attackRange: number;
  attackCooldownTicks: number;
  lastAttackTick: number;
  /** While set, a strike is winding up: it lands at this tick, at the locked point. */
  strikeAtTick?: number;
  strikeX?: number;
  strikeY?: number;
}

export interface RoomState {
  tick: number;
  players: Map<PlayerId, PlayerState>;
  enemies: Map<EnemyId, EnemyState>;
  /** Monotonic spawn slot; keeps the two spawn sides stable without using an id. */
  nextSlot: number;
}

function clamp(v: number, a: number, b: number): number {
  return v < a ? a : v > b ? b : v;
}

export function createRoom(): RoomState {
  return { tick: 0, players: new Map(), enemies: new Map(), nextSlot: 0 };
}

export interface EnemyConfig {
  hp?: number;
  speed?: number;
  damage?: number;
  aggroRadius?: number;
  attackRange?: number;
  attackCooldownTicks?: number;
}

/**
 * Place one enemy. Ids come from the caller (content), so the room holds no
 * hidden counter and a checkpoint restores them exactly. Idempotent for the
 * SAME kind: a repeated spawn returns the existing state untouched (its hp,
 * position and config are authoritative). A different kind under an existing
 * id is a content bug, so it throws instead of silently keeping the old one.
 */
export function spawnEnemy(room: RoomState, id: EnemyId, kind: string, at: { x: number; y: number }, config: EnemyConfig = {}): EnemyState {
  const existing = room.enemies.get(id);
  if (existing) {
    if (existing.kind !== kind) throw new Error(`spawnEnemy: ${id} is already a ${existing.kind}, not a ${kind}`);
    return existing;
  }
  const hp = config.hp ?? 100;
  const speed = config.speed ?? ENEMY_SPEED;
  const damage = config.damage ?? ENEMY_DAMAGE;
  const aggroRadius = config.aggroRadius ?? ENEMY_AGGRO_RADIUS;
  const attackRange = config.attackRange ?? ENEMY_ATTACK_RANGE;
  const attackCooldownTicks = config.attackCooldownTicks ?? ENEMY_COOLDOWN_TICKS;
  const invalid = (field: string, value: number, rule: string): never => {
    throw new Error(`spawnEnemy: ${field} must be ${rule}, got ${String(value)}`);
  };
  if (!Number.isFinite(hp) || hp <= 0) invalid("hp", hp, "a finite number > 0");
  if (!Number.isFinite(speed) || speed <= 0) invalid("speed", speed, "a finite number > 0");
  if (!Number.isFinite(damage) || damage < 0) invalid("damage", damage, "a finite number >= 0");
  if (!Number.isFinite(aggroRadius) || aggroRadius <= 0) invalid("aggroRadius", aggroRadius, "a finite number > 0");
  if (!Number.isFinite(attackRange) || attackRange <= 0) invalid("attackRange", attackRange, "a finite number > 0");
  if (!Number.isFinite(attackCooldownTicks) || attackCooldownTicks <= 0) {
    invalid("attackCooldownTicks", attackCooldownTicks, "a finite number > 0");
  }
  if (!Number.isFinite(at.x)) invalid("at.x", at.x, "a finite number");
  if (!Number.isFinite(at.y)) invalid("at.y", at.y, "a finite number");
  const enemy: EnemyState = {
    id,
    kind,
    // Clamp on spawn too: a content position at or past a wall must still be
    // inside the enemy's own radius bounds.
    x: clamp(at.x, ENEMY_RADIUS, ARENA - ENEMY_RADIUS),
    y: clamp(at.y, ENEMY_RADIUS, ARENA - ENEMY_RADIUS),
    hp,
    maxHp: hp,
    speed,
    damage,
    aggroRadius,
    attackRange,
    attackCooldownTicks,
    // Cooldown is measured from the previous strike landing, and a freshly
    // spawned enemy counts as having struck `attackCooldownTicks` ago, using
    // its OWN cooldown (a custom one used to be initialised from the default).
    lastAttackTick: -attackCooldownTicks,
  };
  room.enemies.set(id, enemy);
  return enemy;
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
    maxHp: MAX_HP,
    damage: MELEE_DAMAGE,
    slot,
    lastAttackTick: -ATTACK_COOLDOWN_TICKS,
  };
  room.players.set(id, p);
  return p;
}

/**
 * Apply character-derived power to a player already in the room: the hp
 * ceiling and attack damage, plus a full heal by default. Because a full heal
 * is what entering a room does, it also ends a down state: leaving the
 * respawn timer set would discard the heal at respawn and keep the player
 * frozen despite full hp. With `{ heal: false }` (resuming a live member, or
 * refreshing power after an award) hp only clamps to the new ceiling and the
 * respawn timer is left untouched.
 */
export function setPlayerPower(room: RoomState, id: PlayerId, power: { maxHp: number; damage: number }, options: { heal?: boolean } = {}): boolean {
  const p = room.players.get(id);
  if (!p || !Number.isFinite(power.maxHp) || power.maxHp <= 0 || !Number.isFinite(power.damage) || power.damage < 0) return false;
  const heal = options.heal !== false;
  p.maxHp = power.maxHp;
  p.damage = power.damage;
  if (heal) {
    p.hp = power.maxHp;
    p.respawnAtTick = undefined;
  } else {
    p.hp = Math.min(p.hp, p.maxHp);
  }
  return true;
}

/** Down (between death and respawn): cannot move, attack or be attacked. */
export function isDown(player: PlayerState, tick: number): boolean {
  return player.respawnAtTick !== undefined && tick < player.respawnAtTick;
}

/**
 * One melee attack from `attackerId` at `targetId`: same room, both up, in
 * range, and the attacker's cooldown elapsed. Applies the attacker's melee
 * damage and starts a respawn timer on a killing blow. Returns whether it
 * landed, so the server can log exactly the accepted attacks for replay.
 */
export function attack(room: RoomState, attackerId: PlayerId, targetId: PlayerId | EnemyId): boolean {
  if (attackerId === targetId) return false;
  const attacker = room.players.get(attackerId);
  if (!attacker) return false;
  const playerTarget = room.players.get(targetId);
  const enemyTarget = playerTarget ? undefined : room.enemies.get(targetId);
  if (!playerTarget && !enemyTarget) return false;
  if (isDown(attacker, room.tick)) return false;
  if (playerTarget && isDown(playerTarget, room.tick)) return false;
  if (room.tick - attacker.lastAttackTick < ATTACK_COOLDOWN_TICKS) return false;
  const target = playerTarget ?? enemyTarget!;
  if (Math.hypot(target.x - attacker.x, target.y - attacker.y) > ATTACK_RANGE) return false;
  attacker.lastAttackTick = room.tick;
  if (playerTarget) {
    damagePlayer(room, playerTarget, attacker.damage);
  } else {
    const enemy = enemyTarget!;
    enemy.hp = Math.max(0, enemy.hp - attacker.damage);
    if (enemy.hp === 0) room.enemies.delete(enemy.id);
  }
  return true;
}

/** Shared damage path: down at 0 hp, respawn timer set, never negative. */
function damagePlayer(room: RoomState, player: PlayerState, amount: number): void {
  player.hp = Math.max(0, player.hp - amount);
  if (player.hp === 0) {
    player.respawnAtTick = room.tick + RESPAWN_TICKS;
    player.dirX = 0;
    player.dirY = 0;
  }
}

export function removePlayer(room: RoomState, id: PlayerId): void {
  room.players.delete(id);
}

/**
 * Put a player back with the exact state it had when it left (a reconnect
 * inside an activity, so closing the tab cannot heal or revive). The direction
 * is cleared: the returning client starts standing still. Replay uses this for
 * a `restore` log event.
 */
export function restorePlayer(room: RoomState, state: PlayerState): PlayerState {
  const player: PlayerState = { ...state, dirX: 0, dirY: 0 };
  room.players.set(player.id, player);
  return player;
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
        p.hp = p.maxHp;
        p.dirX = 0;
        p.dirY = 0;
        Object.assign(p, spawnPoint(p.slot));
      }
      continue; // down players neither move nor act
    }
    p.x = clamp(p.x + p.dirX * SPEED * DT, PLAYER_RADIUS, ARENA - PLAYER_RADIUS);
    p.y = clamp(p.y + p.dirY * SPEED * DT, PLAYER_RADIUS, ARENA - PLAYER_RADIUS);
  }
  // Settle bodies before the AI aims (a telegraph must lock on a real position)
  // and again after it moves, so chasing enemies cannot end up stacked either.
  separateBodies(room);
  stepEnemies(room);
  separateBodies(room);
}

/** Upper bound on separation passes per call; a clean room exits after one. */
const SEPARATION_PASSES = 4;

/**
 * Push overlapping bodies apart, deterministically: the list is built
 * players first, then enemies, and each group is sorted by id; every pair is
 * resolved in that order with an equal push, each body clamped with its OWN
 * radius (players PLAYER_RADIUS, enemies ENEMY_RADIUS). The pair loop repeats
 * to a small fixed point because one pass over a cluster can leave a pair
 * overlapping again after a neighbour pushes it back (and a wall clamp can
 * absorb part of a push). Without it, actors occupy the same point exactly
 * (the spawn slots do, and enemies chasing the same player do), which makes
 * the fight unreadable and would break any future body-blocking or PvP. Down
 * players are not obstacles.
 */
function separateBodies(room: RoomState): void {
  const bodies: Array<{ body: { x: number; y: number }; radius: number }> = [
    ...[...room.players.values()]
      .filter((p) => !isDown(p, room.tick))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((p) => ({ body: p, radius: PLAYER_RADIUS })),
    ...[...room.enemies.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).map((e) => ({ body: e, radius: ENEMY_RADIUS })),
  ];
  for (let pass = 0; pass < SEPARATION_PASSES; pass++) {
    let moved = false;
    for (let i = 0; i < bodies.length; i++) {
      for (let j = i + 1; j < bodies.length; j++) {
        const a = bodies[i].body;
        const b = bodies[j].body;
        const min = bodies[i].radius + bodies[j].radius;
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const distSq = dx * dx + dy * dy;
        if (distSq >= min * min) continue;
        moved = true;
        // Exactly stacked: split along +x, a deterministic axis independent of Map order.
        const dist = Math.sqrt(distSq);
        const ux = dist > 0 ? dx / dist : 1;
        const uy = dist > 0 ? dy / dist : 0;
        const half = (min - dist) / 2;
        a.x = clamp(a.x - ux * half, bodies[i].radius, ARENA - bodies[i].radius);
        a.y = clamp(a.y - uy * half, bodies[i].radius, ARENA - bodies[i].radius);
        b.x = clamp(b.x + ux * half, bodies[j].radius, ARENA - bodies[j].radius);
        b.y = clamp(b.y + uy * half, bodies[j].radius, ARENA - bodies[j].radius);
      }
    }
    if (!moved) break;
  }
}

/**
 * Enemy AI, deterministic: sorted ids, nearest up player with an id tie-break.
 * A chaser walks toward its target; in range it locks a telegraph and strikes
 * after the wind-up, hitting whoever is still inside the radius at the locked
 * point (so leaving the circle dodges it).
 *
 * Cadence is measured from the previous strike LANDING: `lastAttackTick` is
 * stamped when the strike resolves, so the effective interval between strikes
 * is windup + cooldown (default 45 + 60 = 105 ticks).
 */
function stepEnemies(room: RoomState): void {
  const enemies = [...room.enemies.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const enemy of enemies) {
    if (enemy.strikeAtTick !== undefined) {
      if (room.tick >= enemy.strikeAtTick) {
        const strikeX = enemy.strikeX ?? enemy.x;
        const strikeY = enemy.strikeY ?? enemy.y;
        for (const p of room.players.values()) {
          if (isDown(p, room.tick)) continue;
          if (Math.hypot(p.x - strikeX, p.y - strikeY) <= TELEGRAPH_RADIUS) damagePlayer(room, p, enemy.damage);
        }
        enemy.strikeAtTick = undefined;
        enemy.strikeX = undefined;
        enemy.strikeY = undefined;
        enemy.lastAttackTick = room.tick;
      }
      continue; // winding up: no movement
    }

    let target: PlayerState | undefined;
    let nearest = Number.POSITIVE_INFINITY;
    for (const p of [...room.players.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
      if (isDown(p, room.tick)) continue;
      const distance = Math.hypot(p.x - enemy.x, p.y - enemy.y);
      if (distance <= enemy.aggroRadius && distance < nearest) {
        nearest = distance;
        target = p;
      }
    }
    if (!target) continue;

    if (nearest <= enemy.attackRange) {
      if (room.tick - enemy.lastAttackTick >= enemy.attackCooldownTicks) {
        enemy.strikeAtTick = room.tick + TELEGRAPH_WINDUP_TICKS;
        enemy.strikeX = target.x;
        enemy.strikeY = target.y;
      }
      continue;
    }
    const dir = normalizeDirection(target.x - enemy.x, target.y - enemy.y);
    if (dir) {
      enemy.x = clamp(enemy.x + dir.x * enemy.speed * DT, ENEMY_RADIUS, ARENA - ENEMY_RADIUS);
      enemy.y = clamp(enemy.y + dir.y * enemy.speed * DT, ENEMY_RADIUS, ARENA - ENEMY_RADIUS);
    }
  }
}

export function snapshot(room: RoomState): Snapshot {
  const players: PlayerSnapshot[] = [];
  for (const p of room.players.values()) players.push({ id: p.id, x: p.x, y: p.y, hp: p.hp, maxHp: p.maxHp });
  const enemies: EnemySnapshot[] = [];
  for (const e of room.enemies.values()) {
    enemies.push({
      id: e.id,
      kind: e.kind,
      x: e.x,
      y: e.y,
      hp: e.hp,
      maxHp: e.maxHp,
      ...(e.strikeAtTick !== undefined ? { strike: { x: e.strikeX ?? e.x, y: e.strikeY ?? e.y, atTick: e.strikeAtTick } } : {}),
    });
  }
  return { tick: room.tick, players, enemies };
}
