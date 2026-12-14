# MMORPG room server

The authoritative room server for Far Beyond the Sun. It owns sessions, the
room simulation and every result; clients send intent only.

## What it does

- Issues an opaque session token on `hello`, resumes a session by token, and
  replaces an older connection that reuses one.
- Keeps an in-memory character per player.
- Runs the shared deterministic step from `@far-beyond-the-sun/engine` at 60 Hz
  and broadcasts snapshots at 20 Hz.
- Records every applied command and replays it exactly (see Replay).

## What it does not do

- No persistence: tokens and characters live in memory and die with the process.
- No hub/activity rooms yet: one room only.
- No client prediction, delta compression or interest management.
- No TLS: put it behind a proxy for `wss` in production.

## Protocol

The first client message is `{ v: 2, t: "hello", token? }`. The server answers
with `welcome` carrying `session { token, playerId, characterId, roomId }` and
the character. Later messages are `input { seq, dx, dy }` and `ping { ts }`;
the server sends `snapshot { tick, players, ack }`, `pong` and `error { code }`.
The token is a bearer secret: never log it, never put it in a URL.

## Replay

The server records every applied command (`join`, `leave`, `input`) with the
room tick in `src/command-log.ts`. `src/replay.ts` re-runs the log from an empty
room and `src/canonical.ts` hashes snapshots with sorted keys and sorted player
ids, so a divergence cannot hide behind Map iteration order.
`test/replay.test.ts` asserts every broadcast snapshot and the final state match
the replay.

## Run

```bash
npm install                 # from the repository root
npm run dev:server          # ws://localhost:8787
PORT=9000 npm run dev:server
```

Environment: `PORT` (default 8787), `ALLOWED_ORIGINS` (comma-separated exact
origins; defaults to this server's own localhost origins and Vite's dev origin).

## Test

```bash
npm test -w @far-beyond-the-sun/server
npm run test:replay -w @far-beyond-the-sun/server
```
