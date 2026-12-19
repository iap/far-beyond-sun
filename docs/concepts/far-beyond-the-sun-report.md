# Far Beyond the Sun - slice measurement report

Status: **in progress.** Metric 2's tick budget was measured; metrics 1 and 3
need human testers, and the browser path has run once headless (software
rendering), so the latency signal still needs a real-GPU session.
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
| 1 | Two players have nothing to do together after 10 minutes | **Not measured** (needs testers). The empty-world fallbacks now exist: solo launch was already allowed, and the hub runs two companion bots that chat, accept group invites and fight in the dungeon (see below). Whether that is enough company is still the playtest's question. |
| 2 | Input-to-visual p95 > 150 ms, or visible rollback on > 2% of frames | **Instrumented; one headless browser session run, latency still uncertified.** `?debug` shows rtt and the rollback share (corrections / advanced frames, a correction being a reconcile that moves the hero more than `VISIBLE_ROLLBACK` = 2 world units). A Playwright session (headless Chromium, software WebGL) drove the real client through title, hub, companion chat, grouping, a spar and a dungeon victory with no browser errors; it read rtt 392 ms and a 10% rollback share (37/380 frames), which is software rendering on a loaded machine, not real hardware. The criterion stays open until a real-GPU session on a quiet machine. |
| 3 | Any seed diverges between server and client replay | **Swept at the engine level.** Server replay equality is tested, and `apps/client/test/divergence.test.ts` drives the real predictor against the shared engine step (the server's movement authority) for 40 seeds at 1-4 ticks of pipeline latency: reconciliation lands exactly on the snapshot when nothing is pending, and the prediction never leads by more than the pipeline. The sweep was proven to fail on a planted ack off-by-one (`seed-0 diverged at tick 3`). Real network jitter in a browser session is still unmeasured (`?debug`). |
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
- **Companion bots in the hub** (`apps/server/src/bots.ts`, on in the dev
  server): two deterministic members without sockets or characters. They
  greet joiners, answer chat, accept group invites and follow a group into the
  dungeon, where they chase and attack the nearest enemy; they sit out the
  versus spar so a bot never decides a contest between people. They do not
  consume hub capacity. Every bot command is recorded in the room log, so the
  replay test still reproduces every broadcast exactly; a bot test now asserts
  that with bots present.
- **Activity rooms replay, not just their outcome.** A swarm soak found that a
  dungeon's broadcasts could not be reproduced: the enemies its content spawns
  were never in the log, so replay only matched the final (empty) room. The
  `activity_created` event now carries the spawns (`LOG_VERSION` 3) and replay
  restores them; a regression test replays every dungeon broadcast with a bot
  fighting, including after the player disconnects.
- **Group ids are room-local.** Companions can form a group inside the tick, so
  the old `store.nextId("group")` would have touched the store from the 60 Hz
  loop, against ADR 0003. Groups are ephemeral; a server counter names them.
- **Seeded divergence sweep** (`apps/client/test/divergence.test.ts`): kill
  criterion 3 now has its sweep. It runs the real predictor against the shared
  engine step for 40 seeds with 1-4 ticks of pipeline latency and seeded input
  streams (axis, diagonal, over-length, fractional and stop directions), and
  asserts exact reconciliation with nothing pending plus a pipeline-tight lead
  bound at every reconcile. A planted ack off-by-one fails it by seed.
- **The group is visible while it exists** (`apps/client`): a chip in the
  action bar names the other members once an invite is accepted. The group
  existed server-side but was never shown, so testers could not tell they were
  grouped before a launch. `groupLabel` is unit-tested, and the browser
  session saw the chip appear with a companion.
- **Player tokens read as figures** (`apps/client/src/renderer.ts`): a player
  is a two-tone pawn (identity-coloured disc, pale head) with a ground ring on
  your own token, and enemies are faceted crystals instead of smooth spheres -
  from the top-down camera, single spheres read as dots.
- **First browser session of the slice** (a check, not a code change): a
  headless Chromium (software WebGL) drove the real client against the real
  server through the title press, the hub, a companion's greeting and chat
  answer, an invite the companion accepted, a spar round to its result, and a
  dungeon the companion cleared to victory - no browser or page errors. Its
  rtt and rollback readings (392 ms, 10% of 380 frames) are not usable as
  latency evidence: software rendering on this loaded machine, not a GPU and
  not a quiet host.

Test suite: 223 tests pass (server 79, engine 34, client 60, opengame 12,
timeline 16, character sheet 22), plus typecheck, format and build.

## Next moves

1. **Run one two-tester session** covering metric 1, metric 3 and kill
   criterion 1; that is the only way the slice's fun signal exists at all.
   The recipe and the recording sheet are in
   [the two-tester playtest kit](far-beyond-the-sun-playtest.md).
2. **Run one browser session on a quiet machine** with `?debug`: record rtt and
   the rollback share for kill criterion 2, and re-run the bench to certify the
   wall-clock p99. The browser path itself is now exercised (headless, software
   rendering - see criterion 2); what is missing is a real-GPU run for the
   numbers.
3. **Hub bots: decided and built.** Companions now fill the hub, join groups
   and fight in co-op activities; the next tester session can run solo or
   with one human and still see the social loop. What remains is the playtest
   itself (moves 1 and 2).
