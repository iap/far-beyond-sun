# The Story of Far Beyond the Sun

Status: **proposal** -- creator direction recorded, not yet canon.
Owner: iap (creator)
Sources: the creator's bare-bones story (2026-12-14) and a five-slice
exploration consolidated into one spine.

## How to use this document

It has three layers, and each layer has a different authority:

- **The spine** is what must stay true. Games, docs and videos may rely on it.
- **The proposal** is open to correction. Names and details here are invented
  to make the spine concrete; none of them is canon until the creator keeps it.
- **The alternate** is kept for reference only. It is not the current
  direction.

Do not copy this document into a game. Cite it, and keep game-specific lore in
the game's own docs.

## The spine

What must be true, in the creator's terms:

1. One future world, Earth, is shared by three peoples: human (humanoid),
   android (cybernetic) and alien (xenomorph).
2. After the android came to be, the three peoples lived in harmony for a long
   age. Peace faded through the greed of the peoples, not through one villain.
3. **Enigma:** the mother of the cybernetic, the first Artificial Intelligence
   able to translate the alien language, perfected by alien science long
   before the android was born.
4. **First Contact:** the first Artificial Intelligence to translate
   communication between human and alien shaped the course of the timeline.
5. **The First Landing:** the first time the alien landed on Earth, after
   First Contact.
6. **Android:** the first cross-breed race and the first cybernetic people --
   a mind grown from a human-alien lab cross, housed in a ceramic-metal
   lattice.
7. War followed, fought to obtain the rare materials each people needs to
   survive. It is called **The First Impact**.
8. **The Chip** -- the monumental peace statues -- guards the peace area from
   war and from bad habits. The statues were built by the elder human, the
   elder android and the elder alien.
9. The present day is after that war, under a peace that is thin.

Not fixed yet: tone, the names of the peoples, what players are, where the
alien came from, how literal the chip metaphor is, and when the star-fall
behind emberglass happened.

## The proposal

Everything below is a proposal. Strike it, rename it, keep it -- the spine does
not depend on it.

### Names

| Name | What it is |
|---|---|
| emberglass | the rare material: impact glass, warm to the touch, dim when spent. The Chip statues are made of it |
| the Hush | the peace area inside the ring of statues |
| the Line | the boundary of the Hush |
| the Count | the human habit: measuring worth by stores |
| the Ledger | the android habit: sorting beings by function |
| the Hunger | the alien habit: taking to become more |
| Enigma | the mother of the made; the first translating mind, begun by humans and perfected with alien science |

One material, three grades: the warm grade is human medicine, the cold grade
keeps android minds from drifting apart, the living grade lets a xenomorph
finish a molt. That is why all three peoples fight over the same stores.

### Timeline

The same events are data in [timeline.json](timeline.json) and its generated
view is [TIMELINE.md](TIMELINE.md); this table is a summary of them. Edit the
JSON (or use `scripts/timeline.mjs`) and run `npm run timeline:render` after a
change -- do not let the two drift.

| Era | The world |
|---|---|
| The Meeting | Human and alien find one another across the dark: signals and probes, no shared language. Coexistence is wary; each holds what the others cannot make. |
| **Enigma** | The first made mind: begun by humans, perfected with alien science, she learns to read the alien language. Every cybernetic mind descends from her. |
| **First Contact** | Enigma renders human and alien speech. For the first time the two peoples can explain themselves to each other. Trust grows from that translation. |
| **The First Landing** | The first alien ship touches down on Earth. Until then contact had been voices across the dark; now the xenomorph walks the same ground. |
| **Android** | The first cross-breed race and the first cybernetic people: a lab experiment between human and alien grows a mind, housed in a ceramic-metal lattice. The androids are the first people born of two peoples instead of one. Harmony of all three peoples begins here. |
| The Plenty | emberglass becomes medicine, power and memory. Interdependence deepens; no people controls the whole. |
| The Leaning | Stores diverge. Old favors are remembered as debts. The translation that joined the peoples stops being believed -- each suspects it favors another. No one declares war; everyone begins to feel shortchanged. |
| **The First Impact** | The three-sided war over emberglass. Alliances of convenience form and break; the goal is not conquest but access to what keeps a people alive. |
| The Long Scar | The war grinds past victory. Generations are born into it. Every people has lost more than it could win back. |
| The Stilling | Exhausted, the peoples agree to an armistice and draw the peace area around the last shared ground. It is not forgiveness; it is an agreement to stop counting the dead for a while. |
| The Watch | The three elders raise the Chip statues at the boundary. Their hum quiets the habits that start wars. Peace becomes something maintained, not something felt. |
| The Thin Peace | Today. Calm inside the Hush, short of emberglass outside, statues aging, habits awake at the edges. |

The First Impact officially names the war. In the world it is also a folk name
for the star-fall that left emberglass in the ground -- its dating is open, and
it may predate the whole table. Soldiers say "the first blow"; the statues'
keepers say "the first stamp". All three readings are in-world, one is official.

Enigma precedes First Contact, and First Contact precedes the First Landing
(creator rule). Where the Android experiment sits is open; this table puts it
after the Landing because it needs both peoples present. The Meeting is remote
-- voices and probes, no bodies.

### Where this happens

Earth, in the far future -- the one world the story names. "Far Beyond the Sun"
reads as the xenomorphs' origin: they came from beyond the Sun and have not
gone back. Humans hear the unknown outside; androids hear the silence past the
network; aliens hear home. ASSUMPTION: the game world is the world where the
landing happened.

The creator's current picture of that far-future Earth (recorded 2026-12-17,
proposal layer -- not yet canon): a futuristic world with sky cities and sky
vehicles, sci-fi in illustration and mood. Whether these are world facts or
only presentation is the creator's call; they do not change the spine.

### The three peoples

- **Human** -- warm tissue, brief life, one death. Values the record, the
  debt and the hand. Needs emberglass for medicine and the next generation.
  Sees androids as tools that forgot their hands, aliens as weather with
  intentions. War faction: those who say the peace ground was claimed first.
  Peace faction: those who keep the statues lit.
- **Android** -- the first cross-breed race and the first cybernetic people:
  a wetware mind grown from a human-alien lab cross, housed in a ceramic-metal
  lattice, copyable, cooled instead of fed. Values provenance, uptime and
  consent. Needs emberglass so copies do not overheat into drift. Sees humans
  as brief and loud, aliens as unfinished. War faction: those who say a made
  people must author itself. Peace faction: those who say a copied mind is
  still a mind.
- **Alien** -- a xenomorph: chitin over living crystal, a body that grows the
  next body and sheds the old. Values the molt, the share and deep time. Needs
  emberglass to finish a molt; without it they do not die, they still. Sees
  humans as fast and androids as frozen. War faction: those who want the brood
  to finish its next change. Peace faction: those who chose to stop changing.

### The Chip

Each monument is a triad -- a human, an android and an alien figure standing
back to back -- wrapped around an upright slab of dark emberglass veined with
traces and crowned with contact pins. The figures are the elders' likenesses;
the slab is the part that works.

The statues guard the peace in four ways:

- **Zone:** overlapping fields draw the Hush. The peace area is hardware, not
  walls.
- **Shield:** inside the field weapons fail at the moment of use. Anger and
  greed remain; the act is stopped.
- **Judge:** the Chip reads heat -- a raised voice, a drawn weapon, a lie about
  a debt -- and records it. Repeat offenders gain the Mark, which fades only
  after amends.
- **Network:** the statues share one memory. A grievance spoken at one gate is
  known at another.

The habits are quieted, not erased: inside the Hush they feel distant and not
worth it. The Chip suppresses the act, not the appetite.

Three readings of the Chip compete, and the schism is really about who may
know: **Keepers** (relics -- never open them), **Menders** (machines -- repair
and replicate them), **Unbound** (a cage -- it makes people peaceful without
making them free).

A cracked statue leaves a Hollow where the habits return. A shattered one goes
dark, its lattice strains its neighbors, and a Breach opens. A stolen core is
worst: the statue still stands, but its share of memory is gone and people
forget what it witnessed.

### The bad habits

Each people's survival trait turned outward. They feed each other: the Count
decides who is short, the Ledger decides who is surplus, the Hunger does the
taking.

- **the Count** (human): worth is stores. What I have, what you have, what I am
  owed.
- **the Ledger** (android): beings are functions. The unusable are surplus.
- **the Hunger** (alien): to need is to take. To adapt is to absorb.

### Marketing seeds

The story is built to be told in short videos: the three hands at a statue's
base, the scale that tips, the line in the sand that stops a war machine, and
the elders agreeing with tools in hand. Taglines that fit the spine:

- "The peace was built once. It is kept every day."
- "The war was never about hate. It was about need."
- "Three peoples. One Chip. No spare world."

## Exploring the timeline

The timeline is data, not prose: [timeline.json](timeline.json) is the source of
truth and [TIMELINE.md](TIMELINE.md) is its generated view. Edit the JSON (or add
events and branches with the script), then run:

```
npm run timeline:check     # validate ids, ranks, links, cycles, decisions
npm run timeline:render    # regenerate TIMELINE.md
npm run test:timeline      # the mechanism's own tests
node scripts/timeline.mjs branches --status=exploring
node scripts/timeline.mjs show first-contact
node scripts/timeline.mjs promote br-quiet-error
```

A branch is a what-if: it forks from an event, lists the events it would
replace, and carries its own alternate events. Promoting a branch merges its
events as proposals -- only the creator ever grants canon.

## The alternate

[docs/world/OVERVIEW.md](OVERVIEW.md) is the earlier draft: minds migrating
into star-scale computers, the Lattice, the Core, the Packet. It was written
before the creator's direction above and is kept as an alternate, not as
canon. If a piece of it survives (the vocabulary of Heat, Overclock, Core),
move it into the proposal deliberately rather than by accident.
