/**
 * Companion bots: deterministic server-side players that keep the hub alive
 * when few humans are online (the concept's empty-world risk). They are
 * ordinary room members - clients see them in snapshots, group with them and
 * enter the field with them - but have no socket, character or session.
 *
 * Every decision here is a pure function of room state and tick, and every
 * world command a bot issues is recorded in the room's command log exactly
 * like a client's, so replay reproduces each broadcast. Bot chat is recorded
 * for audit only, like any chat.
 */
import { ARENA_CENTER, ATTACK_RANGE, attack, isDown, setDirection, type PlayerId, type RoomState } from "@far-beyond-the-sun/engine";
import { record } from "./command-log";
import { CHAT_HISTORY, type ChatLine, type Room } from "./rooms";

/** Fixed ids: sorted before `p_*`, stable across restarts and readable in chat. */
export const BOT_IDS: readonly PlayerId[] = ["bot_1", "bot_2"];

/** 4 Hz decision cadence: fast enough to feel alive, sparse enough to keep logs small. */
export const BOT_DECISION_TICKS = 15;

/** Per-bot walking state; the server owns one of these per spawned bot. */
export interface BotWalk {
  waypoint: number;
  /** Stand still at a waypoint until this tick. */
  dwellUntil: number;
  /** The last direction recorded in the log, so repeats are not. */
  lastDx: number;
  lastDy: number;
}

export function createBotWalk(): BotWalk {
  return { waypoint: 0, dwellUntil: 0, lastDx: 0, lastDy: 0 };
}

/** Patrol ring inside the hub plaza, one point per side. */
const PATROL = [
  { x: ARENA_CENTER - 170, y: ARENA_CENTER - 130 },
  { x: ARENA_CENTER + 170, y: ARENA_CENTER - 130 },
  { x: ARENA_CENTER + 170, y: ARENA_CENTER + 150 },
  { x: ARENA_CENTER - 170, y: ARENA_CENTER + 150 },
];
const WAYPOINT_REACHED = 24;
const WAYPOINT_DWELL_TICKS = 90;

/**
 * Where a hub bot walks this tick: toward the current waypoint, or nowhere
 * while dwelling or down. The walk state advances as a waypoint is reached.
 */
export function hubBotDirection(world: RoomState, bot: PlayerId, walk: BotWalk, tick: number): { dx: number; dy: number } | undefined {
  const player = world.players.get(bot);
  if (!player || isDown(player, tick)) return undefined;
  if (tick < walk.dwellUntil) return { dx: 0, dy: 0 };
  const target = PATROL[walk.waypoint % PATROL.length];
  const dx = target.x - player.x;
  const dy = target.y - player.y;
  const distance = Math.hypot(dx, dy);
  if (distance <= WAYPOINT_REACHED) {
    walk.waypoint = (walk.waypoint + 1) % PATROL.length;
    walk.dwellUntil = tick + WAYPOINT_DWELL_TICKS;
    return { dx: 0, dy: 0 };
  }
  return { dx: dx / distance, dy: dy / distance };
}

/** One bot decision in the field. */
export interface BotAction {
  direction?: { dx: number; dy: number };
  /** Enemy to strike after the move, when in range. */
  attack?: string;
}

/**
 * Fight the nearest creature (sorted ids, nearest wins, id breaks ties).
 * Undefined while down: the engine's respawn is the bot's timeout.
 */
export function areaBotAction(room: Room, bot: PlayerId): BotAction | undefined {
  const player = room.world.players.get(bot);
  if (!player || isDown(player, room.world.tick)) return undefined;
  const enemies = [...room.world.enemies.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  // Nothing left to fight: stop where we stand. Returning undefined would leave
  // the last direction applied and the bot would slide to the arena wall.
  if (enemies.length === 0) return { direction: { dx: 0, dy: 0 } };
  let target = enemies[0];
  let nearest = Math.hypot(target.x - player.x, target.y - player.y);
  for (const enemy of enemies.slice(1)) {
    const distance = Math.hypot(enemy.x - player.x, enemy.y - player.y);
    if (distance < nearest) {
      nearest = distance;
      target = enemy;
    }
  }
  if (nearest <= ATTACK_RANGE * 0.9) return { direction: { dx: 0, dy: 0 }, attack: target.id };
  return { direction: { dx: (target.x - player.x) / nearest, dy: (target.y - player.y) / nearest } };
}

/**
 * Apply a bot's movement and record it for replay. A direction the world
 * already holds is not recorded again (the log is what replay reads, and the
 * stored direction persists between decisions).
 */
export function botInput(room: Room, bot: PlayerId, dx: number, dy: number): boolean {
  const player = room.world.players.get(bot);
  if (!player || (player.dirX === dx && player.dirY === dy)) return false;
  if (!setDirection(room.world, bot, dx, dy)) return false;
  record(room.log, { tick: room.world.tick, type: "input", player: bot, seq: room.world.tick, dx, dy });
  return true;
}

/** Apply a bot's attack and record it only when it landed, like the server's handler. */
export function botAttack(room: Room, bot: PlayerId, target: string): boolean {
  if (!attack(room.world, bot, target)) return false;
  record(room.log, { tick: room.world.tick, type: "attack", player: bot, target });
  // A bot has no character to award xp to, but the audit log still records
  // the kill (the human path does it in awardKill with the creature's xp).
  if (!room.world.enemies.has(target)) record(room.log, { tick: room.world.tick, type: "kill", player: bot, enemy: target, xp: 0 });
  return true;
}

/** Add one bot chat line to the room history and the audit log; the caller broadcasts it. */
export function botSays(room: Room, bot: PlayerId, text: string): ChatLine {
  const line: ChatLine = { from: bot, text, tick: room.world.tick };
  room.chat.push(line);
  if (room.chat.length > CHAT_HISTORY) room.chat.shift();
  record(room.log, { tick: line.tick, type: "chat", player: bot, text });
  return line;
}

/** The line a bot says when a player enters the hub. */
export function botWelcome(bot: PlayerId, player: PlayerId): string {
  return `Welcome, ${player}! I'm ${bot}. Invite me to a group and we can explore the field together.`;
}

const GREETINGS = ["hi", "hello", "hey", "yo"];

/**
 * A deterministic answer to room chat, or undefined when the line does not ask
 * for one: bots reply to greetings, questions and the words they can act on,
 * and stay quiet otherwise instead of echoing everything. The room kind
 * matters: grouping and invites only happen in the hub, so field replies talk
 * about fighting and returning instead of hub-only controls.
 */
export function botReply(text: string, bot: PlayerId, player: PlayerId, kind: Room["kind"] = "hub"): string | undefined {
  const lower = text.toLowerCase();
  const inField = kind === "area";
  if (lower.includes(bot.toLowerCase())) {
    return inField
      ? `I'm here, ${player}. I'm following you and fighting whatever we find - say the word when you want to go back.`
      : `I'm here, ${player}. Invite me to a group and I'll follow you into the field.`;
  }
  if (GREETINGS.some((greeting) => lower === greeting || lower.startsWith(`${greeting} `) || lower.startsWith(`${greeting},`))) {
    return inField
      ? `Hi ${player}! I'm ${bot}, right behind you. Let's find some creatures.`
      : `Hi ${player}! I'm ${bot}. Invite me to a group and we can hunt in the field together.`;
  }
  if (lower.includes("group") || lower.includes("invite")) {
    return inField
      ? `Grouping and invites only happen in the hub - here we just fight and explore. Use Return when you want to go back.`
      : `Pick me in the target list and press Group - I accept, then Enter the field takes us both.`;
  }
  if (lower.includes("field") || lower.includes("fight") || lower.includes("creature") || lower.includes("play")) {
    return inField
      ? `Creatures here only fight back if you strike first - I'll take the nearest one. Use Return to go back to the hub.`
      : `The field is the green map beyond the hub: creatures wander there, and they only fight back if you strike first.`;
  }
  if (lower.includes("bot")) {
    return inField
      ? `I'm a companion bot: I follow you into the field and fight beside you.`
      : `I'm a companion bot: I keep the hub company, accept group invites and fight beside you in the field.`;
  }
  if (lower.includes("?") || lower.includes("help") || lower.includes("how") || lower.includes("what")) {
    return inField
      ? `In the field we fight creatures; grouping and invites only work back in the hub. Use Return to go back.`
      : `Group with me, then enter the field. Chat, invites and creature fights all work - the buttons do the rest.`;
  }
  return undefined;
}
