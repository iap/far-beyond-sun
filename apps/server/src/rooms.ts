import {
  ACTIVITY_KINDS as ENGINE_ACTIVITY_KINDS,
  ARENA_CENTER,
  BEACON_RADIUS,
  DUNGEON_CONTENT,
  TICK_HZ,
  activityDefinition,
  addPlayer,
  createRoom as createWorld,
  removePlayer,
  restorePlayer,
  type ActivityState,
  type DungeonContent,
  type PlayerId,
  type PlayerState,
  type RoomId,
  type RoomInfo,
  type RoomState,
} from "@far-beyond-the-sun/engine";

// The rules live in the engine now; these re-exports keep the server-facing names.
export { ARENA_CENTER, BEACON_RADIUS, DUNGEON_CONTENT, type DungeonContent, type ActivityState };
import { SIM_TAG, checkpointOf, createCommandLog, record, rotateCommandLog, type CommandLog } from "./command-log";

export const HUB_ID: RoomId = "hub-1";
export type ActivityKind = "spar" | "dungeon";
export const ACTIVITY_KINDS = ENGINE_ACTIVITY_KINDS as readonly ActivityKind[];
export const ACTIVITY_KIND: ActivityKind = "spar";
export const ACTIVITY_CAPACITY = 4;
export const HUB_CAPACITY = 8;
export const ACTIVITY_TICKS = 30 * TICK_HZ;
/** The dungeon allows a longer fight than the spar round. */
export const DUNGEON_TICKS = 5 * 60 * TICK_HZ;
export const MAX_ACTIVITIES = 2;
export const WIN_XP = 100;
export const LOSE_XP = 25;
export const CHAT_HISTORY = 50;

export interface ChatLine {
  from: PlayerId;
  text: string;
  tick: number;
}

export interface Room {
  id: RoomId;
  kind: "hub" | "activity";
  world: RoomState;
  players: Set<PlayerId>;
  groups: Map<string, Set<PlayerId>>;
  /** Pending group invites: target -> inviters. A player joins a group only by accepting. */
  invites: Map<PlayerId, Set<PlayerId>>;
  chat: ChatLine[];
  log: CommandLog;
  activity?: ActivityState;
  /**
   * State of players who dropped out of a running activity (socket closed):
   * kept so a reconnect inside the same round restores their hp, down state,
   * position and slot instead of healing them at the spawn point. Cleared
   * entry by entry on restore and with the room on retirement.
   */
  departed: Map<PlayerId, PlayerState>;
  /** Tick the room became empty, so an abandoned activity can be retired after a grace. */
  emptySinceTick?: number;
}

export function createHub(): Room {
  return {
    id: HUB_ID,
    kind: "hub",
    world: createWorld(),
    players: new Set(),
    groups: new Map(),
    invites: new Map(),
    chat: [],
    log: createCommandLog(SIM_TAG, TICK_HZ),
    departed: new Map(),
  };
}

export function createActivity(id: RoomId, ticks: number, kind: ActivityKind = ACTIVITY_KIND, content: DungeonContent = DUNGEON_CONTENT): Room {
  const world = createWorld();
  // The kind's own rules build the state (spawns, scores); the room only hosts it.
  const activity = activityDefinition(kind)!.create(world, ticks, content);
  // Genesis must describe the created world, not an empty room: replay rebuilds
  // enemies from the checkpoint, so a log created before the spawns diverges.
  const log = createCommandLog(SIM_TAG, TICK_HZ);
  log.base = checkpointOf(world);
  record(log, { tick: 0, type: "activity_created", activity: kind, endsAtTick: ticks });
  return {
    id,
    kind: "activity",
    world,
    players: new Set(),
    groups: new Map(),
    invites: new Map(),
    chat: [],
    log,
    activity,
    departed: new Map(),
  };
}

/**
 * Rotate the room's command log if it reached its bound. The server tick
 * loop calls this after each tick's broadcast, before anything else can
 * record at the new tick, so the checkpoint is a true tick-boundary state.
 */
export function maybeRotateRoomLog(room: Room): boolean {
  return rotateCommandLog(room.log, room.world);
}

export function joinRoom(room: Room, playerId: PlayerId): void {
  if (room.players.has(playerId)) return;
  // A player who dropped out of this running activity comes back exactly as
  // they left (hp, down timer, position, slot): a reload must not heal or
  // revive. A finished activity has nothing left to play, so its players
  // re-enter normally and are moved to the hub.
  const departed = room.kind === "activity" && !room.activity?.finished ? room.departed.get(playerId) : undefined;
  if (departed) {
    room.departed.delete(playerId);
    restorePlayer(room.world, departed);
    room.players.add(playerId);
    room.emptySinceTick = undefined; // occupied again: the retirement grace stops
    if (room.activity && !room.activity.scores.has(playerId)) room.activity.scores.set(playerId, 0);
    // The log must reproduce the restored state: replay has no way to know
    // the player's hp/position from a bare join.
    record(room.log, { tick: room.world.tick, type: "restore", player: playerId, state: { ...departed, dirX: 0, dirY: 0 } });
    return;
  }
  addPlayer(room.world, playerId);
  room.players.add(playerId);
  room.emptySinceTick = undefined; // occupied again: the retirement grace stops
  // Keep a score earned before a disconnect: it is still the same round.
  if (room.activity && !room.activity.scores.has(playerId)) room.activity.scores.set(playerId, 0);
  record(room.log, { tick: room.world.tick, type: "join", player: playerId });
}

export function leaveRoom(room: Room, playerId: PlayerId): void {
  if (!room.players.delete(playerId)) return;
  const departing = room.world.players.get(playerId);
  if (departing && room.kind === "activity" && !room.activity?.finished) {
    // Keep the state for a reconnect inside the same round (see joinRoom).
    room.departed.set(playerId, { ...departing, dirX: 0, dirY: 0 });
  }
  removePlayer(room.world, playerId);
  // An activity nobody is in is abandoned: mark when it emptied so the tick
  // loop can retire it after a grace instead of holding a launch slot until
  // its timer. A finished room keeps its waiting players and its retained log.
  if (room.kind === "activity" && room.players.size === 0 && !room.activity?.finished) room.emptySinceTick = room.world.tick;
  // The score stays until the activity ends: a short drop must not change the winner.
  room.invites.delete(playerId);
  for (const inviters of room.invites.values()) inviters.delete(playerId);
  for (const [groupId, members] of room.groups) {
    members.delete(playerId);
    if (members.size < 2) room.groups.delete(groupId);
  }
  record(room.log, { tick: room.world.tick, type: "leave", player: playerId });
}

export function roomInfo(room: Room): RoomInfo {
  const objective = room.activity ? activityDefinition(room.activity.kind)?.info(room.world, room.activity) : undefined;
  const invites = [...room.invites]
    .flatMap(([to, froms]) => [...froms].map((from) => ({ from, to })))
    .sort((a, b) => (a.to === b.to ? (a.from < b.from ? -1 : a.from > b.from ? 1 : 0) : a.to < b.to ? -1 : 1));
  return {
    id: room.id,
    kind: room.kind,
    players: [...room.players].sort(),
    groups: [...room.groups.values()].map((members) => [...members].sort()).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)),
    invites,
    // Activities only: which kind is running, so the HUD can title it.
    activity: room.activity?.kind,
    // Per-kind objective info: the spar has a beacon, the dungeon does not.
    endsAtTick: objective?.endsAtTick,
    beacon: objective?.beacon,
  };
}

/** One tick of the activity's rules (the definition owns what "scoring" means). */
export function scoreActivity(room: Room): void {
  const activity = room.activity;
  if (!activity) return;
  activityDefinition(activity.kind)?.step(room.world, activity);
}

/**
 * Winner of a versus activity: highest positive score, ties broken by sorted
 * player id (deterministic). A zero best score is a draw, and a spar needs at
 * least two participants; cooperative kinds return undefined (see `cleared`).
 */
export function activityWinner(room: Room): PlayerId | undefined {
  const activity = room.activity;
  if (!activity) return undefined;
  return activityDefinition(activity.kind)?.winner(room.world, activity);
}

/** True when everyone succeeds together (co-op kinds); undefined for versus kinds. */
export function activityCleared(room: Room): boolean | undefined {
  const activity = room.activity;
  if (!activity) return undefined;
  return activityDefinition(activity.kind)?.cleared?.(room.world, activity);
}

export function activityFinished(room: Room): boolean {
  const activity = room.activity;
  if (!activity) return false;
  return activityDefinition(activity.kind)?.finished(room.world, activity) ?? false;
}

export function groupOf(room: Room, playerId: PlayerId): Set<PlayerId> | undefined {
  for (const members of room.groups.values()) if (members.has(playerId)) return members;
  return undefined;
}
