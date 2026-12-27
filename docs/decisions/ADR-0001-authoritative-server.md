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
- Offline play against bots (Chip War, developed outside this repository) keeps
  working without any server; the in-repo client still draws its first frame
  without the network (OpenGame's review sandbox has no internet).

## Alternatives

- **Client-authoritative:** rejected; trivially cheated, no economy integrity.
- **Peer-to-peer only:** rejected; no authority or persistence for a persistent
  world. Acceptable later for friend lobbies.
- **Defer the decision:** rejected; it blocks engine extraction and renderer
  migration.
