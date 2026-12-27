# Far Beyond the Sun - two-tester playtest kit

Status: **ready to run.** This is the recipe for the one session that closes
metrics 1 and 3 and kill criteria 1 and 2 of [the concept](far-beyond-the-sun.md);
the report records what has been measured so far ([far-beyond-the-sun-report.md](far-beyond-the-sun-report.md)).
Nothing here is a claim about fun: the session is what produces the signal.

## Before the session

One machine, two testers, one notes taker. Node 24 and `npm install` from the
repo root.

```bash
# Terminal 1 - the authoritative server, with a durable world so progress survives
DATA_FILE="$TMPDIR/fbs-playtest.sqlite" npm run dev:server

# Terminal 2 - the client
npm run dev
```

- Open **http://localhost:5173/?debug** in **two separate browser profiles**
  (a normal window and a private one, or two browsers). The session token
  lives in `localStorage`: two tabs of one profile are the same player.
  `?debug` shows rtt and the rollback share.
- Use **both** URLs: `http://localhost:5173/?debug` for rtt and the rollback
  share, and **http://localhost:5173/?debug&nopredict** for `lat p95`
  (input-to-visual p95). `lat p95` is measured only in `?nopredict`, where
  `apps/client/src/main.ts` draws the local hero from server snapshots; a
  profile can only be one player at a time, so run a round with both profiles
  on `?debug&nopredict` (or switch both profiles to it after the `?debug`
  round) and record which URL produced each reading.
- The two companion bots are on by default and are part of the first
  experience. For a humans-only control round, start the server with
  `HUB_BOTS=0`.
- Delete `$TMPDIR/fbs-playtest.sqlite` between runs for a fresh world.
- Start from a quiet machine: the `?debug` and `?debug&nopredict` latency
  numbers are only worth recording when nothing else is running.

## The session (30-40 minutes)

1. Both testers open the page at the same time. Start the clock at first
   paint.
2. **Do not guide them.** Answer only when they ask, and write down every
   question they ask - each one is a defect in the slice.
3. Let them play. After each field visit they may go back in or stop;
   record which, unprompted (metric 3).
4. At the 10-minute mark, ask each tester: "Do you have something to do
   together right now?" and write their answer verbatim (kill criterion 1).
5. One round is two sessions. Metric 3 needs at least 10 sessions, so plan
   for 5 rounds - or accept fewer and report the smaller n.

## What to record per round

| Round | Tester | First paint | Entered the field | First creature killed | Progress seen (xp/level) | Second visit? | 10-min answer (verbatim) | rtt / rollback (`?debug`) | lat p95 (`?debug&nopredict`) | Duration |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | A | | | | | | | | | |
| 1 | B | | | | | | | | | |

Plus every defect: what they did, what happened, and the browser console and
server log tail.

## How the round is judged

- **Metric 1 (time to first loop):** a new player joins, groups with one
  other player, wins one fight and sees persistent progress in 10 minutes or
  less. Read it from the `First paint` and `Progress seen (xp/level)` columns:
  `Duration` is first paint to the first persistent progress reading, and 10
  minutes or less is the measurement.
- **Metric 3 (the loop repeats):** at least half of sessions return to the
  field for a second visit before logging out, over n >= 10 sessions. With
  two testers that is 5 rounds.
- **Kill criterion 1:** if the 10-minute answers read as "nothing to do
  together", the world loop needs reshaping - the bots or chat did not carry
  it.
- **Kill criterion 2:** fails if either the visible rollback share or the
  input-to-visual latency misses. From `?debug`, read the rtt and the rollback
  share (corrections / frames): over 2% of frames rolling back visibly (more
  than 2 world units) on a quiet, real-GPU machine fails it. From
  `?debug&nopredict`, read `lat p95`: input-to-visual p95 > 150 ms also fails
  kill criterion 2 (that is the only mode that measures input-to-visual
  latency in `apps/client/src/main.ts`). Either miss means the browser/server
  shape needs reshaping.
- **Metric 2** (authority): replay equality runs in CI (`npm test`);
  the p99 tick budget is the separate `bench` script and does **not**
  run in CI -- re-run it by hand on a quiet machine if you need the
  wall-clock number.

## Honest limits of this kit

- Two testers on one machine is metric 1's own setup, but it shares one
  network and one GPU: latency numbers are a lower bound on real-world play.
- The bots make the world feel populated; a humans-only round is a different
  question. Run one control round with `HUB_BOTS=0` if time allows.
- The in-memory default store forgets everything on restart. Only a
  `DATA_FILE` run measures "persistent progress".
- Five rounds is a small sample. Report it as n, never as a rate.
