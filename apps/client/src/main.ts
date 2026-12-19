import { createPlatform } from "@far-beyond-the-sun/opengame";
import { ATTACK_COOLDOWN_TICKS, ATTACK_RANGE, TICK_HZ, type RoomInfo } from "@far-beyond-the-sun/engine";
import { RoomClient, type RoomSnapshot } from "./net";
import { LocalPredictor } from "./predict";
import { ArenaRenderer } from "./renderer";
import { GamepadInput, Keyboard, PointerStick, chaseStep, shouldSendInput } from "./input";
import { Ui } from "./ui";

const canvas = document.querySelector<HTMLCanvasElement>("#view")!;

const platform = createPlatform();
// Start the handshake now (identity arrives during load) but never block the
// first frame on it: the adapter subscribes synchronously, then resolves.
void platform.init();

// The renderer and the frame loop start before any network call: OpenGame's
// review sandbox has no internet and the first frame must still draw.
let renderer: ArenaRenderer | undefined;
const keyboard = new Keyboard(window, document);
// Virtual stick on the game view: touch or mouse drag, no hardware needed.
// A tap (no drag) picks the creature under the pointer to chase and strike.
let chaseTarget: string | undefined;
let nextChaseAttackAt = 0;
const stick = new PointerStick(canvas, window, document, (x, y) => {
  chaseTarget = renderer?.enemyAt(x, y);
  nextChaseAttackAt = 0;
});
const gamepad = new GamepadInput();
const predictor = new LocalPredictor();
let predictorRoomId: string | undefined;
let me: string | undefined;
let characterName = "";
let characterBaseName = "";
let characterLevel = 0;
let status = "";
let room: RoomInfo | undefined;
let entered = false;
/** The newest authoritative snapshot: attack targeting and the hp readout. */
let last: RoomSnapshot | undefined;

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
    ui.setScreen(room?.kind === "area" ? "area" : "hub");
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
    if (ui.isPauseOpen()) ui.closePause();
    lastDx = 0;
    lastDy = 0;
    lastSent = 0;
  },
  toggleHud: () => ui.toggleHud(),
});

/** Recompute the two HUD fields from state; cheap no-ops when nothing changed. */
function syncHud(): void {
  const place = room?.kind === "area" ? "The Field" : room ? "The Hub" : "connecting…";
  ui.setIdentity(characterName || me || "", status ? `${place} · ${status}` : place);
}

const client = new RoomClient(url ?? "ws://127.0.0.1:8787", {
  onWelcome(session, character) {
    me = session.playerId;
    characterBaseName = character.name;
    characterLevel = character.level;
    characterName = `${character.name} lv${character.level}`;
    status = "";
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
      // ack may be absent on room snapshots ({}): only reconcile when the
      // server actually acknowledged inputs in this snapshot.
      if (mine && me in snapshot.ack) {
        predictor.onSnapshot(mine.x, mine.y, snapshot.ack[me], snapshot.receivedAt);
        const sent = sentAt.get(snapshot.ack[me]);
        if (sent !== undefined) {
          lastRtt = Math.round(snapshot.receivedAt - sent);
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
    syncHud();
  },
  onStatus(next) {
    status = next;
    ui.setTitleStatus(next, me !== undefined);
    syncHud();
  },
});
if (url) client.connect();
ui.setTitleStatus(status || "connecting…", false);

/** Space strikes the nearest enemy: the server decides whether it lands. */
window.addEventListener("keydown", (event) => {
  if (event.key !== " ") return;
  const focus = document.activeElement;
  if (focus instanceof HTMLInputElement || focus instanceof HTMLSelectElement || focus instanceof HTMLTextAreaElement || focus instanceof HTMLButtonElement) {
    return;
  }
  event.preventDefault();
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
  if (target !== undefined && nearest <= ATTACK_RANGE) client.sendAttack(target);
});

/** P toggles the pause dialog (Escape closes it natively through the dialog). */
window.addEventListener("keydown", (event) => {
  if (event.key.toLowerCase() !== "p" || event.repeat) return;
  const focus = document.activeElement;
  if (focus instanceof HTMLInputElement || focus instanceof HTMLSelectElement || focus instanceof HTMLTextAreaElement) return;
  event.preventDefault();
  if (ui.isPauseOpen()) ui.closePause();
  else {
    ui.openPause();
    releaseInput();
  }
});

/** Enter opens chat from play; a focused control or modal keeps the key. */
window.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" || event.repeat) return;
  const focus = document.activeElement;
  if (focus instanceof HTMLInputElement || focus instanceof HTMLSelectElement || focus instanceof HTMLTextAreaElement || focus instanceof HTMLButtonElement) {
    return;
  }
  if (ui.isModalOpen()) return;
  if (ui.focusChat()) event.preventDefault();
});

let lastSent = 0;
let lastDx = 0;
let lastDy = 0;
/** Send time per input seq, to read the round-trip in ?debug (bounded). */
const sentAt = new Map<number, number>();
let lastRtt: number | undefined;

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
  if (seq !== undefined) predictor.onSent(seq, 0, 0, now);
  predictor.stop(now);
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
platform.onPause((paused) => {
  hostPaused = paused;
  if (paused) {
    releaseInput();
    ui.openPause();
  } else {
    ui.closePause();
  }
});
platform.onMute((muted) => {
  if (muted) syncHud();
});

const debugEnabled = new URLSearchParams(location.search).has("debug");

function frame(now: number): void {
  // Schedule the next frame first: one exception anywhere below must never
  // freeze the loop permanently.
  requestAnimationFrame(frame);
  try {
    const paused = hostPaused || ui.isPauseOpen();
    // Any focused form control owns the keyboard: arrows in the target select
    // must not also move the character.
    const focus = document.activeElement;
    const typing = focus instanceof HTMLInputElement || focus instanceof HTMLSelectElement || focus instanceof HTMLTextAreaElement;
    // Priority: a held pointer stick, then a deflected gamepad, then keys.
    const pad = gamepad.poll();
    const padActive = pad.dx !== 0 || pad.dy !== 0;
    let dx = typing || paused ? 0 : stick.active() ? stick.dx() : padActive ? pad.dx : keyboard.dx();
    let dy = typing || paused ? 0 : stick.active() ? stick.dy() : padActive ? pad.dy : keyboard.dy();
    // A tapped creature is chased until it is in reach, then struck; any
    // manual direction takes over and ends the chase.
    if (dx !== 0 || dy !== 0) chaseTarget = undefined;
    else if (chaseTarget !== undefined && !paused) {
      const target = last?.enemies.find((e) => e.id === chaseTarget);
      const mine = last?.players.find((p) => p.id === me);
      if (!target || !mine) chaseTarget = undefined;
      else {
        const step = chaseStep(mine, target, ATTACK_RANGE * 0.9);
        dx = step.dx;
        dy = step.dy;
        if (step.inRange && now >= nextChaseAttackAt) {
          client.sendAttack(chaseTarget);
          nextChaseAttackAt = now + (ATTACK_COOLDOWN_TICKS / TICK_HZ) * 1000;
        }
      }
    }
    if (!paused && shouldSendInput(dx, dy, lastDx, lastDy) && now - lastSent >= 50) {
      const seq = client.sendInput(dx, dy);
      if (seq !== undefined) {
        predictor.onSent(seq, dx, dy, now);
        sentAt.set(seq, now);
        if (sentAt.size > 64) sentAt.delete(sentAt.keys().next().value!);
      }
      lastSent = now;
      lastDx = dx;
      lastDy = dy;
    }
    renderer?.update(now, me, predictor.advance(now));
    platform.ready(); // first playable frame drawn; the adapter forwards once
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
      ui.setDebug(
        `${status || (me ? "online" : "connecting…")} · ${room ? `${room.kind} ${room.id}` : "no room"} · ${characterName || "no character"}${hp} · ${who}${webglFailed ? " · no 3D view" : ""}${hostPaused ? " · host-paused" : ""}${lastRtt !== undefined ? ` · rtt ${lastRtt}ms` : ""}${rollback}`,
      );
    }
  } catch (error) {
    console.error(`frame failed: ${String(error)}`);
  }
}
requestAnimationFrame(frame);

const onResize = (): void => renderer?.resize(canvas);
window.addEventListener("resize", onResize);

// Hot reload replaces this module: release the socket and GPU resources
// instead of leaking one set per reload.
import.meta.hot?.dispose(() => {
  window.removeEventListener("resize", onResize);
  client.stop();
  renderer?.dispose();
});
