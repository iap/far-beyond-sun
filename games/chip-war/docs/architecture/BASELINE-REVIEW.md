# Baseline review

Date: 2026-12-14
Method: read every source file in `src/`, `scripts/` and `tests/`; ran the test
suite and the production build. No code was changed.

## Evidence

- `npm test`: 8 tests passed, 1 file, 7.04 s.
- `npm run build`: `tsc --noEmit` clean; Vite 8.4.2 transformed 755 modules;
  main chunk 433.13 kB (136.16 kB gzip).
- `src/sim/` is pure: no DOM, Pixi, `window`, `Math.random`, `Date.now` or
  `performance.now`. It imports only `./defs` and `./rng`.

## Size

| File | Lines | Responsibility |
|---|---:|---|
| `src/sim/sim.ts` | 1827 | world, combat, abilities, AI, economy, spawning, map |
| `src/main.ts` | 986 | DOM, HUD, input, match flow, perf, SDK |
| `src/render/renderer.ts` | 666 | Pixi rendering and FX pools |
| `src/sim/defs.ts` | 278 | hero and item data |
| `src/audio.ts` | 126 | synthesized sound |
| `tests/sim.test.ts` | 116 | 8 tests |

## Dependency graph

```
index.html -> main.ts -> sim/defs, sim/sim, render/renderer, audio, @opengamehq/sdk
render/renderer.ts -> sim/sim (constants, types, queries)
sim/sim.ts -> sim/defs, sim/rng
scripts/simulate.ts, tests/sim.test.ts -> sim/sim
```

## Findings

Severity is about cost to scale, not about correctness. The game works.

### F1 - `sim.ts` is a monolith (high)

One 1827-line file mixes entity model, damage, ability resolution, bot AI,
economy, item merging, wave spawning, structures, neutrals, map geometry and
the step loop. Every new hero, mode or mechanic edits the same file, so change
cost grows with the whole simulation rather than with the feature.

### F2 - ability resolution is a hard-coded switch (high)

`AbilityKind` declares 18 kinds (`src/sim/defs.ts:2-20`), but `castAbility`
(`src/sim/sim.ts:685-888`) handles them in one switch. `healSelf` is declared and
never handled; grep finds it only in `defs.ts`. Adding a mechanic means editing
core simulation code, and a declared-but-unhandled kind fails silently.

### F3 - `main.ts` is a shell monolith (medium)

One file holds the DOM template (`73-211`), HUD updates (`330-407`), input
(`749-894`), match flow (`459-631`), performance adaptation (`633-661`), the loop
(`663-723`) and OpenGame SDK calls (`896-908`). UI work and game-flow work
collide in the same diff.

### F4 - the renderer depends on sim internals (medium)

`src/render/renderer.ts:2` imports `CORE_POS`, `LANE_POINTS`, `WORLD`, `findEnt`,
`isInvulnerable` and the `Ent`, `GameEvent`, `World` types directly. There is no
shared contracts module, so any sim refactor breaks the renderer.

### F5 - balance constants are scattered (medium)

Tower damage, core damage, minion scaling, surge timers, economy values and
ability numbers are literals spread through the simulation (for example
`src/sim/sim.ts:1139-1146`, `1217`, `1227`, `1536`, `1770-1781`). Tuning requires
reading code rather than editing data.

### F6 - module-level mutable projectile cursor (medium)

`let projPoolCursor = 0` (`src/sim/sim.ts:225`) is shared by every `World`
instance and reset inside `createWorld` (`1209`). Two worlds stepped
interleaved (tests, replays, future headless batches) share pool state.

### F7 - boss placeholder type (low)

`world.boss` is initialized as `undefined as unknown as Ent`
(`src/sim/sim.ts:1205`) and assigned later (`1237`). Any code path touching the
world before assignment would crash at runtime, outside the type checker.

### F8 - duplicated pointer binding path (low)

`bindInput()` binds a canvas `pointerdown` handler (`src/main.ts:764`) before
`renderer.init()` has created the canvas, so it is a no-op; `bindInputCanvas()`
then binds again after init (`921`, `963-982`). It works by accident of ordering
and invites double handlers if the order changes.

### F9 - dead code (low)

`src/sim/sim.ts:1705-1710` contains an empty loop and comments describing work
the filter above already did.

### F10 - test and CI gaps (medium)

- One test file, no per-subsystem unit tests, no determinism or replay test.
- CI runs `npm test` but not `npm run build` (`.github/workflows/ci.yml:28-30`).
- The format workflow only triggers on `master`/`main`
  (`.github/workflows/format.yml:3-8`), so feature branches are not checked.

### F11 - no design layer (high)

Concepts live only as prose in `README.md` and `opengame.json`. There is no
place to write an idea down, no gates and no record of why something exists.
This docs set is the fix; no code is moved for it.

## Healthy patterns to keep

- Pure simulation with no engine or DOM dependency, seeded RNG and a fixed
  timestep.
- Data-driven hero and item definitions with kits assembled from primitives.
- Renderer pooling (particles, projectiles, rings, beams, texts pre-warmed),
  one pre-rendered battlefield texture, no MSAA, DPR capped at 1.5 and four
  logged adaptive quality tiers that never touch gameplay.
- A headless balance harness (`scripts/simulate.ts`) and real-browser evidence
  scripts (`scripts/browser-check.mjs`, `perf-check.mjs`, `shots.mjs`).
- A full bot-vs-bot match test that asserts a winner and a bounded duration.
