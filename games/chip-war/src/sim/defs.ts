export type Lane = "top" | "mid" | "bot";
export type AbilityKind =
  | "bolt"
  | "novaPoint"
  | "novaSelf"
  | "dash"
  | "blink"
  | "stealth"
  | "shieldSelf"
  | "shieldAlly"
  | "healAlly"
  | "healSelf"
  | "steroid"
  | "trap"
  | "drone"
  | "beam"
  | "barrage"
  | "mortar"
  | "restoreAll"
  | "execute";

export interface AbilityDef {
  name: string;
  key: string;
  desc: string;
  kind: AbilityKind;
  cooldown: number;
  heat: number;
  unlockLevel: number;
  /** base damage/heal/shield amount */
  amount: number;
  adScale?: number;
  apScale?: number;
  range: number;
  radius?: number;
  duration?: number;
  /** projectile / dash / bolt speed */
  speed?: number;
  /** barrage bolt count */
  count?: number;
  slowPct?: number;
  rootTime?: number;
}

export interface HeroDef {
  id: string;
  name: string;
  title: string;
  role: string;
  desc: string;
  color: number;
  cssColor: string;
  lanes: Lane[];
  melee: boolean;
  attackRange: number;
  baseHp: number;
  hpPerLevel: number;
  baseDamage: number;
  damagePerLevel: number;
  baseAp: number;
  apPerLevel: number;
  armor: number;
  attackSpeed: number;
  moveSpeed: number;
  hpRegen: number;
  abilities: [AbilityDef, AbilityDef, AbilityDef, AbilityDef];
}

export const HEROES: HeroDef[] = [
  {
    id: "atlas",
    name: "ATLAS",
    title: "CPU Vanguard",
    role: "Tank · Top",
    desc: "Front-line processor. Slams, shields and locks enemies down while the team burns.",
    color: 0x38bdf8,
    cssColor: "#38bdf8",
    lanes: ["top", "bot"],
    melee: true,
    attackRange: 130,
    baseHp: 700,
    hpPerLevel: 92,
    baseDamage: 64,
    damagePerLevel: 4.5,
    baseAp: 0,
    apPerLevel: 2,
    armor: 30,
    attackSpeed: 0.85,
    moveSpeed: 338,
    hpRegen: 2.2,
    abilities: [
      {
        name: "Pulse Slam",
        key: "Q",
        desc: "Shockwave around ATLAS, damaging nearby enemies.",
        kind: "novaSelf",
        cooldown: 7,
        heat: 10,
        unlockLevel: 1,
        amount: 95,
        adScale: 0.9,
        range: 0,
        radius: 190,
      },
      {
        name: "Aegis Guard",
        key: "W",
        desc: "Gain a damage-absorbing shield.",
        kind: "shieldSelf",
        cooldown: 12,
        heat: 6,
        unlockLevel: 2,
        amount: 150,
        adScale: 0.4,
        apScale: 1.0,
        range: 0,
        duration: 5,
      },
      {
        name: "Seismic Lock",
        key: "E",
        desc: "Slam the ground: damage and root enemies around ATLAS.",
        kind: "novaSelf",
        cooldown: 11,
        heat: 12,
        unlockLevel: 4,
        amount: 75,
        adScale: 0.7,
        range: 0,
        radius: 175,
        rootTime: 1.1,
      },
      {
        name: "CORE NOVA",
        key: "R",
        desc: "OVERCLOCK: burn all Heat for a massive shockwave that roots enemies.",
        kind: "novaSelf",
        cooldown: 45,
        heat: 0,
        unlockLevel: 6,
        amount: 240,
        adScale: 1.4,
        range: 0,
        radius: 270,
        rootTime: 1.4,
      },
    ],
  },
  {
    id: "vector",
    name: "VECTOR",
    title: "GPU Mage",
    role: "Mage · Mid",
    desc: "Graphics artillery. Long-range bolts, bursts and a meteor that deletes clusters.",
    color: 0xa78bfa,
    cssColor: "#a78bfa",
    lanes: ["mid"],
    melee: false,
    attackRange: 500,
    baseHp: 540,
    hpPerLevel: 68,
    baseDamage: 50,
    damagePerLevel: 3.5,
    baseAp: 38,
    apPerLevel: 5,
    armor: 16,
    attackSpeed: 0.82,
    moveSpeed: 332,
    hpRegen: 1.6,
    abilities: [
      {
        name: "Photon Bolt",
        key: "Q",
        desc: "Fire a piercing energy bolt toward the mouse.",
        kind: "bolt",
        cooldown: 5,
        heat: 8,
        unlockLevel: 1,
        amount: 85,
        apScale: 0.9,
        range: 780,
        speed: 980,
      },
      {
        name: "Solar Flare",
        key: "W",
        desc: "Explode a targeted area after a short travel.",
        kind: "mortar",
        cooldown: 9,
        heat: 12,
        unlockLevel: 2,
        amount: 125,
        apScale: 1.0,
        range: 720,
        radius: 175,
        speed: 760,
      },
      {
        name: "Phase Blink",
        key: "E",
        desc: "Blink a short distance toward the mouse.",
        kind: "blink",
        cooldown: 10,
        heat: 6,
        unlockLevel: 4,
        amount: 0,
        range: 400,
      },
      {
        name: "METEOR PROTOCOL",
        key: "R",
        desc: "OVERCLOCK: call down a huge meteor on the target area.",
        kind: "mortar",
        cooldown: 50,
        heat: 0,
        unlockLevel: 6,
        amount: 300,
        apScale: 1.6,
        range: 800,
        radius: 270,
        speed: 620,
      },
    ],
  },
  {
    id: "cache",
    name: "CACHE",
    title: "RAM Support",
    role: "Support · Bot",
    desc: "Memory that mends. Heals, shields and slows pursuers to keep carries alive.",
    color: 0x34d399,
    cssColor: "#34d399",
    lanes: ["mid", "bot"],
    melee: false,
    attackRange: 470,
    baseHp: 580,
    hpPerLevel: 74,
    baseDamage: 46,
    damagePerLevel: 3,
    baseAp: 32,
    apPerLevel: 4.5,
    armor: 19,
    attackSpeed: 0.84,
    moveSpeed: 336,
    hpRegen: 2.4,
    abilities: [
      {
        name: "Restore Packet",
        key: "Q",
        desc: "Heal the ally nearest the mouse (or yourself).",
        kind: "healAlly",
        cooldown: 8,
        heat: 8,
        unlockLevel: 1,
        amount: 165,
        apScale: 1.2,
        range: 620,
      },
      {
        name: "Firewall",
        key: "W",
        desc: "Shield the ally nearest the mouse (or yourself).",
        kind: "shieldAlly",
        cooldown: 10,
        heat: 8,
        unlockLevel: 2,
        amount: 155,
        apScale: 1.0,
        range: 620,
        duration: 5,
      },
      {
        name: "Throttle Pulse",
        key: "E",
        desc: "Slow enemies around CACHE and damage them.",
        kind: "novaSelf",
        cooldown: 10,
        heat: 10,
        unlockLevel: 4,
        amount: 55,
        apScale: 0.5,
        range: 0,
        radius: 210,
        slowPct: 0.45,
        duration: 2,
      },
      {
        name: "SYSTEM RESTORE",
        key: "R",
        desc: "OVERCLOCK: restore all nearby allies and shield them.",
        kind: "restoreAll",
        cooldown: 60,
        heat: 0,
        unlockLevel: 6,
        amount: 310,
        apScale: 1.5,
        range: 0,
        radius: 520,
      },
    ],
  },
  {
    id: "nvme",
    name: "NVME",
    title: "SSD Assassin",
    role: "Assassin · Mid",
    desc: "Storage-speed duelist. Dashes in, vanishes, executes the wounded.",
    color: 0xf472b6,
    cssColor: "#f472b6",
    lanes: ["mid", "bot"],
    melee: true,
    attackRange: 135,
    baseHp: 620,
    hpPerLevel: 80,
    baseDamage: 74,
    damagePerLevel: 5.5,
    baseAp: 0,
    apPerLevel: 2,
    armor: 21,
    attackSpeed: 1.0,
    moveSpeed: 352,
    hpRegen: 1.8,
    abilities: [
      {
        name: "Dash Slice",
        key: "Q",
        desc: "Dash toward the mouse, slicing enemies passed.",
        kind: "dash",
        cooldown: 7,
        heat: 10,
        unlockLevel: 1,
        amount: 95,
        adScale: 0.8,
        range: 340,
        radius: 95,
      },
      {
        name: "Ghost Mode",
        key: "W",
        desc: "Vanish briefly and gain move speed.",
        kind: "stealth",
        cooldown: 12,
        heat: 8,
        unlockLevel: 2,
        amount: 70,
        adScale: 0.5,
        range: 0,
        duration: 2.5,
      },
      {
        name: "Execute",
        key: "E",
        desc: "Blink-strike the enemy nearest the mouse; bonus damage to low-HP targets.",
        kind: "execute",
        cooldown: 10,
        heat: 12,
        unlockLevel: 4,
        amount: 130,
        adScale: 1.0,
        range: 460,
        radius: 90,
      },
      {
        name: "SHADOW BARRAGE",
        key: "R",
        desc: "OVERCLOCK: launch a swarm of shadow bolts at nearby enemies.",
        kind: "barrage",
        cooldown: 45,
        heat: 0,
        unlockLevel: 6,
        amount: 85,
        adScale: 0.55,
        range: 540,
        count: 6,
        speed: 1100,
      },
    ],
  },
  {
    id: "signal",
    name: "SIGNAL",
    title: "I/O Marksman",
    role: "Marksman · Bot",
    desc: "Pure throughput. Piercing lances, snare mines and a storm of bolts.",
    color: 0xfbbf24,
    cssColor: "#fbbf24",
    lanes: ["bot"],
    melee: false,
    attackRange: 545,
    baseHp: 550,
    hpPerLevel: 70,
    baseDamage: 68,
    damagePerLevel: 4.8,
    baseAp: 10,
    apPerLevel: 2.5,
    armor: 15,
    attackSpeed: 1.05,
    moveSpeed: 336,
    hpRegen: 1.6,
    abilities: [
      {
        name: "Piercing Lance",
        key: "Q",
        desc: "Fire a wide piercing beam toward the mouse.",
        kind: "beam",
        cooldown: 6,
        heat: 8,
        unlockLevel: 1,
        amount: 115,
        adScale: 0.9,
        range: 680,
        radius: 46,
      },
      {
        name: "Snare Mine",
        key: "W",
        desc: "Place a mine that roots the first enemy stepping near.",
        kind: "trap",
        cooldown: 11,
        heat: 10,
        unlockLevel: 2,
        amount: 75,
        adScale: 0.5,
        range: 560,
        radius: 100,
        rootTime: 1.3,
        duration: 25,
      },
      {
        name: "Turbo Clock",
        key: "E",
        desc: "Overclock your attack speed and move speed briefly.",
        kind: "steroid",
        cooldown: 12,
        heat: 6,
        unlockLevel: 4,
        amount: 0,
        range: 0,
        duration: 4,
      },
      {
        name: "ORBITAL BARRAGE",
        key: "R",
        desc: "OVERCLOCK: rain bolts on enemies around the target area.",
        kind: "barrage",
        cooldown: 50,
        heat: 0,
        unlockLevel: 6,
        amount: 80,
        adScale: 0.5,
        range: 680,
        count: 8,
        speed: 1150,
      },
    ],
  },
  {
    id: "forge",
    name: "FORGE",
    title: "PSU Siege Engine",
    role: "Siege Tank · Top",
    desc: "A walking power supply. Mortars, plating, a sentry drone and a meltdown beam.",
    color: 0xfb923c,
    cssColor: "#fb923c",
    lanes: ["top", "mid"],
    melee: false,
    attackRange: 330,
    baseHp: 780,
    hpPerLevel: 100,
    baseDamage: 60,
    damagePerLevel: 4,
    baseAp: 20,
    apPerLevel: 3,
    armor: 34,
    attackSpeed: 0.72,
    moveSpeed: 316,
    hpRegen: 2.6,
    abilities: [
      {
        name: "Mortar Shell",
        key: "Q",
        desc: "Lob an explosive shell to the target area.",
        kind: "mortar",
        cooldown: 8,
        heat: 12,
        unlockLevel: 1,
        amount: 135,
        adScale: 0.7,
        apScale: 0.5,
        range: 670,
        radius: 155,
        speed: 720,
      },
      {
        name: "Reactive Plating",
        key: "W",
        desc: "Gain a heavy shield.",
        kind: "shieldSelf",
        cooldown: 13,
        heat: 8,
        unlockLevel: 2,
        amount: 190,
        apScale: 1.0,
        adScale: 0.3,
        range: 0,
        duration: 5,
      },
      {
        name: "Sentry Drone",
        key: "E",
        desc: "Deploy a drone that shoots nearby enemies for 18s.",
        kind: "drone",
        cooldown: 18,
        heat: 14,
        unlockLevel: 4,
        amount: 34,
        adScale: 0.45,
        range: 520,
        duration: 18,
      },
      {
        name: "MELTDOWN BEAM",
        key: "R",
        desc: "OVERCLOCK: unleash a devastating beam toward the mouse.",
        kind: "beam",
        cooldown: 55,
        heat: 0,
        unlockLevel: 6,
        amount: 280,
        adScale: 1.2,
        apScale: 0.6,
        range: 640,
        radius: 92,
      },
    ],
  },
];

export interface ItemStats {
  damage?: number;
  abilityPower?: number;
  maxHp?: number;
  armor?: number;
  attackSpeedPct?: number;
  moveSpeed?: number;
  hpRegen?: number;
  lifesteal?: number;
  bossShield?: number;
}

export interface ItemDef {
  id: string;
  name: string;
  desc: string;
  cost: number;
  /** component item ids consumed when soldered (merged items) */
  recipe?: string[];
  stats: ItemStats;
}

export const ITEMS: ItemDef[] = [
  { id: "spark", name: "Spark Blade", desc: "+14 Damage", cost: 350, stats: { damage: 14 } },
  { id: "plating", name: "Nano Plating", desc: "+180 Health, +8 Armor", cost: 300, stats: { maxHp: 180, armor: 8 } },
  { id: "lens", name: "Focus Lens", desc: "+22 Ability Power", cost: 350, stats: { abilityPower: 22 } },
  { id: "chain", name: "Chain Coil", desc: "+18% Attack Speed", cost: 350, stats: { attackSpeedPct: 18 } },
  { id: "vital", name: "Vital Cell", desc: "+3.5 Health Regen/s", cost: 300, stats: { hpRegen: 3.5 } },
  { id: "boots", name: "Ion Boots", desc: "+38 Move Speed", cost: 300, stats: { moveSpeed: 38 } },
  {
    id: "overclock-blade",
    name: "Overclock Blade",
    desc: "Solder: Spark + Chain. +32 Damage, +22% Attack Speed, 8% lifesteal",
    cost: 650,
    recipe: ["spark", "chain"],
    stats: { damage: 32, attackSpeedPct: 22, lifesteal: 0.08 },
  },
  {
    id: "aegis-core",
    name: "Aegis Core",
    desc: "Solder: Plating + Vital. +480 Health, +22 Armor, +7 Regen/s",
    cost: 650,
    recipe: ["plating", "vital"],
    stats: { maxHp: 480, armor: 22, hpRegen: 7 },
  },
  {
    id: "photon-cannon",
    name: "Photon Cannon",
    desc: "Solder: Lens + Chain. +55 Ability Power, +25% Attack Speed",
    cost: 650,
    recipe: ["lens", "chain"],
    stats: { abilityPower: 55, attackSpeedPct: 25 },
  },
  {
    id: "rift-lens",
    name: "Rift Lens",
    desc: "Solder: Lens + Vital. +48 Ability Power, +320 Health",
    cost: 650,
    recipe: ["lens", "vital"],
    stats: { abilityPower: 48, maxHp: 320 },
  },
  {
    id: "juggernaut",
    name: "Juggernaut PSU",
    desc: "Solder: Plating + Spark. +28 Damage, +380 Health, +14 Armor",
    cost: 650,
    recipe: ["plating", "spark"],
    stats: { damage: 28, maxHp: 380, armor: 14 },
  },
  {
    id: "phantom-boots",
    name: "Phantom Boots",
    desc: "Solder: Boots + Chain. +62 Move Speed, +16% Attack Speed",
    cost: 600,
    recipe: ["boots", "chain"],
    stats: { moveSpeed: 62, attackSpeedPct: 16 },
  },
  {
    id: "trinity-chip",
    name: "Trinity Chip",
    desc: "Solder: Spark + Lens + Plating. +28 Damage, +45 AP, +300 Health, +15 Armor",
    cost: 900,
    recipe: ["spark", "lens", "plating"],
    stats: { damage: 28, abilityPower: 45, maxHp: 300, armor: 15 },
  },
];

export const ITEM_MAP = new Map(ITEMS.map((i) => [i.id, i]));
