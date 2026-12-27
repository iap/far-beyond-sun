# MMORPG runtime architecture

Status: **implemented in part.** The authoritative server, shared engine and
replay test run this shape (`apps/server`, `engine/`); see ADR 0001 (accepted).
Date: 2026-12-14 (updated 2026-12-26)

## The question

Chip War (developed outside this repository) is a deterministic, client-only
60 Hz simulation: pure rules, a browser renderer and UI, offline bot matches,
and a static OpenGame deploy. Far Beyond the Sun is an **MMORPG**. Before
extracting an engine or changing the renderer, we have to decide where the
simulation runs.

## Recommended decision

**Server-authoritative simulation with shared deterministic code.** The creator's
server owns the world; the browser client renders, takes input, predicts the
local player and interpolates everyone else. The same pure simulation package
runs on both sides, so the server can validate and the client can predict with
the same rules.

## Constraints (verified from the OpenGame CLI `AGENTS.md`)

- OpenGame hosts **static browser exports only**. It runs no game server and no
  rooms.
- A game may reach **the creator's own servers** over `wss:`, `https:` or
  WebTransport, or link browsers over WebRTC.
- A server that checks `Origin` (WebSocket) or sends CORS headers (HTTP) must
  allow **only the game's exact origin** (and a version's `v-` origin during an
  experiment). Never a wildcard on `opengame.gg`.
- A server **cannot verify `og.player.id`**; it issues its own token, sent in a
  header or the first socket message, never as a cookie.
- The game must **draw its first frame without the server** (the review sandbox
  has no internet), so an offline fallback is mandatory.
- OpenGame offers **no cloud saves**: durable world state lives on the creator's
  server (ADR 0003); browser storage on the game origin holds only the session
  token and caches, never the authoritative character.
- Packaging forbids requiring accounts or email addresses, payments, crypto, ads
  or session recording. An MMORPG with mandatory accounts may conflict with
  this; resolve it before shipping the client on OpenGame.

## Runtime shape

```
browser client (OpenGame static build, Three.js or other renderer)
        |  wss / https  (token in the first message; exact-Origin allowlist)
        v
creator's server (Node)
   world / room simulation  <--  engine/ (shared, deterministic)
        |
   persistence (ADR 0003 boundary: durable world layer behind a Store seam,
                SQLite first; rooms/matches ephemeral in memory)
```

- **Authority:** clients send commands only; the server decides results.
- **Tick and network:** server steps at a fixed rate (60 Hz), broadcasts full
  snapshots at 20 Hz (delta compression is not implemented yet). Clients
  interpolate remote entities and reconcile the local hero against the
  server's acknowledged state.
- **Determinism:** no randomness in the simulation (the engine has no RNG, no
  wall clock and no `Math.random`), an ordered command log and the shared pure
  `stepRoom` (`engine/src/sim.ts`). The server's command log replays world
  state and activity outcomes (scores, winner, xp) exactly; social commands are
  recorded for audit but not replayed into state.
- **Rooms:** each room is isolated: one hub (`hub-1`, capacity 8) plus up to two
  activity rooms (capacity 4 each, kinds `spar` and `dungeon`). Rooms and their
  social state (groups, invites, chat) are ephemeral; the durable world layer
  holds only characters, hashed sessions and id counters (ADR 0003) and never
  shares mutable state with a room.
- **Sharding:** one process per world shard; rooms are independent; no
  cross-room state.
- **Auth:** the server issues the session token itself on the first socket
  message (`hello { token? }`, `handleHello` in `apps/server/src/index.ts`);
  there is no separate auth endpoint. Without a token it creates a new identity
  with a random 32-byte base64url token; with a token it resumes the session
  and rotates the token (the previous one keeps a short, one-shot grace
  window). The Origin allowlist is exact.

## Session flow

1. The player joins the persistent world.
2. In a social hub, lobby or waiting room, players group and choose a side game.
3. The lobby asks the server for an instanced match room; the room runs the
   shared deterministic simulation.
4. Match results return to the world (rewards, progression) and the room is
   discarded. World state persists; match state does not.

## Workspace shape (staged)

- **Phase 1 (not in this repository):** the standalone offline game artifact
  is not in this repository (there is no `games/<slug>/` package and no offline
  or bot mode here); this repository holds the shared engine, server and client.
- **Phase 2 (done):** `engine/` holds the pure shared rules and the versioned
  protocol; the client and the server both consume it.
- **Phase 3 (in progress):** `apps/server` is the authoritative room, the
  client interpolates remote snapshots and predicts the local player with
  reconciliation against the server's `ack` (`apps/client/src/predict.ts`).
  Two activity rooms run concurrently, and the dungeon kind exists beside the
  arena spar. The next step is slice evidence: the playtest report and its
  measurements in [../reports/slice-1.md](../reports/slice-1.md).

The split is earned by a real second consumer (the server); do not add
packages without one.

## Open decisions (creator input needed)

Resolved: activities are instanced side games launched from the hub, with
characters from the world (ADR 0002). The server is authoritative (ADR 0001),
and the persistence boundary is decided and implemented (ADR 0003: world layer
durable behind a Store seam — SQLite when DATA_FILE is set, in-memory
otherwise; rooms ephemeral). Local-player prediction with reconciliation is
implemented (`apps/client/src/predict.ts`).

1. Where the server is hosted.
2. Players per shard and expected concurrency.
3. Persistent open world, instanced matches, or both.
4. Accounts: how to reconcile an MMORPG login with OpenGame's packaging rules.
5. How much further client prediction (beyond the local player) is worth the
   complexity.

## Rejected alternatives

- **Client-authoritative:** trivially cheated; an MMO economy cannot survive it.
- **Peer-to-peer only:** no authority, no persistence; fine for friend lobbies,
  not for a persistent world.
- **Big-bang client/server/package split now:** premature; nothing needs it
  until a server prototype exists.

## Consequences

- The engine must stay pure, deterministic and runnable in Node (the room
  server and its replay test run it).
- Protocol versioning is required from the first server message.
- Two performance budgets: server tick time and client frame time.
- Two deploy targets: the static OpenGame client and the creator's server.
- A renderer choice (including Three.js) affects the client only.
