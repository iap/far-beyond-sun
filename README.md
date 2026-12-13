# Far Beyond the Sun

The central world and game catalog for the **Far Beyond the Sun** MMORPG
universe.

This repository is the home of the setting, the concept registry and the side
games built in it. An idea starts here as a concept, becomes a prototype only if
it survives review, and ships as an independent package under `games/`.

## Games

| Game | Path | Status | Ship target |
|---|---|---|---|
| Far Beyond the Sun: Chip War | `games/chip-war` | Playable 3v3 lane battler (standalone harness) | OpenGame |

Chip War is the first side game. It is a fast lane battler with six chip heroes,
soldered items, Heat-driven ultimates and a centre boss. Inside Far Beyond the Sun
it is an instanced side game launched from a lobby and played with characters from
the persistent world (ADR 0002); the standalone build is a development harness.
Its own README, agent instructions and architecture docs live in
`games/chip-war/`.

## Repository map

| Path | What |
|---|---|
| `docs/world/` | Setting overview and glossary (currently a draft) |
| `docs/concepts/` | Concept-first lifecycle, gates, registry and backlog |
| `games/<slug>/` | One independent, deployable game per directory |
| `games/chip-war/docs/architecture/` | Architecture review, target design, scalability and migration plan for Chip War |
| `engine/` | Planned shared pure simulation engine, to be extracted from Chip War |

## Development

Requires Node LTS and npm.

```bash
npm install          # installs every game's dependencies through workspaces
npm test             # runs every game's test suite
npm run build        # builds every game
npm run dev          # dev server for Chip War
```

Per game:

```bash
cd games/chip-war
npm run dev
npm run simulate -- 12345 18 atlas
```

OpenGame commands run inside the game directory:

```bash
cd games/chip-war
opengame dev . --build
opengame check . --build
```

Deploys and publishes require the creator's explicit approval; see
`games/chip-war/AGENTS.md`.

## Design-first

A new game or mode starts as a concept document in `docs/concepts/`, not as
code. Read `docs/concepts/README.md` for the lifecycle and gates, and
`games/chip-war/docs/architecture/` for the architecture the project is moving
toward.

## License

MIT. See `LICENSE`.
