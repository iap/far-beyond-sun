# Controls

Status: **implemented in part** (keyboard, mouse attack, wheel zoom, gamepad,
touch/pointer stick). The desktop intent map and its pure rules live in
[`apps/client/src/controls.ts`](../../apps/client/src/controls.ts); raw input
lives in [`apps/client/src/input.ts`](../../apps/client/src/input.ts).

The rule: an action is an **intent**, and a key or mouse button is bound to it in
one map. The frame loop asks for intents, never for raw keys.

```mermaid
flowchart LR
  subgraph Keyboard
    WASD["W A S D / arrows"]
    NUM["1 2 3 4"]
    PM["+ / -"]
    P[P]
  end
  subgraph Mouse
    LMB[Left button]
    WHEEL[Wheel]
  end
  WASD --> MOVE[Move]
  LMB --> ATTACK["Attack (held, server cooldown)"]
  NUM -.-> SKILLS["Skills 1-4 (reserved)"]
  WHEEL --> ZOOM["Zoom 0.6-1.8"]
  PM --> ZOOM
  P --> PAUSE[Pause]
```

Solid edges are implemented; the dotted edge is reserved.

## Intents today

| Intent | Keyboard | Mouse / other | Runs |
|---|---|---|---|
| Move | WASD, arrow keys | pointer drag (virtual stick: touch, pen or mouse), gamepad stick + D-pad | client |
| Attack | - (no key: Space activates a focused button) | hold left button / tap on the field | server decides |
| Zoom in / out | `+` / `-` (and `=`) | mouse wheel | client |
| Pause | P | - | client |
| Chat | focus the chat field, Enter sends | - | server |
| Skill 1-4 | `1`-`4` | - | **reserved** |

Skills are reserved: the engine has one melee ability today, so the intents
exist and are tested but nothing consumes them. Wire them when the engine has
more than one ability; an ability bar with one button is noise.

## Rules

- **Nothing acts before Play, while paused, or after the session is
  replaced.** `inputAllowed({ entered, paused, sessionReplaced })` in
  `apps/client/src/controls.ts` gates movement, attacks and the held attack
  button. `paused` covers both the pause dialog and the host pause.
- **The pointer stick owns touch, pen and mouse.** A drag past the hold slop
  (`HOLD_SLOP = 16` px) moves; a press-release without a drag (within
  `TAP_SLOP = 6` px) or a held press without a real drag attacks. The wheel
  still zooms.
- **Attack is polled, not repeated.** Holding the pointer button sets a flag;
  the frame loop sends at most one attack per cooldown. The OS key-repeat rate
  never decides the attack rate, and the server still enforces the real
  cooldown (`ATTACK_COOLDOWN_TICKS = 30`, 0.5 s at 60 Hz).
- **Text entry wins.** While an input, select or textarea is focused, movement,
  zoom and pause keys stand down. A focused button keeps Space (it activates
  the button), but not WASD.
- **Host pause is locked.** When the host pauses (`platform.onPause`, e.g. the
  OpenGame poster or a tab switch), input is released, the pause dialog opens
  with "Paused by the host." and Escape/cancel cannot dismiss it until the host
  resumes. A host pause that happened on the title is opened when Play is
  pressed.
- **A replaced session stops sending.** On `error: session_replaced` the client
  stops input, stops prediction, shows the "This character is open in another
  tab" banner and cannot press Play until reload; the client also stops
  retrying.
- **Zoom is clamped** (0.6-1.8, 1 is the fitted view) and non-finite input falls
  back to 1. It scales the fitted camera distance, so portrait viewports still
  frame the field.
- **Keyboard and pointer both work for zoom** (`+`/`-` and the wheel), while
  attack is the held pointer button and has no keyboard binding on purpose
  (Space must stay free for focused buttons).
- **Release at the source.** Pausing, blurring the window, hiding the tab or
  losing the pointer clears the held attack and held keys, exactly like held
  movement keys.

## Not decided

- Touch support: `apps/client/opengame.json` declares `desktopOnly` with
  keyboard/mouse/gamepad, while the client ships a touch stick. Pick one.
- Remapping: the map is data, so a settings UI could rebind it later.

## What the tests cover

- `apps/client/test/controls.test.ts`: the intent map (including prototype keys
  and no Space attack), the zoom clamp and step, keyboard ownership
  (`isTextEntry`), and the `inputAllowed` gate (allowed only after Play, outside
  pause and while the session still owns the character).
- `apps/client/test/input.test.ts`: the input send policy (a release is always
  sent, a moving direction is resent), the `Keyboard` held-key lifecycle (blur,
  pagehide, visibility-hidden, explicit `clear()` on host pause, dispose), the
  `PointerStick` (analog direction clamped at `STICK_RADIUS`, release on
  pointerup/pointercancel/blur/hidden, tap vs drag, hold vs drag, first pointer
  only, right-click ignored, mouse drags and holds too, dispose) and
  `GamepadInput` (deadzone, rescaling, diagonal clamp, D-pad).
- `apps/client/test/ui.test.ts`: the Play gate (Play stays disabled for fatal
  statuses but enabled for transient error codes), error classification
  (`errorCode`, `TRANSIENT_ERROR_CODES`, `NON_RETRYABLE_ERROR_CODES`,
  `isFatalStatus` (unknown codes fail closed), `isRetryableStatus` (Retry
  hidden for `session_replaced` and `server_outdated`), `isDisconnectStatus`),
  the `session_replaced` banner, and the pause dialog (never opens on the
  title, cancel blocked only while host-locked, host pause note and default
  sentence).
- `apps/client/test/net.test.ts`: hello and token storage, malformed server
  messages, reconnect backoff, and the retry-stop/error-classification tests:
  `clearsToken` is true only for `invalid_token`/`token_expired`; `stopsRetry`
  is true only for `session_replaced`, `origin`, `version` and
  `server_outdated`; the client keeps retrying and keeps its token after a
  transient error; it stops after `server_outdated`, `origin`, `version` or
  `session_replaced` while keeping the error status (and the token, except the
  token error codes).
