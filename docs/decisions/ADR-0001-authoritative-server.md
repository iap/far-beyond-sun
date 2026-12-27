# ADR 0001: Server-authoritative MMORPG simulation

Status: **accepted** (creator direction, accepted on consolidation, 2026-12-16)
Date: 2026-12-14
Related: [../architecture/MMORPG-RUNTIME.md](../architecture/MMORPG-RUNTIME.md)

## Context

Far Beyond the Sun is an MMORPG. Chip War, its first game, is a deterministic
client-only simulation deployed as a static browser build. OpenGame hosts static
exports only and runs no game server; it allows the game to reach the creator's
own server over `wss:`/`https:` with an exact-Origin allowlist and forbids
trusting `og.player.id`.

## Decision

The creator's server is authoritative. Clients send commands; the server runs the
shared deterministic simulation and broadcasts snapshots. The client predicts the
local player and interpolates remote entities. The same simulation package runs
on both sides.

## Consequences

- Cheating and economy manipulation are constrained by server authority.
- The simulation must remain pure, deterministic and Node-runnable.
- A protocol package with explicit versioning is required.
- Two performance budgets (server tick, client frame) and two deploy targets.
- Renderer choices (including Three.js) are client-only.
- Offline play against bots must keep working without any server.
  *Current state (2026-12-26): not implemented in this repository -- the engine
  has no bot or offline mode, and `apps/client` connects to the server; the
  standalone offline game is not part of this repository.*

## Alternatives

- **Client-authoritative:** rejected; trivially cheated, no economy integrity.
- **Peer-to-peer only:** rejected; no authority or persistence for a persistent
  world. Acceptable later for friend lobbies.
- **Defer the decision:** rejected; it blocks engine extraction and renderer
  migration.
