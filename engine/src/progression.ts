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

/** The level cap: levels, xp and every derived stat are bounded by it. */
export const MAX_LEVEL = 100;

export interface CombatStats {
  hp: number;
  damage: number;
  speed: number;
}

/** Clamp a numeric level input to an integer in [1, MAX_LEVEL]. */
function clampLevel(level: number): number {
  if (!Number.isFinite(level)) return 1;
  const floored = Math.floor(level);
  return floored < 1 ? 1 : floored > MAX_LEVEL ? MAX_LEVEL : floored;
}

/** Level for a total xp amount (never below 1, never above MAX_LEVEL, never fractional, never NaN). */
export function levelFor(xp: number): number {
  // A non-finite xp can only come from a corrupted record: one level is the
  // safe floor, and it keeps NaN out of every derived stat.
  if (!Number.isFinite(xp) || xp <= 0) return 1;
  const level = 1 + Math.floor(xp / XP_PER_LEVEL);
  return level > MAX_LEVEL ? MAX_LEVEL : level;
}

/** The stats a character of this level fights with. */
export function statsForLevel(level: number): CombatStats {
  const l = clampLevel(level);
  return { hp: MAX_HP + (l - 1) * 10, damage: MELEE_DAMAGE + (l - 1) * 3, speed: SPEED };
}

/**
 * Reconcile a persisted character with the current curve. A level earned under
 * an older (cheaper) curve is never lost: the xp is raised to the current
 * curve's floor for that level before the level and stats are derived.
 * Pure, so the server, a test and a future migration script agree.
 */
export function reconcileProgress(xp: number, level: number): { xp: number; level: number; stats: CombatStats } {
  // Bound both inputs before any arithmetic: a corrupted record can carry
  // 1e308/Infinity/NaN and (storedLevel - 1) * XP_PER_LEVEL must not overflow.
  const safeXp = Number.isFinite(xp) ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.floor(xp))) : 0;
  const storedLevel = clampLevel(level);
  const migratedXp = Math.max(safeXp, (storedLevel - 1) * XP_PER_LEVEL);
  const nextLevel = levelFor(migratedXp);
  return { xp: migratedXp, level: nextLevel, stats: statsForLevel(nextLevel) };
}
