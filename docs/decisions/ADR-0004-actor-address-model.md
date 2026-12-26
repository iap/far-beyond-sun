# ADR 0004: Tagged actor addresses

Status: **proposed** (design only; no code until the playtest decision)
Date: 2026-12-18
Related: [0001](ADR-0001-authoritative-server.md),
[../architecture/INTERACTIONS.md](../architecture/INTERACTIONS.md)

## Context

The engine resolves an attack target as `PlayerId | EnemyId` -- two string
namespaces with no tag -- and looks the player up first:

```ts
const playerTarget = room.players.get(targetId);
const enemyTarget = playerTarget ? undefined : room.enemies.get(targetId);
```

A player and an enemy with the same id therefore resolve to the player: the
attack damages the player and leaves the enemy untouched (verified with a
probe). The wire protocol sends the same bare string (`attack { target }`), and
the interaction blueprint proposes a third actor kind (NPC), which would make
the ambiguity three-way.

## Decision

Address every target as `{ kind: "player" | "enemy" | "npc", id }`, in the
engine API and on the wire (a protocol version bump when implemented). Ids are
opaque and unique only within their kind; the server validates the id in the
namespace the tag names. There is no resolution order.

## Consequences

- One resolver with no priority rule; a collision is impossible by shape.
- The protocol changes (target object), so client and server bump together and
  the command log records the tag.
- Tests are needed per namespace, including a same-id-in-two-namespaces case.
- NPCs can be added later without touching the address model.

## Alternatives

- **Prefix the ids** (`p_`, `e_`): rejected; an invisible convention that the
  existing server-issued ids (`p_1`, `c_1`) and content ids do not follow.
- **Pass the right map explicitly at each call site**: rejected; that is the
  same information as a tag without a wire shape, and the caller can still pick
  wrong.
- **Keep player-first resolution**: rejected; it silently mis-targets, which
  the probe confirmed.
