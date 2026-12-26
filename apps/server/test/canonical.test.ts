import { describe, expect, it } from "vitest";
import type { EnemySnapshot, Snapshot } from "@far-beyond-the-sun/engine";
import { hashSnapshot } from "../src/canonical";

const enemy = (maxHp: number): EnemySnapshot => ({ id: "e_1", kind: "husk", behavior: "hostile", x: 10, y: 20, hp: 30, maxHp });
const snap = (enemies: EnemySnapshot[]): Snapshot => ({ tick: 1, players: [], enemies });

describe("hashSnapshot", () => {
  it("covers an enemy's maxHp, so the hash matches what is broadcast", () => {
    expect(hashSnapshot(snap([enemy(100)]))).toBe(hashSnapshot(snap([enemy(100)])));
    expect(hashSnapshot(snap([enemy(100)]))).not.toBe(hashSnapshot(snap([enemy(120)])));
  });

  it("does not depend on the enemies' Map iteration order", () => {
    const a = enemy(100);
    const b = { ...enemy(100), id: "e_2" };
    expect(hashSnapshot(snap([a, b]))).toBe(hashSnapshot(snap([b, a])));
  });
});
