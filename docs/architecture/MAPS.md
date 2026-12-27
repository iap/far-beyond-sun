# Maps

Status: **design** (blueprint; every room still shares the same plain floor)
Owner: iap (creator)
Related: [MMORPG-RUNTIME.md](MMORPG-RUNTIME.md),
[INTERACTIONS.md](INTERACTIONS.md),
[ADR-0004](../decisions/ADR-0004-actor-address-model.md),
[ADR-0005](../decisions/ADR-0005-static-maps.md)

Two different things share the word "map", so they are kept apart:

- **Local map** -- the layout of one room: bounds, static obstacles, zones
  (spawn, beacon, safe, portal, objective) and spawn points.
- **World map** -- the graph of rooms and the portals that connect them
  (hub <-> activities <-> districts). Today that graph exists only implicitly
  in the server's room table (`rooms.ts`: `HUB_ID` -> `AREA_ID`).

## What exists today

One constant arena: `ARENA = 1000` (engine/src/sim.ts:12) and an empty
engine world (`createRoom()`, engine/src/sim.ts:149). The server builds its
two rooms from it -- `createHub()` and `createArea()` in
apps/server/src/rooms.ts:54,67 -- and the client draws a flat floor plus
decoration props only: a plaza, gate ring and lamp pillars in the hub
(`buildHubProps`, apps/client/src/renderer.ts:345) and trees and rocks in
the field (`buildProps`, apps/client/src/renderer.ts:378). Every room is that
same 1000x1000 plane. There are no obstacles, zones, portals or map data.

## Local map (proposed shape)

```ts
interface MapDefinition {
  id: string; // stable, recorded in the checkpoint
  bounds: { w: number; h: number };
  // Static geometry only: a map never changes at runtime (ADR-0005).
  colliders: Array<{ kind: "rect"; x: number; y: number; w: number; h: number } | { kind: "circle"; x: number; y: number; r: number }>;
  zones: Array<{
    id: string;
    kind: "spawn" | "beacon" | "safe" | "portal" | "objective";
    x: number;
    y: number;
    radius?: number;
    /** portal only: where it leads (a room id or a district id). */
    target?: string;
  }>;
}
```

A room references one definition (`room.map`). The hub gets a map with a
portal per activity, the field gets cover and an objective zone. The
definition is content: data in the engine, not a file format with an editor.

## Rules

1. **Static.** A map never mutates at runtime. Destructible terrain is a
   different feature and a different ADR.
2. **Deterministic and replayable.** The map id is part of the room checkpoint;
   replay resolves it from the same registry. Static geometry is never
   serialised twice or rebuilt from a different source.
3. **One collision order.** Movement clamps to bounds, then body separation,
   then static colliders, in sorted-id order -- the same order on server and
   client.
4. **Zones are the interaction areas** (see INTERACTIONS.md): the beacon is a
   zone, a portal is a zone, a spawn is a zone. A zone's kind decides who
   reads it (server for rules, client for drawing).
5. **The world map is the room graph.** A portal is the only edge: entering
   its zone asks the server to move the session (the existing `moveTo`),
   subject to the target room's capacity. A client minimap is a later view of
   the same graph, never a second source of truth.
6. **Content stays with the activity.** Enemies and activity objects are
   spawned by the activity definition into a room, not baked into the map.

## Out of scope

A level editor, tile art, destructible terrain, dynamic maps, and pathfinding.
Hostile enemies chase in a straight line today; static obstacles will need
steering or a nav grid before they are placed in an enemy room.

## Open questions

- Are maps shared by many rooms (one field map, many activity instances)? Yes
  by the static rule, but confirm when the room lifecycle is touched.
- Does the hub map hold the activity portals or does the client draw them as
  UI? Portals are the honest in-world version, but they need interaction
  feedback (a prompt, a cooldown).
- How is a map chosen for a room -- a server option per activity kind, a
  district id, or content?

## Risks

- Scope: a map system can swallow the whole slice. The first version is one
  static map per room kind, nothing else.
- Determinism: a map that leaks into state outside the checkpoint breaks
  replay exactly like the dungeon spawns did.
- Navigation: obstacles without pathfinding make enemies stupid.

## Where the code stands

`engine/src/sim.ts` (bounds, body separation, `createRoom`), `apps/server/src/rooms.ts`
(rooms created from `createRoom`; the hub/field decoration is client-side only),
`apps/client/src/renderer.ts` (flat floor plus hub and field props). No map type
exists yet.
