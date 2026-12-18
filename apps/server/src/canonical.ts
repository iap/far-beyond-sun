import { createHash } from "node:crypto";
import type { Snapshot } from "@far-beyond-the-sun/engine";

/**
 * Locale-free, round-trip-stable number text. `String(n)` is the ECMAScript
 * shortest round-trip form, so identical doubles always produce identical text.
 * Non-finite values are a simulation bug: fail loudly instead of hashing "NaN".
 */
export function canonicalNumber(n: number): string {
  if (!Number.isFinite(n)) throw new Error(`cannot canonicalize non-finite number: ${n}`);
  return Object.is(n, -0) ? "0" : String(n);
}

/** JSON with object keys sorted by UTF-16 code unit and array order preserved. */
export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "number":
      return canonicalNumber(value);
    case "boolean":
      return value ? "true" : "false";
    case "string":
      return JSON.stringify(value);
    case "object": {
      if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
      const obj = value as Record<string, unknown>;
      const keys = Object.keys(obj).sort();
      return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
    }
    default:
      throw new Error(`cannot canonicalize ${typeof value}`);
  }
}

/**
 * A snapshot hash that does not depend on Map iteration order: players and
 * enemies are sorted by id before serialization, so a reordered broadcast
 * cannot hide (or fake) a divergence. Every field of the broadcast objects is
 * hashed -- an enemy's `maxHp` and telegraphed `strike` included -- so the hash
 * covers exactly what clients receive instead of a hand-picked projection that
 * could drift from the wire shape.
 */
export function hashSnapshot(s: Snapshot): string {
  const byId = <T extends { id: string }>(list: T[]): T[] => [...list].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return `sha256:${createHash("sha256")
    .update(canonicalJson({ tick: s.tick, players: byId(s.players), enemies: byId(s.enemies) }))
    .digest("hex")}`;
}
