# MMORPG room server

The authoritative world server for Far Beyond the Sun: one hub plus instanced
activity rooms. It owns sessions, the simulations and every result; clients
send intent only.

## What it does

- Issues an opaque session token on `hello`, resumes a session by token, and
  replaces an older connection that reuses one.
- Keeps a character per player and awards xp when an activity ends, through
  the world-layer `Store` (`src/store.ts`): in-memory by default, durable in
  SQLite when `dataFile`/`DATA_FILE` is set (ADR 0003).
- Runs a hub where players meet, group (an invite the other player accepts),
  chat, and up to two activity rooms (`spar`: hold the beacon) with launch and
  return. A player who returns to a full hub waits in the finished room until
  a slot frees.
- Runs the shared deterministic step from `@far-beyond-the-sun/engine` at
  60 Hz and broadcasts snapshots at 20 Hz.
- Records every applied command per room and replays it exactly (see Replay).

## What it does not do

- Persistence is opt-in: without `DATA_FILE`, tokens, characters and xp live
  in memory and die with the process (the client then gets `invalid_token`
  after a restart and starts a new identity). With `DATA_FILE` set, the
  ADR 0003 boundary is live: hashed sessions (SHA-256, never plaintext),
  characters and id counters survive a restart in SQLite; rooms, groups,
  chat and command logs remain ephemeral.
- No matchmaking queue, guilds or trade; grouping is by explicit player id from
  the hub.
- One activity kind only, and no client prediction, delta compression or
  interest management.
- No TLS: put it behind a proxy for `wss` in production.

## Protocol

The first client message is `{ v: 3, t: "hello", token? }`. The server answers
with `welcome` carrying `session { token, playerId, characterId, roomId }` and
the character, then a `room` message and the room's recent chat. Later client
messages are `input { seq, dx, dy }`, `chat { text }`, `group { with }` (an
invite), `group_accept { from }`, `group_decline { from }`, `launch { activity }`
and `ping { ts }`; the server sends `room { room, tick, snapshot }` (RoomInfo
carries players, groups, pending invites and the activity beacon),
`snapshot { tick, players, ack }`, `chat { from, text, tick }`,
`result { activity, won, xp, score, character }`, `pong` and `error { code }`.
The token is a bearer secret: never log it, never put it in a URL.

## Replay

The server records every applied command (`join`, `leave`, `input`) with the
room tick in each room's log (`src/command-log.ts`). `src/replay.ts` re-runs a
log from an empty room and `src/canonical.ts` hashes snapshots with sorted keys
and sorted player ids, so a divergence cannot hide behind Map iteration order.
`test/replay.test.ts` asserts every broadcast snapshot and the final state match
the replay, and `commandLog(roomId)` exposes any room's log.

## Run

```bash
npm install                 # from the repository root
npm run dev:server          # ws://localhost:8787
PORT=9000 npm run dev:server
```

Environment: `PORT` (default 8787), `ALLOWED_ORIGINS` (comma-separated exact
origins; defaults to this server's own localhost origins and Vite's dev origin),
`DATA_FILE` (SQLite path for the durable store; unset means in-memory).

## Test

```bash
npm test -w @far-beyond-the-sun/server
npm run test:replay -w @far-beyond-the-sun/server
```
