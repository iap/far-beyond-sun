import { createPlatform } from "@far-beyond-the-sun/opengame";
import { RoomClient } from "./net";
import { ArenaRenderer } from "./renderer";
import { Keyboard } from "./input";

const canvas = document.querySelector<HTMLCanvasElement>("#view")!;
const hud = document.querySelector<HTMLDivElement>("#hud")!;

const platform = createPlatform();
void platform.init();

// The renderer and the frame loop start before any network call: OpenGame's
// review sandbox has no internet and the first frame must still draw.
const renderer = new ArenaRenderer(canvas);
const keyboard = new Keyboard(window);
let me: string | undefined;
let characterName = "";
let status = "";

function wsUrl(): string {
  const configured = import.meta.env.VITE_WS_URL as string | undefined;
  if (configured) return configured;
  const scheme = location.protocol === "https:" ? "wss" : "ws";
  return `${scheme}://${location.hostname || "localhost"}:8787`;
}

const client = new RoomClient(wsUrl(), {
  onWelcome(session, character) {
    me = session.playerId;
    characterName = `${character.name} lv${character.level}`;
    status = "";
  },
  onSnapshot(snapshot) {
    renderer.push(snapshot);
  },
  onStatus(next) {
    status = next;
  },
});
client.connect();

let lastSent = 0;
let lastDx = 0;
let lastDy = 0;
function frame(now: number): void {
  const dx = keyboard.dx();
  const dy = keyboard.dy();
  // Send on change too: releasing every key must reach the server, or the
  // player keeps moving with the last direction.
  const changed = dx !== lastDx || dy !== lastDy;
  if ((changed || dx !== 0 || dy !== 0) && now - lastSent >= 50) {
    client.sendInput(dx, dy);
    lastSent = now;
    lastDx = dx;
    lastDy = dy;
  }
  renderer.update(now, me);
  const player = platform.player();
  const who = player.signedIn ? (player.handle ?? player.id ?? "player") : "guest";
  hud.textContent = `${status || (me ? "online" : "connecting…")} · ${characterName || "no character"} · ${who}`;
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);

window.addEventListener("resize", () => renderer.resize(canvas));
