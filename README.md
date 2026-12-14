# Far Beyond the Sun

The central world and concept registry for the **Far Beyond the Sun** MMORPG
universe.

This repository is the home of the setting, the concept registry and the
prototypes built in it. An idea starts here as a concept, becomes a prototype
only if it survives review, and ships as an independent package elsewhere.

## Projects

| Project | Path | Status |
|---|---|---|
| MMORPG room prototype | `prototypes/mmorpg-room` | Prototype: authoritative room, deterministic shared step |

Chip War, the 3v3 lane battler, is developed outside this repository; its
concept and architecture docs moved with it.

## Repository map

| Path | What |
|---|---|
| `docs/world/` | Setting, story, timeline and glossary (drafts) |
| `docs/concepts/` | Concept-first lifecycle, gates, registry and backlog |
| `docs/decisions/` | Architecture decision records |
| `docs/architecture/` | Proposed runtime architecture for the MMORPG |
| `prototypes/<slug>/` | Concept prototypes built from engine primitives |
| `games/<slug>/` | Where a promoted game ships (none today) |
| `engine/` | Planned shared pure simulation engine |
| `scripts/` | Repository tooling (the story timeline) |

## Development

Requires Node LTS and npm.

```bash
npm install          # installs every workspace's dependencies
npm test             # runs every workspace's test suite
npm run build        # builds every workspace that has a build
npm run format       # formats the repository
npm run format:check # verifies formatting
npm run timeline     # story timeline tooling (check, render, show, ...)
npm run test:timeline
```

The MMORPG room prototype:

```bash
npm run dev -w @far-beyond-the-sun/mmorpg-room
# open http://localhost:8787/
```

## Design-first

A new game or mode starts as a concept document in `docs/concepts/`, not as
code. Read `docs/concepts/README.md` for the lifecycle and gates, and
`docs/architecture/` for the runtime direction.

## License

MIT. See `LICENSE`.
