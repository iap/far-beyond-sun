# MMORPG room server

The authoritative world server for Far Beyond the Sun: one hub plus instanced
activity rooms. It owns sessions, the simulations and every result; clients
send intent only.

## What it does

- Issues an opaque session token on `hello`, resumes a session by token, and
  replaces an older connection that reuses one. The token rotates on resume:
  the previous token keeps a short, one-shot grace window (never extended by
  reuse), so a client that lost the `welcome` can recover within it, and a
  leaked token stops working once that window passes.
- Keeps a character per player and awards xp when an activity ends, through
  the world-layer `Store` (`src/store.ts`): in-memory by default, durable in
  SQLite when `dataFile`/`DATA_FILE` is set (ADR 0003).
- Runs a hub where players meet, group (an invite the other player accepts),
  chat, and up to two activity rooms (`spar`: hold the beacon; `dungeon`: clear
  the husks and the warden together) with launch and return. A player who
  returns to a full hub waits in the finished room until a slot frees.
  Companion bots keep the hub alive when nobody else is online (see below).
- Runs the shared deterministic step from `@far-beyond-the-sun/engine` at
  60 Hz and broadcasts snapshots at 20 Hz.
- Records applied commands per room: world commands (`join`/`leave`/`input`)
  replay exactly, activity outcomes are reproduced from `activity_created`/
  `activity_result` events, and social commands (`chat`, group, `launch`) are
  recorded for audit only (see Replay).

## What it does not do

- Persistence is opt-in: without `DATA_FILE`, tokens, characters and xp live
  in memory and die with the process (the client then gets `invalid_token`
  after a restart and starts a new identity). With `DATA_FILE` set, the
  ADR 0003 boundary is live: hashed sessions (SHA-256, never plaintext),
  characters and id counters survive a restart in SQLite; rooms, groups,
  chat and command logs remain ephemeral.
- No matchmaking queue, guilds or trade; grouping is by explicit player id from
  the hub.
- Absolute lifetime is capped (`MAX_SESSION_AGE_MS`, default 30 days) but
  enforced on resume and in the sweep: a continuously connected client is not
  cut mid-stream, it expires at its next hello.
- No delta compression or interest management (snapshots are full).
  (The client does predict its own player locally and reconciles on ack.)
- No TLS: put it behind a proxy for `wss` in production.

## Companion bots

The dev server spawns two deterministic companions in the hub, `bot_1` and
`bot_2` (`src/bots.ts`; `botCount` option, `HUB_BOTS` env). They are ordinary
room members without sockets, characters or sessions: clients see them in
snapshots and the player list, invite them to a group (they accept on the next
tick), and launch with them into co-op activities, where they chase and attack
the nearest enemy. They greet joiners, answer chat, and sit out versus rounds
(`spar`) so a bot never decides a contest between people. They do not count
against the hub's player capacity. Every world command a bot issues is recorded
in the room log like a client's, so replay stays exact; their chat is
audit-only. The library default is no bots - tests and benches opt in.

## Protocol

The first client message is `{ v: 6, t: "hello", token? }`. The server answers
with `welcome` carrying `session { token, playerId, characterId, roomId }` and
the character, then a `room` message and the room's recent chat. Later client
messages are `input { seq, dx, dy }`, `attack { target }`, `chat { text }`,
`group { with }` (an invite), `group_accept { from }`, `group_decline { from }`,
`launch { activity }` and `ping { ts }`; the server sends
`room { room, tick, snapshot }` (RoomInfo carries players, groups, pending
invites, the activity end tick and the spar beacon),
`snapshot { tick, players, enemies, ack }`, `chat { from, text, tick }`,
`result { activity, won, xp, score, character }`, `pong` and `error { code }`.
The token is a bearer secret: never log it, never put it in a URL.

## Replay

The server records applied commands with the room tick in each room's log
(`src/command-log.ts`): world commands (`join`, `leave`, `input`) are
re-executed by `src/replay.ts`, activity `created` events rebuild the enemies
the activity spawned (so an activity room replays, not just its outcome),
`result` events reproduce scores, winner and xp awards, and `chat`/group/`launch` events are audit-only
(replay does not rebuild social state from them). Logs rotate at a tick
checkpoint past their event or byte bound (`base`: tick, spawn slot, player
states),
so memory stays bounded and a rotated segment still replays exactly from its
checkpoint; malformed segments (out-of-order or future events) are refused.
`src/canonical.ts` hashes snapshots with sorted keys and sorted player ids,
so a divergence cannot hide behind Map iteration order. Deleted activity
rooms keep their frozen log in `commandLog(roomId)` (bounded to the most
recent few). `test/replay.test.ts` asserts every broadcast snapshot, the
final state, and activity outcomes match the replay.

## Run

```bash
npm install                 # from the repository root
npm run dev:server          # ws://localhost:8787 (tsx watch: restarts on change)
PORT=9000 npm run dev:server
```

Environment: `PORT` (default 8787), `ALLOWED_ORIGINS` (comma-separated exact
origins; defaults to this server's own localhost origins and Vite's dev origin),
`DATA_FILE` (SQLite path for the durable store; unset means in-memory),
`HUB_BOTS` (companion bots in the hub, default 2, 0 disables),
`MAX_CONNECTIONS` (default 256), `MAX_CONNECTIONS_PER_IP` (default 8),
`MAX_MESSAGES_PER_SECOND` (per socket, default 120, before parsing), and
`TRUST_PROXY` (default 0: trusted reverse-proxy hops), and `MAX_SESSION_AGE_MS`
(absolute session lifetime, default 30 days; enforced at hello and in the sweep,
rotation preserves the original age). Behind the proxy set
`TRUST_PROXY=1` for a single Caddy/nginx hop, otherwise every player shares
the proxy's address for admission control; trusting more hops than exist lets
clients forge `X-Forwarded-For`.

## Production

```bash
npm ci --omit=dev           # from the repository root, Node 24 (see .nvmrc)
PORT=8787 DATA_FILE=/var/lib/far-beyond-sun/world.db \
ALLOWED_ORIGINS=https://your-game.opengame.gg \
npm start --workspace @far-beyond-the-sun/server
```

- `npm start` runs the TypeScript sources through `tsx`, deliberately a
  production dependency: the workspace packages export `.ts` sources, so there
  is no compiled artifact to run yet. A `dist` build is future work.
- The server speaks plain `ws://` (and `GET /health`) on one port and has no
  TLS. A deployed HTTPS client may only open `wss://`, so terminate TLS in
  front of it with a proxy that forwards the WebSocket upgrade, e.g. Caddy:
  `game.example.com { reverse_proxy 127.0.0.1:8787 }`. Set `TRUST_PROXY` to
  the number of proxies in front (1 for the example).
- `ALLOWED_ORIGINS` lists **exact** origins, comma-separated. For the
  published game use the origin the deploy returns as `gameOrigin`
  (`https://<label>.opengame.gg`). A private preview runs on a temporary
  `p-…` origin: add that exact origin only for the preview session, and
  never use `*.opengame.gg` — other games share that domain.
- The client bakes its server address in at build time: set
  `VITE_WS_URL=wss://game.example.com` before `npm run build` (see
  `apps/client/.env.example`). A production build without it refuses to
  connect and says so in the HUD; changing the URL requires a rebuild.
- Keep `DATA_FILE` on a durable volume. The store runs in WAL mode, so back
  up with SQLite tooling (`.backup` / `VACUUM INTO`) or copy the database
  together with its `-wal`/`-shm` sidecars while the server is stopped; only
  one process may open a given file (enforced by a pid lock beside it).
  Restarting
  with the same file resumes sessions and characters (ADR 0003); rooms do
  not survive, by design.

## Test

```bash
npm test -w @far-beyond-the-sun/server
npm run test:replay -w @far-beyond-the-sun/server
```

## Bench

`npm run bench -w @far-beyond-the-sun/server` drives 16 real WebSocket players
across three rooms (hub 8, spar 4, dungeon 4) and reports the p99 step time
against the slice's 8 ms budget, as CPU time (the tick's own work) and wall time
(which a loaded machine inflates). `LOAD_WARMUP_MS` and `LOAD_MEASURE_MS` tune
the window. The recorded numbers live in
[`docs/concepts/far-beyond-the-sun-report.md`](../../docs/concepts/far-beyond-the-sun-report.md).
