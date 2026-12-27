# Far Beyond the Sun

Status: **slice** (first slice in progress: `apps/server` + `apps/client`)
Owner: iap (creator)
One-liner: Live in a far-future Earth shared by three peoples: meet other
players in the hub, take on battles and jobs together, and carry one
character through every game in the world. `[pending canon: what players are]`

This is a **persistent-world concept**, not a match game. It uses the adapted
gate described in [README.md](README.md#persistent-world-concepts): the world
has no win condition, so failure states and session shape replace win/lose, and
the single core loop becomes one loop per layer.

The setting comes from [../world/STORY.md](../world/STORY.md), the canon
authority (its proposal layer is not canon yet). Where this concept leans on
it, the assumption is marked `[pending canon]`; none of those assumptions
changes the structure of a loop.

## Pillars

1. **One world, many games.** A player has one character. Every place -- the
   hub, a field, a side game, a job -- reads and writes the same progression.
   *Test:* in one session, a player visits the hub and the field with the same
   character and sees the same level and items in both.
2. **The world is the lobby.** Players meet, group and choose what to do in a
   shared space. Matchmaking is a place, not a menu. *Test:* two players who
   have never met can find each other and start an activity without an
   external invite link.
3. **Authority is invisible.** The creator's server decides; in normal play
   the player never sees a rollback or a desync. *Test:* replaying the server
   command log reproduces every broadcast snapshot exactly.
4. **A battle costs position, not progress.** Losing an activity costs time,
   rewards and standing -- never the character. *Test:* no activity outcome can
   lower a character's level or remove an owned item.
5. **Browser-first.** A session runs as the static OpenGame client talking to
   the creator's server, and it draws its first frame without the network.
   *Test:* the client renders offline and degrades to a readable error, not a
   blank page, when the server is unreachable.

## Core loops

Each layer has one loop of at most five verbs.

| Layer | Loop | Typical length |
|---|---|---|
| World | arrive -> meet -> choose -> enter | 30 s - 5 min |
| Area | enter -> roam -> fight -> return | 8 - 15 min |
| Progression | earn -> spend -> unlock -> repeat | hours |
| Social | meet -> group -> return | days |

The world loop is the one being built first: a hub where characters stand
together, talk, form a group and enter the field, then come back changed.

## Win / lose -> failure states and session shape

- Fights have win and lose; the world does not. The field's mosslings are
  passive prey that flee when struck; thorncaps are territorial, hunt a player
  inside their aggro radius and strike with a telegraphed hit. A fight can cost
  hp and position, never progress.
- A session is 30-40 minutes and ends when the player leaves; the character
  persists across sessions.
- What a player can lose: consumables, position, standing. Never level,
  owned items or identity.
- `[pending canon]` Death is area-scoped: the character respawns at the entry,
  it does not lose progression.
- The area never ends on its own: players return to the hub when they choose
  (or when the map is empty).

## Scope (first slice)

- One shard process: one hub room and one shared field area.
- 8 concurrent players in the hub, 8 in the area, 16 concurrent total.
- One hub map and one field map: a shared field where passive mosslings and territorial thorncaps spawn.
- One character archetype with one ability.
- Basic chat and grouping.
- The persistence boundary is decided and implemented (ADR 0003: durable
  world layer behind a Store seam, ephemeral rooms). The server runs
  in-memory by default; with DATA_FILE set, characters, hashed sessions and
  id counters survive a restart in SQLite, so metric 1's "persistent
  progress" is measurable in that configuration.
- Explicitly out of scope: open world, guilds, trade, auction house, quests,
  matchmaking queue, accounts beyond a server-issued token, client prediction
  beyond the local player.

## Content needed

| Content | First slice | Later |
|---|---|---|
| Character archetypes | 1 | classes from the world's canon |
| Areas | 1 field with passive prey and territorial thorncaps | more maps and regions |
| Hub spaces | 1 room | districts of a world |
| Social systems | chat, group | guilds, friends |
| Economy | none | currency, trade |

## Metrics

1. **Time to first loop.** A new player joins, groups with one other player,
   wins one fight in the field and sees persistent progress in 10 minutes or
   less, measured with two testers on the dev machine.
2. **Authority holds.** A recorded command log replays to the same snapshot
   hash with zero divergence, and the server's p99 tick stays under 8 ms with
   16 players across the hub and the area.
3. **The loop repeats.** At least half of test sessions return to the field
   for a second visit before logging out (n >= 10 sessions).

The first two are build gates; the third is the fun signal the slice exists to
measure.

## Kill criteria

1. If two players in the hub have nothing to do together after 10 minutes --
   no reason to talk, group or choose an activity -- the world loop is not yet
   a game: reshape it or kill the slice.
2. If input-to-visual p95 exceeds 150 ms without prediction, or prediction
   causes visible rollback on more than 2% of frames, the browser/server shape
   does not work at this scope: reshape it.
3. If any seed diverges between server and client replay, stop adding world
   features until authority is fixed. Desync is a stop-the-line defect.
4. If the slice cannot be built in one timebox, cut scope -- never the
   authority model.

## Risks

- **Scope.** An MMORPG is the largest genre there is. The slice is a hub plus
  one field area, and anything more is a later concept.
- **An empty world is lonely.** With few players online, a social-only hub is
  dead on arrival. The slice has both fallbacks: the field can be entered
  alone, and two companion bots keep the hub company, accept group invites and
  fight in the field. Whether that is enough is what the playtest measures.
- **Canon is not settled.** Names, factions and tone may change. This concept
  is about structure, so canon changes should not rewrite it.
- **Accounts vs OpenGame packaging.** The client may not require accounts or an
  email address. The server issues its own token; the player is not asked to
  sign in to play.
- **Persistence.** Resolved for the slice by ADR 0003: the world layer
  (characters, hashed sessions, id counters) is durable behind a Store seam
  when `DATA_FILE` is set; rooms stay ephemeral.
- **Determinism at scale.** The shared step must stay pure and allocation-free
  as entities grow.

## Data contract sketch

Pseudo-types only; this is a design artifact, not a compiled file. It is an
illustrative v1 sketch: the shipped protocol is `PROTOCOL_VERSION`, defined in
[`engine/src/protocol.ts`](../../engine/src/protocol.ts).

```ts
type PlayerId = string;      // server-issued, never og.player.id
type CharacterId = string;
type RoomId = string;

interface Character {
  id: CharacterId;
  name: string;
  archetype: string;
  level: number;
  xp: number;
  items: string[];
  stats: { hp: number; damage: number; speed: number };
}

interface Session {
  token: string;            // first socket message, never a cookie
  playerId: PlayerId;
  characterId: CharacterId;
  roomId: RoomId;
}

interface HubRoom {
  id: RoomId;
  players: PlayerId[];
  groups: { id: string; members: PlayerId[] }[];
  chat: { from: PlayerId; text: string; at: number }[];
}

interface AreaRoom {
  id: RoomId;
  kind: string;
  tick: number;
  players: PlayerId[];
  state: unknown;           // the area's own pure simulation state
}

type ClientMessage =
  | { v: 1; t: "hello"; token?: string }
  | { v: 1; t: "input"; seq: number; dx: number; dy: number }
  | { v: 1; t: "chat"; text: string }
  | { v: 1; t: "group"; with: PlayerId }
  | { v: 1; t: "enter" };

type ServerMessage =
  | { v: 1; t: "welcome"; session: Session; snapshot: unknown }
  | { v: 1; t: "snapshot"; tick: number; room: RoomId; state: unknown }
  | { v: 1; t: "xp"; gained: number; xp: number; level: number }
  | { v: 1; t: "error"; code: string; message: string };
```

## Prototype plan

- **Question:** does a hub -> field -> return loop with one persistent
  character feel like a world, and does server authority hold across several
  rooms in one process?
- **Build (done):** the hub plus a shared field area in `apps/server`, a
  field map where passive mosslings and territorial thorncaps spawn, wander or
  hunt, and respawn, with enter
  and return, chat, grouping, and a Three.js client in `apps/client`. The
  token handshake, reconnect by token, the character store behind the Store
  seam (in-memory by default, SQLite when `DATA_FILE` is set) and the replay
  test landed first.
- **Measure:** every metric and every kill criterion the slice can observe --
  time to first loop (metric 1), replay equality and p99 tick (metric 2),
  second-visit rate over at least 10 test sessions (metric 3), and p95
  input-to-visual latency plus the share of rollback frames (kill criterion
  2). Replay equality runs in CI; the measured and still-open items are
  recorded in [the slice report](far-beyond-the-sun-report.md).
- **Timebox:** one milestone (about four weeks). Then promote, reshape or
  kill against the criteria above.

## Open questions for the creator

These come from [../world/STORY.md](../world/STORY.md) and
[../architecture/MMORPG-RUNTIME.md](../architecture/MMORPG-RUNTIME.md); none
blocks the slice, but each changes content, not structure:

1. Are players humans, machines, or neither? `[pending canon]`
2. Is the tone mythic, tragic or satirical? `[pending canon]`
3. How literal is the chip metaphor -- are characters processors? `[pending canon]`
4. Hosting: where the server runs.
5. Concurrency: players per shard.
6. Persistence: what state is durable and in what store. *(Resolved for the
   slice by [ADR 0003](../decisions/ADR-0003-persistence-boundary.md): durable
   world layer, ephemeral rooms.)*
