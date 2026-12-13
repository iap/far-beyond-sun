import { createWorld, stepWorld } from "../src/sim/sim";

const seed = Number(process.argv[2] ?? 12345);
const maxMin = Number(process.argv[3] ?? 16);
const hero = process.argv[4] ?? "atlas";
const world = createWorld({ seed, playerHeroId: hero, difficulty: 1, allBots: true });
const dt = 1 / 30;
let steps = 0;
const t0 = Date.now();
while (!world.finished && world.time < maxMin * 60) {
  stepWorld(world, dt);
  steps++;
  // sanity: no NaN
  for (const h of world.heroes) {
    if (!Number.isFinite(h.x) || !Number.isFinite(h.y) || !Number.isFinite(h.hp)) {
      console.error("NaN hero at", world.time, h.def?.id);
      process.exit(1);
    }
  }
}
const wall = ((Date.now() - t0) / 1000).toFixed(2);
console.log(
  `seed=${seed} finished=${world.finished} winner=${world.winner} time=${world.time.toFixed(1)}s (${(world.time / 60).toFixed(2)}min) steps=${steps} wall=${wall}s`,
);
console.log(
  `teamKills=${world.teamKills.join("-")} turretsAlive=${world.structures.filter((s) => s.kind === "turret" && s.alive).length}/12 coreHp=${world.structures
    .filter((s) => s.kind === "core")
    .map((c) => Math.round(c.hp))
    .join("/")}`,
);
for (const h of world.heroes) {
  console.log(
    `${h.team === 0 ? "BLUE" : "RED "} ${h.def?.name.padEnd(7)} lv${h.level} K/D/A ${h.kills}/${h.deaths}/${h.assists} cs=${h.cs} turrets=${h.turretKills} dmg=${Math.round(h.damageDealt)} gold=${Math.round(h.gold)} items=${h.items.map((i) => i.id).join(",")}`,
  );
}
console.log(`minionsAlive=${world.minions.filter((m) => m.alive).length} projectilesActive=${world.projectiles.filter((p) => p.alive).length}`);
