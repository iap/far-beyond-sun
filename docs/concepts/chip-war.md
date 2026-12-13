# Far Beyond the Sun: Chip War

Status: **implemented** (`games/chip-war/`)
One-liner: pilot one chip hero in a 3v3 lane battler against bots, grow your build
and Heat, and destroy the enemy Core before it destroys yours.

This document reconstructs the concept from the code so future concepts have a
worked reference. It is not a promise of more content; it describes what exists.

## In-world framing

Creator direction, 2026-12-14:

- Far Beyond the Sun is the MMORPG and the main product.
- Chip War is a side game inside it: an instanced lane-arena match launched
  from a lobby or waiting room with other players.
- Players bring their Far Beyond the Sun characters. The six chip heroes are
  development stand-ins until the world's character and class data drives the
  roster.
- The standalone OpenGame build is a development harness, not the final product
  shape.

The implementation sections below describe that harness and remain accurate for
it. See ADR 0002.

## Pillars

- **Readable 3v3 lane battler.** Three lanes, two turrets per lane per team, one
  Core per team, one centre boss. Classic right-click movement and Q/W/E/R.
- **Heat is the risk/reward dial.** Abilities build Heat, the ultimate spends
  it, 100 Heat throttles you. Playing safe and playing greedy are both viable.
- **Solder, don't shop.** Items merge from components; a build is an investment
  decision, not a list of purchases.
- **Solo and offline.** Bots fill both teams; no server is required.
- **Stable FPS on average laptops.** Performance is a design constraint, not a
  cleanup task.

## Core loop

`farm waves → earn gold and XP → solder items → fight heroes → break turrets →
expose and destroy the Core`, with the centre boss and buff camps as optional
detours that reward map control.

## Win / lose

- **Win:** destroy the enemy Core.
- **Lose:** your Core is destroyed.
- **Stall breakers:** cores expose after turrets fall (two after 8 minutes), an
  Overclock Surge starts at 12 minutes, and exposed Cores take increasing decay
  damage after that. A match cannot run forever.

## Scope (as implemented)

- Mode: single-player 3v3 vs AI (player + 2 allied bots vs 3 enemy bots).
- Map: one 3200×3200 battlefield, three lanes, a centre boss pit, four buff
  camps.
- Session: target 8–12 minutes; Surge at 12 minutes; late-game structure damage
  accelerates.
- Difficulty: easy / normal / hard affecting enemy bot stats.

## Content matrix

| Content | Count | Source |
|---|---|---|
| Heroes | 6 | `games/chip-war/src/sim/defs.ts` (`HEROES`) |
| Ability kinds | 18 declared | `games/chip-war/src/sim/defs.ts` (`AbilityKind`) |
| Items | 13 (6 components, 7 merged) | `games/chip-war/src/sim/defs.ts` (`ITEMS`) |
| Lanes | 3 | `games/chip-war/src/sim/sim.ts` (`LANES`) |
| Turrets per team | 6 | two per lane |
| Cores per team | 1 | |
| Bosses | 1 | centre |
| Camps | 4 | two attack, two regen |

## Systems

- **Waves:** melee, ranged and siege minions per lane; a super siege minion when
  a lane is fully broken; waves every 25 s (22 s after 6 minutes).
- **Economy:** passive gold, minion gold, kill gold, turret gold, boss and camp
  rewards; XP shared in a radius.
- **Items:** components merge by recipe; merged items are unique per hero.
- **Heat:** abilities add Heat, the ultimate needs 30+ and spends it, 100
  throttles attack and move speed until Heat drops.
- **Objectives:** turrets protect the Core; the boss grants a team buff; camps
  grant attack or regen buffs.
- **Bots:** lane assignment, last-hit, retreat, turret safety, boss and camp
  goals, ability casting heuristics.
- **UI:** menu, hero select, HUD, shop, minimap, pause, end screen, records and
  OpenGame achievements/leaderboard.

## Metrics

- Simulation: fixed 60 Hz, seeded RNG (`src/sim/rng.ts`).
- Internal performance target: ≥60 fps sustained on typical laptops, sim step
  <0.2 ms, adaptive quality in four logged tiers that never degrade gameplay.
- Balance target: match length roughly 6–13 minutes depending on composition,
  checked with bot-vs-bot sims across seeds and hero picks.

## Proven vs still conceptual

Proven by the current build: the loop runs end to end, bots finish matches, the
UI covers the full session, and the performance patterns are in place.

Still concept-level (needs evidence, not more code): balance across all hero
compositions, difficulty curve, match-length variance, and whether Heat is a
meaningful decision at every skill level. These belong in balance reports, not
in this document.

## What this concept teaches the engine

The reusable primitives hidden inside this game are: seeded RNG, fixed
timestep, entity identity and teams, health/damage/shields, movement and
separation, waypoint lanes, ability primitives (projectile, area, beam, dash,
buff, summon, trap), wave spawning, neutral objectives, a utility-style bot AI,
event emission, and object pools. Everything else (turrets, Cores, soldering,
Heat) is Chip War content and must stay in the game layer.
