# MMORPG room prototype

Status: **prototype.** Not a game, not production code.

The smallest thing that proves the runtime shape in
[../../docs/architecture/MMORPG-RUNTIME.md](../../docs/architecture/MMORPG-RUNTIME.md):
one authoritative room, two clients, a shared deterministic step, commands in,
snapshots out, no persistence.

## What it proves

- A Node server owns the simulation; clients only send commands.
- Client and server run the same `shared/sim.ts` step.
- Snapshots are broadcast at a fixed rate and every client sees the same state.
- The room rejects invalid input and a third client.
- Origin allowlisting and protocol versioning exist from the first message.

## What it does not prove

- It uses a toy arena sim, not a production game simulation.
- No persistence, accounts, auth tokens, sharding or matchmaking.
- No client prediction/reconciliation beyond what the headless test checks.
- No production origin list, TLS or deployment.

## Run

```bash
npm install                     # from the repository root
npm run dev -w @far-beyond-the-sun/mmorpg-room
```

Open `http://localhost:8787/` for the debug view (arrow keys or WASD), or connect
a client to `ws://localhost:8787`.

Environment: `PORT` (default 8787), `ALLOWED_ORIGINS` (comma-separated exact
origins; defaults to the local debug origins).

## Test

```bash
npm test -w @far-beyond-the-sun/mmorpg-room
```
