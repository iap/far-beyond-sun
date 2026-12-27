# Concept-first game development

## What a "concept game" is

A **concept game** is the smallest complete statement of a game idea that can be
evaluated before production code exists. It is made of three artifacts:

1. **A concept document** (`CONCEPT.md`) — pitch, pillars, core loop, win/lose,
   scope, target metrics, risks and kill criteria.
2. **A data contract sketch** — the mode, content and tuning shapes the idea
   would need, written as TypeScript-like pseudo-types. It is a design artifact,
   not a compiled file.
3. **A prototype plan** — what tiny build would prove or kill the idea, what it
   measures, and how long it may take.

A **prototype** (a playable micro-build with a debug view or headless harness) is
the *next* stage, not part of the concept itself. This separation is deliberate:
most ideas should die on paper, cheaply.

## Lifecycle and gates

| Stage | Artifact | Code allowed | Exit gate |
|---|---|---|---|
| Concept | `docs/concepts/<slug>.md` | none | Concept gate |
| Prototype | `prototypes/<slug>/` | engine imports only | Prototype gate |
| Vertical slice | `games/<slug>/` | game + engine | Slice gate |
| Production | `games/<slug>/` | all | Production gate |

In this repository the first slice ships from `engine/` plus `apps/server` and
`apps/client`; `games/<slug>/` is where a promoted game goes.

### Concept gate

- One-sentence pitch that a player could repeat.
- Core loop stated in at most five verbs.
- Win and lose conditions, and what ends a session.
- Scope: one mode, one map, a target session length.
- Three measurable success metrics and four kill criteria.
- Risks: what is most likely to make this unfun or unbuildable.
- No production code, no prototype code.

### Prototype gate

- Built from engine primitives only; a prototype may not import a game.
- Deterministic: no wall clock, no `Math.random`, no RNG in simulation (a pure `stepRoom`); an ordered command log replays every broadcast.
- Headless harness or debug view; art is placeholder.
- Answers one question: "does the core loop produce the intended decision
  space?" Measure it with numbers (session length, decisions per minute, win
  rate spread), not vibes.
- Timeboxed. At the end: promote, reshape or kill against the criteria written
  in the concept.

### Vertical slice gate

- One hero, one mode, real input and UI, one full session from menu to result.
- Performance budget met on the target hardware, with the measurement recorded.
- Tests cover the rules, not the rendering.
- `npm run build` and the full test suite pass.

### Production gate

- Content matrix defined (heroes × items × modes).
- Balance evidence across seeds and player picks, not a single match.
- Browser and performance evidence recorded on a named machine and load.
- `opengame check . --build` clean before any deploy discussion.

## Template

```md
# <Title>

Status: proposal | prototype | slice | production
Owner: <who>
One-liner: <what the player does, in one sentence>

## Pillars
- <3-5 design pillars, each falsifiable>

## Core loop
<verbs, in order, at most five>

## Win / lose
- Win:
- Lose:
- Session ends when:

## Scope
- Mode:
- Map:
- Session length:
- Players:

## Content needed
- Heroes:
- Items:
- Enemies:

## Metrics
- <3 measurable success metrics>

## Kill criteria
- <4 reasons to stop>

## Risks
- <what could make this unfun or unbuildable>

## Data contract sketch
<mode, content and tuning shapes as pseudo-types>

## Prototype plan
- Question:
- Build:
- Measure:
- Timebox:
```

## Persistent-world concepts

The gate above is written for match games: one core loop, one mode, one map, a
win and a lose. The world product -- the MMORPG itself -- is persistent, so it
passes an adapted version instead:

| Match-game field | Persistent-world replacement |
|---|---|
| Win / lose | Failure states and session shape: what ends a session, what a player can lose, what never regresses |
| Core loop (one, at most five verbs) | Core loops, one per layer (world, activity, progression, social), each at most five verbs |
| Scope: one mode, one map | Scope: one shard, one hub (`hub-1`) and one shared field area (`area-1`) for the first slice; one activity kind, `area` |
| Session length | Session shape: typical and maximum session, and what persists between them |
| Heroes / items / enemies | Content: character archetypes, activities, world systems |

Everything else still applies: no production code before the gate, measurable
metrics, kill criteria, and one concept per document. "One concept has one core
loop" is replaced by "one concept has one loop per layer".

## Rules

- One concept has one core loop. If you need "and", you have two concepts.
- A concept may reuse engine primitives but never imports a game.
- Concepts are cheap; production is expensive. Kill early.
- A promoted concept must keep every previous gate green.
- Naming: `docs/concepts/<slug>.md`, then `prototypes/<slug>/`, then
  `games/<slug>/`.
