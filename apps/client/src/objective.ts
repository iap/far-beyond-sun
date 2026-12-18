/**
 * The activity objective strip: a pure formatter from room state to the
 * top-centre line (`mode · clock · detail`). No DOM and no clock of its own,
 * so the layout can be exercised in a plain test.
 */
import { formatClock } from "./ui";

export interface ObjectiveInput {
  activity?: string;
  endsAtTick?: number;
  tick?: number;
  hz: number;
  inBeacon?: boolean;
  enemies: ReadonlyArray<{ id: string; kind: string; hp: number; maxHp: number }>;
}

export interface ObjectiveLine {
  mode: string;
  clock: string;
  detail: string;
}

/** Kinds matched exactly as the server sends them; anything else gets its name only. */
const SPAR = "spar";
const DUNGEON = "dungeon";
const WARDEN = "warden";

/**
 * Health shown for one enemy: negative values are floored at 0 and hp is capped
 * at maxHp. A non-positive ceiling falls back to the current hp, so a malformed
 * maxHp of 0 reads `30/30` instead of hiding 30 live hp behind `0/0`.
 */
function health(hp: number, maxHp: number): string {
  const current = Math.max(0, hp);
  const max = Math.max(0, maxHp);
  return max > 0 ? `${Math.min(current, max)}/${max}` : `${current}/${current}`;
}

/**
 * Whether a player stands inside the beacon, for the objective strip. A downed
 * player (hp 0) holds nothing -- the server does not score them -- and unknown
 * input stays unknown rather than guessing.
 */
export function inBeacon(
  player: { x: number; y: number; hp: number } | undefined,
  beacon: { x: number; y: number; radius: number } | undefined,
): boolean | undefined {
  if (!player || !beacon) return undefined;
  if (player.hp <= 0) return false;
  return Math.hypot(player.x - beacon.x, player.y - beacon.y) <= beacon.radius;
}

/**
 * The strip's line for the current activity, or undefined when there is nothing
 * reliable to show: the hub (no activity), a room without an end tick and a tick,
 * or a tick rate that cannot produce a clock.
 */
export function objectiveFor(input: ObjectiveInput): ObjectiveLine | undefined {
  const { activity, endsAtTick, tick, hz } = input;
  if (!activity) return undefined;
  if (endsAtTick === undefined || tick === undefined) return undefined;
  // hz 0 (or a non-finite number) would only put Infinity/NaN in the clock;
  // treat it like a missing tick rather than print nonsense.
  if (!Number.isFinite(endsAtTick) || !Number.isFinite(tick) || !Number.isFinite(hz) || hz <= 0) return undefined;

  const clock = formatClock((endsAtTick - tick) / hz);

  if (activity === SPAR) {
    const beacon = input.inBeacon === undefined ? "" : input.inBeacon ? " · holding" : " · outside";
    return { mode: "Spar", clock, detail: `Hold the beacon${beacon}` };
  }

  if (activity === DUNGEON) {
    const enemies = input.enemies;
    const detail = [`${enemies.length} ${enemies.length === 1 ? "enemy" : "enemies"} left`];
    const warden = enemies.find((enemy) => enemy.kind === WARDEN);
    if (warden) detail.push(`Warden ${health(warden.hp, warden.maxHp)}`);
    if (enemies.length === 0) detail.push("cleared");
    return { mode: "Dungeon", clock, detail: detail.join(" · ") };
  }

  return { mode: activity.charAt(0).toUpperCase() + activity.slice(1), clock, detail: "" };
}
