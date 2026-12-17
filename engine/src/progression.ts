/**
 * Character progression, pure so server, replay and the client agree:
 * one curve, one stat table. Content may replace the numbers later; the
 * shape (level from xp, stats from level) is the contract.
 */
import { MAX_HP, MELEE_DAMAGE, SPEED } from "./sim";

/**
 * XP per level. At 150 a won activity (100 xp) no longer levels a character in
 * one run: content was outgrown after a single win when this was 100.
 */
export const XP_PER_LEVEL = 150;

export interface CombatStats {
  hp: number;
  damage: number;
  speed: number;
}

/** Level for a total xp amount (never below 1, never fractional). */
export function levelFor(xp: number): number {
  return 1 + Math.floor(Math.max(0, xp) / XP_PER_LEVEL);
}

/** The stats a character of this level fights with. */
export function statsForLevel(level: number): CombatStats {
  const l = Math.max(1, Math.floor(level));
  return { hp: MAX_HP + (l - 1) * 10, damage: MELEE_DAMAGE + (l - 1) * 3, speed: SPEED };
}
