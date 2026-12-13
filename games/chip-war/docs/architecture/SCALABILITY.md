# Scalability

Status: design guidance. Applies once the target structure exists; the budgets
apply to the current game today.

"Scalability" here means five separate things, handled separately:

1. **Content** - more heroes, items and enemies.
2. **Mechanics** - new ability primitives and statuses.
3. **Modes** - new rules on the same engine.
4. **Games** - new concepts built from the engine.
5. **Load** - more entities and effects without losing FPS.

## Budgets (non-negotiable)

External OpenGame limits:

- ≥45 fps median at 1080p.
- <50 MiB before the first frame.
- <1.2 GiB heap.

Internal targets (stricter, from the project README and `AGENTS.md`):

- ≥60 fps sustained on typical laptops.
- Simulation step under 0.2 ms.
- Fixed 60 Hz simulation, seeded RNG.
- No per-frame allocations in simulation or render hot loops; pools are
  pre-warmed at boot.
- DOM writes only on change; HUD around 10 Hz, minimap around 8 Hz.
- Pixel ratio capped at 1.5; no MSAA; adaptive quality steps world effects and
  pixels only, never gameplay.

Measure tails (median, p95, p99, 1% low) after warm-up, in a bare run with no
screenshots during the window, on a named machine and load. Never report a
measurement you did not take.

## Playbooks

### Add a hero

1. Write the kit as data: four abilities built from **existing** primitives.
2. Add `HeroPack` content and a portrait/color; add it to the draft pool.
3. Update bot item preferences for the new archetype.
4. Run bot-vs-bot sims across at least five seeds with the hero on both teams.
5. Check match-length distribution (target 6-13 minutes) and win rate.
6. Add a test: kit unlocks at the right levels, each ability casts.

No engine or simulation code changes. If step 1 needs a new primitive, do that
playbook first.

### Add an ability primitive

1. Write the primitive against `CastContext` only.
2. Unit-test it with a synthetic world: hit, miss, friendly fire, structures.
3. Register the `AbilityKind`.
4. Add it to the content schema and the validator.
5. Use it in one hero and re-run balance sims.

The core simulation file is not touched. An unregistered kind is a load error.

### Add an item

1. Add `ItemPack` with cost, stats and optional recipe.
2. The validator checks that recipe components exist and the graph has no
   cycles.
3. Update bot preference tables.
4. Re-run economy sims; check that the item is not a must-buy in every game.

### Add a mode

1. Write a `ModeDef`: map data, teams, spawn rules, objectives, win condition,
   tuning.
2. Reuse engine systems; a mode should mostly be data plus one win condition.
3. Test start, first wave, first objective, win and loss.
4. Run a full headless match and assert a winner within a bound.

### Start a concept game

1. Write `docs/concepts/<slug>.md` and pass the concept gate.
2. Build `prototypes/<slug>/` from engine primitives only.
3. Measure the question written in the concept; promote, reshape or kill.
4. Only a promoted prototype becomes `games/<slug>/`.

A game may not be started before its concept exists. That is the whole point of
this restructuring.

### Scale load

1. Measure first with `scripts/perf-check.mjs`; name the machine and load.
2. Find the cost: simulation step, draw calls, fill rate, or DOM.
3. Prefer caps and pooling over micro-optimization.
4. Add a broadphase grid before raising entity caps.
5. Re-measure the same route and compare tails, not averages.

Never raise an entity cap without a measured reason and a re-measured result.

## Determinism and replay

- The simulation takes a seed and a step; it never reads the wall clock.
- Input is an ordered command log. `(seed, commands) -> same world` is a
  contract worth a test.
- Keep a golden replay test for each mode when the engine matures.

## Balance at scale

- One match is an anecdote. Report distributions over seeds and hero picks.
- Track match length, win rate by team, hero pick/win rate, average kills and
  tower time.
- A balance change must be re-checked across seeds **and** player-hero picks,
  because match length varies a lot by composition.

## Team scaling

- Content changes and engine changes are separate pull requests.
- Every stage in [MIGRATION-PLAN.md](MIGRATION-PLAN.md) keeps the suite green.
- A concept is reviewed before a prototype, and a prototype before a game.
- Docs are the source of truth for "why"; code is the source of truth for
  "what".

## Anti-goals

- Do not generalize a feature used once.
- Do not build an ECS, an editor, a plugin runtime or networking.
- Do not rewrite the renderer to gain FPS without a profile.
- Do not add abstractions that make the hot loop allocate or branch more.
- Do not keep a concept alive because code was already written for it. Sunk
  cost is not a gate.
