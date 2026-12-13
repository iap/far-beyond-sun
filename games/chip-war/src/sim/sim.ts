import { HEROES, ITEM_MAP, type HeroDef, type Lane } from "./defs";
import { Rng } from "./rng";

export const WORLD = 3200;
export const LANES: Lane[] = ["top", "mid", "bot"];

export type Team = 0 | 1;
export type Kind = "hero" | "minion" | "turret" | "core" | "boss" | "camp" | "drone" | "trap" | "projectile";
export type Control = "player" | "bot";

export interface InvItem {
  id: string;
  invested: number;
}

export interface GameEvent {
  type: string;
  x: number;
  y: number;
  x2?: number;
  y2?: number;
  radius?: number;
  color?: number;
  amount?: number;
  text?: string;
  team?: number;
  heroId?: number;
  kind?: string;
  lane?: string;
}

export interface Ent {
  id: number;
  kind: Kind;
  team: number; // -1 neutral
  x: number;
  y: number;
  vx: number;
  vy: number;
  radius: number;
  hp: number;
  maxHp: number;
  alive: boolean;
  facing: number;
  // movement / attack commands
  hasMove: boolean;
  moveX: number;
  moveY: number;
  hasAttackMove: boolean;
  amX: number;
  amY: number;
  targetId: number;
  attackCd: number;
  scanT: number;
  // hero fields
  def?: HeroDef;
  level: number;
  xp: number;
  gold: number;
  kills: number;
  deaths: number;
  assists: number;
  cs: number;
  damageDealt: number;
  turretKills: number;
  takenDamage: number;
  cds: number[];
  heat: number;
  shield: number;
  shieldT: number;
  respawnT: number;
  recallT: number;
  items: InvItem[];
  damage: number;
  ap: number;
  armor: number;
  range: number;
  moveSpeedBase: number;
  attackSpeed: number;
  lifesteal: number;
  regen: number;
  // effects
  rootT: number;
  slowT: number;
  slowPct: number;
  stealthT: number;
  steroidT: number;
  bossBuffT: number;
  campBuffT: number;
  campBuffKind: string;
  throttled: boolean;
  // minion fields
  lane: Lane;
  wpIdx: number;
  laneProgress: number;
  minionKind: string;
  // structure fields
  order: number;
  lastDamageT: number;
  // projectile / zone fields
  sourceId: number;
  ownerHeroId: number;
  projDamage: number;
  projKind: string;
  projSpeed: number;
  destX: number;
  destY: number;
  life: number;
  pierce: boolean;
  hitIds: number[];
  aoeRadius: number;
  slowPctOnHit: number;
  rootOnHit: number;
  // drone/trap
  ttl: number;
  triggerRadius: number;
  // combat memory
  lastAttackerId: number;
  lastAttackT: number;
  recent: { id: number; t: number }[];
  biggestHitT: number;
  // boss/camp
  nextSpawnT: number;
  campKind: string;
  // bot ai
  control: Control;
  thinkT: number;
  aiGoal: string;
  aiGoalT: number;
  aiHomeRole: string;
  amScanT: number;
}

export interface WorldConfig {
  seed: number;
  playerHeroId: string;
  difficulty: number; // 0 easy, 1 normal, 2 hard (enemy bots)
  allBots?: boolean;
}

export interface World {
  time: number;
  rng: Rng;
  heroes: Ent[];
  minions: Ent[];
  structures: Ent[];
  traps: Ent[];
  drones: Ent[];
  projectiles: Ent[];
  /** Recycle cursor for the projectile pool. Per world: worlds may be stepped interleaved. */
  projPoolCursor: number;
  boss: Ent;
  camps: Ent[];
  events: GameEvent[];
  byId: Map<number, Ent>;
  nextId: number;
  playerHeroId: number;
  finished: boolean;
  winner: number;
  finishTime: number;
  waveT: number;
  waveCount: number;
  firstBlood: boolean;
  teamKills: [number, number];
  config: WorldConfig;
  scoreSubmitted: boolean;
  surgeAnnounced: boolean;
}

const BLUE_CORE = { x: 270, y: 2930 };
const RED_CORE = { x: 2930, y: 270 };
export const CORE_POS = [BLUE_CORE, RED_CORE];

export const LANE_POINTS: Record<Lane, { x: number; y: number }[]> = {
  top: [
    { x: 270, y: 2930 },
    { x: 285, y: 1900 },
    { x: 285, y: 320 },
    { x: 1500, y: 285 },
    { x: 2930, y: 270 },
  ],
  mid: [
    { x: 270, y: 2930 },
    { x: 950, y: 2250 },
    { x: 1600, y: 1600 },
    { x: 2250, y: 950 },
    { x: 2930, y: 270 },
  ],
  bot: [
    { x: 270, y: 2930 },
    { x: 1500, y: 2915 },
    { x: 2915, y: 2900 },
    { x: 2915, y: 1500 },
    { x: 2930, y: 270 },
  ],
};

export function lanePoint(lane: Lane, team: number, t: number): { x: number; y: number } {
  const pts = team === 0 ? LANE_POINTS[lane] : [...LANE_POINTS[lane]].reverse();
  return pointAlong(pts, t);
}

export function pointAlong(pts: { x: number; y: number }[], t: number): { x: number; y: number } {
  let total = 0;
  const segs: number[] = [];
  for (let i = 1; i < pts.length; i++) {
    const d = Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
    segs.push(d);
    total += d;
  }
  let dist = total * Math.max(0, Math.min(1, t));
  for (let i = 1; i < pts.length; i++) {
    if (dist <= segs[i - 1] || i === pts.length - 1) {
      const f = segs[i - 1] > 0 ? dist / segs[i - 1] : 0;
      return { x: pts[i - 1].x + (pts[i].x - pts[i - 1].x) * f, y: pts[i - 1].y + (pts[i].y - pts[i - 1].y) * f };
    }
    dist -= segs[i - 1];
  }
  return pts[pts.length - 1];
}

function dist2(ax: number, ay: number, bx: number, by: number): number {
  const dx = ax - bx,
    dy = ay - by;
  return dx * dx + dy * dy;
}
export function dist(ax: number, ay: number, bx: number, by: number): number {
  return Math.sqrt(dist2(ax, ay, bx, by));
}
function clamp(v: number, a: number, b: number): number {
  return v < a ? a : v > b ? b : v;
}
function len(x: number, y: number): number {
  return Math.hypot(x, y);
}

function baseEnt(world: World, kind: Kind, team: number, x: number, y: number, radius: number, hp: number): Ent {
  const e: Ent = {
    id: world.nextId++,
    kind,
    team,
    x,
    y,
    vx: 0,
    vy: 0,
    radius,
    hp,
    maxHp: hp,
    alive: true,
    facing: team === 0 ? -Math.PI / 4 : Math.PI * 0.75,
    hasMove: false,
    moveX: x,
    moveY: y,
    hasAttackMove: false,
    amX: x,
    amY: y,
    targetId: -1,
    attackCd: 0,
    scanT: 0,
    level: 1,
    xp: 0,
    gold: 0,
    kills: 0,
    deaths: 0,
    assists: 0,
    cs: 0,
    damageDealt: 0,
    turretKills: 0,
    takenDamage: 0,
    cds: [0, 0, 0, 0],
    heat: 0,
    shield: 0,
    shieldT: 0,
    respawnT: 0,
    recallT: -1,
    items: [],
    damage: 0,
    ap: 0,
    armor: 0,
    range: 0,
    moveSpeedBase: 0,
    attackSpeed: 1,
    lifesteal: 0,
    regen: 0,
    rootT: 0,
    slowT: 0,
    slowPct: 0,
    stealthT: 0,
    steroidT: 0,
    bossBuffT: 0,
    campBuffT: 0,
    campBuffKind: "",
    throttled: false,
    lane: "mid",
    wpIdx: 1,
    laneProgress: 0,
    minionKind: "",
    order: 0,
    lastDamageT: -99,
    sourceId: -1,
    ownerHeroId: -1,
    projDamage: 0,
    projKind: "",
    projSpeed: 0,
    destX: 0,
    destY: 0,
    life: 0,
    pierce: false,
    hitIds: [],
    aoeRadius: 0,
    slowPctOnHit: 0,
    rootOnHit: 0,
    ttl: 0,
    triggerRadius: 0,
    lastAttackerId: -1,
    lastAttackT: -99,
    recent: [],
    biggestHitT: 0,
    nextSpawnT: 0,
    campKind: "",
    control: "bot",
    thinkT: 0,
    aiGoal: "lane",
    aiGoalT: 0,
    aiHomeRole: "",
    amScanT: 0,
  };
  world.byId.set(e.id, e);
  return e;
}

export function findEnt(world: World, id: number): Ent | undefined {
  return world.byId.get(id);
}

export function isInvulnerable(world: World, e: Ent): boolean {
  if (!e.alive) return true;
  if (e.kind === "turret" && e.order === 1) {
    const fwd = world.structures.find((s) => s.kind === "turret" && s.team === e.team && s.lane === e.lane && s.order === 0);
    return !!fwd && fwd.alive;
  }
  if (e.kind === "core") {
    const destroyed = world.structures.filter((s) => s.kind === "turret" && s.team === e.team && !s.alive).length;
    // late game: Core exposes after 2 turrets fall so matches cannot stall forever
    return destroyed < (world.time > 480 ? 2 : 3);
  }
  return false;
}

function recalcHero(world: World, h: Ent): void {
  void world;
  const def = h.def!;
  let damage = def.baseDamage + def.damagePerLevel * (h.level - 1);
  let ap = def.baseAp + def.apPerLevel * (h.level - 1);
  let bonusHp = 0,
    armor = def.armor,
    asPct = 0,
    moveBonus = 0,
    regen = def.hpRegen,
    lifesteal = 0;
  for (const it of h.items) {
    const d = ITEM_MAP.get(it.id);
    if (!d) continue;
    damage += d.stats.damage ?? 0;
    ap += d.stats.abilityPower ?? 0;
    bonusHp += d.stats.maxHp ?? 0;
    armor += d.stats.armor ?? 0;
    asPct += d.stats.attackSpeedPct ?? 0;
    moveBonus += d.stats.moveSpeed ?? 0;
    regen += d.stats.hpRegen ?? 0;
    lifesteal += d.stats.lifesteal ?? 0;
  }
  if (h.bossBuffT > 0) damage *= 1.15;
  if (h.campBuffT > 0 && h.campBuffKind === "attack") damage *= 1.15;
  if (h.campBuffT > 0 && h.campBuffKind === "regen") regen += 7;
  const newMax = def.baseHp + def.hpPerLevel * (h.level - 1) + bonusHp;
  if (newMax > h.maxHp) h.hp += newMax - h.maxHp;
  h.maxHp = newMax;
  h.damage = damage;
  h.ap = ap;
  h.armor = armor;
  h.lifesteal = lifesteal;
  h.regen = regen;
  h.range = def.attackRange;
  h.moveSpeedBase = def.moveSpeed + moveBonus;
  h.attackSpeed = def.attackSpeed * (1 + asPct / 100);
}

function attackPeriod(h: Ent): number {
  let mult = h.attackSpeed;
  if (h.steroidT > 0) mult *= h.def?.id === "nvme" ? 1.35 : 1.6;
  if (h.throttled) mult *= 0.7;
  return 1 / Math.max(0.2, mult);
}

function moveSpeed(h: Ent): number {
  if (h.rootT > 0) return 0;
  let s = h.moveSpeedBase;
  if (h.slowT > 0) s *= 1 - h.slowPct;
  if (h.steroidT > 0 && h.def?.id === "nvme") s *= 1.22;
  if (h.steroidT > 0 && h.def?.id === "signal") s *= 1.15;
  if (h.throttled) s *= 0.72;
  return s;
}

function gainXp(world: World, h: Ent, amt: number): void {
  if (h.level >= 15 || !h.alive) return;
  h.xp += amt;
  let need = 120 + h.level * 70;
  while (h.xp >= need && h.level < 15) {
    h.xp -= need;
    h.level++;
    recalcHero(world, h);
    h.hp = Math.min(h.maxHp, h.hp + h.maxHp * 0.22);
    world.events.push({ type: "levelup", x: h.x, y: h.y, heroId: h.id, team: h.team, color: h.def?.color });
    need = 120 + h.level * 70;
  }
}

function sourceHero(world: World, src: Ent | null): Ent | undefined {
  if (!src) return undefined;
  if (src.kind === "hero") return src;
  if (src.ownerHeroId >= 0) return findEnt(world, src.ownerHeroId);
  if (src.sourceId >= 0) {
    const o = findEnt(world, src.sourceId);
    if (o && o.kind === "hero") return o;
    if (o) return sourceHero(world, o);
  }
  return undefined;
}

function applyDamage(world: World, src: Ent | null, target: Ent, raw: number, structureFactor = 1): number {
  if (!target.alive || raw <= 0 || isInvulnerable(world, target)) return 0;
  let amt = raw;
  if (target.kind === "turret" || target.kind === "core") {
    amt *= structureFactor;
    if (world.time > 720) amt *= 1.6 + Math.min(1.8, (world.time - 720) / 240); // Overclock Surge grows: late-game structures melt so matches close
  }
  const resist = target.armor / (target.armor + 100);
  amt *= 1 - resist * 0.85;
  amt = Math.max(1, Math.round(amt));
  let remaining = amt;
  if (target.shield > 0) {
    const absorbed = Math.min(target.shield, remaining);
    target.shield -= absorbed;
    remaining -= absorbed;
  }
  target.hp -= remaining;
  target.lastDamageT = world.time;
  if (src) {
    target.lastAttackerId = src.id;
    target.lastAttackT = world.time;
    const sh = sourceHero(world, src);
    if (sh && sh.team !== target.team) {
      sh.damageDealt += amt;
      const ex = target.recent.find((r) => r.id === sh.id);
      if (ex) ex.t = world.time;
      else target.recent.push({ id: sh.id, t: world.time });
      if (target.recent.length > 6) target.recent.shift();
      if (target.kind === "hero" && target.recallT >= 0) target.recallT = -1;
    }
    if (sh && sh.lifesteal > 0 && sh.alive) {
      sh.hp = Math.min(sh.maxHp, sh.hp + amt * sh.lifesteal * 0.6);
    }
  }
  if ((target.kind === "hero" || target.kind === "boss") && amt >= 20) {
    world.events.push({ type: "hit", x: target.x, y: target.y - target.radius, amount: amt, team: target.team, color: src ? 0xffffff : 0xff6666 });
  }
  if (target.hp <= 0) {
    target.hp = 0;
    killEntity(world, src, target);
  }
  return amt;
}

function killEntity(world: World, src: Ent | null, target: Ent): void {
  target.alive = false;
  world.events.push({
    type: "death",
    x: target.x,
    y: target.y,
    radius: target.radius,
    color: target.def?.color ?? (target.team === 0 ? 0x38bdf8 : target.team === 1 ? 0xfb7185 : 0xd4d4d8),
    team: target.team,
    kind: target.kind,
  });
  const sh = sourceHero(world, src);
  const killerTeam = sh ? sh.team : target.lastAttackerId >= 0 ? (findEnt(world, target.lastAttackerId)?.team ?? -1) : -1;

  if (target.kind === "hero") {
    target.deaths++;
    target.respawnT = 5 + Math.min(13, target.level * 1.4);
    target.recallT = -1;
    target.targetId = -1;
    target.hasMove = false;
    target.hasAttackMove = false;
    target.shield = 0;
    target.stealthT = 0;
    let killerName = "Tower";
    if (sh && sh.team !== target.team) {
      sh.kills++;
      sh.gold += 300;
      gainXp(world, sh, 130);
      world.teamKills[sh.team]++;
      killerName = sh.def?.name ?? "Hero";
      if (!world.firstBlood) {
        world.firstBlood = true;
        world.events.push({ type: "announce", text: "FIRST BLOOD", team: sh.team, x: target.x, y: target.y });
      }
    } else if (killerTeam >= 0 && killerTeam !== target.team) {
      world.teamKills[killerTeam]++;
    }
    for (const r of target.recent) {
      const a = findEnt(world, r.id);
      if (a && a.kind === "hero" && a.team !== target.team && a.id !== sh?.id && world.time - r.t < 6) a.assists++;
    }
    target.recent = [];
    world.events.push({ type: "killfeed", text: `${killerName} ▸ ${target.def?.name}`, team: killerTeam, heroId: sh?.id ?? -1, x: target.x, y: target.y });
    return;
  }

  if (target.kind === "minion") {
    if (sh && sh.team !== target.team) {
      sh.cs++;
      sh.gold += target.minionKind === "siege" ? 65 : 22;
    }
    const xpVal = target.minionKind === "siege" ? 95 : target.minionKind === "ranged" ? 34 : 44;
    for (const h of world.heroes) {
      if (h.alive && h.team !== target.team && dist(h.x, h.y, target.x, target.y) < 850) gainXp(world, h, xpVal);
    }
    return;
  }

  if (target.kind === "turret" || target.kind === "core") {
    if (sh) sh.turretKills++;
    for (const h of world.heroes) if (h.team === killerTeam) h.gold += target.kind === "core" ? 0 : 240;
    world.events.push({
      type: "turretDown",
      text: target.kind === "core" ? "CORE DESTROYED" : "TURRET DESTROYED",
      team: target.team,
      lane: target.lane,
      kind: target.kind,
      x: target.x,
      y: target.y,
    });
    if (target.kind === "core") {
      world.finished = true;
      world.winner = killerTeam === 0 || killerTeam === 1 ? killerTeam : target.team === 0 ? 1 : 0;
      world.finishTime = world.time;
      world.events.push({ type: "announce", text: world.winner === 0 ? "VICTORY" : "DEFEAT", team: world.winner, x: target.x, y: target.y });
    } else {
      // core exposed?
      const defTeam = target.team;
      const destroyed = world.structures.filter((s) => s.kind === "turret" && s.team === defTeam && !s.alive).length;
      if (destroyed === 3)
        world.events.push({ type: "announce", text: "ENEMY CORE EXPOSED", team: defTeam === 0 ? 1 : 0, x: CORE_POS[defTeam].x, y: CORE_POS[defTeam].y });
    }
    return;
  }

  if (target.kind === "boss") {
    const team = sh ? sh.team : killerTeam;
    world.events.push({ type: "bossDown", text: "OVERCLOCK CORE SLAIN", team, x: target.x, y: target.y });
    if (team === 0 || team === 1) {
      for (const h of world.heroes) {
        if (h.team !== team) continue;
        h.gold += 260;
        h.bossBuffT = 90;
        h.shield = Math.max(h.shield, 350);
        h.shieldT = 90;
        recalcHero(world, h);
      }
    }
    target.nextSpawnT = world.time + 150;
    return;
  }

  if (target.kind === "camp") {
    world.events.push({ type: "campDown", text: target.campKind === "attack" ? "ATTACK BUFF" : "REGEN BUFF", team: killerTeam, x: target.x, y: target.y });
    const recipient =
      sh && sh.team === killerTeam
        ? sh
        : world.heroes
            .filter((h) => h.team === killerTeam && h.alive)
            .sort((a, b) => dist(a.x, a.y, target.x, target.y) - dist(b.x, b.y, target.x, target.y))[0];
    if (recipient) {
      recipient.campBuffT = 60;
      recipient.campBuffKind = target.campKind;
      recipient.gold += 80;
      recalcHero(world, recipient);
    }
    target.nextSpawnT = world.time + 75;
    return;
  }
}

function areaDamage(
  world: World,
  src: Ent,
  x: number,
  y: number,
  radius: number,
  amount: number,
  opts: { root?: number; slowPct?: number; slowDur?: number; structureFactor?: number } = {},
): void {
  const tryHit = (t: Ent) => {
    if (!t.alive || t.team === src.team) return;
    if (dist(x, y, t.x, t.y) > radius + t.radius) return;
    if (isInvulnerable(world, t)) return;
    applyDamage(world, src, t, amount, opts.structureFactor ?? 0.55);
    if (t.alive) {
      if (opts.root) t.rootT = Math.max(t.rootT, opts.root);
      if (opts.slowPct) {
        t.slowT = Math.max(t.slowT, opts.slowDur ?? 2);
        t.slowPct = Math.max(t.slowPct, opts.slowPct);
      }
    }
  };
  for (const h of world.heroes) tryHit(h);
  for (const m of world.minions) tryHit(m);
  for (const s of world.structures) tryHit(s);
  if (world.boss.alive) tryHit(world.boss);
  for (const c of world.camps) if (c.alive) tryHit(c);
}

function spawnProjectile(world: World, init: Partial<Ent>): Ent {
  // find inactive slot, else grow (bounded by caller discipline)
  let p = world.projectiles.find((q) => !q.alive);
  if (!p) {
    if (world.projectiles.length >= 340) {
      p = world.projectiles[world.projPoolCursor++ % world.projectiles.length];
    } else {
      p = baseEnt(world, "projectile", init.team ?? 0, init.x ?? 0, init.y ?? 0, init.radius ?? 10, 1);
      world.projectiles.push(p);
    }
  }
  const keepId = p.id;
  Object.assign(p, init, { id: keepId, kind: "projectile" as Kind, alive: true, hp: 1, maxHp: 1, hitIds: [] });
  world.byId.set(p.id, p);
  return p;
}

function nearestEnemy(
  world: World,
  from: Ent,
  range: number,
  kinds: Kind[],
  opts: { structures?: boolean; neutral?: boolean; excludeStealth?: boolean } = {},
): Ent | undefined {
  let best: Ent | undefined;
  let bestD = range * range;
  const consider = (t: Ent) => {
    if (!t.alive || t.team === from.team) return;
    if (!kinds.includes(t.kind)) return;
    if (t.kind === "turret" || t.kind === "core") {
      if (!opts.structures || isInvulnerable(world, t)) return;
    }
    if (t.team === -1 && !opts.neutral) return;
    if (opts.excludeStealth && t.stealthT > 0 && dist(from.x, from.y, t.x, t.y) > 200) return;
    const d = dist2(from.x, from.y, t.x, t.y);
    if (d < bestD) {
      bestD = d;
      best = t;
    }
  };
  for (const h of world.heroes) consider(h);
  for (const m of world.minions) consider(m);
  for (const d of world.drones) consider(d);
  if (opts.structures) for (const s of world.structures) consider(s);
  if (opts.neutral) {
    consider(world.boss);
    for (const c of world.camps) consider(c);
  }
  return best;
}

function nearestEnemyHero(world: World, from: Ent, range: number): Ent | undefined {
  let best: Ent | undefined;
  let bestD = range * range;
  for (const h of world.heroes) {
    if (!h.alive || h.team === from.team) continue;
    if (h.stealthT > 0 && dist(from.x, from.y, h.x, h.y) > 200) continue;
    const d = dist2(from.x, from.y, h.x, h.y);
    if (d < bestD) {
      bestD = d;
      best = h;
    }
  }
  return best;
}

function moveToward(e: Ent, x: number, y: number, speed: number, dt: number, stopDistance = 0): boolean {
  const dx = x - e.x,
    dy = y - e.y;
  const d = len(dx, dy);
  if (d <= stopDistance + 1) {
    e.vx = 0;
    e.vy = 0;
    return true;
  }
  const step = Math.min(d - stopDistance, speed * dt);
  if (d > 0.001) {
    e.vx = (dx / d) * (speed > 0 ? step / dt : 0);
    e.vy = (dy / d) * (speed > 0 ? step / dt : 0);
    e.facing = Math.atan2(dy, dx);
  }
  return false;
}

// ---------- commands (player + bots share) ----------
export function cmdMove(world: World, h: Ent, x: number, y: number): void {
  void world;
  h.hasMove = true;
  h.hasAttackMove = false;
  h.targetId = -1;
  h.moveX = clamp(x, 60, WORLD - 60);
  h.moveY = clamp(y, 60, WORLD - 60);
  h.recallT = -1;
}
export function cmdAttack(world: World, h: Ent, targetId: number): void {
  void world;
  const t = findEnt(world, targetId);
  if (!t || !t.alive) return;
  h.targetId = targetId;
  h.hasMove = false;
  h.hasAttackMove = false;
  h.moveX = t.x;
  h.moveY = t.y;
  h.hasMove = true;
  h.recallT = -1;
}
export function cmdAttackMove(world: World, h: Ent, x: number, y: number): void {
  void world;
  h.hasAttackMove = true;
  h.amX = clamp(x, 60, WORLD - 60);
  h.amY = clamp(y, 60, WORLD - 60);
  h.targetId = -1;
  h.hasMove = false;
  h.recallT = -1;
}
export function cmdStop(h: Ent): void {
  h.targetId = -1;
  h.hasMove = false;
  h.hasAttackMove = false;
  h.recallT = -1;
}
export function cmdRecall(world: World, h: Ent): void {
  void world;
  if (!h.alive) return;
  h.recallT = 0;
  h.targetId = -1;
  h.hasMove = false;
  h.hasAttackMove = false;
}

export function atBase(world: World, h: Ent): boolean {
  const c = CORE_POS[h.team];
  return dist(h.x, h.y, c.x, c.y) <= 400;
}

export function buyItem(world: World, hero: Ent, itemId: string): boolean {
  const def = ITEM_MAP.get(itemId);
  if (!def || !hero.alive || hero.kind !== "hero" || !atBase(world, hero)) return false;
  if (def.recipe) {
    // merged items are unique per hero (no stacking three Photon Cannons)
    if (hero.items.some((i) => i.id === def.id)) return false;
    // need one instance of each component
    const owned = new Map<string, number>();
    hero.items.forEach((it) => owned.set(it.id, (owned.get(it.id) ?? 0) + 1));
    for (const r of def.recipe) if ((owned.get(r) ?? 0) < 1) return false;
    if (hero.gold < def.cost) return false;
    let invested = def.cost;
    for (const r of def.recipe) {
      const idx = hero.items.findIndex((i) => i.id === r);
      invested += hero.items[idx].invested;
      hero.items.splice(idx, 1);
    }
    hero.gold -= def.cost;
    hero.items.push({ id: def.id, invested });
    recalcHero(world, hero);
    world.events.push({ type: "buy", heroId: hero.id, x: hero.x, y: hero.y, text: def.name });
    return true;
  }
  if (hero.items.length >= 6 || hero.gold < def.cost) return false;
  hero.gold -= def.cost;
  hero.items.push({ id: def.id, invested: def.cost });
  recalcHero(world, hero);
  world.events.push({ type: "buy", heroId: hero.id, x: hero.x, y: hero.y, text: def.name });
  return true;
}

export function sellItem(world: World, hero: Ent, index: number): boolean {
  if (!atBase(world, hero) || index < 0 || index >= hero.items.length) return false;
  const it = hero.items[index];
  hero.gold += Math.round(it.invested * 0.7);
  hero.items.splice(index, 1);
  recalcHero(world, hero);
  return true;
}

function botBuy(world: World, h: Ent): void {
  if (!atBase(world, h)) return;
  const PREF: Record<string, string[]> = {
    atlas: ["juggernaut", "aegis-core", "phantom-boots", "trinity-chip"],
    vector: ["photon-cannon", "rift-lens", "aegis-core", "photon-boots"],
    cache: ["rift-lens", "aegis-core", "photon-cannon", "phantom-boots"],
    nvme: ["overclock-blade", "juggernaut", "phantom-boots", "trinity-chip"],
    signal: ["overclock-blade", "juggernaut", "phantom-boots", "trinity-chip"],
    forge: ["juggernaut", "aegis-core", "overclock-blade", "phantom-boots"],
  };
  PREF.vector = ["photon-cannon", "rift-lens", "phantom-boots", "aegis-core"];
  const prefs = PREF[h.def!.id] ?? ["overclock-blade", "juggernaut", "aegis-core"];
  const has = (id: string) => h.items.some((i) => i.id === id);
  for (let attempt = 0; attempt < 6; attempt++) {
    // solder any affordable unowned merged item whose components we hold
    let soldered = false;
    for (const id of prefs) {
      if (!has(id) && buyItem(world, h, id)) {
        soldered = true;
        break;
      }
    }
    if (soldered) continue;
    if (h.items.length >= 6) return;
    // buy the next missing component for the first unowned preferred merged item
    const targetId = prefs.find((id) => !has(id));
    if (!targetId) {
      // late gold sink: another core component if a slot is free
      for (const id of ["spark", "lens", "plating", "chain", "vital"]) {
        if (buyItem(world, h, id)) break;
      }
      return;
    }
    const target = ITEM_MAP.get(targetId)!;
    const missing = (target.recipe ?? []).filter((id) => !has(id));
    let bought = false;
    for (const id of missing) {
      if (buyItem(world, h, id)) {
        bought = true;
        break;
      }
    }
    if (!bought) return;
  }
}

export function castAbility(world: World, hero: Ent, slot: number, aimX: number, aimY: number): boolean {
  if (!hero.alive || hero.kind !== "hero" || !hero.def) return false;
  const def = hero.def!.abilities[slot];
  if (!def || hero.level < def.unlockLevel || hero.cds[slot] > 0) return false;
  const isUlt = slot === 3;
  if (isUlt && hero.heat < 30) return false;
  const dx = aimX - hero.x,
    dy = aimY - hero.y;
  const dAim = len(dx, dy) || 1;
  const dirX = dx / dAim,
    dirY = dy / dAim;
  const clampRange = def.range > 0 ? Math.min(dAim, def.range) : dAim;
  const px = hero.x + dirX * clampRange;
  const py = hero.y + dirY * clampRange;
  let scale = def.amount + (def.adScale ?? 0) * hero.damage + (def.apScale ?? 0) * hero.ap;
  if (isUlt) scale *= 0.7 + (hero.heat / 100) * 0.9;
  hero.cds[slot] = def.cooldown;
  const heatBefore = hero.heat;
  if (isUlt) hero.heat = 0;
  else {
    hero.heat = Math.min(100, hero.heat + def.heat);
    if (hero.heat >= 100) hero.throttled = true;
  }
  hero.throttled = hero.throttled && hero.heat >= 60;
  void heatBefore;
  hero.facing = Math.atan2(dy, dx);
  world.events.push({
    type: "cast",
    x: hero.x,
    y: hero.y,
    x2: px,
    y2: py,
    radius: def.radius ?? 0,
    color: hero.def!.color,
    heroId: hero.id,
    kind: def.kind,
    amount: scale,
  });

  switch (def.kind) {
    case "bolt": {
      spawnProjectile(world, {
        team: hero.team,
        x: hero.x + dirX * 30,
        y: hero.y + dirY * 30,
        vx: dirX * (def.speed ?? 900),
        vy: dirY * (def.speed ?? 900),
        radius: 14,
        sourceId: hero.id,
        ownerHeroId: hero.id,
        projDamage: scale,
        projKind: "bolt",
        projSpeed: def.speed ?? 900,
        life: def.range / (def.speed ?? 900),
        pierce: true,
        slowPctOnHit: def.slowPct ?? 0,
        rootOnHit: def.rootTime ?? 0,
      });
      break;
    }
    case "mortar": {
      const proj = spawnProjectile(world, {
        team: hero.team,
        x: hero.x,
        y: hero.y,
        radius: 16,
        sourceId: hero.id,
        ownerHeroId: hero.id,
        projDamage: scale,
        projKind: "mortar",
        projSpeed: def.speed ?? 720,
        destX: px,
        destY: py,
        life: clampRange / (def.speed ?? 720) + 0.3,
        pierce: false,
        aoeRadius: def.radius ?? 160,
        vx: 0,
        vy: 0,
      });
      const dd = Math.max(1, len(proj.destX - proj.x, proj.destY - proj.y));
      proj.vx = ((proj.destX - proj.x) / dd) * proj.projSpeed;
      proj.vy = ((proj.destY - proj.y) / dd) * proj.projSpeed;
      break;
    }
    case "novaSelf": {
      areaDamage(world, hero, hero.x, hero.y, def.radius ?? 180, scale, {
        root: def.rootTime,
        slowPct: def.slowPct,
        slowDur: def.duration,
        structureFactor: 0.4,
      });
      world.events.push({ type: "explosion", x: hero.x, y: hero.y, radius: def.radius ?? 180, color: hero.def!.color, heroId: hero.id });
      break;
    }
    case "novaPoint": {
      areaDamage(world, hero, px, py, def.radius ?? 180, scale, { root: def.rootTime, slowPct: def.slowPct, slowDur: def.duration });
      world.events.push({ type: "explosion", x: px, y: py, radius: def.radius ?? 180, color: hero.def!.color, heroId: hero.id });
      break;
    }
    case "beam": {
      const ex = hero.x + dirX * def.range,
        ey = hero.y + dirY * def.range;
      world.events.push({ type: "beam", x: hero.x, y: hero.y, x2: ex, y2: ey, radius: def.radius ?? 46, color: hero.def!.color, heroId: hero.id });
      const segHit = (t: Ent) => {
        if (!t.alive || t.team === hero.team) return;
        // distance point-to-segment
        const vx = ex - hero.x,
          vy = ey - hero.y;
        const wx = t.x - hero.x,
          wy = t.y - hero.y;
        const c1 = wx * vx + wy * vy;
        const c2 = vx * vx + vy * vy;
        const tt = c2 > 0 ? clamp(c1 / c2, 0, 1) : 0;
        const projX = hero.x + vx * tt,
          projY = hero.y + vy * tt;
        if (dist(projX, projY, t.x, t.y) <= (def.radius ?? 46) + t.radius) {
          applyDamage(world, hero, t, scale, t.kind === "turret" || t.kind === "core" ? 0.5 : 1);
          if (def.rootTime && t.alive) t.rootT = Math.max(t.rootT, def.rootTime);
        }
      };
      for (const h of world.heroes) segHit(h);
      for (const m of world.minions) segHit(m);
      for (const s of world.structures) segHit(s);
      if (world.boss.alive) segHit(world.boss);
      break;
    }
    case "dash": {
      const target = px,
        ty = py;
      hero.x = clamp(target, 50, WORLD - 50);
      hero.y = clamp(ty, 50, WORLD - 50);
      areaDamage(world, hero, hero.x, hero.y, def.radius ?? 95, scale, { structureFactor: 0.3 });
      world.events.push({ type: "explosion", x: hero.x, y: hero.y, radius: def.radius ?? 95, color: hero.def!.color, heroId: hero.id });
      break;
    }
    case "blink": {
      hero.x = clamp(px, 50, WORLD - 50);
      hero.y = clamp(py, 50, WORLD - 50);
      world.events.push({ type: "explosion", x: hero.x, y: hero.y, radius: 60, color: hero.def!.color, heroId: hero.id });
      break;
    }
    case "execute": {
      let best: Ent | undefined;
      let bestD = def.range * def.range;
      const consider = (t: Ent) => {
        if (!t.alive || t.team === hero.team || t.kind === "trap" || t.kind === "drone") return;
        const dd = dist2(hero.x, hero.y, t.x, t.y);
        const prox = dist2(px, py, t.x, t.y);
        const score = Math.min(dd, prox + 40000);
        if (score < bestD) {
          bestD = score;
          best = t;
        }
      };
      for (const h of world.heroes) consider(h);
      for (const m of world.minions) consider(m);
      if (best) {
        const t: Ent = best;
        const backX = t.x - dirX * (t.radius + hero.radius + 14);
        const backY = t.y - dirY * (t.radius + hero.radius + 14);
        hero.x = clamp(backX, 50, WORLD - 50);
        hero.y = clamp(backY, 50, WORLD - 50);
        const lowBonus = t.hp / t.maxHp < 0.4 ? 1.6 : 1;
        applyDamage(world, hero, t, scale * lowBonus, 0.4);
        world.events.push({ type: "explosion", x: t.x, y: t.y, radius: def.radius ?? 90, color: hero.def!.color, heroId: hero.id });
      }
      break;
    }
    case "stealth": {
      hero.stealthT = def.duration ?? 2.5;
      hero.steroidT = Math.max(hero.steroidT, def.duration ?? 2.5);
      hero.shield = Math.min(hero.maxHp * 0.5, hero.shield + scale);
      hero.shieldT = Math.max(hero.shieldT, def.duration ?? 3);
      break;
    }
    case "shieldSelf": {
      hero.shield = Math.min(hero.maxHp * 0.6, hero.shield + scale);
      hero.shieldT = Math.max(hero.shieldT, def.duration ?? 5);
      break;
    }
    case "shieldAlly":
    case "healAlly": {
      let bestAlly: Ent = hero;
      let bestScore = Infinity;
      for (const h of world.heroes) {
        if (h.team !== hero.team || !h.alive) continue;
        const dd = dist(h.x, h.y, px, py);
        const score = dd + (h.hp / h.maxHp) * 300;
        if (score < bestScore && dist(h.x, h.y, hero.x, hero.y) <= def.range + 120) {
          bestScore = score;
          bestAlly = h;
        }
      }
      if (def.kind === "healAlly") {
        bestAlly.hp = Math.min(bestAlly.maxHp, bestAlly.hp + scale);
        world.events.push({ type: "heal", x: bestAlly.x, y: bestAlly.y, amount: scale, heroId: hero.id, color: 0x34d399 });
      } else {
        bestAlly.shield = Math.min(bestAlly.maxHp * 0.6, bestAlly.shield + scale);
        bestAlly.shieldT = Math.max(bestAlly.shieldT, def.duration ?? 5);
        world.events.push({ type: "heal", x: bestAlly.x, y: bestAlly.y, amount: scale, heroId: hero.id, color: 0x38bdf8 });
      }
      break;
    }
    case "restoreAll": {
      for (const h of world.heroes) {
        if (h.team !== hero.team || !h.alive) continue;
        if (dist(h.x, h.y, hero.x, hero.y) > (def.radius ?? 520)) continue;
        h.hp = Math.min(h.maxHp, h.hp + scale);
        h.shield = Math.min(h.maxHp * 0.6, h.shield + scale * 0.4);
        h.shieldT = Math.max(h.shieldT, 6);
        world.events.push({ type: "heal", x: h.x, y: h.y, amount: scale, heroId: hero.id, color: 0x34d399 });
      }
      break;
    }
    case "steroid": {
      hero.steroidT = Math.max(hero.steroidT, def.duration ?? 4);
      break;
    }
    case "trap": {
      const trap = baseEnt(world, "trap", hero.team, px, py, 22, 60);
      trap.ttl = def.duration ?? 25;
      trap.triggerRadius = def.radius ?? 100;
      trap.projDamage = scale;
      trap.rootOnHit = def.rootTime ?? 1.2;
      trap.sourceId = hero.id;
      trap.ownerHeroId = hero.id;
      trap.lane = hero.lane;
      world.traps.push(trap);
      break;
    }
    case "drone": {
      const drone = baseEnt(world, "drone", hero.team, clamp(px, 60, WORLD - 60), clamp(py, 60, WORLD - 60), 24, 340);
      drone.ttl = def.duration ?? 18;
      drone.projDamage = scale;
      drone.range = 400;
      drone.attackSpeed = 1.4;
      drone.sourceId = hero.id;
      drone.ownerHeroId = hero.id;
      drone.lane = hero.lane;
      world.drones.push(drone);
      break;
    }
    case "barrage": {
      const count = def.count ?? 6;
      const candidates: Ent[] = [];
      const consider = (t: Ent) => {
        if (!t.alive || t.team === hero.team) return;
        if (t.kind === "trap" || t.kind === "drone") return;
        if (dist(hero.x, hero.y, t.x, t.y) <= def.range + t.radius) candidates.push(t);
      };
      for (const h of world.heroes) consider(h);
      for (const m of world.minions) consider(m);
      for (const s of world.structures) if (!isInvulnerable(world, s)) consider(s);
      if (world.boss.alive && dist(hero.x, hero.y, world.boss.x, world.boss.y) <= def.range + world.boss.radius) candidates.push(world.boss);
      candidates.sort((a, b) => dist(hero.x, hero.y, a.x, a.y) - dist(hero.x, hero.y, b.x, b.y));
      if (candidates.length === 0) candidates.push({ x: px, y: py } as Ent);
      for (let i = 0; i < count; i++) {
        const t = candidates[i % candidates.length];
        const ang = Math.atan2((t.y ?? py) - hero.y, (t.x ?? px) - hero.x) + (i % 2 === 0 ? 1 : -1) * 0.12 * Math.ceil(i / 2);
        spawnProjectile(world, {
          team: hero.team,
          x: hero.x + Math.cos(ang) * 28,
          y: hero.y + Math.sin(ang) * 28,
          vx: Math.cos(ang) * (def.speed ?? 1100),
          vy: Math.sin(ang) * (def.speed ?? 1100),
          radius: 12,
          sourceId: hero.id,
          ownerHeroId: hero.id,
          projDamage: scale,
          projKind: "auto",
          projSpeed: def.speed ?? 1100,
          targetId: t.id ?? -1,
          life: 1.6,
          pierce: false,
        });
      }
      break;
    }
  }
  return true;
}

// ---------- bot AI ----------
function laneFrontPoint(world: World, h: Ent): { x: number; y: number } {
  let best: Ent | undefined;
  let bestProg = -1;
  for (const m of world.minions) {
    if (!m.alive || m.team !== h.team || m.lane !== h.lane) continue;
    if (m.laneProgress > bestProg) {
      bestProg = m.laneProgress;
      best = m;
    }
  }
  const pts = h.team === 0 ? LANE_POINTS[h.lane] : [...LANE_POINTS[h.lane]].reverse();
  if (best) {
    const prev = pts[Math.max(0, Math.min(best.wpIdx - 1, pts.length - 1))];
    const dx = best.x - prev.x,
      dy = best.y - prev.y;
    const dd = len(dx, dy) || 1;
    return { x: best.x - (dx / dd) * 190, y: best.y - (dy / dd) * 190 };
  }
  // behind own forward-most alive turret in this lane, else near enemy side scaling with turrets destroyed
  const structs = world.structures.filter((s) => s.team === h.team && s.lane === h.lane && s.kind === "turret" && s.alive);
  const fwd = structs.sort((a, b) => a.order - b.order)[0];
  if (fwd) {
    const c = CORE_POS[h.team];
    const dx = fwd.x - c.x,
      dy = fwd.y - c.y;
    const dd = len(dx, dy) || 1;
    return { x: fwd.x - (dx / dd) * 260, y: fwd.y - (dy / dd) * 260 };
  }
  const c = CORE_POS[h.team === 0 ? 1 : 0];
  return { x: c.x, y: c.y };
}

function botThink(world: World, h: Ent): void {
  if (!h.alive || h.recallT >= 0) return;
  const core = CORE_POS[h.team];
  const hpPct = h.hp / h.maxHp;
  botBuy(world, h);
  const enemyHeroNear = nearestEnemyHero(world, h, 850);
  // retreat / recall: run home under pressure (recall would be interrupted), channel only when safe
  if (hpPct < 0.34 || (hpPct < 0.48 && enemyHeroNear && dist(enemyHeroNear.x, enemyHeroNear.y, h.x, h.y) < 480 && enemyHeroNear.level >= h.level)) {
    if (enemyHeroNear && dist(enemyHeroNear.x, enemyHeroNear.y, h.x, h.y) < 760) {
      cmdMove(world, h, core.x, core.y);
    } else {
      cmdRecall(world, h);
    }
    return;
  }
  // turret safety: never stand under an enemy turret without a minion tanking it
  for (const s of world.structures) {
    if (!s.alive || s.team === h.team) continue;
    if (dist(h.x, h.y, s.x, s.y) > s.range + 90) continue;
    let tanked = false;
    for (const m of world.minions)
      if (m.alive && m.team === h.team && dist(m.x, m.y, s.x, s.y) <= s.range + m.radius + 40) {
        tanked = true;
        break;
      }
    if (!tanked) {
      const dx = h.x - s.x,
        dy = h.y - s.y;
      const dd = len(dx, dy) || 1;
      cmdMove(world, h, h.x + (dx / dd) * 330, h.y + (dy / dd) * 330);
      return;
    }
  }
  if (dist(h.x, h.y, core.x, core.y) < 420 && !enemyHeroNear) {
    if (hpPct < 0.95) {
      cmdMove(world, h, core.x, core.y);
      return;
    }
  }
  // objective goals
  h.aiGoalT -= 0.18;
  if (h.aiGoalT <= 0) {
    h.aiGoalT = 5 + world.rng.next() * 4;
    h.aiGoal = "lane";
    const bossAlive = world.boss.alive;
    if (bossAlive && h.level >= 4 && dist(h.x, h.y, world.boss.x, world.boss.y) < 1150 && !enemyHeroNear && world.rng.next() < 0.45) h.aiGoal = "boss";
    else {
      for (const c of world.camps) {
        if (c.alive && hpPct > 0.65 && dist(h.x, h.y, c.x, c.y) < 650 && world.rng.next() < 0.3) {
          h.aiGoal = "camp";
          break;
        }
      }
    }
  }
  if (h.aiGoal === "boss") {
    if (!world.boss.alive || (enemyHeroNear && dist(enemyHeroNear.x, enemyHeroNear.y, world.boss.x, world.boss.y) < 520)) {
      h.aiGoal = "lane";
    } else {
      const b = world.boss;
      if (dist(h.x, h.y, b.x, b.y) <= h.range + b.radius) {
        cmdAttack(world, h, b.id);
        botCast(world, h, b.x, b.y, true);
      } else cmdMove(world, h, b.x, b.y);
      return;
    }
  }
  if (h.aiGoal === "camp") {
    let camp: Ent | undefined;
    let bd = 700 * 700;
    for (const c of world.camps) {
      if (!c.alive) continue;
      const dd = dist2(h.x, h.y, c.x, c.y);
      if (dd < bd) {
        bd = dd;
        camp = c;
      }
    }
    if (!camp) h.aiGoal = "lane";
    else {
      if (dist(h.x, h.y, camp.x, camp.y) <= h.range + camp.radius) {
        cmdAttack(world, h, camp.id);
        botCast(world, h, camp.x, camp.y, false);
      } else cmdMove(world, h, camp.x, camp.y);
      return;
    }
  }

  const front = laneFrontPoint(world, h);
  // pick target
  let target: Ent | undefined;
  const eh = nearestEnemyHero(world, h, 620);
  let ownNear = 0,
    foeNear = 0;
  for (const m of world.minions) {
    if (!m.alive) continue;
    if (dist(m.x, m.y, h.x, h.y) < 500) {
      if (m.team === h.team) ownNear++;
      else foeNear++;
    }
  }
  if (eh) {
    // don't dive a hero who is hugging an untanked turret
    let diveUnsafe = false;
    for (const s of world.structures) {
      if (!s.alive || s.team !== eh.team) continue;
      if (dist(eh.x, eh.y, s.x, s.y) > s.range + 40) continue;
      let tanked = false;
      for (const m of world.minions)
        if (m.alive && m.team === h.team && dist(m.x, m.y, s.x, s.y) <= s.range + m.radius + 40) {
          tanked = true;
          break;
        }
      if (!tanked) {
        diveUnsafe = true;
        break;
      }
    }
    // also unsafe if we would have to walk deep into turret range to reach them
    if (!diveUnsafe) {
      for (const s of world.structures) {
        if (!s.alive || s.team !== eh.team) continue;
        if (dist(h.x, h.y, s.x, s.y) > s.range + 180) continue;
        let tanks = 0;
        for (const m of world.minions) if (m.alive && m.team === h.team && dist(m.x, m.y, s.x, s.y) <= s.range + m.radius + 40) tanks++;
        if (tanks < 2) {
          diveUnsafe = true;
          break;
        }
      }
    }
    const hpEdge = hpPct >= eh.hp / eh.maxHp - 0.12 && hpPct > 0.5;
    const meleeOk = ownNear > foeNear && hpEdge;
    const rangedOk = ownNear >= foeNear || eh.level < h.level;
    if (!diveUnsafe && ((h.def!.melee && meleeOk) || (!h.def!.melee && rangedOk) || eh.hp / eh.maxHp < 0.32)) target = eh;
  }
  if (!target) {
    // last-hit friendly: enemy minion we can finish
    let lh: Ent | undefined;
    let lhHp = Infinity;
    for (const m of world.minions) {
      if (!m.alive || m.team === h.team) continue;
      if (dist(h.x, h.y, m.x, m.y) <= h.range + m.radius && m.hp < lhHp) {
        lh = m;
        lhHp = m.hp;
      }
    }
    if (lh && lhHp < h.damage * 1.15) target = lh;
  }
  if (!target) {
    // structure if wave is tanking it
    for (const s of world.structures) {
      if (!s.alive || s.team === h.team || isInvulnerable(world, s)) continue;
      if (dist(h.x, h.y, s.x, s.y) > 780) continue;
      let tanking = false;
      for (const m of world.minions)
        if (m.alive && m.team === h.team && dist(m.x, m.y, s.x, s.y) < s.range + 120) {
          tanking = true;
          break;
        }
      if (tanking) {
        target = s;
        break;
      }
    }
  }
  if (!target) target = nearestEnemy(world, h, 520, ["hero", "minion"], { excludeStealth: true });

  const jitterX = Math.sin(world.time * 0.6 + h.id * 1.7) * 55;
  const jitterY = Math.cos(world.time * 0.45 + h.id * 2.3) * 55;
  if (target) {
    const d = dist(h.x, h.y, target.x, target.y);
    const reach = h.range + target.radius;
    if (target.kind === "hero" && !h.def!.melee && d < reach * 0.55 && d > 10) {
      const awayX = h.x + ((h.x - target.x) / d) * 240;
      const awayY = h.y + ((h.y - target.y) / d) * 240;
      cmdMove(world, h, awayX, awayY);
    } else if (d <= reach) {
      cmdAttack(world, h, target.id);
    } else {
      cmdMove(world, h, target.x, target.y);
    }
    botCast(world, h, target.x, target.y, target.kind === "hero");
    return;
  }
  cmdMove(world, h, front.x + jitterX, front.y + jitterY);
}

function botCast(world: World, h: Ent, tx: number, ty: number, vsHero: boolean): void {
  const defs = h.def!.abilities;
  const dTarget = dist(h.x, h.y, tx, ty);
  for (let slot = 0; slot < 3; slot++) {
    const def = defs[slot];
    if (h.cds[slot] > 0 || h.level < def.unlockLevel) continue;
    // aim prediction
    const tEnt = [...world.heroes, ...world.minions].find((e) => e.alive && Math.abs(e.x - tx) < 2 && Math.abs(e.y - ty) < 2);
    const lead = tEnt ? 0.18 : 0;
    const ax = tx + (tEnt ? tEnt.vx * lead : 0);
    const ay = ty + (tEnt ? tEnt.vy * lead : 0);
    switch (def.kind) {
      case "bolt":
      case "beam":
      case "mortar":
      case "novaPoint":
        if (dTarget <= def.range + 140) castAbility(world, h, slot, ax, ay);
        break;
      case "novaSelf":
        if (dTarget <= (def.radius ?? 180) + 60) castAbility(world, h, slot, ax, ay);
        break;
      case "dash":
      case "execute":
        if (vsHero && dTarget <= def.range + 60) castAbility(world, h, slot, ax, ay);
        else if (!vsHero && dTarget <= def.range * 0.6) castAbility(world, h, slot, ax, ay);
        break;
      case "blink":
        if (h.hp / h.maxHp < 0.4 && dTarget < 320) castAbility(world, h, slot, h.x + (h.x - tx), h.y + (h.y - ty));
        break;
      case "stealth":
        if (h.hp / h.maxHp < 0.55 && dTarget < 420) castAbility(world, h, slot, ax, ay);
        break;
      case "shieldSelf":
        if (h.hp / h.maxHp < 0.65 && dTarget < 600) castAbility(world, h, slot, ax, ay);
        break;
      case "healAlly":
      case "shieldAlly": {
        let hurt = false;
        for (const a of world.heroes) if (a.team === h.team && a.alive && a.hp / a.maxHp < 0.7 && dist(a.x, a.y, h.x, h.y) < 650) hurt = true;
        if (hurt) castAbility(world, h, slot, ax, ay);
        break;
      }
      case "steroid":
        if (vsHero && dTarget <= h.range + 160) castAbility(world, h, slot, ax, ay);
        break;
      case "trap":
        if (vsHero && dTarget < 420) castAbility(world, h, slot, ax, ay);
        break;
      case "drone":
        if (dTarget < 560 && (vsHero || world.rng.next() < 0.4)) castAbility(world, h, slot, ax, ay);
        break;
      case "barrage":
        if (dTarget <= def.range) castAbility(world, h, slot, ax, ay);
        break;
      case "restoreAll":
        if (h.hp / h.maxHp < 0.55) castAbility(world, h, slot, ax, ay);
        break;
      default:
        break;
    }
  }
  // ultimate
  const ult = defs[3];
  if (h.level >= ult.unlockLevel && h.cds[3] <= 0 && h.heat >= 45) {
    let near = 0;
    let lowHp = false;
    for (const e of world.heroes) {
      if (e.team === h.team || !e.alive) continue;
      if (dist(e.x, e.y, h.x, h.y) <= Math.max(ult.range, ult.radius ?? 0) + 120) {
        near++;
        if (e.hp / e.maxHp < 0.45) lowHp = true;
      }
    }
    const bossTarget = world.boss.alive && dist(h.x, h.y, world.boss.x, world.boss.y) <= ult.range + 100;
    if (near >= 1 && (lowHp || near >= 2 || h.hp / h.maxHp < 0.4 || bossTarget)) {
      castAbility(world, h, 3, tx, ty);
    }
  }
}

// ---------- spawning ----------
function spawnMinion(world: World, team: number, lane: Lane, kind: string, atT?: number): Ent {
  const mins = world.time / 60;
  const scale = 1 + mins * 0.09 + Math.max(0, mins - 8) * 0.22;
  const stats =
    kind === "siege"
      ? { hp: 1150 * scale, dmg: 42 * scale, range: 300, radius: 34, speed: 98 }
      : kind === "ranged"
        ? { hp: 330 * scale, dmg: 20 * scale, range: 355, radius: 22, speed: 120 }
        : { hp: 500 * scale, dmg: 24 * scale, range: 125, radius: 24, speed: 122 };
  const pts = team === 0 ? LANE_POINTS[lane] : [...LANE_POINTS[lane]].reverse();
  let x: number,
    y: number,
    wpIdx = 1;
  if (atT !== undefined) {
    const p = pointAlong(pts, atT);
    x = p.x;
    y = p.y;
    // waypoint index: first waypoint ahead of t position
    let acc = 0,
      total = 0;
    const lens: number[] = [];
    for (let i = 1; i < pts.length; i++) {
      const d = dist(pts[i - 1].x, pts[i - 1].y, pts[i].x, pts[i].y);
      lens.push(d);
      total += d;
    }
    const target = total * atT;
    for (let i = 1; i < pts.length; i++) {
      acc += lens[i - 1];
      if (acc >= target) {
        wpIdx = i;
        break;
      }
      wpIdx = i;
    }
    wpIdx = Math.min(wpIdx, pts.length - 1);
  } else {
    const c = CORE_POS[team];
    const ahead = pts[1];
    const ang = Math.atan2(ahead.y - c.y, ahead.x - c.x) + world.rng.range(-0.22, 0.22);
    x = c.x + Math.cos(ang) * 150;
    y = c.y + Math.sin(ang) * 150;
  }
  const m = baseEnt(world, "minion", team, x, y, stats.radius, stats.hp);
  m.lane = lane;
  m.wpIdx = wpIdx;
  m.minionKind = kind;
  m.damage = stats.dmg;
  m.range = stats.range;
  m.moveSpeedBase = stats.speed * (world.time > 720 ? 1.3 : 1);
  m.attackSpeed = kind === "siege" ? 0.7 : 1.15;
  m.facing = Math.atan2(pts[Math.min(wpIdx, pts.length - 1)].y - y, pts[Math.min(wpIdx, pts.length - 1)].x - x);
  m.laneProgress = atT !== undefined ? atT * 4500 : 0;
  world.minions.push(m);
  return m;
}

function spawnWave(world: World, initial: boolean): void {
  world.waveCount++;
  for (const team of [0, 1] as Team[]) {
    for (const lane of LANES) {
      const t = initial ? 0.045 + world.rng.next() * 0.01 : undefined;
      // super minion when enemy lane fully broken (both turrets down)
      const enemy = team === 0 ? 1 : 0;
      const laneBroken = world.structures.filter((s) => s.kind === "turret" && s.team === enemy && s.lane === lane && !s.alive).length >= 2;
      spawnMinion(world, team, lane, "melee", t);
      spawnMinion(world, team, lane, "melee", t);
      spawnMinion(world, team, lane, laneBroken ? "siege" : "melee", t);
      spawnMinion(world, team, lane, "ranged", t);
      if (world.waveCount % 3 === 0 && !laneBroken) spawnMinion(world, team, lane, "siege", t);
    }
  }
}

// ---------- world creation ----------
export function createWorld(cfg: WorldConfig): World {
  const world: World = {
    time: 0,
    rng: new Rng(cfg.seed),
    heroes: [],
    minions: [],
    structures: [],
    traps: [],
    drones: [],
    projectiles: [],
    projPoolCursor: 0,
    boss: undefined as unknown as Ent,
    camps: [],
    events: [],
    byId: new Map(),
    nextId: 1,
    playerHeroId: -1,
    finished: false,
    winner: -1,
    finishTime: 0,
    waveT: 25,
    waveCount: 0,
    firstBlood: false,
    teamKills: [0, 0],
    config: cfg,
    scoreSubmitted: false,
    surgeAnnounced: false,
  };

  // structures
  for (const team of [0, 1] as Team[]) {
    for (const lane of LANES) {
      const mk = (t: number, order: number, hp: number) => {
        const p = lanePoint(lane, team, t);
        const s = baseEnt(world, "turret", team, p.x, p.y, 46, hp);
        s.lane = lane;
        s.order = order;
        s.range = 365;
        s.damage = 82 + Math.round(world.time * 0);
        s.armor = 40;
        s.scanT = world.rng.next() * 0.15;
        world.structures.push(s);
      };
      mk(0.36, 0, 1500);
      mk(0.16, 1, 1850);
    }
    const c = CORE_POS[team];
    const core = baseEnt(world, "core", team, c.x, c.y, 66, 2700);
    core.range = 370;
    core.damage = 125;
    core.armor = 45;
    core.lane = "mid";
    core.order = 2;
    world.structures.push(core);
  }

  // boss
  const boss = baseEnt(world, "boss", -1, 1600, 1600, 72, 5800);
  boss.range = 450;
  boss.damage = 170;
  boss.armor = 25;
  boss.attackSpeed = 0.42;
  boss.alive = false;
  boss.nextSpawnT = 75;
  boss.scanT = 0;
  world.boss = boss;

  // camps (rotational pairs)
  const campDefs = [
    { x: 920, y: 1280, kind: "attack" },
    { x: 2280, y: 1920, kind: "attack" },
    { x: 1280, y: 2280, kind: "regen" },
    { x: 1920, y: 920, kind: "regen" },
  ];
  for (const cd of campDefs) {
    const c = baseEnt(world, "camp", -1, cd.x, cd.y, 36, 950);
    c.campKind = cd.kind;
    c.range = 380;
    c.damage = 52;
    c.armor = 10;
    c.attackSpeed = 0.9;
    c.moveSpeedBase = 0;
    world.camps.push(c);
  }

  // heroes draft
  const playerDef = HEROES.find((h) => h.id === cfg.playerHeroId) ?? HEROES[0];
  const pool = [...HEROES].filter((h) => h.id !== playerDef.id);
  const PREF: Record<Lane, string[]> = {
    top: ["atlas", "forge", "nvme"],
    mid: ["vector", "nvme", "cache", "forge"],
    bot: ["signal", "nvme", "cache", "atlas"],
  };
  const pickForLane = (lane: Lane): HeroDef => {
    for (const id of PREF[lane]) {
      const idx = pool.findIndex((h) => h.id === id);
      if (idx >= 0) return pool.splice(idx, 1)[0];
    }
    let idx = pool.findIndex((h) => h.lanes.includes(lane));
    if (idx < 0) idx = 0;
    return pool.splice(idx, 1)[0];
  };
  interface Assignment {
    def: HeroDef;
    lane: Lane;
    team: Team;
    isPlayer: boolean;
  }
  const assignments: Assignment[] = [];
  const playerLane = playerDef.lanes[0];
  assignments.push({ def: playerDef, lane: playerLane, team: 0, isPlayer: true });
  for (const lane of LANES) {
    if (lane === playerLane) continue;
    assignments.push({ def: pickForLane(lane), lane, team: 0, isPlayer: false });
  }
  for (const lane of LANES) {
    assignments.push({ def: pickForLane(lane), lane, team: 1, isPlayer: false });
  }

  const perTeamCount: [number, number] = [0, 0];
  for (const a of assignments) {
    // spawn already spread into each hero's own lane (no pile-up at the Core)
    const lp = lanePoint(a.lane, a.team, 0.028);
    const lp2 = lanePoint(a.lane, a.team, 0.05);
    const lang = Math.atan2(lp2.y - lp.y, lp2.x - lp.x);
    const perp = lang + Math.PI / 2;
    const off = (perTeamCount[a.team]++ - 1) * 95;
    const x = clamp(lp.x + Math.cos(perp) * off, 90, WORLD - 90);
    const y = clamp(lp.y + Math.sin(perp) * off, 90, WORLD - 90);
    const h = baseEnt(world, "hero", a.team, x, y, 30, a.def.baseHp);
    h.def = a.def;
    h.lane = a.lane;
    h.control = a.isPlayer && !cfg.allBots ? "player" : "bot";
    h.aiHomeRole = a.lane;
    h.thinkT = world.rng.next() * 0.18 + (a.team === 1 ? 0.05 : 0);
    h.gold = 500;
    recalcHero(world, h);
    h.hp = h.maxHp;
    if (a.team === 1) {
      // player team drafts lane-optimal allies, so normal/hard enemy bots get a stat edge to offset it
      const mult = cfg.difficulty === 0 ? 0.95 : cfg.difficulty === 2 ? 1.12 : 1.04;
      h.maxHp = Math.round(h.maxHp * mult);
      h.hp = h.maxHp;
      h.damage *= mult;
    }
    if (a.isPlayer) world.playerHeroId = h.id;
    world.heroes.push(h);
  }

  spawnWave(world, true);
  return world;
}

// ---------- per-entity steps ----------
function tickTimers(world: World, e: Ent, h: number): void {
  if (e.kind === "hero") {
    for (let i = 0; i < 4; i++) e.cds[i] = Math.max(0, e.cds[i] - h);
    e.attackCd = Math.max(0, e.attackCd - h);
    if (e.rootT > 0) e.rootT -= h;
    if (e.slowT > 0) {
      e.slowT -= h;
      if (e.slowT <= 0) e.slowPct = 0;
    }
    if (e.stealthT > 0) e.stealthT -= h;
    if (e.steroidT > 0) e.steroidT -= h;
    let recalc = false;
    if (e.bossBuffT > 0) {
      e.bossBuffT -= h;
      if (e.bossBuffT <= 0) recalc = true;
    }
    if (e.campBuffT > 0) {
      e.campBuffT -= h;
      if (e.campBuffT <= 0) recalc = true;
    }
    if (e.shieldT > 0) {
      e.shieldT -= h;
      if (e.shieldT <= 0) e.shield = 0;
    }
    if (e.throttled && e.heat < 60) e.throttled = false;
    if (e.heat > 0 && e.throttled === false) e.heat = Math.max(0, e.heat - h * 1.2);
    if (recalc) recalcHero(world, e);
    // passive income
    e.gold += h * 3;
    if (world.time > 20) gainXp(world, e, h * 5);
    // regen + fountain
    if (e.alive) {
      let r = e.regen;
      const c = CORE_POS[e.team];
      if (dist(e.x, e.y, c.x, c.y) <= 400) r += e.maxHp * 0.09;
      e.hp = Math.min(e.maxHp, e.hp + r * h);
    }
    if (!e.alive && e.respawnT > 0) {
      e.respawnT -= h;
      if (e.respawnT <= 0) {
        const c = CORE_POS[e.team];
        const slot = (e.id % 3) - 1;
        e.x = c.x + 130 + slot * 75;
        e.y = c.y + (e.team === 0 ? -40 : 40) + slot * 55;
        e.hp = e.maxHp;
        e.alive = true;
        e.heat = Math.max(0, e.heat - 30);
        e.recallT = -1;
        world.events.push({ type: "respawn", heroId: e.id, x: e.x, y: e.y, team: e.team });
      }
    }
  } else {
    e.attackCd = Math.max(0, e.attackCd - h);
    if (e.rootT > 0) e.rootT -= h;
    if (e.slowT > 0) {
      e.slowT -= h;
      if (e.slowT <= 0) e.slowPct = 0;
    }
  }
}

function basicAttack(world: World, attacker: Ent, target: Ent): void {
  attacker.attackCd = attacker.kind === "hero" ? attackPeriod(attacker) : 1 / Math.max(0.2, attacker.attackSpeed || 1);
  attacker.facing = Math.atan2(target.y - attacker.y, target.x - attacker.x);
  const srcHero = sourceHero(world, attacker);
  const isRanged = attacker.kind !== "hero" ? true : !attacker.def!.melee;
  const dmg = attacker.kind === "hero" ? attacker.damage : attacker.projDamage || attacker.damage;
  if (attacker.kind === "drone") {
    spawnProjectile(world, {
      team: attacker.team,
      x: attacker.x,
      y: attacker.y,
      sourceId: attacker.id,
      ownerHeroId: attacker.ownerHeroId,
      projDamage: dmg,
      projKind: "auto",
      projSpeed: 950,
      targetId: target.id,
      life: 1.4,
      radius: 10,
    });
    return;
  }
  if (
    isRanged &&
    (attacker.kind === "hero" || attacker.kind === "minion" || attacker.kind === "camp" || attacker.kind === "turret" || attacker.kind === "core")
  ) {
    spawnProjectile(world, {
      team: attacker.team,
      x: attacker.x,
      y: attacker.y,
      sourceId: attacker.id,
      ownerHeroId: srcHero ? srcHero.id : attacker.id,
      projDamage: dmg,
      projKind: "auto",
      projSpeed: attacker.kind === "turret" || attacker.kind === "core" ? 1250 : 900,
      targetId: target.id,
      life: 2.2,
      radius: attacker.kind === "minion" ? 9 : 11,
    });
  } else {
    const structure = target.kind === "turret" || target.kind === "core";
    applyDamage(world, attacker, target, dmg, structure ? (attacker.kind === "hero" ? 1.15 : 0.85) : 1);
    world.events.push({ type: "melee", x: target.x, y: target.y, radius: target.radius, color: 0xffffff, heroId: srcHero?.id ?? -1 });
  }
}

function heroStep(world: World, h: Ent, dt: number): void {
  if (!h.alive) {
    h.vx = 0;
    h.vy = 0;
    return;
  }
  if (h.control === "bot") {
    h.thinkT -= dt;
    if (h.thinkT <= 0) {
      h.thinkT = 0.16 + ((h.id * 37) % 5) * 0.03;
      botThink(world, h);
    }
  }
  if (h.recallT >= 0) {
    h.recallT += dt;
    h.vx = 0;
    h.vy = 0;
    if (h.recallT >= 6) {
      const c = CORE_POS[h.team];
      h.x = c.x + 110;
      h.y = c.y + (h.team === 0 ? -30 : 30);
      h.recallT = -1;
      world.events.push({ type: "recall", heroId: h.id, x: h.x, y: h.y, team: h.team });
    }
    return;
  }
  const speed = moveSpeed(h);
  // validate attack target
  let target: Ent | undefined;
  if (h.targetId >= 0) {
    const t = findEnt(world, h.targetId);
    if (t && t.alive && !isInvulnerable(world, t) && !(t.stealthT > 0 && dist(h.x, h.y, t.x, t.y) > 200)) target = t;
    else {
      h.targetId = -1;
      if (!h.hasAttackMove) h.hasMove = false;
    }
  }
  if (!target && h.hasAttackMove) {
    h.amScanT -= dt;
    if (h.amScanT <= 0) {
      h.amScanT = 0.12;
      target = nearestEnemy(world, h, 540, ["hero", "minion", "turret", "core", "boss", "camp"], { structures: true, neutral: true, excludeStealth: true });
      if (target) h.targetId = target.id;
    }
  }
  if (target) {
    const d = dist(h.x, h.y, target.x, target.y);
    const reach = h.range + target.radius;
    if (d > reach) {
      moveToward(h, target.x, target.y, speed, dt);
    } else {
      h.vx = 0;
      h.vy = 0;
      h.facing = Math.atan2(target.y - h.y, target.x - h.x);
      if (h.attackCd <= 0) basicAttack(world, h, target);
    }
    return;
  }
  if (h.hasAttackMove) {
    if (moveToward(h, h.amX, h.amY, speed, dt, 24)) {
      h.hasAttackMove = false;
      h.vx = 0;
      h.vy = 0;
    }
    return;
  }
  if (h.hasMove) {
    if (moveToward(h, h.moveX, h.moveY, speed, dt, 14)) {
      h.hasMove = false;
      h.vx = 0;
      h.vy = 0;
    }
    return;
  }
  h.vx = 0;
  h.vy = 0;
}

function minionStep(world: World, m: Ent, dt: number): void {
  if (!m.alive) return;
  const speed = m.rootT > 0 ? 0 : m.moveSpeedBase * (m.slowT > 0 ? 1 - m.slowPct : 1);
  m.scanT -= dt;
  if (m.scanT <= 0) {
    m.scanT = 0.22 + (m.id % 5) * 0.03;
    const t = nearestEnemy(world, m, 460, ["hero", "minion"], { structures: true, neutral: false, excludeStealth: true });
    // structures only if close (handled by nearest with structures flag off above? we need structure check)
    let chosen = t;
    if (!chosen) {
      let bd = 520 * 520;
      for (const s of world.structures) {
        if (!s.alive || s.team === m.team || isInvulnerable(world, s)) continue;
        const dd = dist2(m.x, m.y, s.x, s.y);
        if (dd < bd) {
          bd = dd;
          chosen = s;
        }
      }
    }
    m.targetId = chosen ? chosen.id : -1;
  }
  let target: Ent | undefined;
  if (m.targetId >= 0) {
    const t = findEnt(world, m.targetId);
    if (t && t.alive && !isInvulnerable(world, t)) target = t;
    else m.targetId = -1;
  }
  if (target) {
    const reach = m.range + target.radius;
    const d = dist(m.x, m.y, target.x, target.y);
    if (d <= reach + 6) {
      m.vx = 0;
      m.vy = 0;
      m.facing = Math.atan2(target.y - m.y, target.x - m.x);
      if (m.attackCd <= 0) basicAttack(world, m, target);
      return;
    }
    if (target.kind === "hero" || target.kind === "minion") {
      moveToward(m, target.x, target.y, speed, dt);
      return;
    }
    // structure target out of range: fall through to waypoint movement (will engage when close)
  }
  const pts = m.team === 0 ? LANE_POINTS[m.lane] : [...LANE_POINTS[m.lane]].reverse();
  const wp = pts[Math.min(m.wpIdx, pts.length - 1)];
  const before = dist(m.x, m.y, wp.x, wp.y);
  const done = moveToward(m, wp.x, wp.y, speed, dt, 30);
  m.laneProgress += speed * dt * (done ? 0.3 : 1);
  if ((done || before < 46) && m.wpIdx < pts.length - 1) m.wpIdx++;
  // if at final waypoint, attack core area target if any
  if (m.wpIdx >= pts.length - 1) {
    const ec = CORE_POS[m.team === 0 ? 1 : 0];
    if (dist(m.x, m.y, ec.x, ec.y) < 500) moveToward(m, ec.x, ec.y, speed, dt, 90);
  }
}

function structureStep(world: World, s: Ent, dt: number): void {
  if (!s.alive) return;
  s.scanT -= dt;
  // regen when out of combat (disabled late so sieges eventually break through)
  if (world.time < 480 && world.time - s.lastDamageT > 14 && s.hp < s.maxHp) {
    s.hp = Math.min(s.maxHp, s.hp + (s.kind === "core" ? 4 : 7) * dt);
  }
  if (s.scanT > 0) return;
  s.scanT = 0.15;
  const range = s.range;
  // hero aggro: hero who damaged allied hero recently inside range
  let target: Ent | undefined;
  for (const h of world.heroes) {
    if (!h.alive || h.team === s.team) continue;
    if (dist(h.x, h.y, s.x, s.y) > range + h.radius) continue;
    if (h.stealthT > 0) continue;
    let alliedMinionNear = false;
    for (const m of world.minions)
      if (m.alive && m.team === s.team && dist(m.x, m.y, s.x, s.y) <= range + m.radius) {
        alliedMinionNear = true;
        break;
      }
    const heroAggro = world.time - h.lastAttackT < 3 && h.lastAttackerId >= 0 && findEnt(world, h.lastAttackerId)?.team === s.team;
    if (!alliedMinionNear || heroAggro) {
      target = h;
      break;
    }
    break;
  }
  if (!target) {
    let bd = Infinity;
    for (const m of world.minions) {
      if (!m.alive || m.team === s.team) continue;
      const dd = dist(m.x, m.y, s.x, s.y);
      if (dd <= range + m.radius && dd < bd) {
        bd = dd;
        target = m;
      }
    }
    if (!target) {
      for (const h of world.heroes) {
        if (!h.alive || h.team === s.team || h.stealthT > 0) continue;
        if (dist(h.x, h.y, s.x, s.y) <= range + h.radius) {
          target = h;
          break;
        }
      }
    }
  }
  s.targetId = target ? target.id : -1;
  if (target && s.attackCd <= 0) {
    s.damage = s.kind === "core" ? 130 : 80 + (world.time / 60) * 6;
    basicAttack(world, s, target);
  }
}

function neutralStep(world: World, n: Ent, dt: number): void {
  if (n.kind === "boss") {
    if (!n.alive) {
      if (world.time >= n.nextSpawnT) {
        const mins = Math.floor(world.time / 60);
        n.maxHp = 5800 + mins * 260;
        n.hp = n.maxHp;
        n.alive = true;
        world.events.push({ type: "announce", text: "OVERCLOCK CORE SPAWNED", team: -1, x: n.x, y: n.y });
      }
      return;
    }
    n.scanT -= dt;
    if (n.scanT <= 0) {
      n.scanT = 0.25;
      const t = nearestEnemy(world, n, 520, ["hero", "minion"], { neutral: false });
      n.targetId = t ? t.id : -1;
    }
    if (n.targetId >= 0 && n.attackCd <= 0) {
      const t = findEnt(world, n.targetId);
      if (t && t.alive && dist(n.x, n.y, t.x, t.y) <= n.range + t.radius) {
        n.attackCd = 1 / n.attackSpeed;
        world.events.push({ type: "explosion", x: n.x, y: n.y, radius: 230, color: 0xfacc15, heroId: -1 });
        for (const h of world.heroes)
          if (h.alive && dist(h.x, h.y, n.x, n.y) <= 240 + h.radius) applyDamage(world, n, h, n.damage + (world.time / 60) * 8, 0.6);
        for (const m of world.minions) if (m.alive && dist(m.x, m.y, n.x, n.y) <= 240 + m.radius) applyDamage(world, n, m, n.damage, 0.6);
        n.facing = Math.atan2(t.y - n.y, t.x - n.x);
        return;
      }
    }
    return;
  }
  // camp guardian (stationary)
  if (!n.alive) {
    if (world.time >= n.nextSpawnT) {
      n.alive = true;
      n.hp = n.maxHp;
      world.events.push({ type: "campSpawn", x: n.x, y: n.y, team: -1 });
    }
    return;
  }
  n.scanT -= dt;
  if (n.scanT <= 0) {
    n.scanT = 0.25;
    const t = nearestEnemy(world, n, 430, ["hero", "minion"], { neutral: false });
    n.targetId = t ? t.id : -1;
  }
  if (n.targetId >= 0 && n.attackCd <= 0) {
    const t = findEnt(world, n.targetId);
    if (t && t.alive && dist(n.x, n.y, t.x, t.y) <= n.range + t.radius) {
      basicAttack(world, n, t);
    }
  }
}

function droneStep(world: World, d: Ent, dt: number): void {
  d.ttl -= dt;
  if (d.ttl <= 0 || !d.alive) return;
  d.scanT -= dt;
  if (d.scanT <= 0) {
    d.scanT = 0.2;
    d.targetId = nearestEnemy(world, d, 410, ["hero", "minion"], { excludeStealth: true })?.id ?? -1;
  }
  if (d.targetId >= 0 && d.attackCd <= 0) {
    const t = findEnt(world, d.targetId);
    if (t && t.alive && dist(d.x, d.y, t.x, t.y) <= d.range + t.radius) basicAttack(world, d, t);
  }
}

function projectileStep(world: World, dt: number): void {
  for (const p of world.projectiles) {
    if (!p.alive) continue;
    p.life -= dt;
    if (p.life <= 0) {
      if (p.projKind === "mortar") {
        areaDamage(world, findEnt(world, p.sourceId) ?? p, p.destX, p.destY, p.aoeRadius, p.projDamage, {});
        world.events.push({ type: "explosion", x: p.destX, y: p.destY, radius: p.aoeRadius, color: 0xffa640, heroId: p.ownerHeroId });
      }
      p.alive = false;
      continue;
    }
    if (p.projKind === "mortar") {
      const dd = dist(p.x, p.y, p.destX, p.destY);
      const stepd = p.projSpeed * dt;
      if (dd <= Math.max(stepd, 18)) {
        areaDamage(world, findEnt(world, p.sourceId) ?? p, p.destX, p.destY, p.aoeRadius, p.projDamage, {});
        world.events.push({ type: "explosion", x: p.destX, y: p.destY, radius: p.aoeRadius, color: 0xffa640, heroId: p.ownerHeroId });
        p.alive = false;
        continue;
      }
      p.x += ((p.destX - p.x) / dd) * stepd;
      p.y += ((p.destY - p.y) / dd) * stepd;
      p.facing = Math.atan2(p.vy, p.vx);
      continue;
    }
    if (p.projKind === "auto" && p.targetId >= 0) {
      const t = findEnt(world, p.targetId);
      if (!t || !t.alive || !t.alive) {
        p.alive = false;
        continue;
      }
      const dx = t.x - p.x,
        dy = t.y - p.y;
      const dd = len(dx, dy) || 1;
      const stepd = p.projSpeed * dt;
      if (dd <= stepd + t.radius + 6) {
        const srcEnt = findEnt(world, p.sourceId);
        const isStructure = t.kind === "turret" || t.kind === "core";
        applyDamage(world, srcEnt ?? p, t, p.projDamage, isStructure ? (srcEnt?.kind === "hero" ? 1.15 : 0.9) : 1);
        p.alive = false;
        continue;
      }
      p.x += (dx / dd) * stepd;
      p.y += (dy / dd) * stepd;
      p.vx = (dx / dd) * p.projSpeed;
      p.vy = (dy / dd) * p.projSpeed;
      p.facing = Math.atan2(dy, dx);
      continue;
    }
    // free flight (bolt)
    p.x += p.vx * dt;
    p.y += p.vy * dt;
    p.facing = Math.atan2(p.vy, p.vx);
    if (p.x < -60 || p.x > WORLD + 60 || p.y < -60 || p.y > WORLD + 60) {
      p.alive = false;
      continue;
    }
    const src = findEnt(world, p.sourceId);
    const tryHit = (t: Ent): boolean => {
      if (!t.alive || t.team === p.team || t.kind === "trap" || t.kind === "projectile") return false;
      if (p.hitIds.includes(t.id)) return false;
      if (isInvulnerable(world, t)) return false;
      if (dist(p.x, p.y, t.x, t.y) <= p.radius + t.radius) {
        p.hitIds.push(t.id);
        applyDamage(world, src ?? p, t, p.projDamage, t.kind === "turret" || t.kind === "core" ? 0.5 : 1);
        if (t.alive && p.slowPctOnHit) {
          t.slowT = Math.max(t.slowT, 1.6);
          t.slowPct = Math.max(t.slowPct, p.slowPctOnHit);
        }
        if (t.alive && p.rootOnHit) t.rootT = Math.max(t.rootT, p.rootOnHit);
        return true;
      }
      return false;
    };
    let hitAny = false;
    for (const h of world.heroes) if (tryHit(h)) hitAny = true;
    for (const m of world.minions) if (tryHit(m)) hitAny = true;
    for (const s of world.structures) if (tryHit(s)) hitAny = true;
    if (world.boss.alive) tryHit(world.boss);
    for (const c of world.camps) if (c.alive) tryHit(c);
    if (hitAny && !p.pierce) p.alive = false;
  }
}

function trapStep(world: World, dt: number): void {
  for (const t of world.traps) {
    if (!t.alive) continue;
    t.ttl -= dt;
    if (t.ttl <= 0) {
      t.alive = false;
      continue;
    }
    const src = findEnt(world, t.sourceId);
    let triggered = false;
    const check = (e: Ent) => {
      if (triggered || !e.alive || e.team === t.team) return;
      if (e.kind !== "hero" && e.kind !== "minion") return;
      if (dist(e.x, e.y, t.x, t.y) <= t.triggerRadius + e.radius) {
        applyDamage(world, src ?? t, e, t.projDamage, 0.5);
        if (e.alive) e.rootT = Math.max(e.rootT, t.rootOnHit);
        world.events.push({ type: "explosion", x: t.x, y: t.y, radius: 90, color: 0xfbbf24, heroId: t.ownerHeroId });
        triggered = true;
      }
    };
    for (const h of world.heroes) check(h);
    if (!triggered) for (const m of world.minions) check(m);
    if (triggered) t.alive = false;
  }
  if (world.traps.length > 0) {
    world.traps = world.traps.filter((t) => t.alive);
    for (const t of world.traps) {
      /* keep */
    }
    // prune dead from byId
    // (dead traps removed above by filter; ids of removed stay in map harmlessly)
  }
}

function integrate(world: World, dt: number): void {
  const movers: Ent[] = [];
  for (const h of world.heroes) if (h.alive) movers.push(h);
  for (const m of world.minions) if (m.alive) movers.push(m);
  for (const e of movers) {
    e.x += e.vx * dt;
    e.y += e.vy * dt;
  }
  // separation (bounded entity counts keep this cheap)
  for (let i = 0; i < movers.length; i++) {
    const a = movers[i];
    for (let j = i + 1; j < movers.length; j++) {
      const b = movers[j];
      const dx = b.x - a.x,
        dy = b.y - a.y;
      const rr = a.radius + b.radius;
      const d2 = dx * dx + dy * dy;
      if (d2 > rr * rr || d2 < 0.0001) continue;
      const d = Math.sqrt(d2);
      const push = ((rr - d) / d) * 0.5;
      const px = dx * push,
        py = dy * push;
      const aMobile = !(a.kind === "hero" && a.recallT >= 0);
      const bMobile = !(b.kind === "hero" && b.recallT >= 0);
      if (aMobile) {
        a.x -= px;
        a.y -= py;
      }
      if (bMobile) {
        b.x += px;
        b.y += py;
      }
    }
  }
  // structure solid pushout + world clamp
  const solids: Ent[] = [...world.structures.filter((s) => s.alive), world.boss, ...world.camps.filter((c) => c.alive)];
  for (const e of movers) {
    for (const s of solids) {
      const dx = e.x - s.x,
        dy = e.y - s.y;
      const rr = e.radius + s.radius * 0.92;
      const d2 = dx * dx + dy * dy;
      if (d2 < rr * rr && d2 > 0.0001) {
        const d = Math.sqrt(d2);
        e.x = s.x + (dx / d) * rr;
        e.y = s.y + (dy / d) * rr;
      }
    }
    e.x = clamp(e.x, 55, WORLD - 55);
    e.y = clamp(e.y, 55, WORLD - 55);
  }
}

export function stepWorld(world: World, dtRaw: number): void {
  if (world.finished) return;
  let remaining = Math.min(dtRaw, 0.1);
  while (remaining > 0.0001) {
    const h = Math.min(remaining, 1 / 60);
    remaining -= h;
    internalStep(world, h);
    if (world.finished) break;
  }
}

function internalStep(world: World, h: number): void {
  world.time += h;
  if (!world.surgeAnnounced && world.time > 720) {
    world.surgeAnnounced = true;
    world.events.push({ type: "announce", text: "OVERCLOCK SURGE — CORES DESTABILIZING", team: -1, x: 1600, y: 1600 });
  }
  if (world.time > 720) {
    // sudden death: exposed cores decay so fountain defence cannot stall forever
    const dps = 8 + ((world.time - 720) / 60) * 2;
    for (const s of world.structures) {
      if (s.kind !== "core" || !s.alive || isInvulnerable(world, s)) continue;
      s.hp -= dps * h;
      if (s.hp <= 0) {
        s.hp = 0;
        killEntity(world, null, s);
      }
    }
  }
  world.waveT -= h;
  if (world.waveT <= 0) {
    world.waveT = world.time > 360 ? 22 : 25;
    spawnWave(world, false);
  }
  for (const hero of world.heroes) tickTimers(world, hero, h);
  for (const m of world.minions) if (m.alive) tickTimers(world, m, h);
  for (const d of world.drones) tickTimers(world, d, h);

  for (const hero of world.heroes) heroStep(world, hero, h);
  for (const m of world.minions) if (m.alive) minionStep(world, m, h);
  for (const s of world.structures) structureStep(world, s, h);
  neutralStep(world, world.boss, h);
  for (const c of world.camps) neutralStep(world, c, h);
  for (const d of world.drones) if (d.alive) droneStep(world, d, h);
  projectileStep(world, h);
  trapStep(world, h);
  integrate(world, h);

  // cleanup dead minions/drones periodically; keep byId for corpses of heroes/structures
  if (world.minions.length > 240) {
    world.minions = world.minions.filter((m) => {
      if (!m.alive) world.byId.delete(m.id);
      return m.alive;
    });
  }
  world.drones = world.drones.filter((d) => {
    const keep = d.alive && d.ttl > 0;
    if (!keep) {
      d.alive = false;
      world.byId.delete(d.id);
    }
    return keep;
  });
}

export function computePlayerScore(world: World): number {
  const p = world.heroes.find((h) => h.id === world.playerHeroId);
  if (!p) return 0;
  const win = world.winner === p.team;
  let score = (win ? 1000 : 200) + p.kills * 150 + p.assists * 75 - p.deaths * 25 + p.turretKills * 200 + p.cs * 2;
  if (win) score += Math.max(0, Math.round((780 - world.finishTime) * 0.5));
  return Math.max(0, Math.round(score));
}

export function heroByDef(world: World, id: string): Ent | undefined {
  return world.heroes.find((h) => h.def?.id === id);
}
