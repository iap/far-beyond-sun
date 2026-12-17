import { createPlatform } from "@far-beyond-the-sun/opengame";
import { ATTACK_RANGE, type RoomInfo } from "@far-beyond-the-sun/engine";
import { RoomClient, type RoomSnapshot } from "./net";
import { LocalPredictor } from "./predict";
import { ArenaRenderer } from "./renderer";
import { GamepadInput, Keyboard, PointerStick, shouldSendInput } from "./input";

const canvas = document.querySelector<HTMLCanvasElement>("#view")!;
const hud = document.querySelector<HTMLDivElement>("#hud")!;
const chatlog = document.querySelector<HTMLDivElement>("#chatlog")!;
const chatForm = document.querySelector<HTMLFormElement>("#chat-form")!;
const chatInput = document.querySelector<HTMLInputElement>("#chat-input")!;
const groupButton = document.querySelector<HTMLButtonElement>("#group")!;
const invitesEl = document.querySelector<HTMLDivElement>("#invites")!;
const targetSelect = document.querySelector<HTMLSelectElement>("#target")!;
const launchButton = document.querySelector<HTMLButtonElement>("#launch")!;
const dungeonButton = document.querySelector<HTMLButtonElement>("#launch-dungeon")!;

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
/** The newest authoritative snapshot: attack targeting and the hp readout. */
let last: RoomSnapshot | undefined;

// WebGL has no fallback in three (r187 is WebGL2-only): a construction
// failure must degrade to a readable HUD note with chat/network alive,
// never abort the module to a blank canvas.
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
 * without the variable returns undefined so misconfiguration is visible in
 * the HUD instead of retrying a wrong host (the game host) forever.
 */
function wsUrl(): string | undefined {
  const configured = import.meta.env.VITE_WS_URL as string | undefined;
  if (configured) return configured;
  if (import.meta.env.PROD) return undefined;
  const scheme = location.protocol === "https:" ? "wss" : "ws";
  return `${scheme}://${location.hostname || "localhost"}:8787`;
}

function log(line: string): void {
  const el = document.createElement("div");
  el.textContent = line;
  chatlog.append(el);
  while (chatlog.childElementCount > 50) chatlog.firstElementChild?.remove();
  chatlog.scrollTop = chatlog.scrollHeight;
}

/** Reflect the current room: who can be invited, and every invite waiting for an answer. */
function updateControls(): void {
  const others = room?.players.filter((p) => p !== me) ?? [];
  const selected = targetSelect.value;
  targetSelect.replaceChildren(...others.map((id) => new Option(id, id)));
  if (others.includes(selected)) targetSelect.value = selected;
  groupButton.disabled = others.length === 0;

  const invites = room?.invites.filter((i) => i.to === me) ?? [];
  invitesEl.replaceChildren(
    ...invites.flatMap((invite) => {
      const accept = document.createElement("button");
      accept.textContent = `Accept ${invite.from}`;
      accept.addEventListener("click", () => client.sendGroupAccept(invite.from));
      const decline = document.createElement("button");
      decline.textContent = `Decline ${invite.from}`;
      decline.addEventListener("click", () => client.sendGroupDecline(invite.from));
      return [accept, decline];
    }),
  );
}

const url = wsUrl();
if (!url) status = "misconfigured: VITE_WS_URL was not set at build time";
const client = new RoomClient(url ?? "ws://127.0.0.1:8787", {
  onWelcome(session, character) {
    me = session.playerId;
    characterName = `${character.name} lv${character.level}`;
    status = "";
    predictor.reset();
    predictorRoomId = undefined;
    renderer?.reset(); // never interpolate across a reconnect gap, same room or not
  },
  onRoom(next, snapshot) {
    room = next;
    last = snapshot;
    if (next.id !== predictorRoomId) {
      predictor.reset();
      predictorRoomId = next.id;
    }
    renderer?.setRoom(next);
    renderer?.push(snapshot);
    updateControls();
    log(`-- ${next.kind} ${next.id} · ${next.players.length} player(s) --`);
  },
  onSnapshot(snapshot) {
    last = snapshot;
    renderer?.push(snapshot);
    if (me) {
      const mine = snapshot.players.find((p) => p.id === me);
      // ack may be absent on room snapshots ({}): only reconcile when the
      // server actually acknowledged inputs in this snapshot.
      if (mine && me in snapshot.ack) predictor.onSnapshot(mine.x, mine.y, snapshot.ack[me], snapshot.receivedAt);
    }
  },
  onChat(message) {
    log(`${message.from}: ${message.text}`);
  },
  onResult(result) {
    characterName = `${result.character.name} lv${result.character.level}`;
    log(`result: ${result.won ? "won" : "lost"} ${result.activity} · +${result.xp} xp · score ${result.score}`);
  },
  onStatus(next) {
    status = next;
  },
});
if (url) client.connect();

chatForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const text = chatInput.value.trim();
  if (text) client.sendChat(text);
  chatInput.value = "";
});
groupButton.addEventListener("click", () => {
  if (targetSelect.value) client.sendGroup(targetSelect.value);
});
launchButton.addEventListener("click", () => client.sendLaunch("spar"));
dungeonButton.addEventListener("click", () => client.sendLaunch("dungeon"));

// Space strikes the nearest enemy: the server decides whether it lands.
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

let lastSent = 0;
let lastDx = 0;
let lastDy = 0;

// Host pause/mute (OpenGame poster, tab switch): this is a shared online room,
// so pause stops only our own input — rendering and incoming snapshots carry
// on, and local loading is never gated on resume. No audio exists yet; the
// mute flag is surfaced in the HUD so a future sound path gates on it.
let hostPaused = false;
let hostMuted = false;
platform.onPause((paused) => {
  hostPaused = paused;
  if (paused) {
    // Stop at the source. The server keeps the last direction while we are
    // paused (tab-hidden is a pause), so without an explicit release the
    // character walks on unattended — scoring beacon ticks AFK — and both
    // server and predictor keep integrating it. Send (0,0) now and feed it
    // to the predictor like any other sent input; when it cannot be sent
    // (reconnecting) the predictor is still stopped locally.
    const now = performance.now();
    const seq = client.sendInput(0, 0);
    if (seq !== undefined) predictor.onSent(seq, 0, 0, now);
    predictor.stop(now);
    keyboard.clear();
    stick.release();
  }
  // Both transitions forget the last direction: on resume a still-held key
  // resends once, cleanly; a key released while paused needs nothing (the
  // pause release above already stopped the character).
  lastDx = 0;
  lastDy = 0;
  lastSent = 0;
});
platform.onMute((muted) => {
  hostMuted = muted;
});

let lastHudText = "";

function frame(now: number): void {
  // Schedule the next frame first: one exception anywhere below must never
  // freeze the loop permanently (that was a screen-of-death failure mode).
  requestAnimationFrame(frame);
  try {
    // Any focused form control owns the keyboard: arrows in the target select
    // must not also move the character.
    const focus = document.activeElement;
    const typing = focus instanceof HTMLInputElement || focus instanceof HTMLSelectElement || focus instanceof HTMLTextAreaElement;
    // Priority: a held pointer stick, then a deflected gamepad, then keys.
    const pad = gamepad.poll();
    const padActive = pad.dx !== 0 || pad.dy !== 0;
    const dx = typing ? 0 : stick.active() ? stick.dx() : padActive ? pad.dx : keyboard.dx();
    const dy = typing ? 0 : stick.active() ? stick.dy() : padActive ? pad.dy : keyboard.dy();
    if (!hostPaused && shouldSendInput(dx, dy, lastDx, lastDy) && now - lastSent >= 50) {
      const seq = client.sendInput(dx, dy);
      if (seq !== undefined) predictor.onSent(seq, dx, dy, now);
      lastSent = now;
      lastDx = dx;
      lastDy = dy;
    }
    renderer?.update(now, me, predictor.advance(now));
    platform.ready(); // first playable frame drawn; the adapter forwards once
    const player = platform.player();
    const who = player.signedIn ? (player.handle ?? player.id ?? "player") : "guest";
    const mine = last?.players.find((p) => p.id === me);
    const hp = mine ? ` · hp ${mine.hp}/${mine.maxHp}` : "";
    const hudText = `${status || (me ? "online" : "connecting…")} · ${room ? `${room.kind} ${room.id}` : "no room"} · ${characterName || "no character"}${hp} · ${who}${webglFailed ? " · no 3D view (WebGL unavailable)" : ""}${hostPaused ? " · paused" : ""}${hostMuted ? " · muted" : ""}`;
    if (hudText !== lastHudText) {
      hud.textContent = hudText;
      lastHudText = hudText;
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
