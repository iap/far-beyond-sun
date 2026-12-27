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
- Runs one hub room (`hub-1`, capacity 8, `HUB_CAPACITY`) where players meet,
  chat and group (an invite the other player accepts), plus up to two
  activity rooms (`MAX_ACTIVITIES`, capacity 4 each, `ACTIVITY_CAPACITY`) with
  launch and return. Two activity kinds exist: `spar` (hold the beacon at the
  arena center, 500/500, radius 40) lasts 30 s (`ACTIVITY_TICKS`), and
  `dungeon` (clear the encounter) lasts up to 5 min (`DUNGEON_TICKS`). A
  group is 2-4 players and a solo launch is also allowed. A player who returns
  to a full hub waits in the finished room until a slot frees. Each room keeps
  the last 50 chat lines (`CHAT_HISTORY`).
- Runs the shared deterministic step from `@far-beyond-the-sun/engine`
  (`stepRoom`) at 60 Hz and broadcasts snapshots at 20 Hz.
- Records applied commands per room: world commands
  (`join`/`leave`/`input`/`power`/`attack`) replay exactly, activity outcomes
  are reproduced from `activity_created`/`activity_result` events, and social
  commands (`chat`, group, `launch`) are recorded for audit only (see Replay).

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
- No delta compression or interest management. (The client does predict its
  own player locally and reconciles on ack.)
- No TLS: put it behind a proxy for `wss` in production.

## Protocol

The protocol version is `PROTOCOL_VERSION` in `engine/src/protocol.ts`
(currently **v7**), and every message carries `v`. A message whose numeric `v`
differs from the server's is answered with `error { code: "version" }` and the
socket is closed with 1008.

The first client message is `{ v: 7, t: "hello", token? }`. The server answers
with:

- `welcome { session { token, playerId, characterId, roomId }, character, tick,
  snapshot }` -- the session and its bearer token, the character, the room tick
  and the current snapshot;
- `room { room, tick, snapshot }` and the room's recent chat, up to 50 lines
  (`chat { from, text, tick }`).

Later client messages are `input { seq, dx, dy }`, `chat { text }`, `group { with }`
(an invite), `group_accept { from }`, `group_decline { from }`, `launch { activity }`,
`attack { target }` and `ping { ts }`; the server sends
`room { room, tick, snapshot }`, `snapshot { tick, players, enemies, ack }`,
`chat { from, text, tick }`, `result { activity, won, xp, score, character }`,
`pong { ts }` and `error { code, message }`.
The token is a bearer secret: never log it, never put it in a URL.

### RoomInfo

`room.room` is a `RoomInfo` (`engine/src/protocol.ts`):

| Field | Type | Meaning |
|---|---|---|
| `id` | `RoomId` | Room id: `hub-1` for the hub, `act-N` for an activity |
| `kind` | `"hub" \| "activity"` | Room kind |
| `players` | `PlayerId[]` | Player ids in the room, sorted |
| `groups` | `PlayerId[][]` | Groups as sorted member-id lists |
| `invites` | `{ from, to }[]` | Pending group invites |
| `activity?` | `string` | Activities only: the activity kind (`spar` or `dungeon`), added in protocol v7 |
| `endsAtTick?` | `number` | Activities only: the tick the activity ends |
| `beacon?` | `{ x, y, radius }` | `spar` only: the beacon at the arena center (500, 500), radius 40 |

In a `snapshot`, each player carries `id, x, y, hp, maxHp`, each enemy carries
`id, kind, x, y, hp, maxHp` and `strike { x, y, atTick }` while a strike winds
up; `snapshot` messages also carry `ack` (the last acknowledged input seq per
player).

### Frame size, error codes and close codes

A frame is capped at **64 KiB** (`MAX_MESSAGE_BYTES = 64 * 1024`, passed to the
WebSocket server as `maxPayload`); a larger frame is closed by the WebSocket
layer with **1009**.

The server answers a refusal with `error { v, t: "error", code, message }`,
using the `ErrorCode` values in `engine/src/protocol.ts`:

| Code | When |
|---|---|
| `version` | A message's numeric `v` is not `PROTOCOL_VERSION`; closes 1008 |
| `origin` | The WebSocket `Origin` header is not in the exact allowlist; closes 1008 |
| `bad_json` | A frame is not valid JSON |
| `bad_message` | A frame is not a valid client message, or the per-socket message rate is exceeded (then closes 1008) |
| `hello_timeout` | No `hello` within the deadline (5 s by default, `helloTimeoutMs`); closes 1008 |
| `not_authenticated` | A message other than `hello` arrived before `hello`; closes 1008 |
| `already_authenticated` | A second `hello` on an already authenticated socket |
| `invalid_token` | The presented token is unknown or its character is gone; closes 1008 |
| `token_expired` | The session expired or exceeded `MAX_SESSION_AGE_MS`; closes 1008 |
| `server_outdated` | The stored character was saved by a newer server version; closes 1008 and keeps the character row and the session token. The token still follows normal session expiry, but the character row is never deleted by the sweep |
| `room_full` | `hello` when the room is at capacity (closes 1008), or `launch` when both activity slots are full (error only) |
| `bad_input` | An invalid movement direction, or a refused group/launch request (error only) |
| `session_replaced` | Another connection resumed this session, or a rotated-away token tried to take over a live one; closes 4001 |
| `internal` | An unexpected server error; closes 1008 |

WebSocket close codes:

| Code | Meaning |
|---|---|
| `1008` | Policy violation for a protocol or authentication error; the close reason is the error code |
| `1009` | Message too big: a frame exceeds the 64 KiB cap |
| `1013` | Try again later: admission control refused the connection (`server full` at `MAX_CONNECTIONS`, default 256, or `too many connections from this address` at `MAX_CONNECTIONS_PER_IP`, default 8) |
| `4001` | Session replaced: another connection resumed this session |

## Replay

The server records applied commands with the room tick in each room's log
(`src/command-log.ts`): world commands (`join`, `leave`, `input`, `power`,
`attack`) are re-executed by `src/replay.ts`, activity `created`/`result`
events reproduce scores, winner and xp awards, and `chat`/group/`launch` events
are audit-only (replay does not rebuild social state from them). Logs rotate at
a tick checkpoint past their event or byte bound (`base`: tick, spawn slot,
player and enemy states),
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
`DATA_FILE` (SQLite path for the durable store; relative paths resolve against
the process cwd, which is `apps/server` under `npm run dev:server`; unset means
in-memory), `MAX_CONNECTIONS` (default 256), `MAX_CONNECTIONS_PER_IP` (default
8), `MAX_MESSAGES_PER_SECOND` (per socket, default 120, before parsing),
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
  connect and says so on the title screen; changing the URL requires a rebuild.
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
