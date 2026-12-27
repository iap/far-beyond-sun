import { createPlatform } from "@far-beyond-the-sun/opengame";
import { ATTACK_COOLDOWN_TICKS, ATTACK_RANGE, TICK_HZ, type RoomInfo } from "@far-beyond-the-sun/engine";
import { createAudio } from "./audio";
import { RoomClient, type RoomSnapshot } from "./net";
import { LocalPredictor, percentile } from "./predict";
import { ArenaRenderer } from "./renderer";
import { GamepadInput, Keyboard, PointerStick, shouldSendInput } from "./input";
import { Ui, PAUSE_DETAIL, errorCode, isDisconnectStatus, serverErrorText } from "./ui";
import { intentForEvent, isTextEntry, inputAllowed, nextZoom } from "./controls";

const canvas = document.querySelector<HTMLCanvasElement>("#view")!;
const audio = createAudio();

const platform = createPlatform();
/** Every window/canvas listener this module adds; hot reload aborts them all. */
const teardown = new AbortController();
// Start the handshake now (identity arrives during load) but never block the
// first frame on it: the adapter subscribes synchronously, then resolves.
void platform.init();

// The renderer and the frame loop start before any network call: OpenGame's
// review sandbox has no internet and the first frame must still draw.
let renderer: ArenaRenderer | undefined;
const keyboard = new Keyboard(window, document);
// Virtual stick on the game view: touch or mouse drag, no hardware needed.
// A click or a held button (no drag) swings; a drag is movement instead.
const stick = new PointerStick(canvas, window, document, () => swing(performance.now()));
const gamepad = new GamepadInput();
const predictor = new LocalPredictor();
/** ?nopredict draws the local hero from snapshots only: the input-to-visual measurement mode (kill criterion 2). */
const noPredict = new URLSearchParams(location.search).has("nopredict");
let predictorRoomId: string | undefined;
let me: string | undefined;
let characterName = "";
let characterBaseName = "";
let characterLevel = 0;
let status = "";
/** Friendly text for the current server error, kept while a full hub retries. */
let lastErrorText = "";
let room: RoomInfo | undefined;
let entered = false;
/** Another tab claimed this character: stop sending input and show the banner. */
let sessionReplaced = false;
/** The newest authoritative snapshot: attack targeting and the hp readout. */
let last: RoomSnapshot | undefined;
/** Last hp seen for the local player, to notice down/respawn transitions. */
let lastPlayerHp: number | undefined;

// WebGL has no fallback in three (r187 is WebGL2-only): a construction
// failure must degrade to a readable note with the network alive, never
// abort the module to a blank canvas.
let webglFailed = false;
try {
  renderer = new ArenaRenderer(canvas);
} catch (error) {
  webglFailed = true;
  console.error(`WebGL unavailable, 3D view disabled: ${String(error)}`);
}

/**
 * The server address is baked in at build time from `VITE_WS_URL` (see
 * `.env.example`). Dev falls back to this host's :8787; a production build
 * without the variable returns undefined so misconfiguration is visible
 * instead of retrying a wrong host (the game host) forever.
 */
function wsUrl(): string | undefined {
  const configured = import.meta.env.VITE_WS_URL as string | undefined;
  if (configured) return configured;
  if (import.meta.env.PROD) return undefined;
  const scheme = location.protocol === "https:" ? "wss" : "ws";
  return `${scheme}://${location.hostname || "localhost"}:8787`;
}

const url = wsUrl();
if (!url) status = "misconfigured: VITE_WS_URL was not set at build time";

const ui = new Ui({
  play: () => {
    if (sessionReplaced || webglFailed) return;
    entered = true;
    ui.enterGame();
    ui.setScreen(room?.kind === "area" ? "area" : "hub");
    // A host pause that happened on the title is not dropped by pressing Play.
    if (hostPaused) ui.openPause();
    syncHud();
  },
  retry: () => location.reload(),
  invite: (target) => client.sendGroup(target),
  enter: () => client.sendEnter(),
  returnToHub: () => client.sendReturn(),
  accept: (from) => client.sendGroupAccept(from),
  decline: (from) => client.sendGroupDecline(from),
  chat: (text) => client.sendChat(text),
  resume: () => {
    if (hostPaused) {
      ui.setPauseMessage("Paused by the host.");
      return;
    }
    if (ui.isPauseOpen()) ui.closePause();
    lastDx = 0;
    lastDy = 0;
    lastSent = 0;
  },
  toggleHud: () => ui.toggleHud(),
  pause: () => togglePause(),
});

if (webglFailed) ui.setWebglUnavailable(true);

/** Play is only offered when the current socket is welcomed and the 3D view exists. */
function canPlay(): boolean {
  return client.authenticated && !webglFailed;
}

/** The title's identity line once the world has answered. */
function titleLabel(): string {
  const player = platform.player();
  return player.signedIn ? `@${player.handle ?? player.id ?? "player"}` : "connected";
}

/**
 * The title's visible status line. Error codes are mapped to a human sentence
 * while the raw status stays in the UI gate (isFatalStatus/errorCode).
 */
function titleDisplay(text: string): string {
  const code = errorCode(text);
  if (!code) return text;
  return lastErrorText || serverErrorText(code, "", { onTitle: !entered, inHub: room === undefined || room.kind === "hub" });
}

/** Recompute the two HUD fields from state; cheap no-ops when nothing changed. */
function syncHud(): void {
  const place = room?.kind === "area" ? "The Field" : room ? "The Hub" : "connecting…";
  ui.setIdentity(characterName || me || "", place);
}

const client = new RoomClient(url ?? "ws://127.0.0.1:8787", {
  onWelcome(session, character) {
    me = session.playerId;
    characterBaseName = character.name;
    characterLevel = character.level;
    characterName = `${character.name} lv${character.level}`;
    status = "";
    lastErrorText = "";
    ui.clearNotice();
    predictor.reset();
    predictorRoomId = undefined;
    // A new connection: the previous socket's latency sample describes a
    // socket that no longer exists, and its send times can never be acked.
    lastRtt = undefined;
    sentAt.clear();
    lastPlayerHp = undefined;
    renderer?.reset(); // never interpolate across a reconnect gap, same room or not
    ui.setTitleStatus(titleLabel(), canPlay());
    syncHud();
  },
  onRoom(next, snapshot) {
    room = next;
    last = snapshot;
    if (next.id !== predictorRoomId) {
      predictor.reset();
      predictorRoomId = next.id;
      // A status belongs to the room that raised it: a transient error from
      // the field must not follow the player back to the hub.
      status = "";
      lastErrorText = "";
      ui.clearNotice();
      ui.clearChat(); // the server sends the new room's history on (re)join
    }
    renderer?.setRoom(next);
    renderer?.push(snapshot);
    if (entered) ui.setScreen(next.kind === "area" ? "area" : "hub");
    ui.setTargets(next.players.filter((p) => p !== me));
    ui.setGroup(next.groups, me);
    ui.setInvites(next.invites, me);
    ui.setHp(undefined); // the room message carries no ack; hp waits for a snapshot
    syncHud();
  },
  onSnapshot(snapshot) {
    last = snapshot;
    renderer?.push(snapshot);
    if (me) {
      const mine = snapshot.players.find((p) => p.id === me);
      ui.setHp(mine);
      if (mine) {
        if (mine.hp === 0 && (lastPlayerHp ?? 1) > 0) {
          audio.play("down");
          ui.showNotice("You are down - respawning…", "error");
        } else if (mine.hp > 0 && lastPlayerHp === 0) {
          audio.play("respawn");
          ui.clearNotice();
        }
        lastPlayerHp = mine.hp;
      }
      // ack may be absent on room snapshots ({}): only reconcile when the
      // server actually acknowledged inputs in this snapshot.
      if (mine && me in snapshot.ack) {
        if (!noPredict) predictor.onSnapshot(mine.x, mine.y, snapshot.ack[me], snapshot.receivedAt);
        const sent = sentAt.get(snapshot.ack[me]);
        if (sent !== undefined) {
          lastRtt = Math.round(snapshot.receivedAt - sent);
          // The next frame renders this acknowledged position only in
          // ?nopredict (the local hero is drawn from the snapshot there); with
          // prediction the hero already moved, so a sample would not be the
          // criterion's input-to-visual number.
          // A snapshot that arrives while the tab is hidden must not arm a
          // visual-latency sample: the next rendered frame would measure the
          // hidden interval as input-to-visual latency. Leave it unarmed; a
          // later visible snapshot arms a fresh sample.
          if (noPredict && document.visibilityState === "visible") pendingVisualAt = sent;
          for (const seq of sentAt.keys()) if (seq <= snapshot.ack[me]) sentAt.delete(seq);
        }
      }
    }
    syncHud(); // clock
  },
  onChat(message) {
    ui.addChat(message, me);
  },
  onXp(award) {
    // The name carries the level, so a kill that levels up updates the HUD too.
    const leveled = award.level > characterLevel;
    characterLevel = award.level;
    characterName = `${characterBaseName} lv${award.level}`;
    ui.showXp(leveled ? `Level ${award.level}!` : `+${award.gained} xp`);
    audio.play("xp");
    if (leveled) audio.play("levelup");
    syncHud();
  },
  onServerError(code, message) {
    const text = serverErrorText(code, message, { onTitle: !entered, inHub: room === undefined || room.kind === "hub" });
    lastErrorText = text;
    ui.showNotice(text, "error");
    if (errorCode(status) === code) {
      ui.setTitleStatus(status, canPlay(), text);
    }
    audio.play("error");
  },
  onStatus(next) {
    // Keep explaining a full hub while the retry loop runs: the generic
    // reconnect status must not overwrite the reason the player is waiting.
    if (next === "reconnecting…" && errorCode(status) === "room_full") {
      // status stays error: room_full, lastErrorText stays the explanation
    } else {
      status = next;
      if (!errorCode(next)) lastErrorText = "";
    }
    // Both a disconnect and a lost session freeze the local prediction and
    // release the server direction; a session_replaced also shows its banner.
    if (next === "error: session_replaced") {
      sessionReplaced = true;
      releaseInput();
      predictor.stop(performance.now());
      ui.setSessionReplaced(true);
    } else if (isDisconnectStatus(next)) {
      releaseInput();
      predictor.stop(performance.now());
    }
    // Play only while the current socket is authenticated: a closing refusal
    // (room_full, hello_timeout, internal...) must not leave Play enabled just
    // because an earlier connection was welcomed. In-game transient errors keep
    // the socket authenticated and keep Play enabled.
    ui.setTitleStatus(status, canPlay(), titleDisplay(status));
    syncHud();
  },
});
if (url) client.connect();
ui.setTitleStatus(status || "connecting…", false);
// Refresh the title handle if identity arrives after the title is already up.
const offPlayer = platform.onPlayerChange(() => {
  if (entered || !client.authenticated) return;
  ui.setTitleStatus(titleLabel(), canPlay());
});

/** At most one swing per server cooldown, however fast the clicks or the hold. */
let nextAttackAt = 0;

/** Swing if the cooldown allows and something is in range; a miss costs nothing. */
function swing(now: number): void {
  if (!inputAllowed({ entered, paused: hostPaused || ui.isPauseOpen(), sessionReplaced })) return;
  if (now < nextAttackAt) return;
  if (strikeNearest()) {
    nextAttackAt = now + (ATTACK_COOLDOWN_TICKS / TICK_HZ) * 1000;
    audio.play("swing");
    renderer?.swing(now);
  }
}

/**
 * One melee swing at the nearest enemy in range (a click, a held button, or
 * moving): the server decides whether it lands. Returns whether it was sent.
 */
function strikeNearest(): boolean {
  const mine = last?.players.find((p) => p.id === me);
  if (!mine) return false;
  let target: string | undefined;
  let nearest = Number.POSITIVE_INFINITY;
  for (const enemy of last?.enemies ?? []) {
    const distance = Math.hypot(enemy.x - mine.x, enemy.y - mine.y);
    if (distance < nearest) {
      nearest = distance;
      target = enemy.id;
    }
  }
  if (target === undefined || nearest > ATTACK_RANGE) return false;
  client.sendAttack(target);
  return true;
}

/**
 * Open the pause dialog (with the menu cue) and release our input. Used by
 * the P key, the touch Pause button and host pause so every path behaves alike.
 */
function openPause(): void {
  audio.play("menu");
  ui.openPause();
  releaseInput();
}

/** P / touch Pause: close when open (unless host-locked), otherwise open and release input. */
function togglePause(): void {
  if (!entered) return; // the title owns the keyboard until Play
  if (ui.isPauseOpen()) {
    if (hostPaused) {
      ui.setPauseMessage("Paused by the host.");
      return;
    }
    ui.closePause();
  } else {
    openPause();
  }
}

/** P toggles the pause dialog (Escape closes it natively through the dialog). */
window.addEventListener(
  "keydown",
  (event) => {
    if (intentForEvent(event) !== "pause" || event.repeat) return;
    if (!entered) return; // the title owns the keyboard until Play
    const focus = document.activeElement;
    if (focus instanceof HTMLInputElement || focus instanceof HTMLSelectElement || focus instanceof HTMLTextAreaElement) return;
    event.preventDefault();
    togglePause();
  },
  { signal: teardown.signal },
);

/** F attacks (repeat allowed: the server cooldown gates the rate). */
window.addEventListener(
  "keydown",
  (event) => {
    if (intentForEvent(event) !== "attack") return;
    if (isTextEntry(document.activeElement?.tagName)) return;
    event.preventDefault();
    swing(performance.now());
  },
  { signal: teardown.signal },
);

/** Wheel and +/- zoom the fitted camera (controls.ts clamps the factor). */
function zoomBy(wheelDeltaY: number): void {
  renderer?.setZoom(nextZoom(renderer.zoomLevel(), wheelDeltaY));
}
window.addEventListener(
  "keydown",
  (event) => {
    const intent = intentForEvent(event);
    if ((intent !== "zoomIn" && intent !== "zoomOut") || event.repeat) return;
    if (isTextEntry(document.activeElement?.tagName)) return;
    event.preventDefault();
    zoomBy(intent === "zoomIn" ? -1 : 1);
  },
  { signal: teardown.signal },
);
// A hidden tab renders no frames: a latency sample armed before hiding
// would include background time on resume. Drop it like movement input.
document.addEventListener(
  "visibilitychange",
  () => {
    if (document.visibilityState === "hidden") pendingVisualAt = undefined;
  },
  { signal: teardown.signal },
);
// Losing focus (tab switch, OS overlay) can swallow the keyup: release the
// server direction too, not only the local held-key set.
window.addEventListener("blur", () => releaseInput(), { signal: teardown.signal });
canvas.addEventListener(
  "wheel",
  (event) => {
    if (isTextEntry(document.activeElement?.tagName)) return;
    event.preventDefault();
    zoomBy(event.deltaY);
  },
  { passive: false, signal: teardown.signal },
);

/** Enter opens chat from play; a focused control or modal keeps the key. */
window.addEventListener(
  "keydown",
  (event) => {
    if (event.key !== "Enter" || event.repeat) return;
    if (!entered) return; // the title owns the keyboard until Play
    // Already handled (chat's Enter-send preventDefaults and blurs): without
    // this, the blur makes body the active element and focusChat() below
    // would immediately re-focus the input the player just sent from.
    if (event.defaultPrevented) return;
    const focus = document.activeElement;
    if (focus instanceof HTMLInputElement || focus instanceof HTMLSelectElement || focus instanceof HTMLTextAreaElement || focus instanceof HTMLButtonElement) {
      return;
    }
    if (ui.isModalOpen()) return;
    if (ui.focusChat()) event.preventDefault();
  },
  { signal: teardown.signal },
);

let lastSent = 0;
let lastDx = 0;
let lastDy = 0;
/** Send time per input seq, to read the round-trip in ?debug (bounded). */
const sentAt = new Map<number, number>();
let lastRtt: number | undefined;
/** ?nopredict input-to-visual samples (ms), and the send time awaiting its first drawn frame. */
const latencySamples: number[] = [];
let pendingVisualAt: number | undefined;

/**
 * Stop at the source. The server keeps the last direction while we are paused
 * (tab-hidden is a pause), so without an explicit release the character walks
 * on unattended. Send (0,0) and feed it to the predictor like any other sent
 * input; when it cannot be sent (reconnecting) the predictor is still
 * stopped locally.
 */
function releaseInput(): void {
  const now = performance.now();
  const seq = client.sendInput(0, 0);
  if (seq !== undefined && !noPredict) predictor.onSent(seq, 0, 0, now);
  if (!noPredict) predictor.stop(now);
  keyboard.clear();
  stick.release();
  // On resume a still-held key resends once, cleanly.
  lastDx = 0;
  lastDy = 0;
  lastSent = 0;
}

// Host pause/mute (OpenGame poster, tab switch): the shared world keeps
// running; pause stops only our own input and shows the pause dialog.
let hostPaused = false;
const offPause = platform.onPause((paused) => {
  hostPaused = paused;
  ui.setPauseLocked(paused);
  if (paused) {
    releaseInput();
    ui.setPauseMessage("Paused by the host.");
    openPause(); // ignored while the title shows; play() reopens it
  } else {
    ui.setPauseMessage(PAUSE_DETAIL);
    ui.closePause();
  }
});
const offMute = platform.onMute((muted) => {
  audio.setMuted(muted);
  if (muted) syncHud();
});

const debugEnabled = new URLSearchParams(location.search).has("debug");

let frameHandle = 0;
let disposed = false;
/** platform.ready() reports the first playable frame, never the title frame. */
let readyReported = false;
/** Throttles the per-frame failure log so a repeating error cannot flood the console. */
let lastFrameErrorAt = -Infinity;

function frame(now: number): void {
  if (disposed) return;
  // Schedule the next frame first: one exception anywhere below must never
  // freeze the loop permanently.
  frameHandle = requestAnimationFrame(frame);
  try {
    const paused = hostPaused || ui.isPauseOpen();
    const active = inputAllowed({ entered, paused, sessionReplaced });
    // Any focused form control owns the keyboard: arrows in the target select
    // must not also move the character.
    const focus = document.activeElement;
    const typing = focus instanceof HTMLInputElement || focus instanceof HTMLSelectElement || focus instanceof HTMLTextAreaElement;
    // A held attack button keeps swinging; it only becomes the movement stick
    // once it is dragged, so holding it never freezes keyboard movement.
    if (active && stick.holding()) swing(now);
    const stickMoving = stick.active() && stick.dragged();
    const pad = gamepad.poll();
    if (active && gamepad.attacking()) swing(now);
    const padActive = pad.dx !== 0 || pad.dy !== 0;
    // Priority: a dragged pointer stick, then a deflected gamepad, then keys.
    // Before Play, while paused or after session replacement nothing moves.
    const dx = !active || typing ? 0 : stickMoving ? stick.dx() : padActive ? pad.dx : keyboard.dx();
    const dy = !active || typing ? 0 : stickMoving ? stick.dy() : padActive ? pad.dy : keyboard.dy();
    if (active && shouldSendInput(dx, dy, lastDx, lastDy) && now - lastSent >= 50) {
      const seq = client.sendInput(dx, dy);
      if (seq !== undefined) {
        if (!noPredict) predictor.onSent(seq, dx, dy, now);
        sentAt.set(seq, now);
        if (sentAt.size > 64) sentAt.delete(sentAt.keys().next().value!);
      }
      lastSent = now;
      lastDx = dx;
      lastDy = dy;
    }
    // In ?nopredict the local hero is drawn from the latest snapshot, not the
    // 100 ms interpolation target, so an acknowledged input is visible on the
    // next frame and the latency sample matches what the player saw.
    const mineNow = last?.players.find((pl) => pl.id === me);
    renderer?.update(now, me, noPredict ? (mineNow ? { x: mineNow.x, y: mineNow.y } : undefined) : predictor.advance(now));
    if (renderer) {
      for (const event of renderer.takeEvents()) {
        if (event.type === "hit") audio.play("hit");
        else if (event.type === "kill") audio.play("kill");
      }
    }
    if (pendingVisualAt !== undefined) {
      // A sample spanning a backgrounded tab is not a rendered wait.
      if (now - pendingVisualAt < 2000) {
        latencySamples.push(now - pendingVisualAt);
        if (latencySamples.length > 300) latencySamples.shift();
      }
      pendingVisualAt = undefined;
    }
    if (!readyReported && entered) {
      readyReported = true;
      platform.ready(); // first playable frame drawn; the adapter forwards once
    }
    if (debugEnabled) {
      const mine = last?.players.find((p) => p.id === me);
      const hp = mine ? ` · hp ${mine.hp}/${mine.maxHp}` : "";
      const player = platform.player();
      const who = player.signedIn ? (player.handle ?? player.id ?? "player") : "guest";
      const counts = predictor.counters;
      const rollback =
        counts.frames > 0
          ? ` · rollback ${Math.round((counts.corrections / counts.frames) * 100)}% (${counts.corrections}/${counts.frames} frames, ${counts.reconciles} reconciles)`
          : "";
      const latP95 = percentile(latencySamples, 0.95);
      const latency = noPredict ? ` · lat p95 ${latP95 === undefined ? "--" : `${latP95.toFixed(0)}ms (${latencySamples.length})`}` : "";
      ui.setDebug(
        `${status || (me ? "online" : "connecting…")} · ${room ? `${room.kind} ${room.id}` : "no room"} · ${characterName || "no character"}${hp} · ${who}${webglFailed ? " · no 3D view" : ""}${hostPaused ? " · host-paused" : ""}${lastRtt !== undefined ? ` · rtt ${lastRtt}ms` : ""}${rollback}${latency}`,
      );
    }
  } catch (error) {
    const at = Number.isFinite(now) ? now : performance.now();
    if (at - lastFrameErrorAt >= 1000) {
      lastFrameErrorAt = at;
      console.error(`frame failed: ${String(error)}`);
    }
  }
}
frameHandle = requestAnimationFrame(frame);

const onResize = (): void => renderer?.resize(canvas);
window.addEventListener("resize", onResize, { signal: teardown.signal });

// Hot reload replaces this module: release the socket and GPU resources
// instead of leaking one set per reload.
import.meta.hot?.dispose(() => {
  disposed = true;
  cancelAnimationFrame(frameHandle);
  teardown.abort();
  offPause();
  offMute();
  offPlayer();
  audio.dispose();
  ui.dispose();
  keyboard.dispose();
  stick.dispose();
  client.stop();
  renderer?.dispose();
});
