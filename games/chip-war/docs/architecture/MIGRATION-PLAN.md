# Migration plan

Status: **not executed.** This is the staged path from the current layout to
[TARGET-ARCHITECTURE.md](TARGET-ARCHITECTURE.md). Each stage is a separate,
reversible change that leaves the project green.

## Principles

- No big bang. Never a stage where the game does not build or play.
- One stage per pull request; a stage that needs two is two stages.
- Behavior-preserving stages are verified by **identical simulation output**,
  not by eyeballing.
- Refactors and new features never share a stage.
- If a stage cannot be made green in a reasonable time, revert it. The target
  is a direction, not a deadline.

## Verification used by every stage

1. `npm test` - rules and a full bot-vs-bot match.
2. `npm run build` - type check and production build.
3. Deterministic diff: capture `npm run simulate -- 12345 18 atlas` (and one
   other seed) before and after; the output must be identical for
   behavior-preserving stages.
4. For UI stages: `node scripts/browser-check.mjs <dev-url>`.
5. For performance-relevant stages: `node scripts/perf-check.mjs <dev-url>
   1920 1080 headed` on a named machine and load.

## Stages

### Stage 0 - Baseline (done)

Record the evidence in [BASELINE-REVIEW.md](BASELINE-REVIEW.md). No code change.

### Stage 1 - Shared contracts (types only)

- Goal: one module owns the types and constants shared by sim, renderer and UI.
- Moves: create `src/contracts.ts` (or `src/engine/contracts.ts`) re-exporting
  `World`, `Ent`, `GameEvent`, `WORLD`, `CORE_POS`, `LANE_POINTS`. Update imports
  only.
- Gate: `tsc`, tests, build identical.
- Rollback: revert imports.

### Stage 2 - Extract pure helpers

- Goal: remove generic math and RNG from the game simulation.
- Moves: `src/engine/core/{rng,math,pool,time}.ts`; `sim.ts` imports them.
- Gate: tests, build, deterministic diff identical.
- Risk: low. These functions have no game state.

### Stage 3 - Split the simulation by concern

- Goal: end the 1827-line monolith without changing imports elsewhere.
- Moves: split `sim.ts` into `entity.ts`, `combat.ts`, `abilities.ts`, `ai.ts`,
  `economy.ts`, `spawn.ts`, `map.ts`, `world.ts` under `src/sim/`, with
  `src/sim/index.ts` re-exporting the current public API. Consumers keep
  importing the same names.
- Gate: tests, build, deterministic diff identical.
- Risk: medium (circular imports). Keep the dependency direction acyclic:
  entity -> combat -> abilities -> ai -> world.

### Stage 4 - Renderer and UI on contracts

- Goal: the renderer stops importing simulation internals (finding F4).
- Moves: renderer imports `contracts` and a small read-only query API instead
  of `findEnt`, `isInvulnerable`, `CORE_POS`, `LANE_POINTS`.
- Gate: build, browser check at 1280x720 and 1920x1080.
- Risk: medium; the renderer touches many fields.

### Stage 5 - Ability primitive registry

- Goal: adding a mechanic stops meaning editing the core switch (finding F2).
- Moves: `engine/abilities/{context,registry}.ts` plus primitives; register the
  17 handled kinds; decide `healSelf` explicitly (implement it or delete the
  declaration, never leave it silently dead); keep the old switch behind a
  fallback until every kind is migrated.
- Gate: tests plus a new test per primitive; deterministic diff identical.
- Risk: medium-high; ability behavior is balance-sensitive.

### Stage 6 - Content packs and tuning

- Goal: heroes, items and every balance number become data (finding F5).
- Moves: `games/chip-war/content/{heroes,items,tuning,mode}.ts`; validator for
  ids, recipes, ability kinds, unlock order; bot preferences as data.
- Gate: tests, build, deterministic diff identical; balance sims on five seeds
  show the same match-length distribution.
- Risk: medium; a single mistyped constant changes balance invisibly, which is
  exactly why the deterministic diff matters.

### Stage 7 - Split the shell

- Goal: `main.ts` stops being a 986-line monolith (finding F3).
- Moves: `games/chip-war/ui/{screens,hud,shop,minimap}.ts`,
  `input.ts`, `flow.ts`, `perf.ts`, `platform/{opengame,storage}.ts`.
- Gate: build, browser check, manual playthrough of menu -> match -> end.
- Risk: medium; pure moves with no behavior change.

### Stage 8 - Fix the small findings

- F6: per-world projectile cursor.
- F7: boss is created before the world is returned, no `undefined` cast.
- F8: one pointer binding path, after renderer init.
- F9: delete dead code in `trapStep`.
- F10: CI runs `npm run build`; format workflow covers feature branches or a
  local `format:check` script exists; add a determinism test.
- Gate: tests, build, browser check.

### Stage 9 - First concept prototype

- Goal: prove the engine hosts a second idea with no game import.
- Moves: take one backlog concept through the concept gate, then build
  `prototypes/<slug>/` from engine primitives only.
- Gate: prototype gate from [../../../../docs/concepts/README.md](../../../../docs/concepts/README.md).
- Risk: this is where the architecture is actually tested. Expect friction and
  feed it back into the engine design.

### Stage 10 - Second game or mode

- Only after Stage 9 passes. Promote to `games/<slug>/` or add a `ModeDef` to
  Chip War, whichever the prototype proved.

## Risk register

| Finding | Stage | Mitigation |
|---|---|---|
| F1 monolith | 3 | barrel re-export, deterministic diff |
| F2 ability switch | 5 | switch fallback, per-primitive tests |
| F3 shell monolith | 7 | pure moves, browser check |
| F4 renderer coupling | 4 | contracts module first |
| F5 scattered tuning | 6 | one tuning object, deterministic diff |
| F6 shared cursor | 8 | per-world state |
| F7 boss cast | 8 | construct before return |
| F8 input duplication | 8 | single binding path |
| F10 CI gaps | 8 | build + determinism in CI |

## Exit criteria

The restructuring is done when:

- `engine/` has no import from any game and no DOM/Pixi dependency.
- Adding a hero or an item touches content only.
- Adding an ability primitive touches the registry and its test only.
- A second concept has at least reached a prototype on the engine.
- Every stage's gate is green and recorded.
