# Far Beyond the Sun

The central world and concept registry for the **Far Beyond the Sun** MMORPG
universe.

This repository is the home of the setting, the concept registry and the MMORPG
code built in it. An idea starts here as a concept, becomes a prototype only if
it survives review, and ships as an independent package under `games/<slug>/`.

## Workspaces

| Workspace | Path | What |
|---|---|---|
| Engine | `engine/` | Pure deterministic simulation and wire contracts: no DOM, no renderer |
| OpenGame adapter | `platform/opengame/` | Identity, invites, achievements, leaderboards; a no-op offline |
| Server | `apps/server/` | Authoritative world server: hub + activity rooms over WebSocket |
| Client | `apps/client/` | Three.js renderer, static OpenGame build |

The client is a static OpenGame export; the server is the creator's own Node
process (ADR 0001). Chip War, the 3v3 lane battler, is developed outside this
repository.

## Repository map

| Path | What |
|---|---|
| `docs/STATUS.md` | Where the project stands: stage, gate outcomes and open decisions |
| `docs/world/` | Setting, story, timeline and glossary (drafts) |
| `docs/concepts/` | Concept-first lifecycle, gates, registry and backlog |
| `docs/decisions/` | Architecture decision records |
| `docs/architecture/` | Runtime architecture for the MMORPG |
| `docs/reports/` | Slice evidence: measured numbers and their method (`slice-1.md`) |
| `engine/` | Pure simulation, protocol and content contracts |
| `platform/<name>/` | Host adapters (OpenGame today) |
| `apps/<name>/` | Deployable client and server |
| `prototypes/<slug>/` | Concept prototypes (none today) |
| `games/<slug>/` | Where a promoted game ships (none today) |
| `scripts/` | Repository tooling (story timeline, character record sheets) |

## Development

Requires Node.js >= 24.0.0 (`package.json` `engines`; `.nvmrc` pins 24) and npm.

```bash
npm install          # installs every workspace's dependencies
npm run dev          # Three.js client (Vite, http://localhost:5173)
npm run dev:server   # authoritative room (ws://localhost:8787)
npm run build        # every workspace's build (the client's static OpenGame export)
npm test             # every workspace's tests, then the timeline and character-sheet suites
npm run typecheck    # every workspace's type check
npm run format       # formats the repository
npm run format:check # verifies formatting
npm run timeline     # story timeline tooling (check, render, show, ...)
npm run character-sheet # renders the character record sheets
```

Run the server and the client in two terminals. In dev (`npm run dev`) the
client falls back to `ws://<host>:8787` when `VITE_WS_URL` is unset. A
production build has no fallback: `VITE_WS_URL` is baked in at build time and
must point at the creator's server, otherwise the client shows
`misconfigured: VITE_WS_URL was not set at build time` on the title screen and
refuses to connect.

`npm run format:check` skips Markdown: `.prettierignore` lists `*.md`, so
Markdown files are not checked by Prettier.

## Design-first

A new game or mode starts as a concept document in `docs/concepts/`, not as
code. Read `docs/concepts/README.md` for the lifecycle and gates, and
`docs/architecture/` for the runtime direction.

## License

MIT. See `LICENSE`.
