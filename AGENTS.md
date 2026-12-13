# AGENTS.md

Instructions for AI coding agents working in the **Far Beyond the Sun** world
repository.

## Project overview

This is the central repository of the Far Beyond the Sun universe - an MMORPG
world - with the setting docs, the concept registry and the games built in it. Games live under
`games/<slug>/` and are independent deployable packages with their own
`AGENTS.md`, `README.md` and test suite.

The only game today is **Far Beyond the Sun: Chip War** at `games/chip-war/`,
a PixiJS lane MOBA for OpenGame. Read `games/chip-war/AGENTS.md` before working
on it; its rules (performance budgets, OpenGame deploy approval, balance sims)
apply there and are not repeated here.

## Concept-first rule

A new game or mode starts as a concept document in `docs/concepts/` using the
template and gates in `docs/concepts/README.md`. Do not write production code
for an idea that has not passed the concept gate. Prototypes may import the
shared engine but never a game.

## Architecture rules

- Each game is self-contained under `games/<slug>/`: its own `package.json`,
  `opengame.json`, source, tests and docs.
- A shared engine (planned at `engine/`) must stay pure: no Pixi, no DOM, no
  `window`, no wall clock, no `Math.random`. It may never import from a game.
- Do not edit another game's files for a game-specific change.
- Keep the world docs in `docs/world/` and the concept registry in
  `docs/concepts/`; do not duplicate a game's implementation docs there.

## Commands

```bash
npm install      # install all workspaces
npm test         # every game's tests
npm run build    # every game's build
npm run dev      # Chip War dev server
```

Per game, run from `games/<slug>/`: `npm run dev`, `npm test`,
`npm run build`, `npm run simulate`.

## Repo conventions

- Branches: `feat/`, `fix/`, `docs/`, `chore/`, `refactor/`, `test/`.
- Commits: `type(scope): summary`, imperative, ≤72 chars. Do not commit unless
  asked.
- Report honestly: state what was tested, what failed and what was skipped.
  Never claim a measurement you did not take.
- Keep changes minimal and aligned with the existing style. Run the available
  linters, formatters and tests before declaring work complete.
- Never commit secrets or `.env` files.
