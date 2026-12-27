/**
 * Toy authoritative arena shared by the server and its clients.
 *
 * It is deliberately tiny but it has the property the real engine needs:
 * the same pure step runs on both sides, with no DOM, no wall clock and no
 * randomness. `stepRoom` is a pure function of the room state.
 */
import type { EnemyBehavior, EnemyId, EnemySnapshot, PlayerId, PlayerSnapshot, Snapshot } from "./protocol";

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
 * v7: a player's attack damages enemies with their character's damage too,
 *     not the constant melee damage (levels were dead against the only
 *     reachable target).
 * v8 (field line): passive creatures: a behaviour field, a home anchor and a
 *     deterministic amble instead of the chaser AI.
 * v9 (field line): a struck passive creature flees briefly.
 * v10 (reconciled): setPlayerPower ends a down state; spawnEnemy refuses a
 *     different kind under an existing id; enemy snapshots carry maxHp.
 * v11: body separation and enemy movement clamp by the enemy radius (18),
 *     not the player radius (16) that let a pushed enemy sit in the wall.
 * v12: separation repeats bounded passes and carries wall-clipped pushes to
 *     the other body, so stacks of 3+ bodies converge (ported from
 *     origin/fix/merged-pr-findings; absorbs v11's clamp rule).
 * v13: setPlayerPower takes `{ heal: false }` to update power without healing
 *     or clearing the respawn timer; restorePlayer rehydrates a reconnected
 *     player's saved state with no direction; spawnEnemy validates its config
 *     and coordinates, clamps x/y and home to the enemy-radius bounds, and
 *     initialises lastAttackTick from its own attack cooldown.
 * v14: spawnEnemy validates id, kind, an integer hp and cooldown before the
 *     idempotent return; restorePlayer validates and clamps its state, advances
 *     nextSlot and normalises an expired respawn timer; attack refuses an
 *     hp-0 attacker or player target; separation runs up to 32 passes (early
 *     exiting) and stepRoom sorts players once per tick.
 */
export const SIM_VERSION = 14;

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

/** How far a passive creature strays from home and how often it picks a new target. */
export const WANDER_RADIUS = 120;
export const WANDER_PERIOD_TICKS = 180;
/** Passive creatures amble at a fraction of their listed speed. */
export const WANDER_SPEED_FACTOR = 0.35;
/** How long a struck passive creature runs from players before calming down. */
export const FLEE_TICKS = 90;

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
  /**
   * `hostile` chases and strikes; `passive` amble around `home` and never
   * attack (the field area's creatures - danger only if the player starts it).
   */
  behavior: EnemyBehavior;
  /** The point a passive creature stays near; its wander circle's center. */
  homeX: number;
  homeY: number;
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
  /** While set, a passive creature was struck recently and runs from players. */
  fleeUntil?: number;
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
  behavior?: EnemyBehavior;
  /** Wander anchor for a passive creature; defaults to the spawn point. */
  home?: { x: number; y: number };
}

/**
 * Place one enemy. Ids come from the caller (content), so the room holds no
 * hidden counter and a checkpoint restores them exactly. Idempotent for the
 * SAME kind: a repeated spawn returns the existing state untouched (its hp,
 * position and config are authoritative). A different kind under an existing
 * id is a content bug, so it throws instead of silently keeping the old one.
 */
export function spawnEnemy(room: RoomState, id: EnemyId, kind: string, at: { x: number; y: number }, config: EnemyConfig = {}): EnemyState {
  // Validate before the idempotent early return: an invalid config is a
  // content bug even when the id already exists.
  if (typeof id !== "string" || id.length === 0) throw new Error(`spawnEnemy: id must be a non-empty string, got ${JSON.stringify(id)}`);
  if (typeof kind !== "string" || kind.length === 0) throw new Error(`spawnEnemy: kind must be a non-empty string, got ${JSON.stringify(kind)}`);
  const hp = config.hp ?? 100;
  const speed = config.speed ?? ENEMY_SPEED;
  const damage = config.damage ?? ENEMY_DAMAGE;
  const aggroRadius = config.aggroRadius ?? ENEMY_AGGRO_RADIUS;
  const attackRange = config.attackRange ?? ENEMY_ATTACK_RANGE;
  const attackCooldownTicks = config.attackCooldownTicks ?? ENEMY_COOLDOWN_TICKS;
  if (!Number.isFinite(hp) || !Number.isInteger(hp) || hp <= 0) throw new Error(`spawnEnemy: hp must be a finite integer > 0, got ${hp}`);
  if (!Number.isFinite(speed) || speed <= 0) throw new Error(`spawnEnemy: speed must be a finite number > 0, got ${speed}`);
  if (!Number.isFinite(damage) || damage < 0) throw new Error(`spawnEnemy: damage must be a finite number >= 0, got ${damage}`);
  if (!Number.isFinite(aggroRadius) || aggroRadius <= 0) throw new Error(`spawnEnemy: aggroRadius must be a finite number > 0, got ${aggroRadius}`);
  if (!Number.isFinite(attackRange) || attackRange <= 0) throw new Error(`spawnEnemy: attackRange must be a finite number > 0, got ${attackRange}`);
  if (!Number.isFinite(attackCooldownTicks) || !Number.isInteger(attackCooldownTicks) || attackCooldownTicks < 1)
    throw new Error(`spawnEnemy: attackCooldownTicks must be a finite integer >= 1, got ${attackCooldownTicks}`);
  if (!Number.isFinite(at.x)) throw new Error(`spawnEnemy: at.x must be a finite number, got ${at.x}`);
  if (!Number.isFinite(at.y)) throw new Error(`spawnEnemy: at.y must be a finite number, got ${at.y}`);
  const home = config.home ?? at;
  if (!Number.isFinite(home.x)) throw new Error(`spawnEnemy: home.x must be a finite number, got ${home.x}`);
  if (!Number.isFinite(home.y)) throw new Error(`spawnEnemy: home.y must be a finite number, got ${home.y}`);
  const behavior = config.behavior ?? "hostile";
  // The replay validator only knows these two; a content typo must fail here,
  // not as a refused log later.
  if (behavior !== "passive" && behavior !== "hostile") throw new Error(`spawnEnemy: behavior must be "passive" or "hostile", got ${String(behavior)}`);
  const existing = room.enemies.get(id);
  if (existing) {
    if (existing.kind !== kind) throw new Error(`spawnEnemy: ${id} is already a ${existing.kind}, not a ${kind}`);
    return existing;
  }
  const enemy: EnemyState = {
    id,
    kind,
    behavior,
    homeX: clamp(home.x, ENEMY_RADIUS, ARENA - ENEMY_RADIUS),
    homeY: clamp(home.y, ENEMY_RADIUS, ARENA - ENEMY_RADIUS),
    x: clamp(at.x, ENEMY_RADIUS, ARENA - ENEMY_RADIUS),
    y: clamp(at.y, ENEMY_RADIUS, ARENA - ENEMY_RADIUS),
    hp,
    maxHp: hp,
    speed,
    damage,
    aggroRadius,
    attackRange,
    attackCooldownTicks,
    // Cooldown is measured from the previous strike landing (effective interval
    // = windup + cooldown; default 45 + 60 = 105 ticks), so the first strike
    // waits one full cooldown from this negative tick.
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
 * ceiling and attack damage. By default (`heal` true) it also does a full
 * heal; because this is what entering a room (or resuming a session) does, it
 * also ends a down state: leaving the respawn timer set would discard the
 * heal at respawn and keep the player frozen despite full hp. With
 * `{ heal: false }` it never heals: hp is clamped to the new ceiling and any
 * respawn timer is left untouched (a power refresh must not revive).
 */
export function setPlayerPower(room: RoomState, id: PlayerId, power: { maxHp: number; damage: number }, options: { heal?: boolean } = {}): boolean {
  const p = room.players.get(id);
  if (!p || !Number.isFinite(power.maxHp) || power.maxHp <= 0 || !Number.isFinite(power.damage) || power.damage < 0) return false;
  p.maxHp = power.maxHp;
  p.damage = power.damage;
  if (options.heal ?? true) {
    p.hp = power.maxHp;
    p.respawnAtTick = undefined;
  } else {
    p.hp = Math.min(p.hp, p.maxHp);
  }
  return true;
}

/**
 * Restore a player's saved state into a room, e.g. a reconnect inside a field
 * area: the stored copy replaces whatever the room held under the same id and
 * is returned. Closing the tab must not heal or revive, so hp, position, slot
 * and the respawn timer are carried over verbatim; only the direction is
 * cleared. Replay uses this for a `restore` log event.
 */
export function restorePlayer(room: RoomState, state: PlayerState): PlayerState {
  if (!state || typeof state !== "object") throw new Error(`restorePlayer: state must be an object, got ${String(state)}`);
  if (typeof state.id !== "string" || state.id.length === 0) throw new Error(`restorePlayer: id must be a non-empty string, got ${JSON.stringify(state.id)}`);
  if (!Number.isFinite(state.x)) throw new Error(`restorePlayer: x must be a finite number, got ${state.x}`);
  if (!Number.isFinite(state.y)) throw new Error(`restorePlayer: y must be a finite number, got ${state.y}`);
  if (!Number.isFinite(state.maxHp) || state.maxHp <= 0) throw new Error(`restorePlayer: maxHp must be a finite number > 0, got ${state.maxHp}`);
  if (!Number.isFinite(state.hp)) throw new Error(`restorePlayer: hp must be a finite number, got ${state.hp}`);
  if (!Number.isFinite(state.damage) || state.damage < 0) throw new Error(`restorePlayer: damage must be a finite number >= 0, got ${state.damage}`);
  if (!Number.isInteger(state.slot) || state.slot < 0) throw new Error(`restorePlayer: slot must be a finite integer >= 0, got ${state.slot}`);
  if (!Number.isFinite(state.lastAttackTick)) throw new Error(`restorePlayer: lastAttackTick must be a finite number, got ${state.lastAttackTick}`);
  if (state.respawnAtTick !== undefined && (!Number.isInteger(state.respawnAtTick) || state.respawnAtTick < 0))
    throw new Error(`restorePlayer: respawnAtTick must be a finite integer >= 0, got ${state.respawnAtTick}`);
  const restored: PlayerState = {
    ...state,
    x: clamp(state.x, PLAYER_RADIUS, ARENA - PLAYER_RADIUS),
    y: clamp(state.y, PLAYER_RADIUS, ARENA - PLAYER_RADIUS),
    hp: clamp(state.hp, 0, state.maxHp),
    dirX: 0,
    dirY: 0,
  };
  if (restored.respawnAtTick !== undefined && room.tick >= restored.respawnAtTick) {
    // The down timer already expired while the player was away: normalise
    // exactly like stepRoom's respawn path so an hp-0 player is never active.
    restored.hp = restored.maxHp;
    Object.assign(restored, spawnPoint(restored.slot));
    delete restored.respawnAtTick;
  }
  room.nextSlot = Math.max(room.nextSlot, restored.slot + 1);
  room.players.set(restored.id, restored);
  return restored;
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
  if (isDown(attacker, room.tick) || attacker.hp <= 0) return false;
  if (playerTarget && (isDown(playerTarget, room.tick) || playerTarget.hp <= 0)) return false;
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
    // A struck passive creature runs instead of shrugging: it is prey.
    else if (enemy.behavior === "passive") enemy.fleeUntil = room.tick + FLEE_TICKS;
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
  // Sort the players once per tick: separation, the enemy AI and fleeing all
  // iterate the same id order, so the result stays deterministic and no inner
  // loop re-sorts.
  const players = [...room.players.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  // Settle bodies before the AI aims (a telegraph must lock on a real position)
  // and again after it moves, so chasing enemies cannot end up stacked either.
  separateBodies(room, players);
  stepEnemies(room, players);
  separateBodies(room, players);
}

/**
 * Push overlapping bodies apart, deterministically: players and enemies are
 * one list sorted by id, every pair is resolved in that order, and the whole
 * pass repeats a fixed number of times so a later push cannot leave an earlier
 * pair overlapping. Each body is clamped with its OWN radius; a push that a
 * wall clips is handed to the other body instead of being discarded. Without it, actors occupy
 * the same point exactly (the spawn slots do, and enemies chasing the same
 * player do), which makes the fight unreadable and would break any future
 * body-blocking or PvP. Down players are not obstacles.
 */
const MAX_SEPARATION_PASSES = 32;

function separateBodies(room: RoomState, players: PlayerState[]): void {
  const bodies: Array<{ body: { x: number; y: number }; radius: number }> = [
    ...players.filter((p) => !isDown(p, room.tick)).map((p) => ({ body: p, radius: PLAYER_RADIUS })),
    ...[...room.enemies.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).map((e) => ({ body: e, radius: ENEMY_RADIUS })),
  ];
  // Repeated bounded passes: one pass leaves three-or-more stacks (and a pair
  // re-overlapped by a later push) still intersecting. Each body clamps by its
  // OWN radius; a push a wall clips is carried to the other body, so a
  // coincident pair at the edge ends a full diameter apart, not one radius.
  for (let pass = 0; pass < MAX_SEPARATION_PASSES; pass++) {
    let moved = false;
    for (let i = 0; i < bodies.length; i++) {
      for (let j = i + 1; j < bodies.length; j++) {
        const a = bodies[i].body;
        const b = bodies[j].body;
        const ra = bodies[i].radius;
        const rb = bodies[j].radius;
        const min = ra + rb;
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
        const aWantX = a.x - ux * half;
        const aWantY = a.y - uy * half;
        a.x = clamp(aWantX, ra, ARENA - ra);
        a.y = clamp(aWantY, ra, ARENA - ra);
        const carryX = a.x - aWantX;
        const carryY = a.y - aWantY;
        b.x = clamp(b.x + ux * half + carryX, rb, ARENA - rb);
        b.y = clamp(b.y + uy * half + carryY, rb, ARENA - rb);
      }
    }
    if (!moved) break;
  }
}

/**
 * Enemy AI, deterministic: sorted ids, nearest up player with an id tie-break.
 * A chaser walks toward its target; in range it locks a telegraph and strikes
 * after the wind-up, hitting whoever is still inside the radius at the locked
 * point (so leaving the circle dodges it). A passive creature only ambles.
 */
function stepEnemies(room: RoomState, players: PlayerState[]): void {
  const enemies = [...room.enemies.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const enemy of enemies) {
    if (enemy.behavior === "passive") {
      if (enemy.fleeUntil !== undefined && room.tick < enemy.fleeUntil) flee(enemy, room, players);
      else {
        enemy.fleeUntil = undefined;
        wander(enemy, room.tick);
      }
      continue;
    }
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
    for (const p of players) {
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

/** Deterministic [0, 1) from a string key: FNV-1a, no state, no randomness. */
function hash01(key: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h / 4294967296;
}

/**
 * Run from the nearest up player: a struck creature is prey, not scenery.
 * The direction is recomputed each tick, so a second attacker turns it
 * without any stored target.
 */
function flee(enemy: EnemyState, room: RoomState, players: PlayerState[]): void {
  let nearest: PlayerState | undefined;
  let distance = Number.POSITIVE_INFINITY;
  for (const p of players) {
    if (isDown(p, room.tick)) continue;
    const d = Math.hypot(p.x - enemy.x, p.y - enemy.y);
    if (d < distance) {
      distance = d;
      nearest = p;
    }
  }
  if (!nearest || distance === 0) return;
  const dx = (enemy.x - nearest.x) / distance;
  const dy = (enemy.y - nearest.y) / distance;
  enemy.x = clamp(enemy.x + dx * enemy.speed * DT, ENEMY_RADIUS, ARENA - ENEMY_RADIUS);
  enemy.y = clamp(enemy.y + dy * enemy.speed * DT, ENEMY_RADIUS, ARENA - ENEMY_RADIUS);
}

/**
 * A passive creature's amble: every few seconds it picks a point inside its
 * home circle (sometimes dwelling instead) and walks there. Pure in
 * (id, home, tick), so live and replay agree without any stored wander state.
 */
function wander(enemy: EnemyState, tick: number): void {
  const bucket = Math.floor(tick / WANDER_PERIOD_TICKS);
  if (hash01(`${enemy.id}:${bucket}:dwell`) < 0.3) return;
  const angle = hash01(`${enemy.id}:${bucket}:angle`) * Math.PI * 2;
  const reach = 0.3 + 0.7 * hash01(`${enemy.id}:${bucket}:reach`);
  const targetX = clamp(enemy.homeX + Math.cos(angle) * WANDER_RADIUS * reach, ENEMY_RADIUS, ARENA - ENEMY_RADIUS);
  const targetY = clamp(enemy.homeY + Math.sin(angle) * WANDER_RADIUS * reach, ENEMY_RADIUS, ARENA - ENEMY_RADIUS);
  const dx = targetX - enemy.x;
  const dy = targetY - enemy.y;
  const distance = Math.hypot(dx, dy);
  if (distance < 2) return;
  const move = Math.min(enemy.speed * WANDER_SPEED_FACTOR * DT, distance);
  enemy.x = clamp(enemy.x + (dx / distance) * move, ENEMY_RADIUS, ARENA - ENEMY_RADIUS);
  enemy.y = clamp(enemy.y + (dy / distance) * move, ENEMY_RADIUS, ARENA - ENEMY_RADIUS);
}

export function snapshot(room: RoomState): Snapshot {
  const players: PlayerSnapshot[] = [];
  for (const p of room.players.values()) players.push({ id: p.id, x: p.x, y: p.y, hp: p.hp, maxHp: p.maxHp });
  const enemies: EnemySnapshot[] = [];
  for (const e of room.enemies.values()) {
    enemies.push({
      id: e.id,
      kind: e.kind,
      behavior: e.behavior,
      x: e.x,
      y: e.y,
      hp: e.hp,
      maxHp: e.maxHp,
      ...(e.strikeAtTick !== undefined ? { strike: { x: e.strikeX ?? e.x, y: e.strikeY ?? e.y, atTick: e.strikeAtTick } } : {}),
    });
  }
  return { tick: room.tick, players, enemies };
}
