# ADR 0005: Static maps as engine data

Status: **proposed** (design only; no code until the playtest decision)
Date: 2026-12-19
Related: [0001](ADR-0001-authoritative-server.md),
[0004](ADR-0004-actor-address-model.md),
[../architecture/MAPS.md](../architecture/MAPS.md)

## Context

Every room -- the hub and the field area -- is the same empty 1000x1000 plane
(`ARENA` in `engine/src/sim.ts`; the client draws decoration props only). There
is no layout, no obstacle, no zone and no way to express "the hub has a door to
the field" -- the world graph (`HUB_ID` -> `AREA_ID`) lives only in the server's
room table. The interaction blueprint needs places (a portal is a zone; a
beacon is a zone), and an empty hub is what kill criterion 1 is testing.

A map mechanism is also the largest architectural step since the engine
split, so it must not be able to break determinism or replay.

## Decision

A room references an immutable `MapDefinition` (bounds, static colliders,
zones) provided by the engine. Maps are static: nothing mutates them at
runtime. The map id is part of the room checkpoint and replay resolves it
from the same registry. Collision is resolved in one fixed order on both
sides. The world map is the graph of rooms and portal zones; a portal moves a
session through the existing `moveTo`, subject to capacity.

## Consequences

- Rooms stop sharing one hard-coded arena; the hub can hold portals and the
  field can hold cover and objective zones.
- The checkpoint gains a map id; a map definition is content, versioned with
  the engine, not per-log data.
- The client draws from the same definition, so it cannot disagree with the
  server about where a wall is.
- Enemies need steering or a nav grid once obstacles exist: pathfinding is a
  follow-up, not part of this decision.
- Content (enemies, activity objects) stays with the activity, not the map.

## Alternatives

- **Hard-code more arenas per room kind**: rejected; it repeats the same
  constant in more places and has no zones or portals.
- **Dynamic/destructible maps now**: rejected; runtime map mutation needs
  checkpointing of the map itself and is a separate decision.
- **A tile/level editor**: rejected for now; an editor is a content pipeline,
  not a mechanism, and the first version needs one static map per room kind.
