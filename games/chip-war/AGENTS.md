# AGENTS.md

Instructions for AI agents working on Far Beyond the Sun: Chip War (a PixiJS lane battler for OpenGame).

## Commands

```bash
npm run dev        # Vite dev server
npm run build      # tsc --noEmit + vite build (must pass before anything else)
npm test           # vitest sim tests incl. full bot-vs-bot matches — must stay green
npm run simulate   # headless balance: tsx scripts/simulate.ts <seed> <maxMin> <heroId>
opengame check . --build   # packaging findings; run before any deploy discussion
opengame dev . --build     # serve dist with OpenGame headers on 127.0.0.1:<random>
```

Browser verification scripts live in `scripts/` (`browser-check.mjs`,
`perf-check.mjs`, `shots.mjs`). They need Playwright's Chromium; on this
macOS 12 host use the cached `chromium_headless_shell-1228` or full
`chromium-1228` binary (newer builds crash on missing VideoToolbox symbols).

## Architecture rules

- `src/sim/` is **pure**: no Pixi, no DOM, no `window`. The renderer and UI adapt
  it; headless sims (`scripts/simulate.ts`, tests) import it directly.
- Fixed-timestep sim (60 Hz via `stepWorld`), seeded RNG (`src/sim/rng.ts`).
  Balance changes must be re-checked with bot-vs-bot sims across seeds **and**
  player-hero picks — match length varies a lot by comp (target ~6–13 min).
- Heroes/items are data (`src/sim/defs.ts`); kits are assembled from ability
  primitives in `castAbility`. Add heroes there, not as special cases.
- Concept-first: a new game or mode starts as a concept in the world repository's `docs/concepts/`
  (template and gates in `docs/concepts/README.md`) before any production code.
  The target layering and migration path live in `docs/architecture/`.

## Performance rules (hard requirement: stable FPS on average laptops)

Source: the `opengame-performance` skill (`.agents/skills/opengame-performance/`)
and OpenGame limits (≥45 fps median @1080p, <50 MiB before first frame, <1.2 GiB heap).

- No per-frame allocations in sim/render hot loops; object pools for
  projectiles/particles/rings/texts (pre-warmed at boot — nothing compiles or
  allocates mid-fight).
- DOM writes only on change (`setText` cache, HUD at 10 Hz, minimap at ~8 Hz).
- Pixel ratio capped at 1.5 by budget; no MSAA (`antialias: false` — measured
  fill-bound on weak iGPUs); adaptive quality steps **world effects/pixels only**
  (4 logged tiers in `main.ts`), never gameplay.
- One pre-rendered battlefield texture and generated sprite textures — no
  per-frame Graphics redraws for entities, no shadow/blur filters.
- Measure tails (median/p95/p99/1% low) on the realer route after warm-up, in a
  **bare run** (no screenshots during the window). Ignore results gathered while
  machine load is extreme; say so when reporting them.

## OpenGame rules

- Follow the CLI package's `AGENTS.md` (`npm root -g` → `@opengamehq/cli/AGENTS.md`).
- **Ask the creator before every `opengame deploy` and `opengame publish`** —
  show the title/build first and wait for a clear yes. Sign-in is the creator's
  device-code approval; never put tokens in code, args, logs, or replies.
- Accounts get only **5 deploys per rolling 24h**: everything must pass
  `npm test`, `npm run build`, `opengame check . --build`, and a real browser
  playthrough locally before a deploy is even proposed.
- The game must work offline with no server (review sandbox has no internet):
  solo vs AI is the shipped mode; SDK calls must degrade gracefully locally.
- Keep `.opengame/` (created by deploy) out of commits — it is gitignored.

## Repo conventions

- Branches: `feat/`, `fix/`, `docs/`, `chore/`, `refactor/`, `test/` (see the repository `CONTRIBUTING.md`).
- Commits: `type(scope): summary`, imperative, ≤72 chars. Don't commit unless asked.
- Report honestly: state what was tested, what failed, and what was skipped.
  Never claim a measurement you did not take (name the machine/load/tier).
