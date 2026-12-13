import "./style.css";
import { og } from "@opengamehq/sdk";
import { HEROES, ITEMS, ITEM_MAP, type HeroDef } from "./sim/defs";
import {
  CORE_POS,
  WORLD,
  atBase,
  buyItem,
  castAbility,
  cmdAttack,
  cmdAttackMove,
  cmdMove,
  cmdRecall,
  cmdStop,
  computePlayerScore,
  createWorld,
  findEnt,
  isInvulnerable,
  sellItem,
  stepWorld,
  type Ent,
  type GameEvent,
  type World,
} from "./sim/sim";
import { GameRenderer } from "./render/renderer";
import { SoundEngine } from "./audio";

type Screen = "loading" | "menu" | "select" | "playing" | "paused" | "ended";

const $ = (id: string) => document.getElementById(id)!;
const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);
const fmtTime = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

const ITEM_ICON: Record<string, string> = {
  spark: "⚔️",
  plating: "🛡️",
  lens: "🔍",
  chain: "⛓️",
  vital: "🔋",
  boots: "👢",
  "overclock-blade": "⚡",
  "aegis-core": "🔰",
  "photon-cannon": "🔆",
  "rift-lens": "🌀",
  juggernaut: "🏭",
  "phantom-boots": "👟",
  "trinity-chip": "💠",
};
const ABILITY_ICON: Record<string, string> = {
  bolt: "⚡",
  novaPoint: "💥",
  novaSelf: "◎",
  dash: "➤",
  blink: "✦",
  stealth: "👻",
  shieldSelf: "🛡️",
  shieldAlly: "🛡️",
  healAlly: "✚",
  healSelf: "✚",
  steroid: "🚀",
  trap: "⌖",
  drone: "🤖",
  beam: "☄️",
  barrage: "✸",
  mortar: "💣",
  restoreAll: "✚",
  execute: "⚔️",
};

interface Records {
  wins: number;
  losses: number;
  best: number;
}
function loadRecords(): Records {
  try {
    return { wins: 0, losses: 0, best: 0, ...JSON.parse(localStorage.getItem("chipwar_records_v1") ?? "{}") };
  } catch {
    return { wins: 0, losses: 0, best: 0 };
  }
}
function saveRecords(r: Records): void {
  try {
    localStorage.setItem("chipwar_records_v1", JSON.stringify(r));
  } catch {
    /* private mode */
  }
}

const sound = new SoundEngine();
const renderer = new GameRenderer();
let screen: Screen = "loading";
let world: World | null = null;
let selectedHeroId = "atlas";
let difficulty = 1;
try {
  const saved = JSON.parse(localStorage.getItem("chipwar_settings_v1") ?? "{}") as { hero?: string; difficulty?: number };
  if (saved.hero && HEROES.some((h) => h.id === saved.hero)) selectedHeroId = saved.hero;
  if (typeof saved.difficulty === "number") difficulty = clamp(saved.difficulty, 0, 2);
} catch {
  /* defaults */
}
function saveSettings(): void {
  try {
    localStorage.setItem("chipwar_settings_v1", JSON.stringify({ hero: selectedHeroId, difficulty }));
  } catch {
    /* ignore */
  }
}

let shopOpen = false;
let attackMoveArmed = false;
const arrowKeys = new Set<string>();
let mouseClient = { x: innerWidth / 2, y: innerHeight / 2 };
let mouseWorld = { x: WORLD / 2, y: WORLD / 2 };
let accumulator = 0;
let hudTimer = 0;
let minimapTimer = 0;
let perfTimer = 0;
let adaptTimer = 0;
let adaptLevel = 0;
let frameDeltas: number[] = [];
let camPerf = { fps: 0, p99: 0, low1: 0 };
let announceTimeout: number | null = null;
let rampageTimes: number[] = [];
let flags = { turret: false, boss: false, rampage: false, overclock: false, firstBlood: false };
let endSubmitted = false;
const textCache = new Map<string, string>();
function setText(key: string, el: HTMLElement | null, text: string): void {
  if (!el) return;
  if (textCache.get(key) !== text) {
    textCache.set(key, text);
    el.textContent = text;
  }
}

function buildDOM(): void {
  const maxHp = Math.max(...HEROES.map((h) => h.baseHp));
  const maxDmg = Math.max(...HEROES.map((h) => h.baseDamage));
  const maxAp = Math.max(...HEROES.map((h) => h.baseAp));
  const card = (h: HeroDef) => `
    <button class="hero-card ${h.id === selectedHeroId ? "selected" : ""}" data-hero="${h.id}" style="--hc:${h.cssColor}">
      <div class="hero-ava">${h.name[0]}</div>
      <div class="hero-name">${h.name}</div>
      <div class="hero-role">${h.title} · ${h.role}</div>
      <div class="hero-desc">${h.desc}</div>
      <div class="stat-row"><span>HP</span><div class="stat-bar"><div class="stat-fill" style="width:${Math.round((h.baseHp / maxHp) * 100)}%"></div></div></div>
      <div class="stat-row"><span>AD</span><div class="stat-bar"><div class="stat-fill" style="width:${Math.round((h.baseDamage / maxDmg) * 100)}%"></div></div></div>
      <div class="stat-row"><span>AP</span><div class="stat-bar"><div class="stat-fill" style="width:${Math.round((h.baseAp / Math.max(1, maxAp)) * 100)}%"></div></div></div>
      <div class="hero-abs">${h.abilities.map((a) => `<div><b>${a.key}</b> ${a.name}</div>`).join("")}</div>
    </button>`;
  const shopItems = ITEMS.map(
    (it) => `
    <div class="shop-item ${it.recipe ? "merged" : ""}" data-item="${it.id}">
      <div class="si-e">${ITEM_ICON[it.id] ?? "•"}</div>
      <div class="si-body">
        <div class="si-name">${it.name}${it.recipe ? " · SOLDER" : ""}</div>
        <div class="si-desc">${it.desc}</div>
        <div class="si-req">${it.recipe ? `Needs: ${it.recipe.map((r) => ITEM_MAP.get(r)?.name).join(" + ")} (item cost +${it.cost}g)` : `${it.cost}g`}</div>
      </div>
      <button class="buy-btn" data-buy="${it.id}">Buy</button>
    </div>`,
  ).join("");

  $("ui").innerHTML = `
  <div id="attackMoveCursor"></div>
  <div id="hud" class="hidden">
    <div id="topBar" class="panel">
      <span class="t-blue" id="killsBlue">0</span><span style="color:#64748b">◆</span>
      <span id="matchTimer">0:00</span><span style="color:#64748b">◆</span><span class="t-red" id="killsRed">0</span>
      <span id="bossStatus"></span>
    </div>
    <div id="teamFrames"></div>
    <div id="perfChip" class="panel">— fps</div>
    <div id="hudBtns">
      <button class="hud-btn" id="btnRecall">↩ Recall</button>
      <button class="hud-btn" id="btnShop">🛒 Shop</button>
      <button class="hud-btn" id="btnMute">🔊</button>
      <button class="hud-btn" id="btnPause">⏸</button>
    </div>
    <div id="killfeed"></div>
    <div id="announce"></div>
    <div id="hintBar" class="hidden"></div>
    <div id="deathOverlay" class="hidden"><div class="big">YOU DIED</div><div class="sub" id="respawnText">Respawn in 5s</div></div>
    <div id="minimapWrap" class="panel"><canvas id="minimap" width="172" height="172"></canvas></div>
    <div id="playerFrame" class="panel">
      <div id="playerPortrait"><span id="playerInitial">A</span><div id="playerLv">1</div></div>
      <div id="playerBars">
        <div class="bar-label"><span id="playerName">ATLAS</span><span id="hpText"></span></div>
        <div class="hp-bar"><div class="hp-fill" id="hpFill"></div></div>
        <div class="bar-label"><span>HEAT</span><span id="heatText">0</span></div>
        <div class="heat-bar" id="heatBar"><div class="heat-fill" id="heatFill"></div></div>
        <div class="xp-bar"><div class="xp-fill" id="xpFill"></div></div>
      </div>
      <div id="abilities"></div>
    </div>
    <div id="invBox" class="panel">
      <div id="invGold">◎ 500</div>
      <div class="inv-slots" id="invSlots"></div>
    </div>
    <div id="shopPanel" class="panel hidden">
      <h3>Chip Shop <span id="shopGold"></span></h3>
      <div class="shop-note" id="shopNote">Items can only be bought at your base. Soldered items consume their components.</div>
      <div class="shop-grid">${shopItems}</div>
      <div class="shop-note" style="margin-top:10px">Inventory (sell for 70%)</div>
      <div class="inv-row" id="shopInv"></div>
    </div>
  </div>

  <div id="menuScreen" class="screen hidden">
    <div class="title-chip">⌘</div>
    <h1 class="game-title">FAR BEYOND THE SUN</h1>
    <div class="game-sub">CHIP WAR</div>
    <div class="btn-row">
      <button class="cw-btn primary" id="btnQuickPlay">▶ QUICK PLAY</button>
      <button class="cw-btn" id="btnChooseHero">Choose Hero</button>
      <button class="cw-btn ghost" id="btnHowTo">How to Play</button>
    </div>
    <div class="record-chip hidden" id="recordChip"></div>
    <div class="howto hidden" id="howtoPanel">
      <b>Goal:</b> Destroy turrets lane-by-lane, slay the <b>Overclock Core</b> boss, expose and destroy the enemy <b>Core</b> — before yours falls. 3v3 vs AI, about 8–12 minutes.<br>
      <b>Move/attack:</b> <kbd>Right-click</kbd> ground or enemy · <kbd>Left-click</kbd> attack-move · <kbd>A</kbd>+click attack-move · <kbd>S</kbd> stop<br>
      <b>Abilities:</b> <kbd>Q</kbd> <kbd>W</kbd> <kbd>E</kbd> aim at mouse · <kbd>R</kbd> Overclock ultimate — build <b>Heat</b> to 30+ first; hitting 100% throttles you.<br>
      <b>Items:</b> <kbd>B</kbd> recall to base, <kbd>P</kbd> shop. Buy components, then <b>solder</b> them into merged items.<br>
      <b>Camera:</b> locked on your hero · click the minimap to move · <kbd>Esc</kbd> pause.
    </div>
    <div class="menu-foot">3 lanes · 6 chip heroes · solo vs AI bots · keyboard + mouse</div>
  </div>

  <div id="selectScreen" class="screen hidden">
    <div class="select-wrap">
      <h2 class="select-title">CHOOSE YOUR CHIP</h2>
      <div class="select-sub">You + 2 AI allies vs 3 AI heroes. Every hero is unique to this match.</div>
      <div class="hero-grid" id="heroGrid">${HEROES.map(card).join("")}</div>
      <div class="diff-row">
        <span style="color:#94a3b8;font-weight:700;font-size:13px">ENEMY BOTS</span>
        <button class="diff-btn" data-diff="0">Easy</button>
        <button class="diff-btn" data-diff="1">Normal</button>
        <button class="diff-btn" data-diff="2">Hard</button>
      </div>
      <div class="btn-row">
        <button class="cw-btn primary" id="btnStartMatch">▶ START MATCH</button>
        <button class="cw-btn ghost" id="btnBackMenu">Back</button>
      </div>
      <div class="menu-foot">Right-click to move/attack · Q/W/E/R abilities · see How to Play on the title screen</div>
    </div>
  </div>

  <div id="pauseScreen" class="screen hidden" style="background:rgba(3,7,18,0.72)">
    <div class="overlay-box">
      <h2>PAUSED</h2>
      <div class="btn-row" style="margin-top:14px">
        <button class="cw-btn primary" id="btnResume">Resume</button>
        <button class="cw-btn" id="btnRestart">Restart Match</button>
        <button class="cw-btn ghost" id="btnQuitMenu">Quit to Menu</button>
      </div>
      <div class="menu-foot">Right-click move/attack · Left-click attack-move · Q/W/E/R · B recall · P shop · S stop</div>
    </div>
  </div>

  <div id="endScreen" class="screen hidden">
    <div class="overlay-box">
      <h2 class="end-title" id="endTitle">VICTORY</h2>
      <div id="endSub" style="color:#94a3b8;font-weight:700">Match score —</div>
      <div id="endSubmit" style="color:#7dd3fc;font-size:12.5px;margin-top:4px;min-height:16px"></div>
      <table class="stats-table"><thead><tr><th>HERO</th><th>K</th><th>D</th><th>A</th><th>CREEPS</th><th>TURRETS</th><th>DAMAGE</th></tr></thead><tbody id="endStats"></tbody></table>
      <div class="btn-row">
        <button class="cw-btn primary" id="btnPlayAgain">Play Again</button>
        <button class="cw-btn" id="btnChangeHero">Change Hero</button>
        <button class="cw-btn ghost" id="btnEndMenu">Menu</button>
      </div>
    </div>
  </div>

  <div id="loading"><div class="game-title" style="font-size:40px">FAR BEYOND THE SUN</div><div class="load-bar"><div class="load-fill"></div></div><div style="color:#64748b;font-size:13px">Soldering components…</div></div>
  `;
}

function player(): Ent | undefined {
  return world?.heroes.find((h) => h.id === world!.playerHeroId);
}

function showOnly(id: string | null): void {
  for (const s of ["menuScreen", "selectScreen", "pauseScreen", "endScreen"]) $(s).classList.toggle("hidden", s !== id);
  $("hud").classList.toggle("hidden", id !== null && id !== "pauseScreen" ? true : !(screen === "playing" || screen === "paused" || screen === "ended"));
}

function announce(text: string, color = "#facc15"): void {
  const el = $("announce");
  el.textContent = text;
  el.style.color = color;
  el.classList.add("show");
  if (announceTimeout) window.clearTimeout(announceTimeout);
  announceTimeout = window.setTimeout(() => el.classList.remove("show"), 2600);
}

function addFeed(text: string, team: number): void {
  const feed = $("killfeed");
  const div = document.createElement("div");
  div.className = "kf";
  div.style.borderColor = team === 0 ? "#38bdf8" : team === 1 ? "#fb7185" : "#94a3b8";
  div.textContent = text;
  feed.prepend(div);
  while (feed.children.length > 5) feed.firstChild?.remove();
  window.setTimeout(() => div.remove(), 5200);
}

function buildTeamFrames(): void {
  const wrap = $("teamFrames");
  wrap.innerHTML = "";
  if (!world) return;
  const p = player();
  for (const h of world.heroes) {
    if (!p || h.team !== p.team || h.id === p.id) continue;
    const div = document.createElement("div");
    div.className = "frame panel";
    div.id = `frame-${h.id}`;
    div.innerHTML = `<div class="frame-ava" style="background:${h.def?.cssColor}">${h.def?.name[0]}</div>
      <div class="frame-info"><div class="frame-name">${h.def?.name} <span class="frame-lv">Lv1</span></div>
      <div class="frame-hp"><div style="width:100%"></div></div></div>`;
    wrap.appendChild(div);
  }
}

function buildAbilities(): void {
  const wrap = $("abilities");
  wrap.innerHTML = "";
  const p = player();
  if (!p?.def) return;
  p.def.abilities.forEach((a, i) => {
    const div = document.createElement("div");
    div.className = "ab clickable";
    div.id = `ab-${i}`;
    div.title = `${a.key} — ${a.name}: ${a.desc}`;
    div.innerHTML = `<span class="ab-key">${a.key}</span><span class="ab-icon">${ABILITY_ICON[a.kind] ?? "•"}</span><span class="ab-name">${a.name}</span><div class="ab-cd hidden">${a.cooldown}</div>`;
    div.style.color = p.def!.cssColor;
    div.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      castSlot(i);
    });
    wrap.appendChild(div);
  });
}

function castSlot(slot: number): void {
  if (screen !== "playing" || !world) return;
  const p = player();
  if (!p || !p.alive) return;
  castAbility(world, p, slot, mouseWorld.x, mouseWorld.y);
}

let lastInvHash = "";
function refreshInventory(p: Ent): void {
  const hash = p.items.map((i) => i.id).join(",") + "|" + Math.floor(p.gold);
  if (hash === lastInvHash) return;
  lastInvHash = hash;
  setText("gold", $("invGold"), `◎ ${Math.floor(p.gold)}`);
  const slots = $("invSlots");
  let html = "";
  for (let i = 0; i < 6; i++) {
    const it = p.items[i];
    html += it
      ? `<div class="inv-slot"><span class="e">${ITEM_ICON[it.id] ?? "•"}</span>${ITEM_MAP.get(it.id)?.name ?? it.id}</div>`
      : `<div class="inv-slot" style="opacity:.35">—</div>`;
  }
  slots.innerHTML = html;
}

function refreshShop(): void {
  const p = player();
  if (!world || !p) return;
  setText("shopGold", $("shopGold"), `◎ ${Math.floor(p.gold)}`);
  const base = atBase(world, p);
  (document.querySelectorAll("[data-buy]") as NodeListOf<HTMLButtonElement>).forEach((btn) => {
    const id = btn.getAttribute("data-buy")!;
    const def = ITEM_MAP.get(id)!;
    let disabled = !base || p.gold < def.cost;
    let why = "";
    if (def.recipe) {
      if (p.items.some((i) => i.id === id)) {
        disabled = true;
        why = "Owned";
      }
      const missing = def.recipe.filter((r) => !p.items.some((i) => i.id === r));
      if (missing.length) {
        disabled = true;
        why = `Missing: ${missing.map((m) => ITEM_MAP.get(m)?.name).join(", ")}`;
      }
    } else if (p.items.length >= 6) {
      disabled = true;
      why = "Full";
    }
    btn.disabled = disabled;
    btn.title = why;
    btn.textContent = def.recipe ? `Solder ${def.cost}g` : `Buy ${def.cost}g`;
  });
  const inv = $("shopInv");
  inv.innerHTML = p.items
    .map(
      (it, i) =>
        `<span class="inv-chip">${ITEM_ICON[it.id] ?? "•"} ${ITEM_MAP.get(it.id)?.name}<button class="sell-btn" data-sell="${i}">Sell ${Math.round(it.invested * 0.7)}g</button></span>`,
    )
    .join("");
  $("shopNote").textContent = base
    ? "At base — soldered items consume their components and are unique."
    : "Items can only be bought at your base. Recall with B to return.";
}

function setShop(open: boolean): void {
  shopOpen = open;
  $("shopPanel").classList.toggle("hidden", !open);
  if (open) refreshShop();
}

function updateHUD(): void {
  if (!world) return;
  const p = player();
  if (!p) return;
  setText("timer", $("matchTimer"), fmtTime(world.time));
  setText("kb", $("killsBlue"), String(world.teamKills[0]));
  setText("kr", $("killsRed"), String(world.teamKills[1]));
  let bossText = "";
  if (world.boss.alive) bossText = "● OVERCLOCK CORE";
  else if (world.time < world.boss.nextSpawnT)
    bossText = world.time > 600 ? `Surge ${fmtTime(Math.max(0, 720 - world.time))}` : `Core ${fmtTime(world.boss.nextSpawnT - world.time)}`;
  setText("boss", $("bossStatus"), bossText);
  // ally frames
  for (const h of world.heroes) {
    if (h.team !== p.team || h.id === p.id) continue;
    const f = document.getElementById(`frame-${h.id}`);
    if (!f) continue;
    const bar = f.querySelector(".frame-hp > div") as HTMLElement;
    const lv = f.querySelector(".frame-lv");
    const pct = Math.round(clamp(h.hp / h.maxHp, 0, 1) * 100);
    const w = `${pct}%`;
    if (bar.style.width !== w) bar.style.width = w;
    if (lv) setText(`lv${h.id}`, lv as HTMLElement, `Lv${h.level}`);
    f.classList.toggle("dead", !h.alive);
  }
  // player frame
  ($("playerPortrait") as HTMLElement).style.background = p.def?.cssColor ?? "#38bdf8";
  setText("pinit", $("playerInitial"), p.def?.name[0] ?? "?");
  setText("plv", $("playerLv"), `Lv${p.level}`);
  setText("pname", $("playerName"), `${p.def?.name} · ${p.kills}/${p.deaths}/${p.assists}`);
  setText("hptext", $("hpText"), `${Math.max(0, Math.ceil(p.hp))} / ${p.maxHp}`);
  const hpPct = clamp((p.hp / p.maxHp) * 100, 0, 100);
  ($("hpFill") as HTMLElement).style.width = `${hpPct}%`;
  const heat = Math.round(p.heat);
  setText("heat", $("heatText"), p.throttled ? `${heat} THROTTLED` : `${heat}${heat >= 30 ? " · R READY" : ""}`);
  ($("heatFill") as HTMLElement).style.width = `${p.heat}%`;
  $("heatBar").classList.toggle("throttled", p.throttled);
  const xpNeed = 120 + p.level * 70;
  ($("xpFill") as HTMLElement).style.width = `${clamp((p.xp / xpNeed) * 100, 0, 100)}%`;
  if (p.heat >= 99 && !flags.overclock) {
    flags.overclock = true;
    void unlock("overclock-master");
  }
  // abilities
  if (p.def) {
    p.def.abilities.forEach((a, i) => {
      const el = document.getElementById(`ab-${i}`);
      if (!el) return;
      const locked = p.level < a.unlockLevel;
      el.classList.toggle("locked", locked);
      el.classList.toggle("ult-ready", i === 3 && !locked && p.cds[3] <= 0 && p.heat >= 30);
      const cdEl = el.querySelector(".ab-cd") as HTMLElement;
      if (locked) {
        cdEl.classList.remove("hidden");
        cdEl.textContent = `Lv${a.unlockLevel}`;
        cdEl.style.height = "100%";
      } else if (p.cds[i] > 0) {
        cdEl.classList.remove("hidden");
        cdEl.style.height = `${clamp((p.cds[i] / a.cooldown) * 100, 0, 100)}%`;
        cdEl.textContent = p.cds[i] > 1 ? String(Math.ceil(p.cds[i])) : "";
      } else cdEl.classList.add("hidden");
    });
  }
  refreshInventory(p);
  if (shopOpen) refreshShop();
  // death overlay
  const dead = !p.alive;
  $("deathOverlay").classList.toggle("hidden", !dead);
  if (dead) setText("respawn", $("respawnText"), `Respawn in ${Math.max(0, Math.ceil(p.respawnT))}s`);
  // hints
  const hint = $("hintBar");
  let hintText = "";
  if (p.recallT >= 0) hintText = "Recalling… don't take damage!";
  else if (!p.alive) hintText = "";
  else if (atBase(world, p) && Math.floor(p.gold) >= 300 && !shopOpen) hintText = "At base — open the Shop (P) and spend gold. Solder merges win fights!";
  else if (world.time < 6) hintText = "Right-click: move / attack enemy · Q W E R: abilities (aim with mouse)";
  else if (world.time < 13) hintText = "Build HEAT with abilities — R Overclock needs 30+ Heat. Left-click = attack-move";
  else if (world.time < 20) hintText = "Destroy turrets to expose the Core · B recall · P shop · Slay the Overclock Core boss at centre";
  else if (world.boss.alive && Math.hypot(p.x - world.boss.x, p.y - world.boss.y) < 1300) hintText = "Overclock Core is up — slay it for a team buff!";
  else if (world.structures.some((s) => s.kind === "core" && s.team !== p.team && !isInvulnerable(world!, s)))
    hintText = "Enemy Core exposed — push with your wave!";
  if (hintText) {
    hint.classList.remove("hidden");
    setText("hint", hint, hintText);
  } else hint.classList.add("hidden");
  // auto-close shop when leaving base
  if (shopOpen && !atBase(world, p)) setShop(false);
}

// ---------- minimap ----------
let miniBg: HTMLCanvasElement | null = null;
function drawMinimapBg(): void {
  miniBg = document.createElement("canvas");
  miniBg.width = 172;
  miniBg.height = 172;
  const c = miniBg.getContext("2d")!;
  const s = 172 / WORLD;
  c.fillStyle = "#0a1626";
  c.fillRect(0, 0, 172, 172);
  c.strokeStyle = "rgba(45,212,191,0.55)";
  c.lineWidth = 5;
  for (const lane of ["top", "mid", "bot"] as const) {
    const pts = (world ? { top: undefined } : null) as unknown as null;
    void pts;
    c.beginPath();
    const L =
      lane === "top"
        ? [
            [270, 2930],
            [285, 1900],
            [285, 320],
            [1500, 285],
            [2930, 270],
          ]
        : lane === "mid"
          ? [
              [270, 2930],
              [950, 2250],
              [1600, 1600],
              [2250, 950],
              [2930, 270],
            ]
          : [
              [270, 2930],
              [1500, 2915],
              [2915, 2900],
              [2915, 1500],
              [2930, 270],
            ];
    L.forEach(([x, y], i) => (i === 0 ? c.moveTo(x * s, y * s) : c.lineTo(x * s, y * s)));
    c.stroke();
  }
  c.fillStyle = "rgba(250,204,21,0.8)";
  c.beginPath();
  c.arc(1600 * s, 1600 * s, 6, 0, Math.PI * 2);
  c.fill();
}
function updateMinimap(): void {
  if (!world) return;
  const cv = $("minimap") as HTMLCanvasElement;
  const c = cv.getContext("2d");
  if (!c) return;
  if (!miniBg) drawMinimapBg();
  if (miniBg) c.drawImage(miniBg, 0, 0);
  const s = 172 / WORLD;
  const dot = (e: Ent, r: number, col: string) => {
    c.fillStyle = col;
    c.beginPath();
    c.arc(e.x * s, e.y * s, r, 0, Math.PI * 2);
    c.fill();
  };
  for (const st of world.structures) {
    c.fillStyle = st.alive ? (st.team === 0 ? "#38bdf8" : "#fb7185") : "#475569";
    c.fillRect(st.x * s - 3, st.y * s - 3, 6, 6);
  }
  for (const camp of world.camps) if (camp.alive) dot(camp, 3, "#a3a3a3");
  if (world.boss.alive) dot(world.boss, 6, "#facc15");
  for (const m of world.minions) if (m.alive) dot(m, 1.8, m.team === 0 ? "#7dd3fc" : "#fda4af");
  const p = player();
  for (const h of world.heroes) {
    if (!h.alive) continue;
    dot(h, h.id === world.playerHeroId ? 4.5 : 3.5, h.team === 0 ? "#38bdf8" : "#fb7185");
    if (h.id === world.playerHeroId) {
      c.strokeStyle = "#fff";
      c.lineWidth = 1.5;
      c.beginPath();
      c.arc(h.x * s, h.y * s, 6, 0, Math.PI * 2);
      c.stroke();
    }
  }
  void p;
}

// ---------- match flow ----------
function startMatch(heroId: string, diff: number): void {
  sound.ensure();
  sound.startMusic();
  sound.play("click");
  const params = new URLSearchParams(location.search);
  const seedParam = params.get("seed");
  const seed = seedParam ? Number(seedParam) >>> 0 : (Date.now() ^ Math.floor(Math.random() * 1e9)) >>> 0;
  world = createWorld({ seed, playerHeroId: heroId, difficulty: diff, allBots: false });
  renderer.focusId = world.playerHeroId;
  selectedHeroId = heroId;
  difficulty = diff;
  saveSettings();
  accumulator = 0;
  adaptLevel = 0;
  renderer.setQuality(1);
  renderer.particleMult = 1;
  frameDeltas = [];
  rampageTimes = [];
  flags = { turret: false, boss: false, rampage: false, overclock: false, firstBlood: false };
  endSubmitted = false;
  lastInvHash = "";
  textCache.clear();
  miniBg = null;
  $("killfeed").innerHTML = "";
  buildTeamFrames();
  buildAbilities();
  const p = player();
  if (p?.def) {
    ($("playerPortrait") as HTMLElement).style.background = p.def.cssColor;
    setText("pinit", $("playerInitial"), p.def.name[0]);
    setText("pname", $("playerName"), p.def.name);
  }
  setShop(false);
  refreshInventory(p!);
  screen = "playing";
  showOnly(null);
  $("hud").classList.remove("hidden");
  announce("WELCOME TO CHIP WAR");
  try {
    void og.track("match_start", { mode: "3v3_ai", difficulty: diff, level: 1 });
  } catch {
    /* mock */
  }
  updateHUD();
  updateMinimap();
}

function toMenu(): void {
  screen = "menu";
  world = null;
  setShop(false);
  showOnly("menuScreen");
  $("hud").classList.add("hidden");
  updateRecordChip();
  renderer.renderBackdrop();
}
function toSelect(): void {
  screen = "select";
  showOnly("selectScreen");
  $("hud").classList.add("hidden");
  document.querySelectorAll(".hero-card").forEach((el) => el.classList.toggle("selected", el.getAttribute("data-hero") === selectedHeroId));
  document.querySelectorAll(".diff-btn").forEach((el) => el.classList.toggle("on", Number(el.getAttribute("data-diff")) === difficulty));
  renderer.renderBackdrop();
}
function updateRecordChip(): void {
  const r = loadRecords();
  const chip = $("recordChip");
  if (r.wins + r.losses > 0) {
    chip.classList.remove("hidden");
    chip.textContent = `🏆 ${r.wins}W · ${r.losses}L · Best score ${r.best}`;
  } else chip.classList.add("hidden");
}

function pauseGame(): void {
  if (screen !== "playing") return;
  screen = "paused";
  showOnly("pauseScreen");
  sound.play("click");
}
function resumeGame(): void {
  if (screen !== "paused") return;
  screen = "playing";
  showOnly(null);
  $("hud").classList.remove("hidden");
  sound.play("click");
}

async function unlock(id: string): Promise<void> {
  try {
    await og.achievements.unlock(id);
  } catch {
    /* preview/local */
  }
}

function handleEvents(events: GameEvent[]): void {
  if (!world) return;
  const p = player();
  for (const ev of events) {
    switch (ev.type) {
      case "announce":
        if (ev.text) announce(ev.text, ev.team === 0 ? "#38bdf8" : ev.team === 1 ? "#fb7185" : "#facc15");
        sound.play("announce");
        break;
      case "killfeed": {
        if (ev.text) addFeed(ev.text, ev.team ?? -1);
        sound.play("death");
        if (p && ev.heroId === p.id) {
          if (!flags.firstBlood && world.firstBlood) {
            flags.firstBlood = true;
            void unlock("first-blood");
          }
          rampageTimes.push(world.time);
          rampageTimes = rampageTimes.filter((t) => world!.time - t < 12);
          if (rampageTimes.length >= 3 && !flags.rampage) {
            flags.rampage = true;
            void unlock("rampage");
          }
        }
        break;
      }
      case "turretDown":
        if (ev.kind === "turret") {
          announce(ev.team === p?.team ? "TURRET LOST" : "TURRET DESTROYED", ev.team === p?.team ? "#fb7185" : "#38bdf8");
          sound.play("announce");
          if (p && p.turretKills >= 1 && !flags.turret) {
            flags.turret = true;
            void unlock("turret-breaker");
          }
        }
        break;
      case "bossDown": {
        announce("CORE SLAIN — TEAM BUFFED", "#facc15");
        sound.play("announce");
        if (p && p.alive && Math.hypot(p.x - ev.x, p.y - ev.y) < 750 && !flags.boss) {
          flags.boss = true;
          void unlock("boss-slayer");
        }
        break;
      }
      case "levelup":
        if (p && ev.heroId === p.id) sound.play("levelup");
        break;
      case "buy":
        if (p && ev.heroId === p.id) sound.play("buy");
        break;
      case "cast":
        if (p && (ev.heroId === p.id || Math.hypot(ev.x - p.x, ev.y - p.y) < 900)) sound.play("cast");
        break;
      case "explosion":
        if (p && Math.hypot(ev.x - p.x, ev.y - p.y) < 950) sound.play("explosion");
        break;
      case "hit":
        if (p && Math.hypot(ev.x - p.x, ev.y - p.y) < 700) sound.play("hit");
        break;
      default:
        break;
    }
  }
}

function endMatch(): void {
  if (!world || screen === "ended") return;
  screen = "ended";
  const p = player();
  if (!p) return;
  const won = world.winner === p.team;
  const score = computePlayerScore(world);
  const title = $("endTitle");
  title.textContent = won ? "VICTORY" : "DEFEAT";
  title.className = `end-title ${won ? "win" : "lose"}`;
  $("endSub").textContent = `Match score ${score} · ${fmtTime(world.finishTime)} · ${p.kills}/${p.deaths}/${p.assists}`;
  const sorted = [...world.heroes].sort((a, b) => a.team - b.team || b.kills - a.kills);
  $("endStats").innerHTML = sorted
    .map(
      (h) =>
        `<tr class="${h.id === p.id ? "me" : ""}"><td style="color:${h.def?.cssColor}">${h.def?.name}${h.team === 1 ? " (R)" : ""}</td><td>${h.kills}</td><td>${h.deaths}</td><td>${h.assists}</td><td>${h.cs}</td><td>${h.turretKills}</td><td>${Math.round(h.damageDealt)}</td></tr>`,
    )
    .join("");
  showOnly("endScreen");
  sound.play(won ? "victory" : "defeat");
  const rec = loadRecords();
  if (won) rec.wins++;
  else rec.losses++;
  rec.best = Math.max(rec.best, score);
  saveRecords(rec);
  if (won) void unlock("victory");
  if (p.turretKills >= 1 && !flags.turret) {
    flags.turret = true;
    void unlock("turret-breaker");
  }
  try {
    void og.track("match_end", { result: won ? "win" : "loss", duration_ms: Math.round(world.finishTime * 1000), score, fps: Math.round(camPerf.fps) });
  } catch {
    /* mock */
  }
  if (!endSubmitted) {
    endSubmitted = true;
    const status = $("endSubmit");
    status.textContent = "Submitting score…";
    void og
      .leaderboard("match_score")
      .submitRun({
        value: score,
        stats: { kills: p.kills, deaths: p.deaths, duration_sec: Math.round(world.finishTime) },
        meta: { label: won ? "Victory" : "Defeat", character: p.def?.name ?? "", duration_ms: Math.round(world.finishTime * 1000) },
      })
      .then((r) => {
        status.textContent = r.ok ? `Score submitted (#${(r.value as { score?: number })?.score ?? score})` : `Score not submitted here (${r.error})`;
      })
      .catch(() => {
        status.textContent = "Score kept locally (offline preview).";
      });
  }
  renderer.render();
}

// ---------- performance ----------
function percentile(sorted: number[], q: number): number {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor(q * sorted.length));
  return sorted[idx];
}
function evaluatePerf(): void {
  if (frameDeltas.length < 30) return;
  const sorted = [...frameDeltas].sort((a, b) => a - b);
  const median = percentile(sorted, 0.5);
  const p99 = percentile(sorted, 0.99);
  const worstN = Math.max(1, Math.floor(sorted.length * 0.01));
  const worst = sorted.slice(-worstN);
  const worstAvg = worst.reduce((a, b) => a + b, 0) / worst.length;
  camPerf = { fps: median > 0 ? 1000 / median : 0, p99, low1: worstAvg > 0 ? 1000 / worstAvg : 0 };
  const chip = $("perfChip");
  setText("perf", chip, `${Math.round(camPerf.fps)} fps · 1% ${Math.round(camPerf.low1)} · p99 ${p99.toFixed(1)}ms`);
  chip.classList.toggle("low", camPerf.low1 < 45);
  // adaptive: step world effects/pixels down only, never touch gameplay layer (performance skill)
  if (screen === "playing" && adaptTimer > 4 && median > 19 && adaptLevel < 4) {
    adaptLevel++;
    if (adaptLevel === 1) {
      renderer.particleMult = 0.55;
      renderer.setQuality(0.85);
    } else if (adaptLevel === 2) {
      renderer.particleMult = 0.3;
      renderer.setQuality(0.7);
    } else if (adaptLevel === 3) {
      renderer.particleMult = 0.25;
      renderer.setQuality(0.55);
    } else {
      renderer.particleMult = 0.2;
      renderer.setQuality(0.45);
    }
    console.info(`[chipwar-perf] quality tier ${adaptLevel} (median frame ${median.toFixed(1)}ms, p99 ${p99.toFixed(1)}ms)`);
    adaptTimer = 0;
  }
}

// ---------- loop ----------
const STEP = 1 / 60;
let lastNow = performance.now();
function loop(now: number): void {
  requestAnimationFrame(loop);
  const dt = clamp((now - lastNow) / 1000, 0, 0.1);
  lastNow = now;
  if (dt > 0 && dt < 0.25 && screen === "playing") {
    frameDeltas.push(dt * 1000);
    if (frameDeltas.length > 240) frameDeltas.shift();
  }
  adaptTimer += dt;
  perfTimer += dt;

  if (screen === "playing" && world) {
    // accessibility: held arrow keys steer the hero (mouse scheme remains primary)
    if (arrowKeys.size > 0) {
      const p0 = player();
      if (p0 && p0.alive) {
        let dx = 0,
          dy = 0;
        if (arrowKeys.has("arrowleft")) dx -= 1;
        if (arrowKeys.has("arrowright")) dx += 1;
        if (arrowKeys.has("arrowup")) dy -= 1;
        if (arrowKeys.has("arrowdown")) dy += 1;
        if (dx !== 0 || dy !== 0) cmdMove(world, p0, p0.x + dx * 700, p0.y + dy * 700);
      }
    }
    accumulator += dt;
    let steps = 0;
    const batch: GameEvent[] = [];
    while (accumulator >= STEP && steps < 5) {
      stepWorld(world, STEP);
      accumulator -= STEP;
      steps++;
      if (world.events.length) {
        batch.push(...world.events.splice(0, world.events.length));
      }
      if (world.finished) break;
    }
    if (steps === 5) accumulator = 0;
    if (batch.length) {
      renderer.consumeEvents(batch);
      handleEvents(batch);
    }
    const p = player();
    renderer.syncWorld(world, p);
    renderer.updateFx(dt);
    hudTimer += dt;
    if (hudTimer >= 0.1) {
      hudTimer = 0;
      updateHUD();
    }
    minimapTimer += dt;
    if (minimapTimer >= 0.12) {
      minimapTimer = 0;
      updateMinimap();
    }
    renderer.render();
    if (world.finished) endMatch();
  } else if (screen === "paused" || screen === "ended") {
    if (world) {
      const p = player();
      renderer.syncWorld(world, p);
      renderer.updateFx(screen === "ended" ? dt : 0);
      renderer.render();
    }
  }
  if (perfTimer >= 0.5) {
    perfTimer = 0;
    evaluatePerf();
  }
}

// ---------- input ----------
function enemyAtPoint(wp: { x: number; y: number }): Ent | undefined {
  if (!world) return undefined;
  const p = player();
  if (!p) return undefined;
  let best: Ent | undefined;
  let bestD = Infinity;
  const consider = (e: Ent) => {
    if (!e.alive || e.team === p.team) return;
    if (e.kind === "trap" || e.kind === "drone") return;
    if (e.stealthT > 0) return;
    if (isInvulnerable(world!, e)) return;
    const d = Math.hypot(e.x - wp.x, e.y - wp.y);
    const tol = Math.max(e.radius + 24, 40);
    if (d <= tol && d < bestD) {
      bestD = d;
      best = e;
    }
  };
  for (const h of world.heroes) consider(h);
  for (const m of world.minions) consider(m);
  for (const s of world.structures) consider(s);
  if (world.boss.alive) consider(world.boss);
  for (const c of world.camps) if (c.alive) consider(c);
  return best;
}

function bindInput(): void {
  document.addEventListener("contextmenu", (e) => e.preventDefault());
  document.addEventListener("keyup", (e) => {
    arrowKeys.delete(e.key.toLowerCase());
  });
  document.addEventListener("mousemove", (e) => {
    mouseClient = { x: e.clientX, y: e.clientY };
    mouseWorld = renderer.screenToWorld(e.clientX, e.clientY);
    const cur = $("attackMoveCursor");
    if (attackMoveArmed) {
      cur.style.display = "block";
      cur.style.left = `${e.clientX}px`;
      cur.style.top = `${e.clientY}px`;
    }
  });
  renderer.canvas?.addEventListener("pointerdown", (e: PointerEvent) => {
    sound.ensure();
    if (screen !== "playing" || !world) return;
    const p = player();
    if (!p || !p.alive) return;
    const wp = renderer.screenToWorld(e.clientX, e.clientY);
    mouseWorld = wp;
    if (e.button === 2) {
      const t = enemyAtPoint(wp);
      if (t) cmdAttack(world, p, t.id);
      else cmdMove(world, p, wp.x, wp.y);
    } else if (e.button === 0) {
      cmdAttackMove(world, p, wp.x, wp.y);
      attackMoveArmed = false;
      $("attackMoveCursor").style.display = "none";
    }
  });

  document.addEventListener("keydown", (e) => {
    const key = e.key.toLowerCase();
    if (key.startsWith("arrow")) arrowKeys.add(key);
    if (["arrowup", "arrowdown", "arrowleft", "arrowright", " "].includes(key)) e.preventDefault();
    if (screen === "menu" && key === "enter") {
      startMatch(selectedHeroId, difficulty);
      return;
    }
    if (screen === "select" && key === "enter") {
      startMatch(selectedHeroId, difficulty);
      return;
    }
    if (screen === "ended" && key === "enter") {
      startMatch(selectedHeroId, difficulty);
      return;
    }
    if (key === "escape") {
      if (shopOpen) {
        setShop(false);
        return;
      }
      if (attackMoveArmed) {
        attackMoveArmed = false;
        $("attackMoveCursor").style.display = "none";
        return;
      }
      if (screen === "playing") {
        pauseGame();
        return;
      }
      if (screen === "paused") {
        resumeGame();
        return;
      }
      if (screen === "select") {
        toMenu();
        return;
      }
    }
    if (screen === "paused" && (key === "p" || key === "enter")) {
      resumeGame();
      return;
    }
    if (screen !== "playing" || !world) return;
    const p = player();
    if (!p) return;
    sound.ensure();
    switch (key) {
      case "q":
        castSlot(0);
        break;
      case "w":
        castSlot(1);
        break;
      case "e":
        castSlot(2);
        break;
      case "r":
        castSlot(3);
        break;
      case "a":
        attackMoveArmed = true;
        $("attackMoveCursor").style.left = `${mouseClient.x}px`;
        $("attackMoveCursor").style.top = `${mouseClient.y}px`;
        $("attackMoveCursor").style.display = "block";
        break;
      case "s":
      case "h":
        cmdStop(p);
        break;
      case "b":
        if (p.alive) cmdRecall(world, p);
        break;
      case "p":
      case "l":
        setShop(!shopOpen);
        sound.play("click");
        break;
      case "m": {
        sound.setMuted(!sound.muted);
        $("btnMute").textContent = sound.muted ? "🔇" : "🔊";
        break;
      }
      default:
        break;
    }
  });

  $("btnQuickPlay").addEventListener("click", () => {
    sound.ensure();
    startMatch(selectedHeroId, difficulty);
  });
  $("btnChooseHero").addEventListener("click", () => {
    sound.ensure();
    sound.play("click");
    toSelect();
  });
  $("btnHowTo").addEventListener("click", () => {
    sound.ensure();
    sound.play("click");
    $("howtoPanel").classList.toggle("hidden");
  });
  $("btnBackMenu").addEventListener("click", () => {
    sound.play("click");
    toMenu();
  });
  $("btnStartMatch").addEventListener("click", () => startMatch(selectedHeroId, difficulty));
  $("btnResume").addEventListener("click", resumeGame);
  $("btnRestart").addEventListener("click", () => startMatch(selectedHeroId, difficulty));
  $("btnQuitMenu").addEventListener("click", () => {
    sound.play("click");
    toMenu();
  });
  $("btnPlayAgain").addEventListener("click", () => startMatch(selectedHeroId, difficulty));
  $("btnChangeHero").addEventListener("click", () => {
    sound.play("click");
    toSelect();
  });
  $("btnEndMenu").addEventListener("click", () => {
    sound.play("click");
    toMenu();
  });
  $("btnPause").addEventListener("click", pauseGame);
  $("btnMute").addEventListener("click", () => {
    sound.ensure();
    sound.setMuted(!sound.muted);
    $("btnMute").textContent = sound.muted ? "🔇" : "🔊";
  });
  $("btnRecall").addEventListener("click", () => {
    const p = player();
    if (p && world && p.alive) cmdRecall(world, p);
  });
  $("btnShop").addEventListener("click", () => {
    setShop(!shopOpen);
    sound.play("click");
  });

  document.querySelectorAll(".hero-card").forEach((el) => {
    el.addEventListener("click", () => {
      selectedHeroId = el.getAttribute("data-hero") ?? "atlas";
      saveSettings();
      sound.ensure();
      sound.play("click");
      document.querySelectorAll(".hero-card").forEach((c) => c.classList.toggle("selected", c === el));
    });
  });
  document.querySelectorAll(".diff-btn").forEach((el) => {
    el.addEventListener("click", () => {
      difficulty = Number(el.getAttribute("data-diff"));
      saveSettings();
      sound.ensure();
      sound.play("click");
      document.querySelectorAll(".diff-btn").forEach((c) => c.classList.toggle("on", c === el));
    });
  });

  $("shopPanel").addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement).closest("[data-buy],[data-sell]") as HTMLElement | null;
    if (!btn || !world) return;
    const p = player();
    if (!p) return;
    if (btn.hasAttribute("data-buy")) {
      if (buyItem(world, p, btn.getAttribute("data-buy")!)) {
        sound.play("buy");
        refreshShop();
        refreshInventory(p);
      } else sound.play("click");
    } else if (btn.hasAttribute("data-sell")) {
      if (sellItem(world, p, Number(btn.getAttribute("data-sell")))) {
        sound.play("buy");
        refreshShop();
        refreshInventory(p);
      }
    }
    e.stopPropagation();
  });

  $("minimap").addEventListener("pointerdown", (e: PointerEvent) => {
    e.preventDefault();
    if (!world || screen !== "playing") return;
    const p = player();
    if (!p || !p.alive) return;
    const rect = (e.target as HTMLCanvasElement).getBoundingClientRect();
    const wx = ((e.clientX - rect.left) / rect.width) * WORLD;
    const wy = ((e.clientY - rect.top) / rect.height) * WORLD;
    if (e.button === 2) cmdAttackMove(world, p, wx, wy);
    else cmdMove(world, p, wx, wy);
  });

  window.addEventListener("resize", () => {
    mouseWorld = renderer.screenToWorld(mouseClient.x, mouseClient.y);
    if (screen === "menu" || screen === "select") renderer.renderBackdrop();
  });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden && screen === "playing") pauseGame();
  });
}

async function initOg(): Promise<void> {
  try {
    await Promise.race([og.init(), new Promise((r) => setTimeout(r, 2200))]);
  } catch {
    /* local mock / offline */
  }
  try {
    og.onPause((paused) => {
      if (paused && screen === "playing") pauseGame();
    });
  } catch {
    /* ignore */
  }
  try {
    og.audio.onHostMute((muted) => sound.setMuted(muted));
  } catch {
    /* ignore */
  }
}

function showOnlyHud(): void {
  const inGame = screen === "playing" || screen === "paused" || screen === "ended";
  $("hud").classList.toggle("hidden", !inGame);
}

async function boot(): Promise<void> {
  buildDOM();
  bindInput();
  await initOg();
  const appEl = $("app");
  await renderer.init(appEl);
  bindInputCanvas();
  $("loading").classList.add("hidden");
  const params = new URLSearchParams(location.search);
  if (params.get("autostart") === "1") {
    const hero = params.get("hero");
    if (hero && HEROES.some((h) => h.id === hero)) selectedHeroId = hero;
    const d = params.get("difficulty");
    if (d !== null && !Number.isNaN(Number(d))) difficulty = clamp(Number(d), 0, 2);
    startMatch(selectedHeroId, difficulty);
  } else {
    screen = "menu";
    showOnly("menuScreen");
    updateRecordChip();
    renderer.renderBackdrop();
  }
  try {
    og.ready();
  } catch {
    /* mock */
  }
  const cw = {
    getWorld: () => world,
    getScreen: () => screen,
    renderer,
    startMatch,
    stepWorld,
    perf: () => camPerf,
  };
  (window as unknown as { __chipwar: unknown }).__chipwar = cw;
  // read-only snapshot contract for browser-evidence helpers (no setters)
  Object.defineProperty(cw, "state", {
    enumerable: true,
    get: () => {
      const p = player();
      return {
        screen,
        time: world?.time ?? 0,
        heroes: world?.heroes.length ?? 0,
        player: p
          ? { position: [p.x, p.y], hp: p.hp, level: p.level, team: p.team, alive: p.alive }
          : { position: [0, 0], hp: 0, level: 0, team: -1, alive: false },
        perf: camPerf,
      };
    },
  });
  requestAnimationFrame(loop);
}

function bindInputCanvas(): void {
  // canvas exists only after renderer.init; rebind pointer handler onto it
  renderer.canvas?.addEventListener("pointerdown", (e: PointerEvent) => {
    sound.ensure();
    if (screen !== "playing" || !world) return;
    const p = player();
    if (!p || !p.alive) return;
    const wp = renderer.screenToWorld(e.clientX, e.clientY);
    mouseWorld = wp;
    if (e.button === 2) {
      const t = enemyAtPoint(wp);
      if (t) cmdAttack(world, p, t.id);
      else cmdMove(world, p, wp.x, wp.y);
    } else if (e.button === 0) {
      cmdAttackMove(world, p, wp.x, wp.y);
      attackMoveArmed = false;
      $("attackMoveCursor").style.display = "none";
    }
  });
}

void boot();

export { showOnlyHud };
