import {
  ARENA_CENTER,
  AREA_KIND,
  TICK_HZ,
  addPlayer,
  createRoom as createWorld,
  populateArea,
  removePlayer,
  restorePlayer,
  spawnCreature,
  type AreaContent,
  type PlayerId,
  type PlayerState,
  type RoomId,
  type RoomInfo,
  type RoomState,
} from "@far-beyond-the-sun/engine";

// The rules live in the engine now; these re-exports keep the server-facing names.
export { ARENA_CENTER, type AreaContent };
import { SIM_TAG, createCommandLog, logEnemy, record, rotateCommandLog, type CommandLog } from "./command-log";

export const HUB_ID: RoomId = "hub-1";
export const AREA_ID: RoomId = "area-1";
export const HUB_CAPACITY = 8;
export const AREA_CAPACITY = 8;
export const CHAT_HISTORY = 50;

export interface ChatLine {
  from: PlayerId;
  text: string;
  tick: number;
}

/** What the field needs beyond its world: its content and pending respawns. */
export interface AreaRuntime {
  content: AreaContent;
  /** Respawn tick per spawn id, present only while that creature is dead. */
  respawns: Map<string, number>;
}

export interface Room {
  id: RoomId;
  kind: "hub" | "area";
  world: RoomState;
  players: Set<PlayerId>;
  groups: Map<string, Set<PlayerId>>;
  /** Pending group invites: target -> inviters. A player joins a group only by accepting. */
  invites: Map<PlayerId, Set<PlayerId>>;
  chat: ChatLine[];
  log: CommandLog;
  /**
   * Field players who disconnected while in this room: their last state is
   * kept here so a reconnect resumes on the same spot with the same hp
   * instead of respawning fresh.
   */
  departed: Map<PlayerId, PlayerState>;
  /** The field's own runtime; absent in the hub. */
  area?: AreaRuntime;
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

export function createArea(id: RoomId, content: AreaContent): Room {
  const log = createCommandLog(SIM_TAG, TICK_HZ);
  const world = createWorld();
  populateArea(world, content);
  // The created event carries what the content spawned: replay rebuilds the
  // room from it. Sorted ids keep the log canonical.
  record(log, {
    tick: 0,
    type: "activity_created",
    activity: AREA_KIND,
    enemies: [...world.enemies.values()].map(logEnemy).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
  });
  return {
    id,
    kind: "area",
    world,
    players: new Set(),
    groups: new Map(),
    invites: new Map(),
    chat: [],
    log,
    departed: new Map(),
    area: { content, respawns: new Map() },
  };
}

/**
 * One tick of the field's spawner: a killed creature comes back at its spawn
 * point after the content's delay. Every return is recorded as a `spawn`
 * event, so replay follows it exactly like the initial spawns.
 *
 * Pending respawn timers live in this in-memory runtime and are not persisted.
 * A restart recreates the area and populates its initial creatures immediately
 * (`createArea`), so no creature waits out a lost timer; chat and logs are
 * ephemeral on restart too.
 */
export function stepArea(room: Room): void {
  const runtime = room.area;
  if (!runtime) return;
  for (const spawn of runtime.content.spawns) {
    if (room.world.enemies.has(spawn.id)) {
      runtime.respawns.delete(spawn.id); // alive (again): nothing pending
      continue;
    }
    const due = runtime.respawns.get(spawn.id);
    if (due === undefined) {
      runtime.respawns.set(spawn.id, room.world.tick + runtime.content.respawnTicks);
      continue;
    }
    if (room.world.tick < due) continue;
    runtime.respawns.delete(spawn.id);
    if (!spawnCreature(room.world, runtime.content, spawn)) continue;
    record(room.log, { tick: room.world.tick, type: "spawn", enemy: logEnemy(room.world.enemies.get(spawn.id)!) });
  }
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
  if (room.kind === "area") {
    const saved = room.departed.get(playerId);
    if (saved) {
      const restored: PlayerState = { ...saved, dirX: 0, dirY: 0 };
      restorePlayer(room.world, restored);
      room.players.add(playerId);
      room.departed.delete(playerId);
      record(room.log, { tick: room.world.tick, type: "restore", player: playerId, state: restored });
      return;
    }
  }
  addPlayer(room.world, playerId);
  room.players.add(playerId);
  record(room.log, { tick: room.world.tick, type: "join", player: playerId });
}

export function leaveRoom(room: Room, playerId: PlayerId, options: { keepState?: boolean } = {}): void {
  if (!room.players.delete(playerId)) return;
  if (options.keepState === true && room.kind === "area") {
    const player = room.world.players.get(playerId);
    if (player) room.departed.set(playerId, { ...player, dirX: 0, dirY: 0 });
  }
  removePlayer(room.world, playerId);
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
  };
}

export function groupOf(room: Room, playerId: PlayerId): Set<PlayerId> | undefined {
  for (const members of room.groups.values()) if (members.has(playerId)) return members;
  return undefined;
}
