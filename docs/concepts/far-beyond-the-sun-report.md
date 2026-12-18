# Far Beyond the Sun - slice measurement report

Status: **in progress.** Metric 2's tick budget was measured; metrics 1 and 3
need human testers, and the browser latency signal is instrumented but not yet
run.
Date: 2026-12-17
Machine: Intel(R) Core(TM) i5-5350U @ 1.80 GHz, macOS 12.7.6 (darwin 21.6.0),
Node v24.13.1
Related: [the concept and its gate](far-beyond-the-sun.md),
[the runtime](../architecture/MMORPG-RUNTIME.md)

This is the short report the concept's prototype plan asks for: what the slice's
metrics were measured to be, and what is still open. Nothing here is a claim
about fun - that needs players.

## Reproduce

```bash
npm test                                  # every suite, including replay equality
npm run bench -w @far-beyond-the-sun/server  # 16 players, 3 rooms, p99 step time
LOAD_MEASURE_MS=30000 npm run bench -w @far-beyond-the-sun/server
```

## Metric 2: authority holds

### Replay equality - pass

The server's command log replays to the same snapshot hash for every broadcast
and for the final state, across disconnect/resume, a launch and return, and log
rotation. `apps/server/test/replay.test.ts` asserts it in CI (`npm test`).

### Server tick p99 - CPU budget pass, wall time inconclusive here

`apps/server/bench/load.ts` fills the real server over real WebSocket
connections with 16 players across three rooms (hub 8, spar 4, dungeon 4) and
drives movement, chat and attacks. It samples each 60 Hz step - every room's
step, the 20 Hz broadcasts, activity rules and command-log rotation - as wall
time and CPU time (user+system).

Four 15 s runs on the machine above:

| run | p99 cpu (ms) | p99 wall (ms) |
|---|---|---|
| 1 | 2.60 | 16.4 |
| 2 | 4.37 | 37.0 |
| 3 | 2.13 | 20.5 |
| 4 | 4.40 | 55.7 |

Only p99 was retained from the first three runs; the fourth was captured with
full percentiles (`p50 cpu 0.45 · p95 cpu 1.19 · max 30.57`).

- **CPU p99: 2.1-4.4 ms, under the 8 ms budget.** This is the tick's own work,
  and it is the number that answers whether the tick fits.
- **Wall p99: 16-56 ms - not usable.** The machine was running this agent
  session and other processes at a load average of ~50-75; the gap between
  wall and CPU time is the OS descheduling the process, not the server. A
  quiescent machine has not been measured yet, so the wall-clock budget is
  **open**, not failed.
- An earlier set of wall-only runs (before the machine got busy) was 7.4-10.6 ms
  p99, which straddled the budget the same way.

## Metric 1 and metric 3 - not measured

Time to first loop (10 minutes or less, two testers) and the repeat rate (at
least half of sessions launch a second activity, n >= 10) need people. No
playtest has been run for this report.

## Kill criteria

| # | Criterion | State |
|---|---|---|
| 1 | Two players have nothing to do together after 10 minutes | **Not measured** (needs testers). The hub has no bots and no solo activity to fall back on, so an empty world stays a real risk. |
| 2 | Input-to-visual p95 > 150 ms, or visible rollback on > 2% of frames | **Instrumented, not measured.** `?debug` shows rtt and the rollback share (corrections / advanced frames, a correction being a reconcile that moves the hero more than `VISIBLE_ROLLBACK` = 2 world units). No browser session was run for this report. |
| 3 | Any seed diverges between server and client replay | **Partly covered.** Server replay equality is tested; prediction shares the engine's constants and normaliser with unit tests, but no seeded client/server sweep exists. |
| 4 | The slice cannot be built in one timebox | Not applicable - the slice exists. |

## What changed in this pass

- **Level damage now reaches enemies** (`engine/src/sim.ts`): an attack on an
  enemy used the constant melee damage while PvP used the character's damage,
  and enemies are the only target the server allows - so levels were dead in
  the dungeon. One line, one regression test, `SIM_VERSION` bumped to 7.
- **Snapshots are serialized once per room** (`apps/server/src/index.ts`)
  instead of once per player; the 20 Hz broadcast repeated the same
  `JSON.stringify` once per member. Behaviour is byte-identical.
- **A tick-timing hook** (`onTickTiming`, wall + CPU) and the load harness
  above, so the budget is measurable instead of asserted.
- **Rollback counters** in `LocalPredictor`, shown in `?debug` with rtt.
- **Replay outcome pairing** fixed and tested: a result now pairs with the
  same-kind created event that had ended by its tick.
- **Minimal chat UI** restored in the client (log, input, Enter to focus,
  Escape to hand the keyboard back), so the two-tester session can use the
  social loop the server already supports.

Test suite: 211 tests pass (server 71, engine 34, client 56, opengame 12,
timeline 16, character sheet 22), plus typecheck, format and build.

## Next moves

1. **Run one two-tester session** covering metric 1, metric 3 and kill
   criterion 1; that is the only way the slice's fun signal exists at all.
2. **Run one browser session on a quiet machine** with `?debug`: record rtt and
   the rollback share for kill criterion 2, and re-run the bench to certify the
   wall-clock p99.
3. **Decide on hub bots** for the empty-world risk - the chat UI is back, so
   the social loop can be tested as designed.
