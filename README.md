# Far Beyond the Sun

The central world and concept registry for the **Far Beyond the Sun** MMORPG
universe.

This repository is the home of the setting, the concept registry and the MMORPG
code built in it. An idea starts here as a concept, becomes a prototype only if
it survives review, and ships as an independent package elsewhere.

## Workspaces

| Workspace | Path | What |
|---|---|---|
| Engine | `engine/` | Pure deterministic simulation and wire contracts: no DOM, no renderer |
| OpenGame adapter | `platform/opengame/` | Identity, invites, achievements, leaderboards; a no-op offline |
| Server | `apps/server/` | Authoritative world server: hub + field area over WebSocket |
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
| `docs/reports/` | Evidence for one concept gate: measured numbers and their method |
| `docs/decisions/` | Architecture decision records |
| `docs/architecture/` | Runtime architecture for the MMORPG |
| `engine/` | Pure simulation, protocol and content contracts |
| `platform/<name>/` | Host adapters (OpenGame today) |
| `apps/<name>/` | Deployable client and server |
| `prototypes/<slug>/` | Concept prototypes (none today) |
| `games/<slug>/` | Where a promoted game ships (none today) |
| `scripts/` | Repository tooling (story timeline, character record sheets) |

## Development

Requires Node 24 (`.nvmrc`; `package.json` `engines` is `^24.0.0`) and npm.

```bash
npm install          # installs every workspace's dependencies
npm run dev          # Three.js client (Vite, http://localhost:5173)
npm run dev:server   # authoritative room (ws://127.0.0.1:8787; HOST/PORT override)
npm run build        # every workspace's build (the client's static OpenGame export)
npm test             # every workspace's tests, then the timeline, character-sheet and docs suites
npm run typecheck    # every workspace's type check
npm run format       # formats the repository
npm run format:check # verifies formatting (Markdown is skipped: `.prettierignore` has `*.md`)
npm run check        # typecheck, build, tests, format:check, timeline check + render check, character-sheet check, docs check
npm run timeline     # story timeline tooling (check, render, show, ...)
npm run character-sheet # renders the character record sheets
npm run docs:check   # checks Markdown links and `file:line` citations
```

Run the server and the client in two terminals. In dev (`npm run dev`) the
client connects to `ws://<host>:8787` unless `VITE_WS_URL` is set at build
time; the server binds `HOST` (default `127.0.0.1`) on `PORT` (default 8787)
and allows only its own localhost origins plus Vite's dev origin unless
`ALLOWED_ORIGINS` lists exact origins. A production build has no fallback:
`VITE_WS_URL` must be set (for example `VITE_WS_URL=wss://game.example.com npm
run build`), otherwise the title screen shows "misconfigured" and the client
refuses to connect. Changing the URL requires a rebuild.

## Design-first

A new game or mode starts as a concept document in `docs/concepts/`, not as
code. Read `docs/concepts/README.md` for the lifecycle and gates, and
`docs/architecture/` for the runtime direction.

## License

MIT. See `LICENSE`.
