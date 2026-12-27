/**
 * Area content, pure and shared: the field's creature kinds and spawn points,
 * and the one function that places them in a room. The field is a shared
 * place - creatures live on it, players come and go, and it never ends on its
 * own.
 */
import type { EnemyBehavior } from "./protocol";
import { ARENA, ENEMY_DAMAGE, spawnEnemy, type EnemyConfig, type RoomState } from "./sim";

/** The arena's middle; maps lay their content out around it. */
export const ARENA_CENTER = ARENA / 2;

/**
 * The radius around the entry points that stays free of spawns: a creature
 * wandering its full WANDER_RADIUS must never drift onto a spawning player.
 */
export const SAFE_RING_RADIUS = 100;

export const AREA_KIND = "area";

/**
 * One kind of field creature: what it takes to kill, what a kill is worth and
 * how it behaves. Kinds default to passive prey (wander, flee when struck); a
 * hostile kind hunts and strikes players inside its aggro radius instead.
 */
export interface CreatureKind {
  kind: string;
  hp: number;
  speed: number;
  /** Xp the player who lands the killing blow earns. */
  xp: number;
  /** `passive` (default) wanders and flees when struck; `hostile` hunts and strikes. */
  behavior?: EnemyBehavior;
  /** Damage per landed strike. Defaults to 0 for passive kinds and `ENEMY_DAMAGE` for hostile ones. */
  damage?: number;
  /** Hostile aggro radius (engine default when omitted). */
  aggroRadius?: number;
  /** Hostile attack reach (engine default when omitted). */
  attackRange?: number;
  /** Hostile attack cooldown in ticks (engine default when omitted). */
  attackCooldownTicks?: number;
}

/** One spawn point: a fixed id and home, so a respawn restores the same creature. */
export interface CreatureSpawn {
  id: string;
  kind: string;
  x: number;
  y: number;
}

/** The field's content: what lives there and how long a killed creature stays gone. */
export interface AreaContent {
  creatures: CreatureKind[];
  spawns: CreatureSpawn[];
  /** Ticks between a creature's death and its respawn at the same point. */
  respawnTicks: number;
}

/**
 * One green field a few camera views wide: two creature kinds in loose
 * clusters, none near the entry in the middle (the safe ring), and a fast
 * respawn so the map never goes quiet while a player crosses it. Mosslings
 * are passive prey that flee when struck; thorncaps are territorial, hunt a
 * player inside their aggro radius and strike with a telegraphed hit.
 */
export const AREA_CONTENT: AreaContent = {
  creatures: [
    { kind: "mossling", hp: 100, speed: 90, xp: 25 },
    {
      kind: "thorncap",
      hp: 240,
      speed: 70,
      xp: 60,
      behavior: "hostile",
      damage: ENEMY_DAMAGE,
      aggroRadius: 220,
    },
  ],
  spawns: [
    { id: "c_01", kind: "mossling", x: 250, y: 280 },
    { id: "c_02", kind: "mossling", x: 300, y: 240 },
    { id: "c_03", kind: "thorncap", x: 220, y: 330 },
    { id: "c_04", kind: "mossling", x: 760, y: 260 },
    { id: "c_05", kind: "thorncap", x: 800, y: 320 },
    { id: "c_06", kind: "mossling", x: 720, y: 320 },
    { id: "c_07", kind: "mossling", x: 260, y: 740 },
    { id: "c_08", kind: "thorncap", x: 320, y: 790 },
    { id: "c_09", kind: "mossling", x: 210, y: 700 },
    { id: "c_10", kind: "mossling", x: 740, y: 760 },
    { id: "c_11", kind: "mossling", x: 800, y: 700 },
    { id: "c_12", kind: "thorncap", x: 700, y: 810 },
    { id: "c_13", kind: "mossling", x: 480, y: 180 },
    { id: "c_14", kind: "mossling", x: 540, y: 220 },
    { id: "c_15", kind: "mossling", x: 500, y: 820 },
    { id: "c_16", kind: "thorncap", x: 560, y: 780 },
    { id: "c_17", kind: "mossling", x: 160, y: 500 },
    { id: "c_18", kind: "mossling", x: 200, y: 560 },
    { id: "c_19", kind: "thorncap", x: 840, y: 500 },
    { id: "c_20", kind: "mossling", x: 800, y: 440 },
    { id: "c_21", kind: "mossling", x: 200, y: 440 },
  ],
  respawnTicks: 10 * 60,
};

/** The creature kind with this name, from a content table. */
export function creatureKind(content: AreaContent, kind: string): CreatureKind | undefined {
  return content.creatures.find((c) => c.kind === kind);
}

/** Place one spawn point's creature (idempotent: an existing id is left alone). */
export function spawnCreature(room: RoomState, content: AreaContent, spawn: CreatureSpawn): boolean {
  const kind = creatureKind(content, spawn.kind);
  if (!kind) return false;
  const behavior = kind.behavior ?? "passive";
  const config: EnemyConfig = {
    hp: kind.hp,
    speed: kind.speed,
    behavior,
    damage: kind.damage ?? (behavior === "hostile" ? ENEMY_DAMAGE : 0),
    home: { x: spawn.x, y: spawn.y },
    ...(kind.aggroRadius !== undefined ? { aggroRadius: kind.aggroRadius } : {}),
    ...(kind.attackRange !== undefined ? { attackRange: kind.attackRange } : {}),
    ...(kind.attackCooldownTicks !== undefined ? { attackCooldownTicks: kind.attackCooldownTicks } : {}),
  };
  spawnEnemy(room, spawn.id, kind.kind, { x: spawn.x, y: spawn.y }, config);
  return true;
}

/** Fill a room with its content's creatures: the field's initial population. */
export function populateArea(room: RoomState, content: AreaContent = AREA_CONTENT): void {
  for (const spawn of content.spawns) spawnCreature(room, content, spawn);
}
