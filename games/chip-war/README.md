# Far Beyond the Sun: Chip War

A fast **3v3 lane battler vs AI bots** set in the **Far Beyond the Sun** universe
([world repository](https://github.com/iap/far-beyond-sun)): pilot one of six chip heroes,
battle minion waves down three PCB lanes, earn gold to **solder merged items**, build
**Heat** for devastating Overclock ultimates, slay the Overclock Core boss, and destroy
the enemy Core in ~8–12 minute matches.

- **Engine:** PixiJS 8 (WebGL) + Vite + TypeScript, static `dist/` build
- **Design pillars:** high, stable FPS on average laptops (no MSAA, one pre-rendered
  battlefield, pooled everything, adaptive render scale), classic lane-battler controls,
  solo-vs-AI so it plays fully offline

## Controls

| Input | Action |
|---|---|
| Right-click | Move / attack enemy |
| Left-click | Attack-move |
| `A` + click | Attack-move (armed cursor) |
| `Q` `W` `E` `R` | Abilities aimed with the mouse (`R` = Overclock ultimate, needs 30+ Heat) |
| `S` / `H` | Stop / hold |
| `B` | Recall to base |
| `P` | Shop (buy at base only) |
| Arrows | Steer hero (accessibility supplement) |
| `Esc` | Pause / close shop |

## Run / build / test

```bash
npm install
npm run dev          # Vite dev server
npm run build        # tsc + vite build -> dist/
npm test             # vitest: sim rules + full bot-vs-bot matches
npm run simulate     # headless balance sim: npx tsx scripts/simulate.ts <seed> <maxMin> <heroId>
```

OpenGame (CLI must be installed: `npm i -g @opengamehq/cli`):

```bash
opengame dev . --build     # local server with OpenGame runtime headers + SDK mock
opengame check . --build   # packaging/perf findings before any deploy
opengame deploy .          # PRIVATE PREVIEW only after asking the creator — see AGENTS.md
```

Browser checks (Playwright, real input/screenshots):

```bash
node scripts/browser-check.mjs <dev-url>   # input moves hero at 5 desktop sizes
node scripts/perf-check.mjs <dev-url> 1920 1080 headed   # bare frame-time tails
node scripts/shots.mjs                   # menu/select/shop/combat/end screenshots
```

URL params for testing: `?autostart=1&hero=vector&difficulty=2&seed=12345`.
A read-only state snapshot for harnesses is at `window.__chipwar.state`.

## Architecture

| Path | What |
|---|---|
| `src/sim/sim.ts` | Pure fixed-timestep simulation (no Pixi/DOM): heroes, bots, minions, turrets, boss, items, Heat |
| `src/sim/defs.ts` | Data-driven hero/item definitions (kits assembled from ability primitives) |
| `src/render/renderer.ts` | Pixi renderer: generated textures, pre-rendered PCB battlefield, pooled sprites/FX |
| `src/main.ts` | Game shell: DOM HUD/menus/shop/minimap, classic lane-battler input, loop, adaptive quality, OpenGame SDK |
| `src/audio.ts` | Synthesized WebAudio SFX/music (no audio assets) |
| `scripts/simulate.ts` | Headless bot-vs-bot balance harness |
| `scripts/browser-check.mjs`, `perf-check.mjs`, `shots.mjs` | Real-browser verification |

## Design docs

- Concept and world docs live in this Far Beyond the Sun repository:
  `docs/concepts/` (lifecycle, concept registry, backlog) and `docs/world/`.
- Implementation architecture docs live here in `docs/architecture/`: baseline
  review, target layering and contracts, scalability playbooks, migration plan.

Performance budget (internal targets, stricter than OpenGame's gates of
≥45 fps median @1080p / <50 MiB to first frame / <1.2 GiB heap): ≥60 fps sustained
on typical laptops, <1 MiB shipped bundle, sim step <0.2 ms. Quality adapts in
four logged tiers (particles → render scale 0.85/0.7/0.55/0.45) — gameplay is
never degraded. See `AGENTS.md` and the `opengame-performance` skill in
`.agents/skills/` for the rules that keep it that way.
