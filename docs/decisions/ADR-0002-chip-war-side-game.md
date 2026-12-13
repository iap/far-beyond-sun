# ADR 0002: Chip War is an instanced side game inside the MMORPG

Status: **accepted** (creator direction)
Date: 2026-12-14
Related: [0001](ADR-0001-authoritative-server.md),
[../architecture/MMORPG-RUNTIME.md](../architecture/MMORPG-RUNTIME.md)

## Context

Far Beyond the Sun is the MMORPG and the main product. Chip War was built
first as a standalone lane-arena game with six chip heroes, deployed as a static
browser build. The creator's intent is that Chip War is something players do
inside the world, not a separate universe.

## Decision

Chip War is a side game of Far Beyond the Sun:

- Players gather in a lobby or waiting room inside the world.
- A match is an instanced room with its own simulation and no persistence.
- Players bring their Far Beyond the Sun characters into the match.
- The standalone build remains a development harness until the MMORPG client
  hosts Chip War as a mode.

## Consequences

- The repository becomes app-centric: the MMORPG world (client and server) is
  the main product, and Chip War is a mode package, not a peer game.
- Match rooms are ephemeral; world state is persistent.
- Character, class and ability data must be shared between the world and the
  side game.
- The current chip-hero roster is a stand-in for world characters.
- The standalone deploy stays useful for testing and for playing offline.

## Alternatives

- **Chip War as a separate peer game sharing only the setting:** rejected by the
  creator; it would split the player base and duplicate progression.
- **Chip War as a separate universe:** rejected; the characters come from Far
  Beyond the Sun.
