# Controls

Status: **implemented in part** (keyboard, mouse attack, wheel zoom, gamepad,
touch stick). Desktop bindings live in
[`apps/client/src/controls.ts`](../../apps/client/src/controls.ts).

The rule: an action is an **intent**, and a key or mouse button is bound to it in
one map. The frame loop asks for intents, never for raw keys.

```mermaid
flowchart LR
  subgraph Keyboard
    WASD["W A S D / arrows"]
    SPACE[Space]
    NUM["1 2 3 4"]
    PM["+ / -"]
    P[P]
  end
  subgraph Mouse
    LMB[Left button]
    WHEEL[Wheel]
  end
  WASD --> MOVE[Move]
  SPACE --> ATTACK["Attack (held, server cooldown)"]
  LMB --> ATTACK
  NUM -.-> SKILLS["Skills 1-4 (reserved)"]
  WHEEL --> ZOOM["Zoom 0.6-1.8"]
  PM --> ZOOM
  P --> PAUSE[Pause]
```

Solid edges are implemented; the dotted edge is reserved.

## Intents today

| Intent | Keyboard | Mouse / other | Runs |
|---|---|---|---|
| Move | WASD, arrow keys | touch/pen drag (virtual stick), gamepad stick + D-pad | client |
| Attack | Space, held | hold left button on the arena | server decides |
| Zoom in / out | `+` / `-` (and `=`) | mouse wheel | client |
| Pause | P | - | client |
| Chat | focus the chat field, Enter sends | - | server |
| Skill 1-4 | `1`-`4` | - | **reserved** |

Skills are reserved: the engine has one melee ability today, so the intents
exist and are tested but nothing consumes them. Wire them when the engine has
more than one ability; an ability bar with one button is noise.

## Rules

- **One owner per surface.** Mouse drags no longer move the character (the
  stick is touch/pen only); the mouse owns attack and zoom. Touch keeps the
  stick.
- **Attack is polled, not repeated.** Holding the key or button sets a flag;
  the frame loop sends at most one attack per cooldown. The OS key-repeat rate
  must never decide the attack rate, and the server still enforces the real
  cooldown.
- **Text entry wins.** While an input, select or textarea is focused, movement,
  zoom and pause keys stand down. A focused button keeps Space (it activates
  the button), but not WASD.
- **Zoom is clamped** (0.6-1.8, 1 is the fitted view) and non-finite input falls
  back to 1. It scales the fitted camera distance, so portrait viewports still
  frame the arena.
- **Every mouse action has a key equivalent** (attack: Space; zoom: +/-), so a
  pointing device is never required.
- **Release at the source.** Pausing, blurring the window or losing the pointer
  clears the held attack, exactly like held movement keys.
- **Pause is local only.** Opening the pause dialog with `P` or a host pause
  (OpenGame `platform.onPause`, e.g. a tab switch or poster) sends a stop input
  `(0, 0)` and stops local movement, attack and prediction, but the shared room
  keeps running on the server -- the dialog says "The world keeps running."
  Host pause opens the same dialog. A focused text field owns `P`, so pause is
  ignored while typing.

## Not decided

- **Open decision** -- touch support: `apps/client/opengame.json` declares
  `desktopOnly` with keyboard/mouse/gamepad, while the client ships a touch
  stick. Pick one.
- Remapping: the map is data, so a settings UI could rebind it later.

## What the tests cover

`apps/client/test/controls.test.ts`: the key map (including prototype keys),
the zoom clamp and step, the attack gate, the keyboard-ownership rules and
the `inputAllowed` gameplay-input gate (input only after Enter, outside pause
and with a live session). `apps/client/test/input.test.ts`: the stick ignores
the mouse and keeps touch, `clear()` drops every held key (host pause), and
dispose stops its listeners. `apps/client/test/ui.test.ts`: the `session_replaced`
banner (shown/hidden, its text and live regions in `index.html`), error/fatal
classification (Play disabled, Retry hidden for `session_replaced`), and the
host-locked pause dialog (Escape cannot close it and the note is shown).
`apps/client/test/net.test.ts`: error classification, token clearing, and
retry stopping for `session_replaced`.
