# MMORPG room server

The authoritative world server for Far Beyond the Sun: one hub plus the
shared field area. It owns sessions and the simulation; clients send intent
only.

## What it does

- Issues an opaque session token on `hello`, resumes a session by token, and
  replaces an older connection that reuses one. The token rotates on resume:
  the previous token keeps a short, one-shot grace window (`tokenGraceMs`,
  default 2 minutes; never extended by reuse), so a client that lost the
  `welcome` can recover within it, and a leaked token stops working once that
  window passes.
- Keeps a member's state across a reconnect (see Resume and reconnect): a live
  or restored member keeps its hp, position and down state; only a genuine new
  entry heals.
- Keeps a character per player and awards xp per creature kill, through the
  world-layer `Store` (`src/store.ts`): in-memory by default, durable in
  SQLite when `dataFile`/`DATA_FILE` is set (ADR 0003).
- Runs a hub (`hub-1`) where players meet, group (an invite the other player
  accepts) and chat, plus one persistent field area (`area-1`) - a shared map
  where passive mosslings and territorial thorncaps spawn, wander or hunt and
  respawn - with `enter` and
  `return`. The hub and the field each hold up to 8 players (`HUB_CAPACITY`,
  `AREA_CAPACITY`). Entering with a group moves the whole group into the
  field; returning moves the whole group back to the hub the same way and
  dissolves the group. Companion bots keep the hub alive when nobody else is
  online (see below).
- Keeps sessions alive on a sliding idle TTL of 30 minutes (`SESSION_TTL_MS`,
  default `1800000`), refreshed on hello, room moves and disconnect, and caps
  their absolute lifetime (`MAX_SESSION_AGE_MS`, default 30 days). Both are
  enforced on resume and by the sweeper: a continuously connected client is not
  cut mid-stream, it expires at its next hello or sweep.
- Requires a JSON text frame: binary WebSocket frames are refused with
  `bad_message` before any decoding.
- Runs the shared deterministic step `stepRoom` from
  `@far-beyond-the-sun/engine` at 60 Hz (`TICK_HZ`) and broadcasts snapshots
  at 20 Hz (`SNAPSHOT_EVERY = 3`). The client predicts the local player and
  reconciles on `ack`; the server only sends full snapshots.
- Records applied commands per room: world commands
  (`join`/`leave`/`restore`/`input`/`attack`/`power`) replay exactly, the
  field's creatures are rebuilt from `activity_created`/`spawn` events, and
  social commands (`chat`, group, `enter`) and `kill` awards are recorded for
  audit only (see Replay).

## What it does not do

- No durability by default: without `DATA_FILE`, tokens, characters and xp
  live in memory and die with the process (the client then gets `invalid_token`
  after a restart and starts a new identity).
- No matchmaking queue, guilds or trade; grouping is by explicit player id from
  the hub.
- No delta compression or interest management (snapshots are full).
- No TLS: put it behind a proxy for `wss` in production.

## Companion bots

The dev server spawns two deterministic companions in the hub, `bot_1` and
`bot_2` (`src/bots.ts`; `botCount` option, `HUB_BOTS` env). They are ordinary
room members without sockets, characters or sessions: clients see them in
snapshots and the player list, invite them to a group (they accept on the next
tick), and enter the field with them, where they chase and attack the nearest
creature. They greet joiners, answer chat, and come home when the last human
leaves the field. They do not count
against the hub's player capacity. Every world command a bot issues is recorded
in the room log like a client's, so replay stays exact; their chat is
audit-only. The library default is no bots - tests and benches opt in.

## Protocol

The wire version is the `PROTOCOL_VERSION` constant in `engine/src/protocol.ts`
(currently 8). The first client message is
`{ v: PROTOCOL_VERSION, t: "hello", token? }`. The server answers with
`welcome { session: { token, playerId, characterId, roomId }, character, tick,
snapshot }`, then `room { room, tick, snapshot }` and the room's recent chat
(`CHAT_HISTORY = 50` lines).

Later client messages are `input { seq, dx, dy }`, `attack { target }`,
`chat { text }`, `group { with }` (an invite), `group_accept { from }`,
`group_decline { from }`, `enter`, `return` and `ping { ts }`. The server sends
`room { room, tick, snapshot }`, `snapshot { tick, players, enemies, ack }`,
`chat { from, text, tick }`, `xp { gained, xp, level }`, `pong { ts }` and
`error { code, message }`.

`RoomInfo` (`engine/src/protocol.ts`) has exactly these fields:

- `id` - the room id (`hub-1` or `area-1`);
- `kind` - `"hub"` or `"area"`;
- `players` - sorted player ids, companion bots included;
- `groups` - groups as member id lists, sorted;
- `invites` - pending group invites as `{ from, to }` pairs, sorted.

There are no `activity`, `endsAtTick` or `beacon` fields: the field redesign
(v7) dropped the round clock and the beacon.

Every `ErrorCode` the server can send:

- `version` - the message carries a `v` that is not `PROTOCOL_VERSION` (closed
  with 1008); a message with no numeric `v` is `bad_message`.
- `origin` - the WebSocket `Origin` is not in `ALLOWED_ORIGINS` (closed 1008).
- `bad_json` - the frame is not JSON.
- `bad_message` - the message shape is unsupported (stays connected), or the
  per-socket message rate (`MAX_MESSAGES_PER_SECOND`, default 120/s) was
  exceeded (closed 1008).
- `hello_timeout` - no `hello` within `helloTimeoutMs` (default 5 s), closed
  1008.
- `not_authenticated` - a non-`hello` message before `hello` (closed 1008).
- `already_authenticated` - a second `hello` on the same socket.
- `invalid_token` - unknown token, or the session has no character (closed
  1008).
- `token_expired` - the session expired or passed `MAX_SESSION_AGE_MS` (closed
  1008).
- `server_outdated` - the character was saved by a newer server version (closed
  1008). The character row is never deleted by this server (not by expiry,
  eviction or the sweeper); the session token still follows normal expiry.
- `room_full` - the room is at capacity (closed 1008 at hello; an `enter`/
  `return` gets the error and stays connected).
- `bad_input` - invalid direction, or an invalid group/enter/return (stays
  connected).
- `session_replaced` - another connection owns or resumed the session (closed
  4001).
- `internal` - an unexpected server error (closed 1008).

`server_outdated` is additive and did not bump `PROTOCOL_VERSION`: older clients
already treat any `error` status as fatal.

WebSocket close codes actually used:

| Code | When |
|---|---|
| 1008 | `fail()`: the server sends `error { code, message }` first, then closes with the error code as the reason (`version`, `origin`, `bad_message` rate limit, `hello_timeout`, `not_authenticated`, `invalid_token`, `token_expired`, `server_outdated`, `room_full` at hello, `internal`) |
| 1009 | the `ws` receiver rejects a frame larger than `MAX_MESSAGE_BYTES` (64 KiB); no JSON error message is sent |
| 1013 | admission control, with no error message first: `MAX_CONNECTIONS` reached (default 256, "server full") or `MAX_CONNECTIONS_PER_IP` reached (default 8, "too many connections from this address") |
| 4001 | `session_replaced`: another connection owns this session, or resumed it |

Limits: `MAX_MESSAGE_BYTES = 64 * 1024` (64 KiB) is passed to `WebSocketServer`
as `maxPayload`, so a larger inbound frame ends the socket with 1009. Outbound,
a socket whose `bufferedAmount` exceeds `MAX_BUFFERED_BYTES` (1 MiB) is
terminated. Per-player budgets separate movement (`MAX_INPUTS_PER_SECOND = 40`
for `input` and `attack`) from social traffic (`MAX_SOCIAL_PER_SECOND = 8`).
Binary frames are refused with `bad_message` (`text frames only`) before any
decoding, after the per-socket rate check.

Pre-hello (pre-auth) bounds: a frame carrying more than
`MAX_PRE_AUTH_MESSAGE_CHARS = 1024` characters is refused with `bad_message`
before `JSON.parse`; one client address gets `PRE_AUTH_MESSAGES_PER_SECOND = 20`
frames per second before hello and `NEW_IDENTITIES_PER_MINUTE = 30` fresh
identities (hellos with no token) per minute. Connection admission is capped by
`MAX_CONNECTIONS` (default 256) and `MAX_CONNECTIONS_PER_IP` (default 8).

The token is a bearer secret: never log it, never put it in a URL.

### HTTP endpoints

The same port answers two plain HTTP endpoints, both `GET`/`HEAD` only (other
methods get 405 with `allow: GET, HEAD`):

- `/health` - `200` with `text/plain` body `ok` (no body for `HEAD`).
- `/ready` - `200` with `application/json`: `{ ok: true, uptimeMs, connections,
  sessions, rooms: [{ id, kind, players, enemies, tick }] }` (no body for `HEAD`). It
  reads the live room state and does not touch the store.

## Resume and reconnect

`hello` with a token resumes the session:

- **Field reconnect** (the socket closed, the client presents its token again):
  the area keeps the departing player's state in `Room.departed` (`leaveRoom(...,
  { keepState: true })`; only the area keeps state). On the next hello,
  `joinRoom` restores it with `restorePlayer` - hp, position, slot and respawn
  timer carried over verbatim, direction cleared - and records a `restore` event
  in the command log, so replay reproduces it. Character power is applied with
  `{ heal: false }` (`setPlayerPower`), which clamps hp to the character's
  `maxHp` ceiling and leaves a respawn timer untouched: the reconnected member
  keeps its hp and its down state. If the remembered field is full but the hub
  has a seat, the player is placed in the hub instead and the kept field state
  is dropped.
- **Live replacement** (the same token while the old socket is still open): the
  new socket owns the session; the old socket gets
  `error { code: "session_replaced" }` and close 4001. The member keeps its
  hp/position/down state (power is applied with `{ heal: false }`), and its
  direction is stopped and logged as an `input` event with `seq: 0, dx: 0,
  dy: 0`.
- **New entry** (no token, or a reconnect with no kept state, including any hub
  disconnect, which keeps nothing): `addPlayer` starts the player at a spawn
  point and the first power application heals to full.

The rotating token and its grace window apply in all three cases: `welcome`
always carries the current token.

## Durable store (`DATA_FILE`)

- `DATA_FILE` (or the `dataFile` option) selects `SqliteStore` from
  `src/store.ts`; unset means `InMemoryStore`. `node:sqlite` is built into
  Node, so the durable store adds no dependency.
- A relative `DATA_FILE` resolves against the process working directory.
  Because npm runs workspace scripts in the workspace directory,
  `DATA_FILE=data/world.db npm run dev:server` from the repository root writes
  `apps/server/data/world.db`.
- The path is canonicalized after its parent exists (`realpathSync`), so a
  symlink or a non-normalized path like `dir/sub/../world.db` names the same
  lock and database as the real path -- one writer cannot be bypassed by
  spelling the same file differently.
- The store creates the file's parent directory if it does not exist
  (`mkdirSync(dirname(path), { recursive: true })`); a directory that cannot
  be created fails startup with `SqliteStore: could not create the directory
  for DATA_FILE ...`. A blank path is rejected with `SqliteStore: DATA_FILE must
  not be blank` (the CLI trims `DATA_FILE` and treats an empty value as unset).
  A file that cannot be written fails at startup with `SqliteStore: DATA_FILE
  <path> is not writable`, and if listening fails (for example the port is in
  use) the server closes the store and releases its lock before failing.
- The store runs in WAL mode (`PRAGMA journal_mode=WAL; PRAGMA
  busy_timeout=5000`), checks integrity on open (`PRAGMA quick_check`) and
  migrates its schema version (currently 3).
- One writer only: a lock at `<DATA_FILE>.lock` holds one line of JSON
  `{ "pid": <pid>, "startedAt": <ms> }` (the owner's process start time), so a
  pid later recycled by another process is not mistaken for a live owner;
  legacy plain-pid locks are still read. Takeover of a stale lock is
  single-winner through a `<DATA_FILE>.lock.takeover` directory mutex. A second
  live process fails fast with `store file <path> is already in use by process
  <pid> (one writer only, ADR 0003)`; a lock left by a dead process is taken
  over.
- What survives a restart: characters, hashed sessions (SHA-256 of the token,
  never plaintext) and id counters. What does not: rooms, groups, invites, chat,
  command logs, field creatures, and a player's hp/position (all room state).
- Back up with SQLite tooling (`.backup` / `VACUUM INTO`) or copy the database
  together with its `-wal`/`-shm` sidecars while the server is stopped.

## Replay

The server records applied commands with the room tick in each room's log
(`src/command-log.ts`): world commands (`join`, `leave`, `restore`, `input`,
`attack`, `power`) are re-executed by `src/replay.ts`, the `activity_created`
event rebuilds the creatures the field spawned and `spawn` events rebuild each
respawn (so a field replays, not just its final state), and `chat`/group/
`enter`/`kill` events are audit-only (replay does not rebuild social state or xp
from them). Logs rotate at a tick checkpoint past their event or byte bound
(defaults: 1,000,000 events or 8 MiB; `base`: tick, spawn slot, player and
enemy states), so memory stays bounded and a rotated segment still replays
exactly from its checkpoint; malformed segments (out-of-order or future events)
are refused. A log carries `LOG_VERSION = 6` and `SIM_TAG = mmorpg-room-sim-<SIM_VERSION>`
(`SIM_VERSION = 14`), and replay refuses a log from another simulation version.
`src/canonical.ts` hashes a snapshot with sorted keys, sorted player ids and
sorted enemy ids, over exactly `{ tick, players, enemies }` -- every field of
each player and enemy, enemy `maxHp` and telegraphed `strike` included. The
message envelope (`v`, `t`) and the per-recipient `ack` map are not hashed, so
every recipient of the same snapshot gets the same hash; a divergence cannot
hide behind Map iteration order. `test/replay.test.ts` asserts every broadcast
snapshot and the final state match the replay.

## Run

```bash
npm install                 # from the repository root
npm run dev:server          # ws://127.0.0.1:8787 (tsx watch: restarts on change)
PORT=9000 HOST=0.0.0.0 npm run dev:server
```

Environment: `HOST` (bind address, default `127.0.0.1`), `PORT` (default 8787),
`ALLOWED_ORIGINS` (comma-separated exact origins; defaults to this server's own
localhost origins and Vite's dev origin),
`DATA_FILE` (SQLite path for the durable store, e.g. `data/world.db`; unset
means in-memory; a relative path resolves under `apps/server` when run through
the npm scripts), `SESSION_TTL_MS` (sliding idle session lifetime, default
`1800000` = 30 minutes), `HUB_BOTS` (companion bots in the hub, default 2,
0 disables), `MAX_CONNECTIONS` (default 256), `MAX_CONNECTIONS_PER_IP`
(default 8), `MAX_MESSAGES_PER_SECOND` (per socket, default 120, before
parsing), `TRUST_PROXY` (default 0: trusted reverse-proxy hops) and
`MAX_SESSION_AGE_MS` (absolute session lifetime, default 30 days; enforced at
hello and in the sweep, rotation preserves the original age). Behind the proxy
set `TRUST_PROXY=1` for a single Caddy/nginx hop, otherwise every player shares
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
- The server speaks plain `ws://`, `GET`/`HEAD /health` and `GET`/`HEAD /ready`
  on one port and has no TLS. A deployed HTTPS client may only open `wss://`,
  so terminate TLS in front of it with a proxy that forwards the WebSocket
  upgrade, e.g. Caddy:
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
  connect and says so on the title screen; changing the URL requires a rebuild.
- Keep `DATA_FILE` on a durable volume and back it up as described in Durable
  store (`DATA_FILE`). Restarting with the same file resumes sessions and
  characters (ADR 0003); rooms do not survive, by design.

## Test

```bash
npm test -w @far-beyond-the-sun/server
npm run test:replay -w @far-beyond-the-sun/server
```

## Bench

`npm run bench -w @far-beyond-the-sun/server` drives 16 real WebSocket players
across the hub (8) and the field (8) and reports the p99 step time against the
slice's 8 ms budget, as CPU time (the tick's own work) and wall time (which a
loaded machine inflates). The p99 gate is platform-aware: on `win32` it gates
on p99 wall time because `process.cpuUsage()` is quantised to roughly the
15.6 ms system clock tick there (the CPU numbers are still printed for
reference); on other platforms it gates on p99 CPU time. `LOAD_WARMUP_MS` and
`LOAD_MEASURE_MS` tune the window. The recorded numbers live in
[`docs/concepts/far-beyond-the-sun-report.md`](../../docs/concepts/far-beyond-the-sun-report.md).
