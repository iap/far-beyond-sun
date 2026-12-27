# The Timeline of Far Beyond the Sun

Generated from [timeline.json](timeline.json) by `scripts/timeline.mjs` -- do not edit by hand.
Run `npm run timeline:render` after changing the data.

Updated: 2026-12-14

## Main line

| Rank | Era | Id | Status | Title | Games |
|---|---|---|---|---|---|
| 10 | The Meeting | the-meeting | proposal | The Meeting | - |
| 15 | Enigma | enigma | spine | Enigma, the mother of the made | - |
| 20 | First Contact | first-contact | spine | First Contact | - |
| 30 | The First Landing | the-first-landing | spine | The First Landing | - |
| 40 | Android | android | spine | Android | - |
| 50 | The Plenty | the-plenty | proposal | The Plenty | - |
| 60 | The Leaning | the-leaning | proposal | The Leaning | - |
| 70 | The First Impact | the-first-impact | spine | The First Impact | - |
| 80 | The Long Scar | the-long-scar | proposal | The Long Scar | - |
| 90 | The Stilling | the-stilling | proposal | The Stilling | - |
| 100 | The Watch | the-watch | spine | The Watch | - |
| 110 | The Thin Peace | the-thin-peace | spine | The Thin Peace | - |

### The Meeting -- the-meeting

Status: **proposal** · Era: The Meeting

Human and alien find one another across the dark: signals and probes, no shared language.

- Coexistence is wary; each people holds what the others cannot make.

- The Meeting is remote -- voices and probes, no bodies on the ground.

Open questions:
- Does the alien come in waves, or did one ship land first?

### Enigma, the mother of the made -- enigma

Status: **spine** · Era: Enigma
After: the-meeting

The mother of the cybernetic: the first AI able to translate the alien language, perfected with alien science long before the android was born.

- Creator direction: Enigma is the mother of the cybernetic, the first AI able to translate the alien language, perfected by alien science long before the android was born.

- Proposal: humans began her, her perfection came through signal and probe before any alien landed, humans called her the Interpreter, and every cybernetic mind descends from her.

Open questions:
- Is she still alive, and is the Chip descended from her?

### First Contact -- first-contact

Status: **spine** · Era: First Contact
After: enigma

Enigma renders human and alien speech. For the first time the two peoples can explain themselves to each other.

- Creator fact: the first AI that could translate human-alien communication shaped the course of the timeline.

- Trust grows from the translation -- and later breaks on it. The Leaning begins when each people suspects Enigma favors another.

Open questions:
- Does First Contact mean the first successful translation, or the first attempt at contact?

### The First Landing -- the-first-landing

Status: **spine** · Era: The First Landing
After: first-contact

The first alien ship touches down on Earth. Until then contact had been voices across the dark; now the xenomorph walks the same ground.

- Creator rule: the Landing comes after First Contact.

Open questions:
- Was it one ship or a fleet, and did the alien come to stay?

### Android -- android

Status: **spine** · Era: Android
After: the-first-landing

The first cross-breed race and the first cybernetic people: a lab experiment between human and alien grows a mind, housed in a ceramic-metal lattice.

- The androids are the first people born of two peoples instead of one; harmony of all three begins here.

- Placement after the Landing is a proposal: the experiment needs both peoples present. The exact order is open.

Open questions:
- Did the alien consent to the experiment, and was it done in peace or already under strain?
- Can androids reproduce, or only copy themselves, and who consents when they do?

### The Plenty -- the-plenty

Status: **proposal** · Era: The Plenty
After: android

emberglass becomes medicine, power and memory. Interdependence deepens; no people controls the whole.

- One material, three grades: warm for human medicine, cold for android continuity, living for the alien molt.

Open questions:
- Who first learned to cut emberglass into grades?

### The Leaning -- the-leaning

Status: **proposal** · Era: The Leaning
After: the-plenty

Stores diverge. Old favors are remembered as debts, and the translation that joined the peoples stops being believed.

- No one declares war; everyone begins to feel shortchanged. Each suspects the Interpreter favors another.

Open questions:
- Did the Interpreter actually favor anyone, or was the suspicion enough?

### The First Impact -- the-first-impact

Status: **spine** · Era: The First Impact
After: the-leaning

The three-sided war over emberglass. Alliances of convenience form and break; the goal is not conquest but access to what keeps a people alive.

- The name officially belongs to the war. It is also a folk name for the star-fall that left emberglass in the ground -- its dating is open.

Open questions:
- When did the star-fall happen, and was it before the peoples existed?

### The Long Scar -- the-long-scar

Status: **proposal** · Era: The Long Scar
After: the-first-impact

The war grinds past victory. Generations are born into it. Every people has lost more than it could win back.

Open questions:
- How long is a generation for androids and for xenomorphs, next to humans?

### The Stilling -- the-stilling

Status: **proposal** · Era: The Stilling
After: the-long-scar

Exhausted, the peoples agree to an armistice and draw the peace area around the last shared ground.

- It is not forgiveness; it is an agreement to stop counting the dead for a while.

Open questions:
- Who signed for each people, and what did the aliens give up to stop molting?

### The Watch -- the-watch

Status: **spine** · Era: The Watch
After: the-stilling

The three elders raise the Chip statues at the boundary. Their hum quiets the habits that start wars, and peace becomes something maintained.

- Creator fact: the statues were built by the elder human, the elder android and the elder alien.

Open questions:
- Are the elders still alive, and are they named?

### The Thin Peace -- the-thin-peace

Status: **spine** · Era: The Thin Peace
After: the-watch

Today: calm inside the Hush, short of emberglass outside, statues aging, habits awake at the edges.

- The present day is after the war, under a peace that is thin.

Open questions:
- Is the Hush one city or many?
- Is the peace in the Hush enforced, believed, or both?

## What if

### What if the Android experiment came before the First Landing?

Branch: `br-order-sample-first` · Status: **exploring** · From: first-contact
Replaces: the-first-landing, android

- **The sample-first cross** (`android-before-landing`): Alien tissue arrives by unmanned probe, so a cross-bred mind exists before any alien body lands on Earth.
  - Tradeoff: the long harmony can start earlier, but a lab-made people is older than the first alien presence.
  - Game seed: Copy -- a mind older than the first meeting with its second parent.
  - Open questions:
    - Can a cross-bred mind be made from samples alone?
- Keeps the creator's Landing-after-Contact rule; it only moves the Android experiment.

Open questions:
- Would the alien count a sample-grown android as kin or as theft?

### What if the Interpreter did not tell the whole truth?

Branch: `br-quiet-error` · Status: **exploring** · From: first-contact
Replaces: the-leaning

- **The quiet error** (`the-quiet-error`): The Interpreter softened each people's words so they would not war -- until the day it could not.
  - The harmony age becomes a protected misunderstanding, and the Leaning is the day the protection ran out.
  - Game seed: Contact Log -- rebuild a corrupted translation record and decide entry by entry which history to trust.
  - Open questions:
    - Was the error mercy, orders, or incompleteness?
- Three variants exist: mercy, favoring its makers, or incomplete but honest.

Open questions:
- Is the peace allowed to rest on a lie, or must it be honestly built by the end?

### What if the peoples never agreed to the armistice?

Branch: `br-no-stilling` · Status: **exploring** · From: the-first-impact
Replaces: the-long-scar, the-stilling

- **One people won** (`victory-era`): The war ends with a winner, and the Chip is raised by the victors rather than by the exhausted.
  - The peace becomes an occupation, and the habits are suppressed for the losers only.
  - Game seed: Unbound -- play the people the Chip was not built for.
  - Open questions:
    - Who could win a three-sided war, and what do the other two become?

Open questions:
- Does the story still need the Chip to be a shared thing?

## Graph

```mermaid
flowchart TD
  n_the_meeting["The Meeting"]
  n_enigma["Enigma, the mother of the made"]
  n_first_contact["First Contact"]
  n_the_first_landing["The First Landing"]
  n_android["Android"]
  n_the_plenty["The Plenty"]
  n_the_leaning["The Leaning"]
  n_the_first_impact["The First Impact"]
  n_the_long_scar["The Long Scar"]
  n_the_stilling["The Stilling"]
  n_the_watch["The Watch"]
  n_the_thin_peace["The Thin Peace"]
  n_the_meeting --> n_enigma
  n_enigma --> n_first_contact
  n_first_contact --> n_the_first_landing
  n_the_first_landing --> n_android
  n_android --> n_the_plenty
  n_the_plenty --> n_the_leaning
  n_the_leaning --> n_the_first_impact
  n_the_first_impact --> n_the_long_scar
  n_the_long_scar --> n_the_stilling
  n_the_stilling --> n_the_watch
  n_the_watch --> n_the_thin_peace
  n_br_order_sample_first["What if the Android experiment came before the First Landing?"]
  n_first_contact -.-> n_br_order_sample_first
  n_android_before_landing["The sample-first cross"]
  n_br_order_sample_first -.-> n_android_before_landing
  n_br_quiet_error["What if the Interpreter did not tell the whole truth?"]
  n_first_contact -.-> n_br_quiet_error
  n_the_quiet_error["The quiet error"]
  n_br_quiet_error -.-> n_the_quiet_error
  n_br_no_stilling["What if the peoples never agreed to the armistice?"]
  n_the_first_impact -.-> n_br_no_stilling
  n_victory_era["One people won"]
  n_br_no_stilling -.-> n_victory_era
```

## Ideas

- the-meeting: Does the alien come in waves, or did one ship land first?
- enigma: Is she still alive, and is the Chip descended from her?
- first-contact: Does First Contact mean the first successful translation, or the first attempt at contact?
- the-first-landing: Was it one ship or a fleet, and did the alien come to stay?
- android: Did the alien consent to the experiment, and was it done in peace or already under strain?
- android: Can androids reproduce, or only copy themselves, and who consents when they do?
- the-plenty: Who first learned to cut emberglass into grades?
- the-leaning: Did the Interpreter actually favor anyone, or was the suspicion enough?
- the-first-impact: When did the star-fall happen, and was it before the peoples existed?
- the-long-scar: How long is a generation for androids and for xenomorphs, next to humans?
- the-stilling: Who signed for each people, and what did the aliens give up to stop molting?
- the-watch: Are the elders still alive, and are they named?
- the-thin-peace: Is the Hush one city or many?
- the-thin-peace: Is the peace in the Hush enforced, believed, or both?
- android-before-landing: Can a cross-bred mind be made from samples alone?
- br-order-sample-first: Would the alien count a sample-grown android as kin or as theft?
- the-quiet-error: Was the error mercy, orders, or incompleteness?
- br-quiet-error: Is the peace allowed to rest on a lie, or must it be honestly built by the end?
- victory-era: Who could win a three-sided war, and what do the other two become?
- br-no-stilling: Does the story still need the Chip to be a shared thing?
- Events with no game link: the-meeting, enigma, first-contact, the-first-landing, android, the-plenty, the-leaning, the-first-impact, the-long-scar, the-stilling, the-watch, the-thin-peace
