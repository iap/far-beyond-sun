# Character interactions

Status: **design** (blueprint, not implemented beyond the "Today" column)
Owner: iap (creator)
Related: [MMORPG-RUNTIME.md](MMORPG-RUNTIME.md),
[ADR-0001](../decisions/ADR-0001-authoritative-server.md),
[ADR-0004](../decisions/ADR-0004-actor-address-model.md),
[the concept](../concepts/far-beyond-the-sun.md)

One matrix for every way an actor can affect another. A cell is a contract, not
a wish: it states whether the interaction is allowed today, who decides, whether
consent is required, its range, what persists and what the player sees. An
empty or "open" cell is an ambiguity that must be decided before code.

```mermaid
flowchart LR
  P[Player]
  E[Enemy]
  N[NPC]
  P -- "chat · invite/group · block" --> P
  P -- "attack · block" --> E
  E -- "chase · telegraphed strike" --> P
  P -. "talk · attack · loot" .-> N
  N -. "dialogue · quest" .-> P
  classDef absent stroke-dasharray: 5 5
  class N absent
```

Solid edges exist today. Dashed edges are proposed and gated on the playtest;
the NPC actor does not exist yet, which is why it is drawn dashed.

## Vocabulary

- **Scope** is the container an interaction is confined to -- a room today.
  Chat, invites and entering the field are scope-bound, not distance-bound.
- **Range** is a maximum distance between two actors for one verb (melee 70
  units, an enemy's attack range).
- **Area** is a region that grants or denies an effect whoever is inside: the
  telegraph circle for a strike, body radii for blocking, an aggro radius for
  noticing.

A range is one way to define an area; not every area is a range, and scope is
neither.

## Actors

| Actor | Exists | Owned by | Notes |
|---|---|---|---|
| Player | yes | a session on the server | one character per session; ids `p_N` |
| Enemy | yes | field content (`engine/src/activity.ts`) | `mossling`, `thorncap`; ids from content (`c_01`..`c_21`) |
| NPC | **no** | server content (proposed) | nothing in the repo models one today |

## The matrix

| Verb | From -> To | Today | Authority | Consent | Range / cooldown | Persistence | Feedback |
|---|---|---|---|---|---|---|---|
| Block (push apart) | any -> any | yes | server step | n/a | body radii (player 16, enemy 18) | none | visible push |
| Chat | player -> room | yes | server | n/a | same room | ephemeral (50 lines per room) | chat log |
| Invite / group | player -> player | yes, hub only | server | target accepts | same room, group <= area capacity (8) | ephemeral | invite row, group roster |
| Group enter / return | player -> group | yes: `enter` moves the whole group to the field; `return` moves the whole group back to the hub and dissolves it | server | n/a | same room, target room capacity | ephemeral | room change for every member |
| Attack | player -> enemy | yes | server | n/a | 70 units, 30-tick cooldown | none | hp bar, hit flash |
| Attack | player -> player | **no, silently dropped** | - | - | - | - | **none** |
| Strike | enemy -> player | engine yes; **no hostile enemy content today** (the field's creatures are passive and never attack) | server | n/a | enemy range, telegraphed | none | telegraph ring, hp |
| Talk / dialogue | player -> NPC | **no NPC exists** | - | - | - | - | - |
| Attack | player -> NPC | **no NPC exists** | - | - | - | - | - |
| Trade | player -> player | no | - | - | - | - | - |
| Loot | player -> enemy | no; a kill awards xp only, no loot drop | - | - | - | - | - |
| Inspect | player -> player | no; RoomInfo carries ids only | - | - | - | - | - |

## Invariants

1. The server decides every interaction; clients send intent only (ADR 0001).
2. Target: every target is an address `{ kind, id }`, never a bare string
   ([ADR-0004](../decisions/ADR-0004-actor-address-model.md), proposed). Today
   `attack.target` is still an untagged string validated by id lookup in
   `apps/server/src/index.ts` (see Where the code stands).
3. Harm between players needs explicit consent (a duel or activity invite),
   never a stray target string.
4. Target: a refused interaction answers something -- an error or a UI cue --
   never silence. Today every refusal except a bad attack target answers with
   `error { code }`; an attack on a player or an unknown id is still dropped
   silently (open cell below).
5. NPCs are server-owned content actors: they never hold player state, and
   their behavior must be deterministic and replayable like an enemy's.
6. Interaction state is ephemeral unless an ADR makes it durable. Under
   [ADR 0003](../decisions/ADR-0003-persistence-boundary.md) the durable world
   layer holds character fields (id, owning player id, name, archetype, level,
   xp, items, stats), hashed sessions with their expiry and creation time, and
   monotonic id counters; everything else (rooms, groups, invites, chat and
   command logs) is ephemeral. Groups in particular are room state and are
   never persisted, and their ids are in-memory only.
7. Every new actor kind or verb ships with a replay test.

## Open cells (decide before code)

- Attacking a player is refused with no message today. Refuse loudly, or offer a
  duel invitation?
- Can a down player (hp 0, respawning) be targeted, healed or looted?
- If an NPC can talk, dialogue state is per-player -- where does it live, and
  does it persist across a restart?
- Can a player attack a friendly NPC? Who owns loot?
- Does an NPC use the enemy AI, or does the engine need a third actor model?

## Out of scope for slice 1

Trade, guilds, PvP beyond an invited duel, NPC dialogue trees, auction house.
They wait for the playtest decision.

## Where the code stands

`engine/src/sim.ts` (attack, separation, enemy AI), `apps/server/src/index.ts`
(the attack handler resolves `target` against the room's enemies, plus chat and
grouping), `engine/src/protocol.ts` (the target is an untagged string:
`{ t: "attack", target: string }`). An unknown attack target id is silently
ignored (`if (!target) return;`); a malformed attack message fails validation
and answers `bad_message`. There is no NPC type, no trade and no PvP path.
