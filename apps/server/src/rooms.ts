import {
  ARENA,
  TICK_HZ,
  addPlayer,
  createRoom as createWorld,
  removePlayer,
  type PlayerId,
  type RoomId,
  type RoomInfo,
  type RoomState,
} from "@far-beyond-the-sun/engine";
import { SIM_TAG, createCommandLog, record, rotateCommandLog, type CommandLog } from "./command-log";

export const HUB_ID: RoomId = "hub-1";
export const ACTIVITY_KIND = "spar";
export const ACTIVITY_CAPACITY = 4;
export const HUB_CAPACITY = 8;
/** The beacon sits at the arena center, so it follows the engine's size. */
export const ARENA_CENTER = ARENA / 2;
export const BEACON_RADIUS = 80;
export const ACTIVITY_TICKS = 30 * TICK_HZ;
export const MAX_ACTIVITIES = 2;
export const WIN_XP = 100;
export const LOSE_XP = 25;
export const CHAT_HISTORY = 50;

export interface ChatLine {
  from: PlayerId;
  text: string;
  tick: number;
}

export interface ActivityState {
  kind: string;
  /** In this room's own tick, so the room stays self-contained. */
  endsAtTick: number;
  /** Beacons held, one point per tick inside the beacon. */
  scores: Map<PlayerId, number>;
  /** Results were handed out; the room only lives on to hold players the hub cannot take yet. */
  finished: boolean;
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
  };
}

export function createActivity(id: RoomId, ticks: number): Room {
  const log = createCommandLog(SIM_TAG, TICK_HZ);
  record(log, { tick: 0, type: "activity_created", activity: ACTIVITY_KIND, endsAtTick: ticks });
  return {
    id,
    kind: "activity",
    world: createWorld(),
    players: new Set(),
    groups: new Map(),
    invites: new Map(),
    chat: [],
    log,
    activity: { kind: ACTIVITY_KIND, endsAtTick: ticks, scores: new Map(), finished: false },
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
  addPlayer(room.world, playerId);
  room.players.add(playerId);
  // Keep a score earned before a disconnect: it is still the same round.
  if (room.activity && !room.activity.scores.has(playerId)) room.activity.scores.set(playerId, 0);
  record(room.log, { tick: room.world.tick, type: "join", player: playerId });
}

export function leaveRoom(room: Room, playerId: PlayerId): void {
  if (!room.players.delete(playerId)) return;
  removePlayer(room.world, playerId);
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
  const invites = [...room.invites]
    .flatMap(([to, froms]) => [...froms].map((from) => ({ from, to })))
    .sort((a, b) => (a.to === b.to ? (a.from < b.from ? -1 : a.from > b.from ? 1 : 0) : a.to < b.to ? -1 : 1));
  return {
    id: room.id,
    kind: room.kind,
    players: [...room.players].sort(),
    groups: [...room.groups.values()].map((members) => [...members].sort()).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)),
    invites,
    endsAtTick: room.activity?.endsAtTick,
    beacon: room.activity ? { x: ARENA_CENTER, y: ARENA_CENTER, radius: BEACON_RADIUS } : undefined,
  };
}

/** One point per tick a player spends inside the beacon. */
export function scoreActivity(room: Room): void {
  const activity = room.activity;
  if (!activity) return;
  for (const playerId of room.players) {
    const p = room.world.players.get(playerId);
    if (!p) continue;
    if (Math.hypot(p.x - ARENA_CENTER, p.y - ARENA_CENTER) <= BEACON_RADIUS) {
      activity.scores.set(playerId, (activity.scores.get(playerId) ?? 0) + 1);
    }
  }
}

/** Highest score wins; ties break by sorted player id, so the result is deterministic. */
export function activityWinner(room: Room): PlayerId | undefined {
  const activity = room.activity;
  if (!activity) return undefined;
  let best: PlayerId | undefined;
  let bestScore = -1;
  // Participants, not just those still connected: a scorer who dropped keeps
  // the score leaveRoom preserved, so a brief disconnect cannot hand the win
  // to a lower scorer.
  for (const playerId of [...activity.scores.keys()].sort()) {
    const score = activity.scores.get(playerId) ?? 0;
    if (score > bestScore) {
      best = playerId;
      bestScore = score;
    }
  }
  return best;
}

export function activityFinished(room: Room): boolean {
  return room.activity !== undefined && room.world.tick >= room.activity.endsAtTick;
}

export function groupOf(room: Room, playerId: PlayerId): Set<PlayerId> | undefined {
  for (const members of room.groups.values()) if (members.has(playerId)) return members;
  return undefined;
}
