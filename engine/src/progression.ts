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

/** Level for a total xp amount (never below 1, never fractional, never NaN). */
export function levelFor(xp: number): number {
  // A non-finite xp can only come from a corrupted record: one level is the
  // safe floor, and it keeps NaN out of every derived stat.
  if (!Number.isFinite(xp)) return 1;
  return 1 + Math.floor(Math.max(0, xp) / XP_PER_LEVEL);
}

/** The stats a character of this level fights with. */
export function statsForLevel(level: number): CombatStats {
  const l = Number.isFinite(level) ? Math.max(1, Math.floor(level)) : 1;
  return { hp: MAX_HP + (l - 1) * 10, damage: MELEE_DAMAGE + (l - 1) * 3, speed: SPEED };
}
