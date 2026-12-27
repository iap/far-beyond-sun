# Slice 1 report

Status: template awaiting playtest
Date: not yet run -- record the date of every run
Concept: [Far Beyond the Sun](../concepts/far-beyond-the-sun.md)
Run: commit `<SHA>` on `<machine>` -- record both when a run happens

This is the evidence kit for the first slice (hub + activity + persistent
character). The automated columns are filled from the test suite; the playtest
columns are filled by two testers running the script below. Per
[README.md](README.md), every number is either measured with its method or
written as **not measured** with the procedure to measure it.

## Environment to record

Fill this in before a run; a result without its environment is not evidence.

| Field | Value |
|---|---|
| Machine (model, CPU, RAM) | not recorded yet |
| OS | not recorded yet |
| Browser (both testers) | not recorded yet |
| Server address | `http://localhost:8787` (WebSocket on the same port) |
| Client address | `http://localhost:5173` |
| Store | in-memory by default; SQLite when `DATA_FILE` is set |

Metric 1's "persistent progress" is only measurable in the `DATA_FILE`
configuration: in-memory characters survive activities but not a server
restart.

## Method

Exact commands, from the repository root (Node 24):

```bash
# terminal 1 -- authoritative server, in-memory
npm run dev:server

# ... or the durable configuration metric 1 needs.
# npm runs the workspace script with cwd apps/server, so ./data/world.sqlite
# is apps/server/data/world.sqlite (not repo-root data/). The store creates
# the parent directory if it is missing.
DATA_FILE=./data/world.sqlite npm run dev:server

# terminal 2 -- Three.js client
npm run dev
```

Automated parts:

```bash
npm test -w @far-beyond-the-sun/server      # room, replay and store suites
npm run test:replay -w @far-beyond-the-sun/server
npm test -w @far-beyond-the-sun/client      # includes the rollback-readout tests
```

Human parts: two testers, two browser profiles, a minimum of **10 sessions**
logged in the table at the end. One session is one join-to-logout run of the
script below.

### Tester script (copy-pasteable)

```text
Two testers, two browsers, one machine.

Setup (once):
  1. Terminal 1: npm run dev:server
     (for persistence: DATA_FILE=./data/world.sqlite npm run dev:server;
     this resolves to apps/server/data/world.sqlite because npm runs the
     workspace script in apps/server, and the store creates the directory)
  2. Terminal 2: npm run dev
  3. Open http://localhost:5173?debug in two separate browser profiles
     (or one normal window and one private window) so each has its own
     session token.

Each session (repeat until 10 sessions are logged):
  1. Both testers join in their own browser.
  2. Start a stopwatch at the first join.
  3. Hub check, 10 minutes, score each yes/no:
     - Could you find the other player's id?
     - Could you talk to them in chat?
     - Could you form a group together?
     - Could you tell which activity to pick and what it is?
     - After 10 minutes, did you still have something to do together?
  4. Meet in the hub. Tester A enters tester B's player id (shown in the hub)
     in the target field and clicks Group; tester B clicks Accept on the
     invite in the HUD.
  5. Launch one spar together and play it to the result screen.
  6. Stop the stopwatch at the first result. Write the time down.
  7. Click Continue on the spar result dialog. From here do whatever you
     feel like doing next: the point is your choice, not the script's.
     Write down whether you launched a second activity on your own.
  8. Only after that is written down, you may invite each other again
     (launching consumed the group) and try the dungeon once, as a separate leg.
  9. During the spar (and the dungeon leg if you play it), read the ?debug HUD:
     the rollback frame share (`rb <rollbacks>/<frames> frames (<pct>%)`) and
     the RTT. Write down the worst values each tester saw.
 10. Open a third tab at http://localhost:5173?debug&nopredict, move for about
     30 seconds, and write down `lat p95 <ms> (<n>)`: that is input-to-visual
     latency without prediction. RTT is a separate network diagnostic, not
     this number.
 11. Log out (close the tab) and fill one row of the session table.

What each tester writes down, per session:
  - Tester name, date, browser.
  - Hub check: the five yes/no answers.
  - Join -> first result, in minutes and seconds (stopwatch).
  - Second activity launched on your own before logout? yes / no.
  - Worst rollback rate and worst RTT from the ?debug HUD.
  - Latency p95 from the ?nopredict tab.
  - One line on anything that felt broken, slow or confusing.
```

## Metrics

| # | Metric | How measured | Target | Result |
|---|---|---|---|---|
| 1 | Time to first loop | Two testers on the dev machine; stopwatch from first join to first result, with `DATA_FILE` set so progress persists | 10 minutes or less | **not measured** -- run the tester script and record the stopwatch time |
| 2 | Authority holds: replay equality | `apps/server/test/replay.test.ts` via `npm test -w @far-beyond-the-sun/server` (runs in CI) | zero divergence | **PASS** -- the suite reproduces every broadcast snapshot and the final state, across a disconnect and resume |
| 2 | Authority holds: p99 tick | The "8 ms p99 budget" test in `apps/server/test/room.test.ts` steps three rooms with 16 players for 600 ticks and asserts CPU-time p99 < 8 ms (wall time only when the host is not contended) | p99 < 8 ms | **PASS** -- the assertion holds against the 8 ms budget; no p99 value is recorded here because a single run's value is not evidence |
| 3 | The loop repeats | Count sessions where a tester launched a second activity **on their own** (the script must not instruct it); at least 10 sessions | at least half (>= 50%) | **not measured** -- count the "second activity (unprompted)" column of the session table |

## Kill criteria

| # | Criterion | How checked | Result |
|---|---|---|---|
| 1 | Two players in the hub have nothing to do together after 10 minutes (no reason to talk, group or choose an activity) | The 10-minute hub check: five yes/no answers (find the other player, chat, group, pick an activity, still something to do). Trip if three or more are no, or if the last one is no. | **not measured** |
| 2 | Input-to-visual p95 over 150 ms without prediction, or visible rollback on more than 2% of frames | Rollback: read `rb <rollbacks>/<frames> frames (<pct>%)` in the ?debug HUD during both activities (the share is over rendered frames, not the 20 Hz snapshots; a purely forward correction from network delay is not counted as a rollback). Latency: open `?debug&nopredict`, move for ~30 s, read `lat p95 <ms> (<n>)`. RTT is a separate network diagnostic. | rollback < 2% of frames; latency p95 < 150 ms | **not measured** -- the readouts are instrumented, but no tester session has read them yet |
| 3 | Any seed diverges between server and client replay | The replay suite in CI (`apps/server/test/replay.test.ts`) | **PASS so far** -- no divergence in the suite; desync is stop-the-line, re-check with the recorded playtest seed |
| 4 | The slice cannot be built in one timebox | Process check at timebox close: cut scope, never the authority model | **process check**, not a playtest number -- pending the timebox close |

## Session log

One row per session; 10 rows minimum before the decision.

| Session | Tester | Browser | Hub check (y/n x5) | Join -> first result | Second activity (unprompted)? | Worst rollback | Worst RTT | Lat p95 | Notes |
|---|---|---|---|---|---|---|---|---|---|
|  |  |  |  |  |  |  |  |  |  |

## Automated run (agent-driven, not a playtest)

An agent drove two isolated headless browser sessions through the loop on
2026-12-17, branch `fix/rollback-metric-replay-power` (working tree), macOS
12.7.6, headless Chromium shell 1228 over CDP with software WebGL, server
`PORT=8877`, client Vite `5174`. This is mechanical evidence that the loop runs
and the readouts produce numbers. It is **not** the human fun signal and it does
not decide metrics 1-3 or kill criteria 1-2.

What ran: two fresh identities joined the hub, one invited the other, the
invite was accepted, a spar was launched and played 30 s to a result (Victory,
+100 xp / Defeat, +25 xp), Continue returned both to the hub, and a dungeon was
launched and fought until its five-minute timer ended it (Defeat, +25 xp).
An earlier note recorded the dungeon as "187 s", which contradicts the 300 s
`DUNGEON_TICKS` timer; the 187 s figure is not relied on and no replacement
duration is claimed. Two activity rooms ran one after the other.

Measured during the spar: rollback share 0.4% of frames (2/513, max correction
44.0u) and 0.6% (3/528, max 45.1u) -- below the 2% line. RTT 167-182 ms. The
latency readout peaked at 383 ms over 18 samples, but it was collected in a
headless shell with CDP-injected input and software rendering, so it says
nothing about a real browser and is recorded only as a number this run
produced.

Gaps the run exposed (fixed in the kit or reported):
- Launching consumes the group: the script now says to invite again before
  the second activity.
- Fixed in protocol v7: the player who did not launch the activity sees the
  activity kind (`spar` / `dungeon`), because `RoomInfo` carries `activity`.
- Rare rollback spikes of ~45u: body separation runs on the server but is not
  predicted by the client, so overlapping bodies reconcile with a visible
  correction.

## Findings

- Pending the playtest. Automated: the server suite passes, including
  replay equality and the 8 ms p99 assertion.

## Decision

Pending: **promote / reshape / kill** once the session log is full.

- Promote if metrics 1-3 are met and no kill criterion trips.
- Reshape if a kill criterion trips but the hub still gives players a reason to
  play together.
- Kill the slice if two players have nothing to do together in the hub.
