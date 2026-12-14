# MMORPG room prototype

Status: **prototype.** Not a game, not production code.

The smallest thing that proves the runtime shape in
[../../docs/architecture/MMORPG-RUNTIME.md](../../docs/architecture/MMORPG-RUNTIME.md):
one authoritative room, clients, a shared deterministic step, commands in,
snapshots out, no persistence.

## What it proves

- A Node server owns the simulation; clients only send commands.
- Client and server run the same `shared/sim.ts` step.
- Snapshots are broadcast at a fixed rate and every client sees the same state.
- The room rejects invalid input and a third client.
- The first message is a `hello` handshake: the server issues an opaque token,
  the client resumes with it, and a reused token replaces the older connection.
- A server-owned character exists per player and is returned on welcome.
- Origin allowlisting and protocol versioning exist from the first message.
- A recorded command log replays to the exact broadcast snapshots (see below).

## What it does not prove

- It uses a toy arena sim, not a production game simulation.
- No persistence: tokens and characters live in memory and die with the process.
  No accounts, token rotation, sharding or matchmaking.
- No hub/activity rooms yet: one room only.
- No client prediction/reconciliation beyond what the headless test checks.
- No production origin list, TLS or deployment.

## Protocol

The first client message is `{ v: 2, t: "hello", token? }`. The server answers
with `welcome` carrying `session { token, playerId, characterId, roomId }` and
the character. Later messages are `input { seq, dx, dy }` and `ping { ts }`;
the server sends `snapshot { tick, players, ack }`, `pong` and `error { code }`.
The token is a bearer secret: never log it, never put it in a URL.

## Replay

The server records every applied command (`join`, `leave`, `input`) with the
room tick in `server/command-log.ts`. `server/replay.ts` re-runs the log from an
empty room and `server/canonical.ts` hashes snapshots with sorted keys and
sorted player ids, so a divergence cannot hide behind Map iteration order.
`test/replay.test.ts` asserts every broadcast snapshot and the final state
match the replay.

## Run

```bash
npm install                     # from the repository root
npm run dev -w @far-beyond-the-sun/mmorpg-room
```

Open `http://localhost:8787/` for the debug view (arrow keys or WASD), or connect
a client to `ws://localhost:8787`.

Environment: `PORT` (default 8787), `ALLOWED_ORIGINS` (comma-separated exact
origins; defaults to this server's own localhost origins).

## Test

```bash
npm test -w @far-beyond-the-sun/mmorpg-room
npm run test:replay -w @far-beyond-the-sun/mmorpg-room
```
