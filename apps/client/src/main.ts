import { createPlatform } from "@far-beyond-the-sun/opengame";
import { ATTACK_RANGE, TICK_HZ, type RoomInfo } from "@far-beyond-the-sun/engine";
import { RoomClient, type RoomSnapshot } from "./net";
import { LocalPredictor, percentile } from "./predict";
import { ArenaRenderer } from "./renderer";
import { GamepadInput, Keyboard, PointerStick, shouldSendInput } from "./input";
import { Ui, isDisconnectStatus } from "./ui";
import { objectiveFor, inBeacon } from "./objective";
import { inputAllowed, intentFor, isTextEntry, nextZoom, ownsSpace, shouldAttack } from "./controls";

const canvas = document.querySelector<HTMLCanvasElement>("#view")!;
const params = new URLSearchParams(location.search);
const debugEnabled = params.has("debug");
/** Without prediction the local hero renders from the snapshot: measure the real latency. */
const noPredict = params.has("nopredict");
/** Every window listener this module adds; hot reload aborts them all. */
const teardown = new AbortController();

const platform = createPlatform();
// Start the handshake now (identity arrives during load) but never block the
// first frame on it: the adapter subscribes synchronously, then resolves.
void platform.init();

// The renderer and the frame loop start before any network call: OpenGame's
// review sandbox has no internet and the first frame must still draw.
let renderer: ArenaRenderer | undefined;
const keyboard = new Keyboard(window, document);
// Virtual stick on the game view: touch or mouse drag, no hardware needed.
const stick = new PointerStick(canvas, window, document);
const gamepad = new GamepadInput();
const predictor = new LocalPredictor();
let predictorRoomId: string | undefined;
let me: string | undefined;
let characterName = "";
let status = "";
let room: RoomInfo | undefined;
let entered = false;
/** The session was taken by another tab: the server will not accept this one back. */
let sessionReplaced = false;
/** The newest authoritative snapshot: attack targeting and the hp readout. */
let last: RoomSnapshot | undefined;
/** Input-to-visual samples (ms): send time of an acked input to the frame that renders it. */
const latencySamples: number[] = [];
/** Sent time of the newest acknowledged input, consumed by the next frame. */
let pendingVisualAt: number | undefined;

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
    entered = true;
    ui.enterGame();
    ui.setScreen(room?.kind === "activity" ? "activity" : "hub");
    // A host pause held while the title was up could not open the dialog;
    // now that there is a game to pause, show it instead of freezing silently.
    if (hostPaused) ui.openPause();
    syncHud();
  },
  retry: () => location.reload(),
  invite: (target) => client.sendGroup(target),
  launch: (activity) => client.sendLaunch(activity),
  accept: (from) => client.sendGroupAccept(from),
  decline: (from) => client.sendGroupDecline(from),
  chat: (text) => client.sendChat(text),
  resume: () => {
    // A host pause outlives the dialog: Resume cannot unpause it, so keep the
    // dialog open with the explanation instead of hiding a still-paused game.
    if (hostPaused) {
      ui.setPauseMessage(PAUSE_MESSAGE_HOST);
      ui.openPause();
      return;
    }
    if (ui.isPauseOpen()) ui.closePause();
    lastDx = 0;
    lastDy = 0;
    lastSent = 0;
  },
  toggleHud: () => ui.toggleHud(),
  dismissResult: () => {
    // The server already returned the players to the hub; nothing to undo.
    // If the host paused while the result dialog was up, openPause was blocked
    // by it; now that the dialog is gone, show the pause instead of freezing.
    if (hostPaused) ui.openPause();
  },
});

/**
 * Recompute the HUD from state; cheap no-ops when nothing changed. The clock
 * lives in the objective strip (top centre), not in the room label.
 */
function syncHud(): void {
  const place = room?.kind === "activity" ? (room.activity ?? "Activity") : room ? "The Hub" : "connecting…";
  ui.setIdentity(characterName || me || "", status ? `${place} · ${status}` : place);
  const mine = last?.players.find((p) => p.id === me);
  // Client-side only: whether the local hero stands in the beacon (spar).
  const beaconState = inBeacon(mine, room?.beacon);
  ui.setObjective(
    objectiveFor({
      activity: room?.activity,
      endsAtTick: room?.endsAtTick,
      tick: last?.tick,
      hz: TICK_HZ,
      inBeacon: beaconState,
      enemies: last?.enemies ?? [],
    }),
  );
}

const client = new RoomClient(url ?? "ws://127.0.0.1:8787", {
  onWelcome(session, character) {
    me = session.playerId;
    characterName = `${character.name} lv${character.level}`;
    status = "";
    sessionReplaced = false;
    ui.setSessionReplaced(false);
    predictor.reset();
    predictorRoomId = undefined;
    renderer?.reset(); // never interpolate across a reconnect gap, same room or not
    const player = platform.player();
    ui.setTitleStatus(player.signedIn ? `@${player.handle ?? player.id ?? "player"}` : "connected", true);
    syncHud();
  },
  onRoom(next, snapshot) {
    room = next;
    last = snapshot;
    if (next.id !== predictorRoomId) {
      predictor.reset();
      predictorRoomId = next.id;
      // A status belongs to the room that raised it: a transient 'error:
      // bad_input' from a dungeon must not follow the player back to the hub.
      // Fatal ones (protocol mismatch, a replaced session) end the socket, so
      // no room change can arrive afterwards to clear them.
      status = "";
      // The server resends this room's chat history on join; the last room's
      // lines would otherwise sit above it.
      ui.clearChat();
    }
    renderer?.setRoom(next);
    renderer?.push(snapshot);
    if (entered) ui.setScreen(next.kind === "activity" ? "activity" : "hub");
    ui.setTargets(next.players.filter((p) => p !== me));
    ui.setInvites(next.invites, me);
    ui.setGroup(next.groups, me);
    ui.setHp(undefined); // the room message carries no ack; hp waits for a snapshot
    syncHud();
  },
  onSnapshot(snapshot) {
    last = snapshot;
    renderer?.push(snapshot);
    if (me) {
      const mine = snapshot.players.find((p) => p.id === me);
      ui.setHp(mine);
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
          if (noPredict) pendingVisualAt = sent;
          for (const seq of sentAt.keys()) if (seq <= snapshot.ack[me]) sentAt.delete(seq);
        }
      }
    }
    syncHud(); // clock
  },
  onChat(message) {
    ui.addChat(message, me);
  },
  onResult(result) {
    characterName = `${result.character.name} lv${result.character.level}`;
    ui.showResult(result);
    syncHud();
  },
  onStatus(next) {
    status = next;
    if (next === "error: session_replaced") sessionReplaced = true;
    // A socket that is gone (or a session that is gone for good) must not keep
    // sending movement or sliding the local hero while the UI says otherwise.
    if (isDisconnectStatus(next) || sessionReplaced) {
      releaseInput();
      predictor.stop(performance.now());
    }
    ui.setSessionReplaced(sessionReplaced);
    ui.setTitleStatus(next, me !== undefined);
    syncHud();
  },
});
if (url) client.connect();
ui.setTitleStatus(status || "connecting…", false);

/** Attack, zoom and pause share one intent map (controls.ts). */
let attackHeld = false;
let lastAttackAt = Number.NEGATIVE_INFINITY;

/** One melee swing at the nearest enemy in range; the server decides if it lands. */
function tryAttack(now: number): void {
  if (!shouldAttack(attackHeld, now, lastAttackAt)) return;
  const mine = last?.players.find((p) => p.id === me);
  if (!mine) return;
  let target: string | undefined;
  let nearest = Number.POSITIVE_INFINITY;
  for (const enemy of last?.enemies ?? []) {
    const distance = Math.hypot(enemy.x - mine.x, enemy.y - mine.y);
    if (distance < nearest) {
      nearest = distance;
      target = enemy.id;
    }
  }
  if (target === undefined || nearest > ATTACK_RANGE) return;
  client.sendAttack(target);
  lastAttackAt = now;
}

function zoomBy(wheelDeltaY: number): void {
  renderer?.setZoom(nextZoom(renderer.zoomLevel(), wheelDeltaY));
}

window.addEventListener(
  "keydown",
  (event) => {
    // Before Enter the title owns the keyboard (and Space still activates Play).
    if (!entered) return;
    const intent = intentFor(event.key);
    if (!intent) return;
    if (intent === "attack") {
      if (ownsSpace(document.activeElement?.tagName)) return;
      attackHeld = true; // held, not repeated: the frame loop polls it on the cooldown
      event.preventDefault();
      return;
    }
    if (event.repeat) return; // discrete intents fire once per press
    if (intent === "zoomIn" || intent === "zoomOut") {
      if (isTextEntry(document.activeElement?.tagName)) return;
      zoomBy(intent === "zoomIn" ? -1 : 1);
      event.preventDefault();
    } else if (intent === "pause") {
      if (isTextEntry(document.activeElement?.tagName)) return;
      event.preventDefault();
      if (ui.isPauseOpen()) {
        if (hostPaused) {
          ui.setPauseMessage(PAUSE_MESSAGE_HOST);
          return;
        }
        ui.closePause();
      } else {
        ui.openPause();
        releaseInput();
      }
    }
    // skill1-4 are reserved: the engine has one ability today.
  },
  { signal: teardown.signal },
);
window.addEventListener(
  "keyup",
  (event) => {
    if (intentFor(event.key) === "attack") attackHeld = false;
  },
  { signal: teardown.signal },
);
// Mouse: hold left to attack, wheel to zoom. The stick is touch/pen only.
canvas.addEventListener(
  "pointerdown",
  (event) => {
    if (!entered || event.pointerType !== "mouse" || event.button !== 0) return;
    attackHeld = true;
  },
  { signal: teardown.signal },
);
for (const type of ["pointerup", "pointercancel", "pointerleave"] as const) {
  canvas.addEventListener(type, () => (attackHeld = false), { signal: teardown.signal });
}
canvas.addEventListener(
  "wheel",
  (event) => {
    if (isTextEntry(document.activeElement?.tagName)) return;
    event.preventDefault();
    zoomBy(event.deltaY);
  },
  { passive: false, signal: teardown.signal },
);
window.addEventListener(
  "blur",
  () => {
    attackHeld = false;
    releaseInput();
  },
  { signal: teardown.signal },
);

let lastSent = 0;
let lastDx = 0;
let lastDy = 0;
/** Send time per input seq, to read the round-trip in ?debug (bounded). */
const sentAt = new Map<number, number>();
let lastRtt: number | undefined;

/**
 * Stop at the source. The server keeps the last direction while we are paused
 * (tab-hidden is a pause), so without an explicit release the character walks
 * on unattended — scoring beacon ticks AFK. Send (0,0) and feed it to the
 * predictor like any other sent input; when it cannot be sent (reconnecting)
 * the predictor is still stopped locally.
 */
function releaseInput(): void {
  const now = performance.now();
  const seq = client.sendInput(0, 0);
  if (seq !== undefined && !noPredict) predictor.onSent(seq, 0, 0, now);
  if (!noPredict) predictor.stop(now);
  keyboard.clear();
  stick.release();
  attackHeld = false;
  // On resume a still-held key resends once, cleanly.
  lastDx = 0;
  lastDy = 0;
  lastSent = 0;
}

// Host pause/mute (OpenGame poster, tab switch): the shared world keeps
// running; pause stops only our own input and shows the pause dialog.
let hostPaused = false;
const PAUSE_MESSAGE_DEFAULT = "The world keeps running.";
const PAUSE_MESSAGE_HOST = "Paused by the host. The world keeps running.";
const offPause = platform.onPause((paused) => {
  hostPaused = paused;
  ui.setPauseLocked(paused);
  ui.setPauseMessage(paused ? PAUSE_MESSAGE_HOST : PAUSE_MESSAGE_DEFAULT);
  if (paused) {
    releaseInput();
    ui.openPause();
  } else {
    ui.closePause();
  }
});
const offMute = platform.onMute((muted) => {
  if (muted) syncHud();
});

let frameHandle = 0;
let disposed = false;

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
    const typing = isTextEntry(focus?.tagName);
    // Priority: a held pointer stick, then a deflected gamepad, then keys.
    const pad = gamepad.poll();
    const padActive = pad.dx !== 0 || pad.dy !== 0;
    const dx = typing || !active ? 0 : stick.active() ? stick.dx() : padActive ? pad.dx : keyboard.dx();
    const dy = typing || !active ? 0 : stick.active() ? stick.dy() : padActive ? pad.dy : keyboard.dy();
    const mineNow = last?.players.find((p) => p.id === me);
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
    if (active) tryAttack(now);
    // In ?nopredict the local hero is drawn from the latest snapshot, not the
    // 100 ms interpolation target, so an acknowledged input is visible on the
    // next frame and the latency sample matches what the player saw.
    renderer?.update(now, me, noPredict ? (mineNow ? { x: mineNow.x, y: mineNow.y } : undefined) : predictor.advance(now));
    if (pendingVisualAt !== undefined) {
      // A sample spanning a backgrounded tab is not a rendered wait.
      if (now - pendingVisualAt < 2000) {
        latencySamples.push(now - pendingVisualAt);
        if (latencySamples.length > 300) latencySamples.shift();
      }
      pendingVisualAt = undefined;
    }
    platform.ready(); // first playable frame drawn; the adapter forwards once
    if (debugEnabled) {
      const mine = last?.players.find((p) => p.id === me);
      const hp = mine ? ` · hp ${mine.hp}/${mine.maxHp}` : "";
      const player = platform.player();
      const who = player.signedIn ? (player.handle ?? player.id ?? "player") : "guest";
      // Kill criterion 2: the rollback share is over FRAMES (20 Hz snapshots
      // against rAF), and the latency p95 is the no-prediction branch.
      const rb = predictor.stats();
      const rbPct = rb.frames === 0 ? "0.0" : ((rb.rollbacks / rb.frames) * 100).toFixed(1);
      const latP95 = percentile(latencySamples, 0.95);
      ui.setDebug(
        `${status || (me ? "online" : "connecting…")} · ${room ? `${room.kind} ${room.id}` : "no room"} · ${characterName || "no character"}${hp} · ${who}${webglFailed ? " · no 3D view" : ""}${hostPaused ? " · host-paused" : ""}${lastRtt !== undefined ? ` · rtt ${lastRtt}ms` : ""}${noPredict ? " · nopredict" : ""} · rb ${rb.rollbacks}/${rb.frames} frames (${rbPct}%) · max rb ${rb.maxCorrection.toFixed(1)}u · lat p95 ${latP95 === undefined ? "--" : `${latP95.toFixed(0)}ms (${latencySamples.length})`}`,
      );
    }
  } catch (error) {
    console.error(`frame failed: ${String(error)}`);
  }
}
frameHandle = requestAnimationFrame(frame);

const onResize = (): void => renderer?.resize(canvas);
window.addEventListener("resize", onResize, { signal: teardown.signal });

// Hot reload replaces this module: stop the loop and release every listener,
// socket and GPU resource instead of leaking one set per reload.
import.meta.hot?.dispose(() => {
  disposed = true;
  cancelAnimationFrame(frameHandle);
  teardown.abort();
  offPause();
  offMute();
  ui.dispose();
  keyboard.dispose();
  stick.dispose();
  client.stop();
  renderer?.dispose();
});
