# Far Beyond the Sun - slice measurement report

Status: **in progress.** Metric 2's tick budget was measured; metrics 1 and 3
need human testers, and the browser path has run once headless (software
rendering), so the latency signal still needs a real-GPU session.
Date: 2026-12-26 (latest addendum; first measurement was 2026-12-19)
Machine: Windows 10 x64, Node v24.15.0 (latest addendum; the first measurement
was Intel(R) Core(TM) i5-5350U @ 1.80 GHz, macOS 12.7.6 (darwin 21.6.0),
Node v24.13.1)
Related: [the concept and its gate](far-beyond-the-sun.md),
[the runtime](../architecture/MMORPG-RUNTIME.md)

This is the short report the concept's prototype plan asks for: what the slice's
metrics were measured to be, and what is still open. Nothing here is a claim
about fun - that needs players.

## Reproduce

```bash
npm test                                  # every suite, including replay equality
npm run bench -w @far-beyond-the-sun/server  # 16 players, 2 rooms (hub + field), p99 step time
LOAD_MEASURE_MS=30000 npm run bench -w @far-beyond-the-sun/server
```

## Metric 2: authority holds

Measured configuration for the first measurement: revision `eb9dbd1`,
storage mode in-memory (the default `InMemoryStore`, no `DATA_FILE`), workload
16 players (8 in hub, 8 in field) driving movement, chat and creature attacks
over a 15 s measurement window, environment Intel(R) Core(TM) i5-5350U @
1.80 GHz, macOS 12.7.6 (darwin 21.6.0), Node v24.13.1. Later measurements
were taken on Windows 10 x64, Node v24.15.0; see the addendum for the current
revision.

### Replay equality - pass

The server's command log replays to the same snapshot hash for every broadcast
and for the final state, across disconnect/resume, entering and returning,
creature respawns and log rotation. `apps/server/test/replay.test.ts` asserts it in CI (`npm test`).

### Server tick p99 - CPU budget pass, wall time still not certifiable here

`apps/server/bench/load.ts` fills the real server over real WebSocket
connections with 16 players across the hub (8) and the field (8) and drives
movement, chat and creature attacks. It samples each 60 Hz step - every room's
step, the 20 Hz broadcasts, the field spawner and command-log rotation - as
wall time and CPU time (user+system).

One 15 s run on the machine above, after the field reshape:

| p50 cpu | p95 cpu | p99 cpu | max cpu | p50 wall | p95 wall | p99 wall | max wall |
|---|---|---|---|---|---|---|---|
| 0.11 | 1.43 | 2.64 | 4.05 | 0.14 | 3.50 | 7.81 | 11.65 |

- **CPU p99: 2.64 ms, under the 8 ms budget.** This is the tick's own work,
  and it is the number that answers whether the tick fits.
- **Wall p99: 7.81 ms this run - not usable as a certificate.** The machine
  was running this agent session; wall time is dominated by OS descheduling
  and swings run to run (earlier runs of the older shape read 16-56 ms). A
  quiescent machine has not been measured yet, so the wall-clock budget is
  **open**, not failed.

## Metric 1 and metric 3 - not measured

Time to first loop (10 minutes or less, two testers) and the repeat rate (at
least half of sessions return to the field for a second visit, n >= 10) need
people. No playtest has been run for this report.

## Kill criteria

| # | Criterion | State |
|---|---|---|
| 1 | Two players have nothing to do together after 10 minutes | **Not measured** (needs testers). The empty-world fallbacks exist: the field can be entered alone, and the hub runs two companion bots that chat, accept group invites and fight in the field (see below). Whether that is enough company is still the playtest's question. |
| 2 | Input-to-visual p95 > 150 ms, or visible rollback on > 2% of frames | **Instrumented; one headless browser session run, latency still uncertified.** `?debug` shows rtt and the rollback share (corrections / advanced frames, a correction being a reconcile that moves the hero more than `VISIBLE_ROLLBACK` = 2 world units). Input-to-visual p95 (`lat p95`) is measured only in `?debug&nopredict`, where the local hero is drawn from server snapshots (`apps/client/src/main.ts`); `?debug` alone does not show it, and a p95 over 150 ms with `?debug&nopredict` also fails kill criterion 2. A Playwright session (headless Chromium, software WebGL) drove the real client through title, hub, companion chat, grouping, the field and back with no browser errors; it read rtt 498 ms and a 24% rollback share (26/110 frames) while moving, which is software rendering on a loaded machine, not real hardware (the numbers swing run to run). The criterion stays open until a real-GPU session on a quiet machine. |
| 3 | Any seed diverges between server and client replay | **Swept at the engine level.** Server replay equality is tested, and `apps/client/test/divergence.test.ts` drives the real predictor against the shared engine step (the server's movement authority) for 40 seeds at 1-4 ticks of pipeline latency: reconciliation lands exactly on the snapshot when nothing is pending, and the prediction never leads by more than the pipeline. The sweep was proven to fail on a planted ack off-by-one (`seed-0 diverged at tick 3`), a manual check. Real network jitter in a browser session is still unmeasured (`?debug`). |
| 4 | The slice cannot be built in one timebox | Not applicable - the slice exists. |

## What changed in this pass

- **The field replaces the arena and the dungeon.** Both activity kinds are
  gone. One persistent field map (`engine/src/activity.ts`, room `area-1`)
  holds passive creatures that spawn from content, amble around their home
  points - a deterministic wander in the shared step, no stored state - and
  respawn after a delay. Players `enter` and `return` from the hub; the room
  never ends.
- **Creatures are first-class in the step, not reskinned chasers**
  (`engine/src/sim.ts`): an enemy carries a behaviour and a home anchor, and a
  passive creature ignores players entirely - a hostile config (range,
  damage, aggro radius) cannot make it strike. That pass bumped `SIM_VERSION`
  to 8 and `LOG_VERSION` to 4 (since superseded -- see the addendum).
- **Struck creatures flee** (`engine/src/sim.ts`): a hit that does not kill
  sends a passive creature running from the nearest player for 1.5 s, then it
  calms and wanders home - the first bit of prey behaviour. The pending flee is
  checkpointed and logged (`SIM_VERSION` 9, `LOG_VERSION` 5 at that pass), and the replay
  test hits a survivor before finishing it.
- **Kills award xp.** The server credits the killing blow to the character in
  one store transaction and sends `xp { gained, xp, level }`; the client shows
  a toast and carries the new level in the HUD name. The `kill` event is
  audit-only.
- **Respawns replay.** The field's spawner records every creature return as a
  `spawn` event, so a field's whole history replays, not just its final state;
  a server test asserts every broadcast of a field where a companion fights.
- **The client shows a place, not a grid.** The field gets green ground,
  trees, rocks and pastel squat creatures, and hides the technical grid; the
  hub keeps its plaza look. "Enter the field" / "Return to hub" replace the two
  launch buttons, the round clock and the result dialog (then `PROTOCOL_VERSION` 7; now 8).
- **First field browser session** (a check, not a code change): a headless
  Chromium drove the real client through the title press, the hub, a
  companion's greeting and chat answer, a group with a companion, into the
  field and back to the hub, with no browser or page errors - and read the
  latency numbers recorded under criterion 2, which are not usable as evidence.

Test suite at that pass: 214 tests pass (server 68, engine 36, client 60, opengame 12,
timeline 16, character sheet 22), plus typecheck, format and build.

## Next moves

1. **Run one two-tester session** covering metric 1, metric 3 and kill
   criterion 1; that is the only way the slice's fun signal exists at all.
   The recipe and the recording sheet are in
   [the two-tester playtest kit](far-beyond-the-sun-playtest.md).
2. **Run one browser session on a quiet machine** with `?debug` (rtt and the
   rollback share) and `?debug&nopredict` (`lat p95`), recording all three for
   kill criterion 2, and re-run the bench to certify the wall-clock p99. The
   browser path itself is exercised (headless, software rendering - see
   criterion 2); what is missing is a real-GPU run for the numbers.
3. **Field depth: after the playtest, not before.** The research notes that
   shaped this pass (creature variety, flee-on-hit, clustered spawns with
   props, landmarks, level bands) are the backlog; the playtest decides which
   of them the field is missing.

## Reconciliation addendum (2026-12-26)

The field line and master were merged (branch `feat/reconcile-field-master`,
merge parents `33d66f8` + `afea790`, plus four ports from
`origin/fix/merged-pr-findings`). Wire/engine versions moved to
`PROTOCOL_VERSION` 8, `SIM_VERSION` 13, `LOG_VERSION` 6 (the merge landed at
`SIM_VERSION` 12; v13 adds `setPlayerPower`'s `{ heal: false }` option and
`restorePlayer`): enemy snapshots
carry both `behavior` and `maxHp`; character power is a replayed `power`
event; older-curve levels are reconciled, never dropped
(`reconcileProgress`); body separation converges over bounded passes and
clamps by each body's own radius; the store lock fails closed on a
contested takeover; room chat replays on enter/return. The activity
(`spar`/`dungeon`) model and its separate slice-1 template are gone --
this report is the slice's single evidence home.

Measured on the reconciled tree (Intel i5-5350U, macOS 12.7.6, Node
v24.13.1, same machine as above): `npm test` -- 275 pass, 0 fail
(server 78, engine 48, client 95, opengame 12, timeline 19, character
sheet 23), plus build, typecheck, format, timeline and character-sheet
checks. Re-measured after the deep-audit code fixes (Windows 10
x64, Node v24.15.0): `npm test` -- 361 pass, 0 fail (engine 59, opengame 15,
client 123, server 109, timeline 27, character sheet 28), and `npm run check`
(typecheck, build, tests, format, timeline and character-sheet checks) exits 0.
Re-measured after merging the companion-chat, map-blueprint and agent-docs PRs
and the dependency updates (Windows 10 x64, Node v24.15.0): `npm test` -- 367
pass, 0 fail (engine 59, opengame 15, client 124, server 114, timeline 27,
character sheet 28), and `npm run check` exits 0.
Further deep-audit fixes bump `SIM_VERSION` to 14 (from 13):
`spawnEnemy` validates id, kind, an integer hp and an integer cooldown before
its idempotent return; `restorePlayer` validates and clamps its state,
advances `nextSlot` and normalises an expired respawn timer; `attack` refuses
an hp-0 attacker or player target; body separation runs up to 32 passes with
early exit and `stepRoom` sorts players once per tick. `PROTOCOL_VERSION`
stays at 8 and `LOG_VERSION` at 6.
The field now has hostile content: `CreatureKind` carries optional
`behavior`/`damage`/`aggroRadius`/`attackRange`/`attackCooldownTicks`, and
`thorncap` spawns hostile (damage `ENEMY_DAMAGE`, aggro radius 220) while
`mossling` stays passive prey; the client shows a down notice while an hp-0
player waits to respawn.
Re-measured after the second deep-review fixes (Windows 10 x64, Node v24.15.0):
`npm test` -- 505 pass, 0 fail (engine 89, opengame 25, client 166, server 143,
timeline 38, character sheet 33, docs 11), and `npm run check` (typecheck,
build, tests, format, timeline, character-sheet and docs checks) exits 0.
Metrics 1 and 3 and
kill criteria 1-2 remain **not measured**: nothing here is a claim about fun,
and the next step is still the two-tester playtest above.
