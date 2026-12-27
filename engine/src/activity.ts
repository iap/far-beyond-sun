/**
 * Activity rules, pure and shared: each activity kind is one definition the
 * server, replay and (later) the client all run. Adding a kind means adding
 * one object here and one registry entry - not editing the room lifecycle.
 */
import { ARENA, isDown, spawnEnemy, type RoomState } from "./sim";
import type { PlayerId } from "./protocol";

/** The beacon sits at the arena center, so it follows the engine's size. */
export const ARENA_CENTER = ARENA / 2;
/**
 * Smaller than the 60-unit spawn offset on purpose: a player who never moves
 * must not score, or the spar decides itself (everyone tied inside, winner by
 * sorted id). Contesting the middle is the activity.
 */
export const BEACON_RADIUS = 40;

export const SPAR_KIND = "spar";
export const DUNGEON_KIND = "dungeon";

/** Per-round activity state; `endsAtTick` is in the room's own tick. */
export interface ActivityState {
  kind: string;
  endsAtTick: number;
  /** Points per participant (spar: beacon ticks). */
  scores: Map<PlayerId, number>;
  /** Results were handed out; the room only lives on to hold waiting players. */
  finished: boolean;
}

/** What the client needs to draw the objective. */
export interface ActivityInfo {
  endsAtTick: number;
  beacon?: { x: number; y: number; radius: number };
}

/**
 * One activity kind. Every method is pure over the room state, so the same
 * rules run on the server, in replay and (later) offline in the client.
 */
export interface ActivityDefinition<Content = unknown> {
  kind: string;
  /** Build the starting state, including any content it spawns into the room. */
  create(room: RoomState, ticks: number, content?: Content): ActivityState;
  /** One tick of rules (scoring). Runs before `finished`. */
  step(room: RoomState, activity: ActivityState): void;
  finished(room: RoomState, activity: ActivityState): boolean;
  /** Single winner by score, for versus kinds. */
  winner(room: RoomState, activity: ActivityState): PlayerId | undefined;
  /** True when everyone succeeds together; undefined for versus kinds. */
  cleared?(room: RoomState, activity: ActivityState): boolean;
  info(room: RoomState, activity: ActivityState): ActivityInfo;
}

/**
 * Highest positive score wins; ties break by sorted player id, so the result
 * is deterministic. A best score of 0 (or no scores at all) is a draw: no
 * winner. A negative best is impossible but the same draw rule applies.
 */
function topScore(activity: ActivityState): PlayerId | undefined {
  let best: PlayerId | undefined;
  let bestScore = 0;
  for (const playerId of [...activity.scores.keys()].sort()) {
    const score = activity.scores.get(playerId) ?? 0;
    if (score > bestScore) {
      best = playerId;
      bestScore = score;
    }
  }
  return best;
}

/** Hold the beacon: one point per tick a player spends inside it. */
export const spar: ActivityDefinition = {
  kind: SPAR_KIND,
  create: (_room, ticks) => ({ kind: SPAR_KIND, endsAtTick: ticks, scores: new Map(), finished: false }),
  step(room, activity) {
    for (const p of room.players.values()) {
      // Every participant is on the board from the start: a 0 score still
      // counts as a participant, so `winner` can require an opponent without
      // depending on the host to seed the map.
      if (!activity.scores.has(p.id)) activity.scores.set(p.id, 0);
      if (isDown(p, room.tick)) continue; // a down player holds nothing
      if (Math.hypot(p.x - ARENA_CENTER, p.y - ARENA_CENTER) <= BEACON_RADIUS) {
        activity.scores.set(p.id, (activity.scores.get(p.id) ?? 0) + 1);
      }
    }
  },
  finished: (room, activity) => room.tick >= activity.endsAtTick,
  // An opponent is required: a solo participant has no winner no matter how
  // much they score, and two idle participants (0-0) are a draw. `scores`
  // holds one entry per participant because `step` seeds every room player.
  winner: (_room, activity) => (activity.scores.size < 2 ? undefined : topScore(activity)),
  info: (_room, activity) => ({ endsAtTick: activity.endsAtTick, beacon: { x: ARENA_CENTER, y: ARENA_CENTER, radius: BEACON_RADIUS } }),
};

/** Encounter numbers in one place, tuned with a headless bot (see the PRs). */
export interface DungeonContent {
  huskHp: number;
  huskDamage: number;
  huskSpeed: number;
  wardenHp: number;
  wardenDamage: number;
  wardenRange: number;
  wardenSpeed: number;
}

export const DUNGEON_CONTENT: DungeonContent = {
  huskHp: 160,
  huskDamage: 12,
  huskSpeed: 150,
  wardenHp: 800,
  wardenDamage: 22,
  wardenRange: 95,
  wardenSpeed: 175,
};

/** The encounter's enemy ids: one list, so a re-create can clear exactly its own. */
const ENCOUNTER_IDS = ["e_husk_1", "e_husk_2", "e_warden"] as const;

/** Clear both husks and the warden before the timer: cooperative. */
export const dungeon: ActivityDefinition<Partial<DungeonContent> | undefined> = {
  kind: DUNGEON_KIND,
  create(room, ticks, override) {
    const content = { ...DUNGEON_CONTENT, ...override };
    // A re-created encounter starts clean: spawnEnemy is idempotent by id, so
    // without this a second create would keep the previous round's hurt enemies.
    for (const id of ENCOUNTER_IDS) room.enemies.delete(id);
    const husk = { hp: content.huskHp, damage: content.huskDamage, speed: content.huskSpeed, aggroRadius: 400 };
    spawnEnemy(room, "e_husk_1", "husk", { x: ARENA_CENTER - 160, y: ARENA_CENTER - 140 }, husk);
    spawnEnemy(room, "e_husk_2", "husk", { x: ARENA_CENTER + 160, y: ARENA_CENTER - 140 }, husk);
    // The warden out-ranges the player and is nearly as fast: dodge the
    // telegraph and punish the recovery. Its short aggro radius gives the
    // encounter an approach and a second beat.
    spawnEnemy(
      room,
      "e_warden",
      "warden",
      { x: ARENA_CENTER, y: ARENA_CENTER - 220 },
      {
        hp: content.wardenHp,
        damage: content.wardenDamage,
        attackRange: content.wardenRange,
        speed: content.wardenSpeed,
        aggroRadius: 180,
      },
    );
    return { kind: DUNGEON_KIND, endsAtTick: ticks, scores: new Map(), finished: false };
  },
  step: () => {}, // nothing scores; the outcome is the enemies
  finished: (room, activity) => room.enemies.size === 0 || room.tick >= activity.endsAtTick,
  winner: () => undefined, // cooperative: `cleared` decides the outcome for everyone
  cleared: (room) => room.enemies.size === 0,
  info: (_room, activity) => ({ endsAtTick: activity.endsAtTick }),
};

const REGISTRY = new Map<string, ActivityDefinition>([
  [SPAR_KIND, spar],
  [DUNGEON_KIND, dungeon as ActivityDefinition],
]);

/** Every registered kind, derived from the registry so the two cannot drift. */
export const ACTIVITY_KINDS: readonly string[] = [...REGISTRY.keys()];

export function activityDefinition(kind: string): ActivityDefinition | undefined {
  return REGISTRY.get(kind);
}
