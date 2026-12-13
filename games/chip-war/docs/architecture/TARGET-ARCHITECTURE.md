# Target architecture

Status: **target only.** Nothing in this document is implemented yet. The
current code keeps working as described in
[BASELINE-REVIEW.md](BASELINE-REVIEW.md).

## Goals

- A pure **engine** that can host several small games, not just Chip War.
- **Concepts before code**: an idea is a document, then a prototype, then a game.
- **Scalability by data**: adding a hero, item, ability or mode should be a
  content change, not a surgery on one 1800-line file.
- Keep the current strengths: deterministic simulation, fixed timestep, no
  per-frame allocations, stable FPS.

## Non-goals

- No general-purpose game engine, editor, networking or mod runtime.
- No ECS framework. A small, explicit entity model is enough.
- No abstraction before two games need it. The second use case earns the
  generalization.

## Dependency rule

```
engine  <-  games
engine  <-  prototypes
concepts (docs) have no code dependency
```

- `engine/` must never import from `games/` or `prototypes/`.
- `games/chip-war/` may import `engine/` and its own content only.
- A prototype may import `engine/` but never a game.
- Engine code must stay pure: no Pixi, no DOM, no `window`, no wall clock, no
  `Math.random`.

## Target tree

```
src/
  engine/
    core/
      ids.ts            # EntityId, TeamId, ordering
      entity.ts         # Entity core + component tables
      world.ts          # World container: entities, clock, rng, events, queries
      time.ts           # fixed-timestep driver
      rng.ts            # seeded PRNG (moved from sim/rng.ts)
      math.ts           # vec helpers, clamp, point-along (moved from sim.ts)
      pool.ts           # typed object pools
      events.ts         # typed event queue, drained per step
    combat/
      damage.ts         # resistances, shields, death hooks
      status.ts         # slow, root, stealth, shield timers
      projectile.ts     # projectile primitives + pool
      area.ts           # radius, segment and beam queries
    movement/
      steering.ts       # arrive, move-toward, stop distance
      separation.ts     # crowd separation and solid push-out
      waypoints.ts      # generic path following
      spatial.ts        # broadphase grid for range queries
    abilities/
      context.ts        # CastContext contract
      registry.ts       # AbilityKind -> primitive
      primitives/
        bolt.ts
        area-self.ts
        area-point.ts
        beam.ts
        dash.ts
        blink.ts
        buff.ts
        summon.ts
        trap.ts
    ai/
      targeting.ts      # nearest enemy, priority filters
      goals.ts          # utility scoring, retreat, objective choice
    mode/
      mode.ts           # ModeDef contract
      match.ts          # match state machine, win conditions
      spawner.ts        # wave/spawn scheduler
      objectives.ts     # neutral objectives, capture, timers
  games/
    chip-war/
      content/
        heroes.ts
        items.ts
        tuning.ts       # every balance number
        mode.ts         # Chip War ModeDef
      sim/              # Chip War rules assembled from engine
      render/
      ui/
      main.ts
  platform/
    opengame.ts         # SDK adapter (track, achievements, leaderboard)
    storage.ts          # localStorage adapter
    input.ts            # keyboard, mouse, minimap
prototypes/
  <slug>/               # concept prototypes, added to tsconfig when they exist
```

## Engine contracts

### Entity core

```ts
interface EntityCore {
  id: EntityId;
  kind: string;      // game-defined tag: "hero", "minion", "turret", ...
  team: TeamId;      // -1 neutral
  x: number; y: number;
  vx: number; vy: number;
  radius: number;
  hp: number; maxHp: number;
  alive: boolean;
  facing: number;
}
```

Game-specific state lives in per-game component tables owned by the game, not
by the engine. The engine sees `EntityCore`; the game sees its own extension
(for Chip War: level, gold, items, Heat, lane, cooldowns).

### Events

A discriminated union, split into engine events (`hit`, `death`, `spawn`,
`status`) and game events (`announce`, `killfeed`, `turretDown`, `bossDown`).
Events are pooled, emitted during a step and drained once per frame. The
renderer and UI consume them; the engine never reads them back.

### Ability primitives

```ts
interface CastContext {
  world: World;
  caster: EntityCore;
  slot: number;
  aim: Vec2;
  def: AbilityDef;
  rng: Rng;
  emit(event: GameEvent): void;
  damage(target: EntityCore, amount: number, opts?: DamageOpts): number;
  enemiesInRadius(x: number, y: number, r: number): EntityCore[];
  alliesInRadius(x: number, y: number, r: number): EntityCore[];
  spawnProjectile(init: ProjectileInit): EntityCore;
  applyStatus(target: EntityCore, status: Status): void;
}

type AbilityPrimitive = (ctx: CastContext) => void;
```

`AbilityKind` is a string. The registry maps it to a primitive. Content that
references an unregistered kind fails **at load time** with a clear error,
never silently at cast time (today `healSelf` is declared and does nothing).

### Mode definition

```ts
interface ModeDef {
  id: string;
  map: MapDef;                 // waypoints, structures, neutral spawns as data
  teams: number;
  content: ContentPack;
  spawnRules: SpawnRule[];
  objectives: ObjectiveDef[];
  winCondition(world: World): TeamId | null;
  tuning: Tuning;
}
```

### Content pack

```ts
interface HeroPack { id: string; stats: HeroStats; abilities: AbilityRef[]; }
interface ItemPack { id: string; cost: number; recipe?: string[]; stats: ItemStats; }
interface Tuning { /* every balance number, one object per game */ }
```

Loaded through a validator: unique ids, recipes reference real items, ability
kinds registered, unlock levels ordered, no unknown fields.

## What is engine vs game

| Engine | Chip War game |
|---|---|
| entity identity, teams, health | lanes, waypoints, PCB map |
| movement, separation, path following | turrets, Cores, boss, camps |
| damage, resistances, shields, statuses | Heat and throttling |
| projectiles, area, beam queries | soldering and item economy |
| ability primitive execution | six hero kits |
| spawn scheduling | wave composition and scaling |
| event bus, pools, RNG, fixed step | HUD, shop, minimap, match flow |
| targeting and utility AI primitives | bot lane assignment and policy |

## Mapping from today's code

| Today | Target |
|---|---|
| `src/sim/rng.ts` | `engine/core/rng.ts` |
| `dist`, `clamp`, `pointAlong` in `sim.ts` | `engine/core/math.ts` |
| `Ent` | `engine/core/entity.ts` core + Chip War extension |
| `applyDamage`, `killEntity` | `engine/combat/damage.ts` + game reward hooks |
| `castAbility` switch | `engine/abilities/registry.ts` + primitives |
| `botThink`, `botCast` | `engine/ai/*` primitives + Chip War policy |
| `spawnWave`, `spawnMinion` | `engine/mode/spawner.ts` + Chip War spawn data |
| structures, boss, camps | Chip War entities using engine objectives |
| `src/sim/defs.ts` | `games/chip-war/content/*` |
| `src/render/renderer.ts` | `games/chip-war/render/` on engine types |
| `src/main.ts` | `games/chip-war/ui/` + `platform/*` |
| `scripts/simulate.ts` | engine match runner + Chip War mode |

## Design decisions

- **Explicit over generic.** A component table beats an ECS for this scale.
- **Data over branches.** Ability kinds, heroes, items and tuning are data;
  code branches only inside primitives.
- **Fail fast.** Content is validated at load; an unknown kind is an error.
- **Determinism is a contract.** Engine code may not read the wall clock or
  `Math.random`; every random decision takes the seeded RNG.
- **Performance is a constraint.** Pools are pre-warmed at boot, hot loops do
  not allocate, and the renderer stays on the game side of the boundary.
