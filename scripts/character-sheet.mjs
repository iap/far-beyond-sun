#!/usr/bin/env node
// Character record sheet: derive a technical blueprint sheet from a Character
// record. The record is the source of truth; the SVG is generated, never
// hand-drawn.
//
//   node scripts/character-sheet.mjs [record.json] [outDir]
//   node scripts/character-sheet.mjs --check        fail if the SVG is stale
//
// The record shape is validated by validateRecord below: a `print` layer
// (slug, name, archetype, emblem, body{form, gender, heightM}) that reaches
// paper, and a `screen` layer (id, level, xp, items, stats, side, acceptance)
// that is runtime state and review. docs/world/characters/README.md shows a
// worked example; an engine Character alone is not a valid record.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Write via a sibling temp file + rename, so a crash never truncates the target. */
export function writeAtomic(path, content) {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, content);
  renameSync(tmp, path);
}
export const DEFAULT_RECORD = join(ROOT, "docs/world/characters/wanderer-01.json");
/** Directory the no-argument set mode reads; CHARACTERS_DIR lets a test point at a missing set. */
export const CHARACTERS_DIR = process.env.CHARACTERS_DIR ? resolve(process.env.CHARACTERS_DIR) : dirname(DEFAULT_RECORD);

/** Sheet scale: every view is drawn from this, and labels its own ratio. */
export const PX_PER_M = 300;
export const CANVAS = { w: 1600, h: 1000 };
/** One layout module: every panel edge and size is a multiple of it, and the drawn grid is 3 modules. */
export const GRID = 8;
/** The hero panel fits a figure up to this height at the sheet scale. */
export const MAX_HEIGHT_M = 1.86;
export const SIDES = ["blue", "red"];
/** The three peoples of the world; a form is a parameter of one base, not a separate character. */
export const FORMS = ["human", "android", "alien"];
/** How much narrower a form is than the human base; applied to every drawn width. */
export const FORM_SCALE = { human: 1, android: 0.94, alien: 0.86 };
export const GENDERS = ["male", "female"];
export const EMBLEMS = ["spark"];
export const ACCEPTANCE_STATUSES = ["pass", "n/a"];
export const MIN_TYPE = 14;
/** Longest free text drawn in a title-block value slot; keeps fit() from throwing. */
export const MAX_TEXT_LENGTH = 24;
/** Apple HIG type roles, in sheet units. Nothing here is below the skill's floor. */
export const TYPE = {
  micro: 14, // table rows, notes
  callout: 16, // dimension labels
  title3: 20, // panel titles
  title1: 28, // character name
  largeTitle: 34, // sheet title
};
const SIDE_COLOR = { blue: "#3b82f6", red: "#fb7185" };
const FONT = "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif";
const INK = {
  ground: "#071320",
  panel: "#0a1828",
  edge: "#1d3a55",
  grid: "#14304a",
  line: "#e6f0ff",
  detail: "#a9c1dc",
  dim: "#7f9cba",
  con: "#3f5e7d",
  accent: "#67e8f9",
  warm: "#f59e0b",
};

/** Panel boxes: one grid, no rounded cards. Every value is a multiple of GRID. */
const L = {
  hero: { x: 32, y: 112, w: 568, h: 648 },
  spec: { x: 32, y: 776, w: 568, h: 192 },
  joint: { x: 616, y: 112, w: 384, h: 384 },
  rig: { x: 616, y: 512, w: 384, h: 296 },
  legend: { x: 616, y: 824, w: 384, h: 144 },
  turn: { x: 1016, y: 112, w: 552, h: 384 },
  title: { x: 1016, y: 512, w: 552, h: 456 },
};

const num = (v) => String(Math.round(v * 100) / 100);
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const isObj = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

/** Rough width of one line in the system sans stack, for overflow guards. */
/** Upper-bound advance per character class, in em, from measured SF Pro metrics. */
function advance(ch) {
  if (ch === " ") return 0.25;
  if ("iIlj|!.,'`;:".includes(ch)) return 0.3;
  if ("WM@%".includes(ch)) return 0.95;
  if ("mw".includes(ch)) return 0.8;
  if (ch === "\u2026") return 0.95;
  if (/[0-9]/.test(ch)) return 0.62;
  if (/[A-Z]/.test(ch)) return 0.72;
  if (/[a-z]/.test(ch)) return 0.53;
  return 0.45;
}

/** Conservative width estimate: over-estimate, never under-estimate, and count tracking. */
export function estW(s, size, tracking = 0) {
  let em = 0;
  for (const ch of s) em += advance(ch);
  return em * size + Math.max(0, s.length - 1) * tracking;
}

/** Throw at generation time when a label cannot fit its slot. */
function fit(s, size, maxW, tracking = 0, where = "its slot") {
  const w = estW(s, size, tracking);
  if (w > maxW) throw new Error(`text overflows ${where} by ${num(w - maxW)}: "${s}" (${num(w)} > ${num(maxW)} at ${size})`);
  return s;
}

/** Cut a free-form value (an item name) to its slot instead of overflowing it. */
/**
 * Stable document identity for a record: the slug's trailing number, so the
 * six sheets are FBS-CHR-0001..0006 rather than one shared placeholder.
 * validateRecord enforces the numbered suffix; uniqueness across the set is
 * checked where the whole set is read.
 */
export function docId(record) {
  const n = String(record.print.slug).match(/(\d+)$/)?.[1];
  if (!n) throw new Error(`slug "${record.print.slug}" has no numeric suffix: cannot derive a document id`);
  return `FBS-CHR-${n.padStart(4, "0")}`;
}

/** Duplicate document ids across a record set: distinct slugs may share a number. */
export function duplicateDocIds(records) {
  const seen = new Map();
  const dupes = [];
  for (const record of records) {
    let id;
    try {
      id = docId(record);
    } catch {
      continue; // validateRecord reports the underivable slug; this check is set-level only
    }
    if (seen.has(id)) dupes.push(`${id}: ${seen.get(id)} and ${record.print.slug}`);
    else seen.set(id, record.print.slug);
  }
  return dupes;
}

/** Canonical JSON: property order must not change an identity derived from content. */
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (isObj(value))
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, canonical(value[k])]),
    );
  return value;
}

/**
 * Content-derived revision: SHA-256 over every record field the sheet draws
 * (print, and the screen fields in the title block and description), in a
 * canonical order. It changes exactly when the rendered sheet changes.
 */
export function revisionOf(record) {
  const rendered = {
    print: record.print,
    screen: {
      id: record.screen.id,
      side: record.screen.side,
      level: record.screen.level,
      items: record.screen.items,
      acceptance: record.screen.acceptance,
    },
  };
  return createHash("sha256")
    .update(JSON.stringify(canonical(rendered)))
    .digest("hex")
    .slice(0, 6)
    .toUpperCase();
}

export function clip(s, size, maxW, tracking = 0) {
  if (estW(s, size, tracking) <= maxW) return s;
  let cut = s;
  while (cut.length > 1 && estW(`${cut}\u2026`, size, tracking) > maxW) cut = cut.slice(0, -1);
  return `${cut}\u2026`;
}

export function validateRecord(record) {
  const errors = [];
  if (!isObj(record)) return ["record must be a JSON object"];
  // Separation principle: `print` is what reaches paper (durable identity and
  // body), `screen` is runtime state and review (never printed as form).
  const print = record.print;
  const screen = record.screen;
  if (!isObj(print)) errors.push("print must be an object: the layer that reaches paper");
  else {
    for (const f of ["slug", "name", "archetype"]) if (typeof print[f] !== "string" || !print[f]) errors.push(`print.${f} must be a non-empty string`);
    if (typeof print.archetype === "string" && print.archetype.length > MAX_TEXT_LENGTH)
      errors.push(`print.archetype must be at most ${MAX_TEXT_LENGTH} characters`);
    if (typeof print.slug === "string" && print.slug && !/^[a-z0-9]+(?:-[a-z0-9]+)*-\d+$/.test(print.slug))
      errors.push("print.slug must be lowercase kebab-case ending in a number: the document id derives from it");
    if (!EMBLEMS.includes(print.emblem)) errors.push(`print.emblem must be one of ${EMBLEMS.join(", ")}`);
    if (!isObj(print.body)) errors.push("print.body must be an object");
    else {
      if (!FORMS.includes(print.body.form)) errors.push(`print.body.form must be one of ${FORMS.join(", ")}`);
      if (!GENDERS.includes(print.body.gender)) errors.push(`print.body.gender must be one of ${GENDERS.join(", ")}`);
      if (typeof print.body.heightM !== "number" || !Number.isFinite(print.body.heightM) || print.body.heightM <= 0)
        errors.push("print.body.heightM must be a positive number");
      else if (print.body.heightM > MAX_HEIGHT_M) errors.push(`print.body.heightM must be <= ${MAX_HEIGHT_M} at the sheet scale`);
    }
  }
  if (!isObj(screen)) errors.push("screen must be an object: runtime state and review");
  else {
    if (typeof screen.id !== "string" || !screen.id) errors.push("screen.id must be a non-empty string");
    else if (screen.id.length > MAX_TEXT_LENGTH) errors.push(`screen.id must be at most ${MAX_TEXT_LENGTH} characters`);
    if (!Number.isInteger(screen.level) || screen.level < 1) errors.push("screen.level must be an integer >= 1");
    if (!Number.isInteger(screen.xp) || screen.xp < 0) errors.push("screen.xp must be an integer >= 0");
    if (!Array.isArray(screen.items) || !screen.items.every((i) => typeof i === "string")) errors.push("screen.items must be a string array");
    if (!isObj(screen.stats)) errors.push("screen.stats must be an object");
    else
      for (const k of ["hp", "damage", "speed"])
        if (typeof screen.stats[k] !== "number" || !Number.isFinite(screen.stats[k]) || screen.stats[k] < 0)
          errors.push(`screen.stats.${k} must be a finite number >= 0`);
    if (!SIDES.includes(screen.side)) errors.push(`screen.side must be one of ${SIDES.join(", ")}`);
    const a = screen.acceptance;
    if (!isObj(a)) errors.push("screen.acceptance must be an object: a sheet is an acceptance artifact");
    else {
      for (const k of ["silhouette", "camera", "lod"])
        if (!ACCEPTANCE_STATUSES.includes(a[k])) errors.push(`screen.acceptance.${k} must be one of ${ACCEPTANCE_STATUSES.join(", ")}`);
      if (typeof a.reviewer !== "string" || !a.reviewer) errors.push("screen.acceptance.reviewer must be a non-empty string");
      else if (a.reviewer.length > MAX_TEXT_LENGTH) errors.push(`screen.acceptance.reviewer must be at most ${MAX_TEXT_LENGTH} characters`);
    }
  }
  return errors;
}

/**
 * Every drawn number derives from the record here: one anchor (heightM), one
 * scale, and segments that sum to the whole by construction.
 */
export function derive(record, pxPerM = PX_PER_M) {
  const { form, gender, heightM } = record.print.body;
  const h = heightM * pxPerM;
  const headH = h * 0.133;
  const legLen = h * 0.52;
  const torsoLen = h - headH - legLen;
  const female = gender === "female";
  // Gender is a preset of width modifiers over one landmark set, not a second
  // skeleton: anthropometry shows the vertical landmarks are nearly identical
  // between sexes, and shoulder-to-hip is the strongest readable cue.
  const body = {
    form,
    gender,
    depth: FORM_SCALE[form],
    shoulderX: 0.115 * (female ? 0.94 : 1),
    shoulderR: 0.032,
    armpit: 0.1 * (female ? 0.95 : 1),
    waist: 0.065 * (female ? 0.9 : 1),
    hip: 0.085 * (female ? 1.1 : 1),
    hipX: 0.045 * (female ? 1.18 : 1),
    thighW: 0.085 * (female ? 0.94 : 1),
    armW: 0.05 * (female ? 0.95 : 1),
    headRx: 0.05 * (female ? 0.96 : 1),
  };
  body.elbowX = body.shoulderX + 0.023;
  body.wristX = body.shoulderX + 0.03;
  body.handX = body.shoulderX + 0.031;
  // Measured at the joint centres, not the outer silhouette of the shoulder hubs.
  const shoulderW = 2 * body.shoulderX * h;
  const toM = (px) => (px / pxPerM).toFixed(2);
  return {
    pxPerM,
    heightM,
    body,
    h,
    headH,
    torsoLen,
    legLen,
    shoulderW,
    chinY: legLen + torsoLen,
    hipY: legLen,
    m: { head: toM(headH), torso: toM(torsoLen), leg: toM(legLen), total: toM(h) },
  };
}

// ---------------------------------------------------------------- svg helpers

function text(x, y, s, o = {}) {
  const { size = 15, fill = INK.line, weight = 400, anchor = "start", tracking = 0, cls = "" } = o;
  const ls = tracking ? ` letter-spacing="${tracking}"` : "";
  const c = cls ? ` class="${cls}"` : "";
  return `<text x="${num(x)}" y="${num(y)}" font-family="${FONT}" font-size="${size}" font-weight="${weight}" fill="${fill}" text-anchor="${anchor}"${ls}${c}>${esc(s)}</text>`;
}

function rich(x, y, code, title, o = {}) {
  const { size = TYPE.title3, fill = INK.line, weight = 700 } = o;
  return `<text x="${num(x)}" y="${num(y)}" font-family="${FONT}" font-size="${size}" font-weight="${weight}" letter-spacing="1.5" fill="${fill}"><tspan fill="${INK.accent}">${esc(code)}</tspan>  ${esc(title)}</text>`;
}

function panel(box, code, title, ratio) {
  const { x, y, w, h } = box;
  const parts = [`<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="${INK.panel}" stroke="${INK.edge}" stroke-width="1"/>`];
  if (code) {
    const room = w - 28 - (ratio ? estW(ratio, 14, 1) + 16 : 0);
    fit(`${code}  ${title}`, TYPE.title3, room, 1.5, `panel ${code} title`);
    parts.push(rich(x + 14, y + 28, code, title));
  }
  if (ratio) parts.push(text(x + w - 14, y + 28, ratio, { size: TYPE.micro, anchor: "end", fill: INK.dim, weight: 600, tracking: 1 }));
  return parts.join("\n");
}

function rule(x0, y, x1, cls = "chrome") {
  return `<line class="${cls}" x1="${num(x0)}" y1="${num(y)}" x2="${num(x1)}" y2="${num(y)}"/>`;
}

/** Vertical dimension: witness lines toward the object, ticks, rotated value. */
function dimV(x, y0, y1, label, o = {}) {
  const { dir = 1, ext = 24, size = TYPE.callout } = o;
  const parts = [`<line class="dimline" x1="${num(x)}" y1="${num(y0)}" x2="${num(x)}" y2="${num(y1)}"/>`];
  for (const y of [y0, y1]) {
    parts.push(`<line class="dimline" x1="${num(x - 4)}" y1="${num(y + 4)}" x2="${num(x + 4)}" y2="${num(y - 4)}"/>`);
    parts.push(`<line class="con" x1="${num(x)}" y1="${num(y)}" x2="${num(x + dir * ext)}" y2="${num(y)}"/>`);
  }
  const mid = (y0 + y1) / 2;
  parts.push(
    `<text x="${num(x - 7)}" y="${num(mid)}" transform="rotate(-90 ${num(x - 7)} ${num(mid)})" font-family="${FONT}" font-size="${size}" font-weight="600" fill="${INK.dim}" text-anchor="middle" class="dimtxt">${esc(label)}</text>`,
  );
  return parts.join("\n");
}

function dimH(y, x0, x1, label, o = {}) {
  const { ext = 20, size = 14 } = o;
  const parts = [`<line class="dimline" x1="${num(x0)}" y1="${num(y)}" x2="${num(x1)}" y2="${num(y)}"/>`];
  for (const x of [x0, x1]) {
    parts.push(`<line class="dimline" x1="${num(x - 4)}" y1="${num(y + 4)}" x2="${num(x + 4)}" y2="${num(y - 4)}"/>`);
    parts.push(`<line class="con" x1="${num(x)}" y1="${num(y)}" x2="${num(x)}" y2="${num(y + ext)}"/>`);
  }
  parts.push(text((x0 + x1) / 2, y - 8, label, { size, anchor: "middle", fill: INK.dim, weight: 600, cls: "dimtxt" }));
  return parts.join("\n");
}

function star(cx, cy, r, cls = "det") {
  const k = r * 0.26;
  return `<path class="${cls}" d="M${num(cx)},${num(cy - r)} L${num(cx + k)},${num(cy - k)} L${num(cx + r)},${num(cy)} L${num(cx + k)},${num(cy + k)} L${num(cx)},${num(cy + r)} L${num(cx - k)},${num(cy + k)} L${num(cx - r)},${num(cy)} L${num(cx - k)},${num(cy - k)} Z"/>`;
}

// ---------------------------------------------------------------- the figure

const F = { chin: 0.867, chest: 0.7, waist: 0.6, hip: 0.52, knee: 0.28, ankle: 0.045 };

function figCtx(H, cx, ground, body) {
  return { H, cx, ground, body };
}
const sx = (c, f) => c.cx + f * c.H;
const sy = (c, f) => c.ground - f * c.H;

function limb(c, a, b, wa, wb) {
  const [x0, y0] = [sx(c, a[0]), sy(c, a[1])];
  const [x1, y1] = [sx(c, b[0]), sy(c, b[1])];
  const dx = x1 - x0;
  const dy = y1 - y0;
  const len = Math.hypot(dx, dy) || 1;
  const nx = -dy / len;
  const ny = dx / len;
  const w0 = (wa * c.H) / 2;
  const w1 = (wb * c.H) / 2;
  return [
    [x0 + nx * w0, y0 + ny * w0],
    [x1 + nx * w1, y1 + ny * w1],
    [x1 - nx * w1, y1 - ny * w1],
    [x0 - nx * w0, y0 - ny * w0],
  ];
}

const poly = (pts, cls = "sil") => `<polygon class="${cls}" points="${pts.map(([x, y]) => `${num(x)},${num(y)}`).join(" ")}"/>`;

/** A rhombus used for lattice cells and window marks. */
const rhombus = (x, y, hw, hh, cls = "det") =>
  `<path class="${cls}" d="M${num(x)},${num(y - hh)} L${num(x + hw)},${num(y)} L${num(x)},${num(y + hh)} L${num(x - hw)},${num(y)} Z"/>`;

const hexagon = (x, y, r, cls = "det") =>
  poly(
    Array.from({ length: 6 }, (_, i) => [x + r * Math.cos((Math.PI / 3) * i + Math.PI / 6), y + r * Math.sin((Math.PI / 3) * i + Math.PI / 6)]),
    cls,
  );

function torsoPath(c, pts, cls = "sil") {
  return `<path class="${cls}" d="M${pts.map(([fx, fy]) => `${num(sx(c, fx))},${num(sy(c, fy))}`).join(" L")} Z"/>`;
}

function cross(c, x, f, half) {
  return `<line class="det" x1="${num(sx(c, x - half))}" y1="${num(sy(c, f))}" x2="${num(sx(c, x + half))}" y2="${num(sy(c, f))}"/>`;
}

/** A joint mark: a hub, a hub and ring, or a chitin node. */
function joint(c, x, f, r, form) {
  const cx = num(sx(c, x));
  const cy = num(sy(c, f));
  if (form === "alien") return ""; // chitin segments and claws instead of ball joints
  const outer = `<circle class="det" cx="${cx}" cy="${cy}" r="${num(r * c.H)}"/>`;
  if (form === "android") return `<circle class="det" cx="${cx}" cy="${cy}" r="${num(r * 0.8 * c.H)}"/>` + rhombus(+cx, +cy, r * 0.4 * c.H, r * 0.4 * c.H);
  return outer;
}

function legFront(c, s, view = "front") {
  const form = c.body.form;
  const k = FORM_SCALE[form];
  const p = [];
  p.push(poly(limb(c, [s * c.body.hipX, 0.54], [s * 0.052, F.knee], c.body.thighW * k, 0.062 * k)));
  p.push(poly(limb(c, [s * 0.052, F.knee], [s * 0.046, F.ankle], 0.062 * k, 0.04 * k)));
  const ax = s * 0.046;
  p.push(
    `<path class="sil" d="M${num(sx(c, ax - 0.02))},${num(sy(c, F.ankle))} L${num(sx(c, ax - 0.036))},${num(sy(c, 0.012))} Q${num(sx(c, ax - 0.036))},${num(sy(c, 0))} ${num(sx(c, ax - 0.028))},${num(sy(c, 0))} L${num(sx(c, ax + 0.028))},${num(sy(c, 0))} Q${num(sx(c, ax + 0.036))},${num(sy(c, 0))} ${num(sx(c, ax + 0.036))},${num(sy(c, 0.012))} L${num(sx(c, ax + 0.02))},${num(sy(c, F.ankle))}"/>`,
  );
  if (form === "human") {
    if (view === "front") {
      for (const dx of [-s * 0.008, s * 0.012])
        p.push(`<line class="det" x1="${num(sx(c, ax + dx))}" y1="${num(sy(c, 0))}" x2="${num(sx(c, ax + dx))}" y2="${num(sy(c, 0.02))}"/>`);
      p.push(`<line class="det" x1="${num(sx(c, ax - 0.036))}" y1="${num(sy(c, 0.022))}" x2="${num(sx(c, ax + 0.036))}" y2="${num(sy(c, 0.022))}"/>`);
    } else {
      p.push(
        `<path class="det" d="M${num(sx(c, ax - 0.018))},${num(sy(c, 0.24))} Q${num(sx(c, ax))},${num(sy(c, 0.18))} ${num(sx(c, ax + 0.018))},${num(sy(c, 0.24))}"/>`,
      );
      p.push(`<line class="det" x1="${num(sx(c, ax - 0.02))}" y1="${num(sy(c, 0))}" x2="${num(sx(c, ax - 0.02))}" y2="${num(sy(c, 0.025))}"/>`);
    }
  }
  p.push(joint(c, s * 0.052, F.knee, 0.019, form));
  p.push(joint(c, s * c.body.hipX, F.hip, 0.024, form));
  if (form === "android") {
    p.push(cross(c, s * 0.048, 0.38, 0.028));
  }
  if (form === "alien") {
    for (const f of [0.47, 0.4, 0.22, 0.15]) p.push(cross(c, s * 0.048, f, f > 0.28 ? 0.028 : 0.018));
    if (view === "back") p.push(cross(c, s * 0.048, 0.02, 0.018));
    if (view === "front")
      p.push(
        `<path class="det" d="M${num(sx(c, ax - 0.02))},${num(sy(c, 0.035))} L${num(sx(c, ax - 0.03))},${num(sy(c, 0.004))} M${num(sx(c, ax))},${num(sy(c, 0.035))} L${num(sx(c, ax))},${num(sy(c, 0))} M${num(sx(c, ax + 0.02))},${num(sy(c, 0.035))} L${num(sx(c, ax + 0.03))},${num(sy(c, 0.004))}"/>`,
      );
  }
  return p.join("\n");
}

function handFront(c, s, back = false) {
  const hx = s * c.body.handX;
  const X = (f) => sx(c, hx + s * f);
  const Y = (f) => sy(c, f);
  const p = [];
  // One outline: wrist, palm, then four fingers with notches between them.
  const root = 0.433;
  const notch = 0.424;
  const fx = [-0.0125, -0.0045, 0.0035, 0.0115];
  const tips = [0.406, 0.399, 0.396, 0.402];
  const hw = 0.0032;
  let d = `M${num(X(-0.013))},${num(Y(0.468))} L${num(X(-0.0155))},${num(Y(root))}`;
  fx.forEach((x, i) => {
    d += ` L${num(X(x - hw))},${num(Y(tips[i] + 0.004))} Q${num(X(x))},${num(Y(tips[i] - 0.004))} ${num(X(x + hw))},${num(Y(tips[i] + 0.004))}`;
    d += i < fx.length - 1 ? ` L${num(X(x + hw))},${num(Y(notch))} L${num(X(fx[i + 1] - hw))},${num(Y(notch))}` : ` L${num(X(x + hw))},${num(Y(root))}`;
  });
  d += ` L${num(X(0.013))},${num(Y(0.468))} Z`;
  p.push(`<path class="sil" d="${d}"/>`);
  if (back) {
    // dorsal side: wrist crease and knuckle arcs, no palm lines
    p.push(`<line class="det" x1="${num(X(-0.013))}" y1="${num(Y(0.458))}" x2="${num(X(0.013))}" y2="${num(Y(0.458))}"/>`);
    for (const x of fx)
      p.push(
        `<path class="det" d="M${num(X(x - hw))},${num(Y(root - 0.004))} Q${num(X(x))},${num(Y(root - 0.009))} ${num(X(x + hw))},${num(Y(root - 0.004))}"/>`,
      );
  }
  // thumb: a closed shape rooted on the palm edge, not a floating stroke
  p.push(
    `<path class="sil" d="M${num(X(-0.0155))},${num(Y(0.456))} L${num(X(-0.024))},${num(Y(0.445))} Q${num(X(-0.029))},${num(Y(0.438))} ${num(X(-0.0255))},${num(Y(0.431))} L${num(X(-0.0145))},${num(Y(0.442))} Z"/>`,
  );
  return p.join("\n");
}

function armFront(c, s, view = "front") {
  const form = c.body.form;
  const k = FORM_SCALE[form];
  const p = [];
  p.push(poly(limb(c, [s * c.body.shoulderX, 0.8], [s * c.body.elbowX, 0.63], c.body.armW * k, 0.04 * k)));
  p.push(poly(limb(c, [s * c.body.elbowX, 0.63], [s * c.body.wristX, 0.465], 0.04 * k, 0.03 * k)));
  if (form === "human") p.push(handFront(c, s, view === "back"));
  else p.push(`<ellipse class="sil" cx="${num(sx(c, s * c.body.handX))}" cy="${num(sy(c, 0.44))}" rx="${num(0.016 * c.H)}" ry="${num(0.027 * c.H)}"/>`);
  p.push(joint(c, s * c.body.elbowX, 0.63, 0.016, form));
  p.push(joint(c, s * c.body.shoulderX, 0.8, c.body.shoulderR, form));
  if (form === "android") {
    p.push(cross(c, s * c.body.elbowX, 0.72, 0.018));
    p.push(rhombus(sx(c, s * c.body.elbowX), sy(c, 0.66), 0.01 * c.H, 0.016 * c.H));
    for (const dx of [-0.01, 0, 0.01])
      p.push(
        `<line class="det" x1="${num(sx(c, s * c.body.handX + dx))}" y1="${num(sy(c, 0.42))}" x2="${num(sx(c, s * c.body.handX + dx * 1.4))}" y2="${num(sy(c, 0.395))}"/>`,
      );
  }
  if (form === "alien") {
    for (const f of [0.75, 0.7, 0.56, 0.51]) p.push(cross(c, s * c.body.elbowX, f, 0.018));
    const hx = s * c.body.handX;
    p.push(
      `<path class="det" d="M${num(sx(c, hx - 0.012))},${num(sy(c, 0.425))} L${num(sx(c, hx - 0.016))},${num(sy(c, 0.395))} M${num(sx(c, hx))},${num(sy(c, 0.42))} L${num(sx(c, hx))},${num(sy(c, 0.39))} M${num(sx(c, hx + 0.012))},${num(sy(c, 0.425))} L${num(sx(c, hx + 0.016))},${num(sy(c, 0.395))}"/>`,
    );
  }
  return p.join("\n");
}

function torsoOf(b) {
  return [
    [-(b.shoulderX + 0.005), 0.815],
    [-b.armpit, 0.735],
    [-b.waist, 0.6],
    [-b.hip, 0.52],
    [-0.045, 0.47],
    [0.045, 0.47],
    [b.hip, 0.52],
    [b.waist, 0.6],
    [b.armpit, 0.735],
    [b.shoulderX + 0.005, 0.815],
    [0.028, 0.838],
    [0.028, 0.867],
    [-0.028, 0.867],
    [-0.028, 0.838],
  ];
}

function headFront(c, form = "human") {
  const p = [];
  const cx = sx(c, 0);
  const cy = sy(c, 0.9335);
  const rx = c.body.headRx * c.H;
  const ry = 0.0665 * c.H;
  if (form === "alien") {
    // Narrow skull, jaw line and teeth; the long crest lives in the side view.
    p.push(`<ellipse class="sil" cx="${num(cx)}" cy="${num(cy)}" rx="${num(rx * 0.62)}" ry="${num(ry)}"/>`);
    p.push(
      `<path class="det" d="M${num(cx - rx * 0.3)},${num(cy - ry * 0.45)} Q${num(cx)},${num(cy - ry * 0.8)} ${num(cx + rx * 0.3)},${num(cy - ry * 0.45)}"/>`,
    );
    p.push(`<line class="det" x1="${num(cx - rx * 0.26)}" y1="${num(cy + ry * 0.5)}" x2="${num(cx + rx * 0.26)}" y2="${num(cy + ry * 0.5)}"/>`);
    for (let i = -2; i <= 2; i++)
      p.push(`<line class="det" x1="${num(cx + i * rx * 0.1)}" y1="${num(cy + ry * 0.5)}" x2="${num(cx + i * rx * 0.1)}" y2="${num(cy + ry * 0.62)}"/>`);
  } else if (form === "android") {
    // Grown shell: one sensor slit, a jaw seam, a crown seam, temple windows.
    p.push(`<ellipse class="sil" cx="${num(cx)}" cy="${num(cy)}" rx="${num(rx * 0.92)}" ry="${num(ry)}"/>`);
    p.push(
      `<path class="det" d="M${num(cx - rx * 0.55)},${num(cy - ry * 0.05)} Q${num(cx)},${num(cy - ry * 0.13)} ${num(cx + rx * 0.55)},${num(cy - ry * 0.05)}"/>`,
    );
    p.push(`<line class="det" x1="${num(cx - rx * 0.45)}" y1="${num(cy + ry * 0.45)}" x2="${num(cx + rx * 0.45)}" y2="${num(cy + ry * 0.45)}"/>`);
    p.push(`<line class="det" x1="${num(cx)}" y1="${num(cy - ry)}" x2="${num(cx)}" y2="${num(cy - ry * 0.62)}"/>`);
    for (const s of [-1, 1]) {
      p.push(rhombus(cx + s * rx * 0.55, cy - ry * 0.02, rx * 0.12, ry * 0.14));
      p.push(`<circle class="det" cx="${num(cx + s * rx * 0.55)}" cy="${num(cy - ry * 0.02)}" r="1.8"/>`);
    }
  } else {
    p.push(`<ellipse class="sil" cx="${num(cx)}" cy="${num(cy)}" rx="${num(rx)}" ry="${num(ry)}"/>`);
    // anatomy landmarks, one shared vocabulary: brow, eyes, nose, mouth, ear
    p.push(
      `<path class="det" d="M${num(cx - rx * 0.9)},${num(cy - ry * 0.2)} L${num(cx)},${num(cy - ry * 0.35)} L${num(cx + rx * 0.9)},${num(cy - ry * 0.2)}"/>`,
    );
    p.push(
      `<path class="det" d="M${num(cx - rx * 0.98)},${num(cy - ry * 0.14)} Q${num(cx - rx * 1.16)},${num(cy + ry * 0.02)} ${num(cx - rx * 0.98)},${num(cy + ry * 0.18)}"/>`,
    );
    p.push(
      `<path class="det" d="M${num(cx + rx * 0.98)},${num(cy - ry * 0.14)} Q${num(cx + rx * 1.16)},${num(cy + ry * 0.02)} ${num(cx + rx * 0.98)},${num(cy + ry * 0.18)}"/>`,
    );
    p.push(`<line class="det" x1="${num(cx)}" y1="${num(cy - ry * 0.05)}" x2="${num(cx)}" y2="${num(cy + ry * 0.18)}"/>`);
    p.push(`<line class="det" x1="${num(cx - rx * 0.12)}" y1="${num(cy + ry * 0.18)}" x2="${num(cx + rx * 0.12)}" y2="${num(cy + ry * 0.18)}"/>`);
    p.push(`<line class="det" x1="${num(cx - rx * 0.28)}" y1="${num(cy + ry * 0.45)}" x2="${num(cx + rx * 0.28)}" y2="${num(cy + ry * 0.45)}"/>`);
    p.push(
      `<path class="det" d="M${num(cx - rx)},${num(cy - ry * 0.1)} Q${num(cx - rx * 1.08)},${num(cy + ry * 0.05)} ${num(cx - rx)},${num(cy + ry * 0.18)}"/>`,
    );
    p.push(
      `<path class="det" d="M${num(cx + rx)},${num(cy - ry * 0.1)} Q${num(cx + rx * 1.08)},${num(cy + ry * 0.05)} ${num(cx + rx)},${num(cy + ry * 0.18)}"/>`,
    );
  }
  return p.join("\n");
}

function headSide(c, form = "human") {
  const cx = sx(c, 0.005);
  const cy = sy(c, 0.9335);
  const rx = c.body.headRx * c.H;
  const ry = 0.0665 * c.H;
  const p = [];
  if (form === "alien") {
    // Long swept skull: the crest extends back in x, never past the chin/crown in y.
    p.push(
      `<path class="sil" d="M${num(cx + rx * 0.85)},${num(cy + ry * 0.5)} L${num(cx + rx * 0.85)},${num(cy - ry * 0.5)} Q${num(cx + rx * 0.1)},${num(cy - ry)} ${num(cx - rx * 1.3)},${num(cy - ry * 0.7)} Q${num(cx - rx * 2.2)},${num(cy - ry * 0.3)} ${num(cx - rx * 1.5)},${num(cy + ry * 0.3)} Q${num(cx - rx * 0.5)},${num(cy + ry * 0.9)} ${num(cx + rx * 0.85)},${num(cy + ry * 0.5)} Z"/>`,
    );
    p.push(
      `<path class="det" d="M${num(cx + rx * 0.6)},${num(cy - ry * 0.1)} Q${num(cx - rx * 0.6)},${num(cy - ry * 0.55)} ${num(cx - rx * 1.45)},${num(cy - ry * 0.28)}"/>`,
    );
    p.push(`<line class="det" x1="${num(cx + rx * 0.7)}" y1="${num(cy + ry * 0.4)}" x2="${num(cx - rx * 0.2)}" y2="${num(cy + ry * 0.55)}"/>`);
  } else if (form === "android") {
    p.push(`<ellipse class="sil" cx="${num(cx)}" cy="${num(cy)}" rx="${num(rx * 0.92)}" ry="${num(ry)}"/>`);
    p.push(`<line class="det" x1="${num(cx - rx * 0.9)}" y1="${num(cy - ry * 0.4)}" x2="${num(cx - rx * 0.9)}" y2="${num(cy + ry * 0.5)}"/>`);
    p.push(`<line class="det" x1="${num(cx + rx * 0.7)}" y1="${num(cy - ry * 0.15)}" x2="${num(cx + rx * 0.9)}" y2="${num(cy - ry * 0.05)}"/>`);
    for (let i = 0; i < 3; i++)
      p.push(
        `<line class="det" x1="${num(cx - rx * 0.85)}" y1="${num(cy - ry * (0.35 - i * 0.18))}" x2="${num(cx - rx * 0.62)}" y2="${num(cy - ry * (0.35 - i * 0.18))}"/>`,
      );
    p.push(rhombus(cx - rx * 0.25, cy - ry * 0.05, rx * 0.12, ry * 0.14));
  } else {
    p.push(`<ellipse class="sil" cx="${num(cx)}" cy="${num(cy)}" rx="${num(rx)}" ry="${num(ry)}"/>`);
    p.push(`<line class="det" x1="${num(cx + rx * 0.7)}" y1="${num(cy - ry * 0.15)}" x2="${num(cx + rx * 0.9)}" y2="${num(cy - ry * 0.05)}"/>`);
  }
  return p.join("\n");
}

function headBack(c, form = "human") {
  const cx = sx(c, 0);
  const cy = sy(c, 0.9335);
  const rx = c.body.headRx * c.H;
  const ry = 0.0665 * c.H;
  if (form === "alien") {
    return [
      `<ellipse class="sil" cx="${num(cx)}" cy="${num(cy)}" rx="${num(rx * 0.62)}" ry="${num(ry)}"/>`,
      `<line class="det" x1="${num(cx)}" y1="${num(cy - ry)}" x2="${num(cx)}" y2="${num(cy + ry * 0.8)}"/>`,
    ].join("\n");
  }
  const inner =
    form === "android"
      ? [0.15, 0.3, 0.45]
          .map((k) => `<line class="det" x1="${num(cx - rx * 0.5)}" y1="${num(cy + ry * k)}" x2="${num(cx + rx * 0.5)}" y2="${num(cy + ry * k)}"/>`)
          .join("")
      : "";
  return [
    `<ellipse class="sil" cx="${num(cx)}" cy="${num(cy)}" rx="${num(rx * (form === "android" ? 0.92 : 1))}" ry="${num(ry)}"/>`,
    `<line class="det" x1="${num(cx)}" y1="${num(cy - ry * 0.8)}" x2="${num(cx)}" y2="${num(cy + ry * 0.8)}"/>`,
    inner,
  ].join("\n");
}

function frontDetails(c, record, form = "human") {
  const p = [];
  p.push(`<line class="det" x1="${num(sx(c, -0.095))}" y1="${num(sy(c, F.chest))}" x2="${num(sx(c, 0.095))}" y2="${num(sy(c, F.chest))}"/>`);
  p.push(`<line class="det" x1="${num(sx(c, -0.06))}" y1="${num(sy(c, 0.8))}" x2="${num(sx(c, 0.06))}" y2="${num(sy(c, 0.8))}"/>`);
  p.push(`<line class="det" x1="${num(sx(c, -0.062))}" y1="${num(sy(c, F.waist))}" x2="${num(sx(c, 0.062))}" y2="${num(sy(c, F.waist))}"/>`);
  p.push(`<line class="det" x1="${num(sx(c, -0.078))}" y1="${num(sy(c, F.hip))}" x2="${num(sx(c, 0.078))}" y2="${num(sy(c, F.hip))}"/>`);
  p.push(`<line class="det" x1="${num(sx(c, 0))}" y1="${num(sy(c, 0.8))}" x2="${num(sx(c, 0))}" y2="${num(sy(c, 0.61))}"/>`);
  if (form === "android") {
    // The mind is the lattice: one translucent zone where it shows through the shell.
    const zx = sx(c, 0);
    const zy = sy(c, 0.627);
    const zr = 0.032 * c.H;
    p.push(hexagon(zx, zy, zr));
    for (const k of [-0.5, 0, 0.5])
      p.push(`<line class="det" x1="${num(zx - zr * 0.8)}" y1="${num(zy + k * zr)}" x2="${num(zx + zr * 0.8)}" y2="${num(zy - k * zr)}"/>`);
    for (const f of [0.685, 0.705, 0.725])
      p.push(`<line class="det" x1="${num(sx(c, -0.02))}" y1="${num(sy(c, f))}" x2="${num(sx(c, 0.02))}" y2="${num(sy(c, f))}"/>`);
  }
  if (form === "alien") {
    for (const f of [0.78, 0.74, 0.7, 0.66])
      p.push(`<path class="det" d="M${num(sx(c, -0.05))},${num(sy(c, f))} Q${num(sx(c, 0))},${num(sy(c, f - 0.015))} ${num(sx(c, 0.05))},${num(sy(c, f))}"/>`);
  }
  if (record.print.emblem === "spark") p.push(star(sx(c, -0.055), sy(c, 0.755), 0.018 * c.H, "det"));
  return p.join("\n");
}

function figFront(c, record) {
  const form = c.body.form;
  const p = [];
  p.push(`<line class="con" x1="${num(sx(c, 0))}" y1="${num(sy(c, 1.02))}" x2="${num(sx(c, 0))}" y2="${num(sy(c, 0.45))}"/>`);
  p.push(legFront(c, -1), legFront(c, 1));
  p.push(torsoPath(c, torsoOf(c.body)));
  p.push(armFront(c, -1), armFront(c, 1));
  p.push(headFront(c, form));
  p.push(frontDetails(c, record, form));
  return p.join("\n");
}

function figSide(c, record) {
  const form = c.body.form;
  const k = FORM_SCALE[form];
  const p = [];
  p.push(`<line class="con" x1="${num(sx(c, -0.005))}" y1="${num(sy(c, 0.86))}" x2="${num(sx(c, -0.005))}" y2="${num(sy(c, 0.48))}"/>`);
  p.push(poly(limb(c, [0, 0.54], [0.006, F.knee], 0.08 * k, 0.055 * k)));
  p.push(poly(limb(c, [0.006, F.knee], [0, F.ankle], 0.055 * k, 0.038 * k)));
  p.push(
    `<path class="sil" d="M${num(sx(c, -0.03))},${num(sy(c, 0))} L${num(sx(c, -0.03))},${num(sy(c, 0.04))} L${num(sx(c, 0.06))},${num(sy(c, 0.04))} L${num(sx(c, 0.075))},${num(sy(c, 0))}"/>`,
  );
  // The profile is the same body seen from the side, not a second set of numbers.
  const b = c.body;
  const profile = [
    [0.02, 0.867],
    [b.armpit * 0.6, 0.815],
    [b.armpit * 0.75 * b.depth, 0.7],
    [b.waist * 0.8, 0.6],
    [b.hip * 0.7, 0.52],
    [0.02, 0.47],
    [-0.03, 0.47],
    [-b.hip * 0.7, 0.52],
    [-b.waist * 0.77, 0.6],
    [-b.armpit * 0.7 * b.depth, 0.7],
    [-0.06, 0.815],
    [-0.02, 0.867],
  ];
  p.push(torsoPath(c, profile));
  p.push(poly(limb(c, [0.005, 0.8], [0.02, 0.63], 0.045 * k, 0.038 * k)));
  p.push(poly(limb(c, [0.02, 0.63], [0.03, 0.465], 0.038 * k, 0.028 * k)));
  p.push(`<ellipse class="sil" cx="${num(sx(c, 0.032))}" cy="${num(sy(c, 0.44))}" rx="${num(0.014 * c.H)}" ry="${num(0.026 * c.H)}"/>`);
  p.push(headSide(c, form));
  p.push(joint(c, 0, 0.8, 0.03, form));
  p.push(joint(c, 0, F.hip, 0.024, form));
  p.push(joint(c, 0.02, 0.63, 0.014, form));
  p.push(joint(c, 0.006, F.knee, 0.018, form));
  p.push(`<line class="det" x1="${num(sx(c, 0.07))}" y1="${num(sy(c, 0.7))}" x2="${num(sx(c, -0.07))}" y2="${num(sy(c, 0.7))}"/>`);
  p.push(`<line class="det" x1="${num(sx(c, 0.05))}" y1="${num(sy(c, F.waist))}" x2="${num(sx(c, -0.05))}" y2="${num(sy(c, F.waist))}"/>`);
  p.push(`<line class="det" x1="${num(sx(c, -0.055))}" y1="${num(sy(c, 0.8))}" x2="${num(sx(c, -0.048))}" y2="${num(sy(c, 0.54))}"/>`);
  p.push(`<line class="det" x1="${num(sx(c, -0.03))}" y1="${num(sy(c, 0.1))}" x2="${num(sx(c, 0.07))}" y2="${num(sy(c, 0.1))}"/>`);
  if (form === "alien") {
    p.push(
      `<path class="sil" d="M${num(sx(c, -0.05))},${num(sy(c, 0.5))} C${num(sx(c, -0.17))},${num(sy(c, 0.44))} ${num(sx(c, -0.19))},${num(sy(c, 0.2))} ${num(sx(c, -0.13))},${num(sy(c, 0.06))}"/>`,
    );
    for (const f of [0.8, 0.74, 0.68, 0.62, 0.56])
      p.push(
        `<path class="det" d="M${num(sx(c, -0.06))},${num(sy(c, f))} L${num(sx(c, -0.095))},${num(sy(c, f + 0.02))} L${num(sx(c, -0.06))},${num(sy(c, f - 0.018))} Z"/>`,
      );
  }
  if (form === "android") {
    for (const f of [0.78, 0.72, 0.66, 0.6, 0.54])
      p.push(`<line class="det" x1="${num(sx(c, -0.062))}" y1="${num(sy(c, f))}" x2="${num(sx(c, -0.045))}" y2="${num(sy(c, f))}"/>`);
    for (let i = 0; i < 3; i++)
      p.push(`<line class="det" x1="${num(sx(c, -0.055))}" y1="${num(sy(c, 0.83))}" x2="${num(sx(c, -0.075))}" y2="${num(sy(c, 0.81 - i * 0.02))}"/>`);
  }
  if (record.print.emblem === "spark") p.push(star(sx(c, 0.045), sy(c, 0.755), 0.011 * c.H, "det"));
  return p.join("\n");
}

function figBack(c, record) {
  const form = c.body.form;
  const p = [];
  p.push(`<line class="con" x1="${num(sx(c, 0))}" y1="${num(sy(c, 1.02))}" x2="${num(sx(c, 0))}" y2="${num(sy(c, 0.45))}"/>`);
  p.push(legFront(c, -1, "back"), legFront(c, 1, "back"));
  p.push(torsoPath(c, torsoOf(c.body)));
  p.push(armFront(c, -1, "back"), armFront(c, 1, "back"));
  p.push(headBack(c, form));
  p.push(`<line class="det" x1="${num(sx(c, 0))}" y1="${num(sy(c, 0.845))}" x2="${num(sx(c, 0))}" y2="${num(sy(c, 0.5))}"/>`);
  p.push(`<line class="det" x1="${num(sx(c, -0.095))}" y1="${num(sy(c, F.chest))}" x2="${num(sx(c, 0.095))}" y2="${num(sy(c, F.chest))}"/>`);
  p.push(
    `<path class="det" d="M${num(sx(c, -0.085))},${num(sy(c, 0.77))} Q${num(sx(c, -0.05))},${num(sy(c, 0.72))} ${num(sx(c, -0.02))},${num(sy(c, 0.75))}"/>`,
  );
  p.push(`<path class="det" d="M${num(sx(c, 0.085))},${num(sy(c, 0.77))} Q${num(sx(c, 0.05))},${num(sy(c, 0.72))} ${num(sx(c, 0.02))},${num(sy(c, 0.75))}"/>`);
  p.push(
    `<path class="det" d="M${num(sx(c, -0.088))},${num(sy(c, 0.76))} L${num(sx(c, -0.04))},${num(sy(c, 0.73))} L${num(sx(c, -0.03))},${num(sy(c, 0.68))} L${num(sx(c, -0.07))},${num(sy(c, 0.7))} Z"/>`,
  );
  p.push(
    `<path class="det" d="M${num(sx(c, 0.088))},${num(sy(c, 0.76))} L${num(sx(c, 0.04))},${num(sy(c, 0.73))} L${num(sx(c, 0.03))},${num(sy(c, 0.68))} L${num(sx(c, 0.07))},${num(sy(c, 0.7))} Z"/>`,
  );
  p.push(`<line class="det" x1="${num(sx(c, -0.028))}" y1="${num(sy(c, 0.845))}" x2="${num(sx(c, 0.028))}" y2="${num(sy(c, 0.845))}"/>`);
  p.push(`<line class="det" x1="${num(sx(c, -0.062))}" y1="${num(sy(c, F.waist))}" x2="${num(sx(c, 0.062))}" y2="${num(sy(c, F.waist))}"/>`);
  p.push(`<line class="det" x1="${num(sx(c, -0.078))}" y1="${num(sy(c, F.hip))}" x2="${num(sx(c, 0.078))}" y2="${num(sy(c, F.hip))}"/>`);
  if (form === "alien")
    for (const f of [0.82, 0.76, 0.7, 0.64, 0.58])
      p.push(
        `<path class="det" d="M${num(sx(c, -0.012))},${num(sy(c, f))} L${num(sx(c, 0))},${num(sy(c, f - 0.022))} L${num(sx(c, 0.012))},${num(sy(c, f))} Z"/>`,
      );
  if (form === "android") {
    p.push(hexagon(sx(c, 0), sy(c, 0.8), 0.014 * c.H, "ember"));
    for (const f of [0.78, 0.72, 0.66, 0.6, 0.54])
      p.push(`<line class="det" x1="${num(sx(c, -0.03))}" y1="${num(sy(c, f))}" x2="${num(sx(c, 0.03))}" y2="${num(sy(c, f))}"/>`);
    for (let i = 0; i < 3; i++)
      p.push(
        `<line class="det" x1="${num(sx(c, -0.05))}" y1="${num(sy(c, 0.83 - i * 0.015))}" x2="${num(sx(c, 0.05))}" y2="${num(sy(c, 0.83 - i * 0.015))}"/>`,
      );
  }
  return p.join("\n");
}

// ---------------------------------------------------------------- panels

function heroPanel(record, d) {
  const box = L.hero;
  const H = d.h;
  if (d.heightM > MAX_HEIGHT_M) throw new Error(`appearance.heightM ${d.heightM} is too tall for the hero panel at ${d.pxPerM} px/m (max ${MAX_HEIGHT_M} m)`);
  const ground = box.y + 40 + H;
  const cx = box.x + 308;
  const c = figCtx(H, cx, ground, d.body);
  const crownY = ground - H;
  const chinY = ground - d.chinY;
  const hipY = ground - d.hipY;
  const p = [panel(box, "A", "HERO ELEVATION", "1:1")];
  p.push(`<line class="ground" x1="${num(box.x + 40)}" y1="${num(ground)}" x2="${num(box.x + box.w - 40)}" y2="${num(ground)}"/>`);
  p.push(figFront(c, record));
  p.push(dimV(box.x + box.w - 40, crownY, ground, `TOTAL ${d.m.total} M`, { dir: -1, ext: 100 }));
  p.push(dimV(box.x + 76, crownY, chinY, `${d.m.head} M`, { ext: 112 }));
  p.push(dimV(box.x + 76, chinY, hipY, `${d.m.torso} M`, { ext: 112 }));
  p.push(dimV(box.x + 76, hipY, ground, `${d.m.leg} M`, { ext: 112 }));
  const mid = (a, b) => (a + b) / 2;
  p.push(text(box.x + 88, mid(crownY, chinY), "HEAD", { size: TYPE.micro, fill: INK.dim, tracking: 1 }));
  p.push(text(box.x + 88, mid(chinY, hipY), "TORSO", { size: TYPE.micro, fill: INK.dim, tracking: 1 }));
  p.push(text(box.x + 88, mid(hipY, ground), "LEG", { size: TYPE.micro, fill: INK.dim, tracking: 1 }));
  // 1 m scale bar, graphic only: the sheet scale is stated once, in the title block.
  const barY = Math.min(ground + 34, box.y + box.h - 34);
  const barX = box.x + 48;
  const unit = d.pxPerM;
  p.push(`<rect x="${num(barX)}" y="${num(barY)}" width="${num(unit)}" height="8" fill="none" stroke="${INK.detail}" stroke-width="1"/>`);
  for (let i = 0; i < 4; i++)
    p.push(`<rect x="${num(barX + (i * unit) / 4)}" y="${num(barY)}" width="${num(unit / 4)}" height="8" fill="${i % 2 ? "none" : INK.detail}"/>`);
  for (let i = 0; i <= 4; i++) {
    const v = i / 4;
    p.push(text(barX + v * unit, barY + 24, v === 1 ? "1 M" : String(v), { size: TYPE.micro, anchor: "middle", fill: INK.dim }));
  }
  return p.join("\n");
}

function specPanel(d) {
  const box = L.spec;
  const p = [panel(box, "E", "RECORD SPEC")];
  const rows = [
    ["SEGMENT", "PX", "DERIVATION"],
    ["HEAD", num(d.headH), "0.133 H"],
    ["TORSO", num(d.torsoLen), "H - HEAD - LEG"],
    ["LEG", num(d.legLen), "0.52 H"],
    ["TOTAL", num(d.h), "SUM"],
    ["SHOULDER (J)", num(d.shoulderW), `2 x ${Number(d.body.shoulderX.toFixed(4))} H`],
  ];
  rows.forEach((r, i) => {
    const y = box.y + 58 + i * 22;
    const head = i === 0;
    p.push(text(box.x + 16, y, r[0], { size: TYPE.micro, fill: head ? INK.dim : INK.line, weight: head ? 600 : 400, tracking: head ? 1 : 0 }));
    p.push(text(box.x + 250, y, r[1], { size: TYPE.micro, fill: head ? INK.dim : INK.line, anchor: "end", weight: head ? 600 : 400 }));
    p.push(text(box.x + 290, y, r[2], { size: TYPE.micro, fill: head ? INK.dim : INK.detail }));
  });
  return p.join("\n");
}

function turnaroundPanel(record, d) {
  const box = L.turn;
  const H = d.h / 2;
  const ground = box.y + 338;
  const centers = [box.x + 74, box.x + 276, box.x + 478];
  const p = [panel(box, "C", "TURNAROUND", "1:2")];
  p.push(`<line class="ground" x1="${num(box.x + 20)}" y1="${num(ground)}" x2="${num(box.x + box.w - 20)}" y2="${num(ground)}"/>`);
  for (const f of [1, F.chin, F.hip, F.knee]) {
    const y = ground - f * H;
    p.push(`<line class="con" x1="${num(box.x + 20)}" y1="${num(y)}" x2="${num(box.x + box.w - 20)}" y2="${num(y)}"/>`);
  }
  const views = [
    ["FRONT", figFront, true],
    ["SIDE", figSide, true],
    ["BACK", figBack, true],
  ];
  views.forEach(([label, fn, takesRecord], i) => {
    const c = figCtx(H, centers[i], ground, d.body);
    p.push(fn(c, takesRecord ? record : undefined));
    p.push(text(centers[i], ground + 26, label, { size: TYPE.micro, anchor: "middle", fill: INK.detail, weight: 600, tracking: 2 }));
  });
  // depth is the one axis no vertical dimension can show
  const sc = figCtx(H, centers[1], ground, d.body);
  const dHalf = d.body.armpit * d.body.depth;
  p.push(dimH(ground - 1.02 * H, sx(sc, -dHalf * 0.7), sx(sc, dHalf * 0.75), `DEPTH ${(dHalf * 1.45 * d.heightM).toFixed(2)} M`, { ext: 0.32 * H }));
  return p.join("\n");
}

/** Joint rows shared by the map and the table: one source of truth. */
export function jointsOf(b) {
  // Root-first. AXIS is the primary rotation: X = flexion (hinge in the sagittal
  // plane), Y = twist, BALL = three-axis, X/Y = two-axis, - = end point.
  return [
    { id: "HIP", parent: null, axis: "BALL", x: b.hipX, y: F.hip, mirror: true },
    { id: "WAIST", parent: "HIP", axis: "Y", x: 0, y: F.waist, mirror: false },
    { id: "CHEST", parent: "WAIST", axis: "Y", x: 0, y: F.chest, mirror: false },
    { id: "CHIN", parent: "CHEST", axis: "BALL", x: 0, y: F.chin, mirror: false },
    { id: "CROWN", parent: "CHIN", axis: "-", x: 0, y: 1.0, mirror: false },
    { id: "SHOULDER", parent: "CHEST", axis: "BALL", x: b.shoulderX, y: 0.8, mirror: true },
    { id: "ELBOW", parent: "SHOULDER", axis: "X", x: b.elbowX, y: 0.63, mirror: true },
    { id: "WRIST", parent: "ELBOW", axis: "X/Y", x: b.wristX, y: 0.465, mirror: true },
    { id: "KNEE", parent: "HIP", axis: "X", x: 0.052, y: F.knee, mirror: true },
    { id: "ANKLE", parent: "KNEE", axis: "X", x: 0.046, y: F.ankle, mirror: true },
  ];
}

function jointMapPanel(d) {
  const box = L.joint;
  const H = d.h / 2;
  const ground = box.y + 338;
  const cx = box.x + 190;
  const c = figCtx(H, cx, ground, d.body);
  const joints = jointsOf(d.body);
  const at = (id, side = 1) => {
    const j = joints.find((q) => q.id === id);
    return [sx(c, j.x * side), sy(c, j.y)];
  };
  const seg = (a, b) => `<line class="det" x1="${num(a[0])}" y1="${num(a[1])}" x2="${num(b[0])}" y2="${num(b[1])}"/>`;
  const p = [panel(box, "B", "JOINT MAP", "1:2")];
  p.push(`<line class="ground" x1="${num(box.x + 20)}" y1="${num(ground)}" x2="${num(box.x + box.w - 20)}" y2="${num(ground)}"/>`);
  // body context, so the skeleton is not floating in space
  p.push(torsoPath(c, torsoOf(d.body), "con"));
  p.push(`<ellipse class="con" cx="${num(sx(c, 0))}" cy="${num(sy(c, 0.9335))}" rx="${num(c.body.headRx * H)}" ry="${num(0.0665 * H)}"/>`);
  // head-unit ruler: a style preset, not a measurement
  const headH = 0.133 * H;
  p.push(`<line class="dimline" x1="${num(box.x + 30)}" y1="${num(ground)}" x2="${num(box.x + 30)}" y2="${num(ground - 7.5 * headH)}"/>`);
  for (let k = 0; k <= 7; k++) {
    const y = ground - k * headH;
    p.push(`<line class="dimline" x1="${num(box.x + 24)}" y1="${num(y)}" x2="${num(box.x + 34)}" y2="${num(y)}"/>`);
    if (k > 0) p.push(text(box.x + 38, y + 5, `${k}HD`, { size: TYPE.micro, fill: INK.dim }));
  }
  p.push(`<line class="dimline" x1="${num(box.x + 24)}" y1="${num(ground - 7.5 * headH)}" x2="${num(box.x + 34)}" y2="${num(ground - 7.5 * headH)}"/>`);
  p.push(text(box.x + 38, ground - 7.5 * headH + 5, "7.5HD", { size: TYPE.micro, fill: INK.dim }));
  p.push(text(box.x + 16, ground + 24, "HD = HEAD", { size: TYPE.micro, fill: INK.dim }));
  // skeleton
  for (const side of [-1, 1]) {
    p.push(seg(at("SHOULDER", side), at("ELBOW", side)), seg(at("ELBOW", side), at("WRIST", side)));
    p.push(seg(at("HIP", side), at("KNEE", side)), seg(at("KNEE", side), at("ANKLE", side)));
  }
  // girdle bars: without them the shoulders and hips read as floating nodes
  p.push(seg(at("SHOULDER", -1), at("SHOULDER", 1)));
  p.push(seg(at("HIP", -1), at("HIP", 1)));
  p.push(seg(at("CHIN"), at("CROWN")));
  p.push(seg(at("CHIN"), at("CHEST")), seg(at("CHEST"), at("WAIST")), seg(at("WAIST"), [sx(c, 0), sy(c, F.hip)]));
  // hubs: the central chain larger; the ground is a datum, not a joint, and is not drawn
  for (const j of joints)
    if (j.id !== "GROUND")
      for (const side of j.mirror ? [-1, 1] : [1])
        p.push(
          d.body.form === "alien"
            ? rhombus(sx(c, j.x * side), sy(c, j.y), j.mirror ? 3 : 4, j.mirror ? 5 : 6)
            : `<circle class="det" cx="${num(sx(c, j.x * side))}" cy="${num(sy(c, j.y))}" r="${j.mirror ? 3 : 4}"/>`,
        );
  return p.join("\n");
}

function rigPanel(d) {
  const box = L.rig;
  const joints = jointsOf(d.body);
  const p = [panel(box, "D", "RIG SPEC")];
  const cols = [box.x + 16, box.x + 38, box.x + 124, box.x + 206, box.x + 292, box.x + 342];
  const head = ["#", "JOINT", "PARENT", "AXIS", "X (H)", "Y (H)"];
  head.forEach((t, i) =>
    p.push(text(cols[i], box.y + 52, t, { size: TYPE.micro, fill: INK.dim, weight: 600, tracking: 1, anchor: i === 4 || i === 5 ? "end" : "start" })),
  );
  joints.forEach((j, i) => {
    const y = box.y + 68 + i * 18;
    const vals = [String(i + 1), j.id, j.parent ?? "ROOT", j.axis, j.x.toFixed(3), j.y.toFixed(3)];
    vals.forEach((v, k) =>
      p.push(text(cols[k], y, v, { size: TYPE.micro, fill: k === 1 ? INK.line : INK.detail, anchor: k === 4 || k === 5 ? "end" : "start" })),
    );
  });
  p.push(text(box.x + 16, box.y + 254, "AXIS X = FLEXION, Y = TWIST, BALL = 3-AXIS.", { size: TYPE.micro, fill: INK.dim }));
  p.push(text(box.x + 16, box.y + 272, "X HALF-SPAN, Y HEIGHT, BOTH IN H.", { size: TYPE.micro, fill: INK.dim }));
  p.push(text(box.x + 16, box.y + 290, "L/R PAIRS ARE MIRRORED.", { size: TYPE.micro, fill: INK.dim }));
  return p.join("\n");
}

function legendPanel(form) {
  const box = L.legend;
  const p = [panel(box, "F", "LEGEND")];
  const x = box.x + 16;
  const rows = [
    ["STRUCTURE", "sil", 3],
    ["DETAIL", "det", 1.2],
    ["CONSTRUCTION", "con", 0.8],
    ["DIMENSION", "dimline", 1.2],
    ["GROUND (DATUM)", "ground", 1.6],
  ];
  rows.forEach(([label, cls, w], i) => {
    const y = box.y + 48 + i * 18;
    const dash = cls === "con" ? ' stroke-dasharray="4 5"' : "";
    p.push(`<line class="${cls}" x1="${x}" y1="${y - 4}" x2="${x + 54}" y2="${y - 4}" stroke-width="${w}"${dash}/>`);
    p.push(text(x + 66, y, label, { size: TYPE.micro, fill: INK.detail, tracking: 1 }));
  });
  // Only the marks this sheet actually draws: emberglass exists on the android form.
  if (form === "android") {
    p.push(hexagon(x + 27, box.y + 134, 5, "ember"));
    p.push(text(x + 66, box.y + 138, "EMBERGLASS (HEAT)", { size: TYPE.micro, fill: INK.detail, tracking: 1 }));
  }
  return p.join("\n");
}

function luminance(hex) {
  const c = hex.replace("#", "");
  const v = [0, 2, 4].map((i) => {
    const s = parseInt(c.slice(i, i + 2), 16) / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2];
}

export function contrast(a, b) {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

const minFontSize = (svg) => Math.min(...[...svg.matchAll(/font-size="([\d.]+)"/g)].map((m) => Number(m[1])));

/** The checks the generator can prove from its own output; asserted rows come from the record. */
export function acceptanceChecks(d, body) {
  const stack = d.headH + d.torsoLen + d.legLen;
  const labels = [
    ["head", d.headH],
    ["torso", d.torsoLen],
    ["leg", d.legLen],
    ["total", d.h],
  ];
  const scaleOk = labels.every(([k, px]) => Math.abs(Number(d.m[k]) * d.pxPerM - px) <= d.pxPerM * 0.005);
  const minType = minFontSize(body);
  const roles = new Set(Object.values(TYPE));
  const offScale = [...new Set([...body.matchAll(/font-size="([\d.]+)"/g)].map((m) => Number(m[1])).filter((s) => !roles.has(s)))];
  const minContrast = Math.min(...[INK.line, INK.detail, INK.dim, INK.accent].map((c) => contrast(c, INK.panel)));
  // One grid: every panel edge and the content area sit on the module.
  const offGrid = [...Object.values(L).flatMap((b) => [b.x, b.y, b.w, b.h]), CANVAS.w - 64, CANVAS.h - 64].filter((n) => n % GRID !== 0);
  return [
    { key: "STACK", ok: Math.abs(Number(d.m.head) + Number(d.m.torso) + Number(d.m.leg) - Number(d.m.total)) < 0.0151, value: `${num(stack)} PX` },
    { key: "SCALE", ok: scaleOk, value: `${d.m.total} M` },
    { key: "TYPE", ok: minType >= MIN_TYPE && offScale.length === 0, value: offScale.length ? `OFF ${offScale.join("/")}` : String(minType) },
    { key: "CONTRAST", ok: minContrast >= 4.5, value: `${minContrast.toFixed(1)}:1` },
    { key: "GEOM", ok: !/NaN|Infinity|undefined/.test(body), value: /NaN|Infinity|undefined/.test(body) ? "NON-FINITE" : "FINITE" },
    { key: "GRID", ok: offGrid.length === 0, value: offGrid.length ? `OFF ${offGrid.join("/")}` : `MOD ${GRID}` },
  ];
}

function titleBlock(record, d, checks) {
  const box = L.title;
  const p = [`<rect x="${box.x}" y="${box.y}" width="${box.w}" height="${box.h}" fill="${INK.panel}" stroke="${INK.edge}" stroke-width="1"/>`];
  p.push(text(box.x + 18, box.y + 34, "CHARACTER RECORD", { size: TYPE.micro, fill: INK.dim, weight: 600, tracking: 1.5 }));
  p.push(text(box.x + 18, box.y + 72, clip(record.print.name, 32, box.w - 36), { size: TYPE.title1, weight: 700 }));
  p.push(rule(box.x + 18, box.y + 88, box.x + box.w - 18, "chrome"));
  const acc = record.screen.acceptance;
  const sideOrder = [record.screen.side, ...SIDES.filter((s) => s !== record.screen.side)];
  const rows = [
    ["RECORD", record.screen.id],
    ["ARCHETYPE", record.print.archetype],
    ["SIDE", sideOrder.map((s) => s.toUpperCase()).join(" / ")],
    ["FORM / GENDER", `${record.print.body.form.toUpperCase()} / ${record.print.body.gender.toUpperCase()}`],
    ["HEIGHT", `${d.m.total} M  (APPEARANCE: PROPOSAL)`],
    ["SCALE / UNITS", `${d.pxPerM} PX/M (100% ZOOM) / M, PX`],
    ["STATUS", "PROPOSAL - NOT CANON"],
    ["SOURCE", `docs/world/characters/${record.print.slug}.json`],
    ["DOC / REV", `${docId(record)} / ${revisionOf(record)}`],
    ["DERIVED", `PASS: ${checks[0].key} ${checks[0].value}, ${checks[1].key} ${checks[1].value}`],
    ["DERIVED", `PASS: ${checks[2].key} ${checks[2].value}, ${checks[3].key} ${checks[3].value}`],
    ["DERIVED", `PASS: ${checks[4].key} ${checks[4].value}, ${checks[5].key} ${checks[5].value}`],
    ["ASSERTED", `SILHOUETTE ${acc.silhouette.toUpperCase()}, CAMERA ${acc.camera.toUpperCase()}; LOD ${acc.lod.toUpperCase()}`],
    ["REVIEWER", acc.reviewer],
  ];
  rows.forEach(([k, v], i) => {
    // 20 px keeps the last row's baseline above the equipment divider at +372.
    const y = box.y + 104 + i * 20;
    fit(k, 14, 144, 1, "title block label");
    p.push(text(box.x + 18, y, k, { size: TYPE.micro, fill: INK.dim, weight: 600, tracking: 1 }));
    if (typeof v === "function") p.push(v(y));
    else {
      // Side is reused, not separated: both are on every sheet; the record's side
      // only decides which chip is filled, the other stays outlined.
      fit(v, 15, box.w - 18 - 170 - (k === "SIDE" ? 2 * 18 + 10 : 0), 0, `title block value "${k}"`);
      p.push(text(box.x + 170, y, v, { size: TYPE.micro, fill: INK.line }));
      if (k === "SIDE")
        sideOrder.forEach((s, i) => {
          const active = s === record.screen.side;
          p.push(
            `<rect x="${num(box.x + 170 + estW(v, 15) + 10 + i * 18)}" y="${num(y - 11)}" width="12" height="12" fill="${active ? SIDE_COLOR[s] : "none"}" stroke="${SIDE_COLOR[s]}" stroke-width="1.5"/>`,
          );
        });
    }
  });
  // Equipment is not form: it gets its own block, never a mark on the body.
  p.push(rule(box.x + 18, box.y + 372, box.x + box.w - 18, "chrome"));
  p.push(
    text(box.x + 18, box.y + 390, `EQUIPMENT  (NOT FORM)  -  ${record.screen.items.length}`, { size: TYPE.micro, fill: INK.dim, weight: 600, tracking: 1 }),
  );
  if (record.screen.items.length === 0) p.push(text(box.x + 18, box.y + 408, "NONE - BARE FORM", { size: TYPE.micro, fill: INK.detail }));
  else
    record.screen.items
      .slice(0, 3)
      .forEach((it, i) => p.push(text(box.x + 18, box.y + 408 + i * 15, `- ${clip(it, 14, box.w - 36)}`, { size: TYPE.micro, fill: INK.detail })));
  return p.join("\n");
}

function header() {
  const p = [];
  p.push(text(32, 44, "FAR BEYOND THE SUN  -  WORLD DOCS", { size: TYPE.micro, fill: INK.dim, weight: 600, tracking: 1.5 }));
  p.push(text(32, 82, "CHARACTER RECORD SHEET", { size: TYPE.largeTitle, weight: 700 }));
  p.push(text(1568, 44, "GENERATED FROM THE CHARACTER RECORD", { size: TYPE.micro, fill: INK.dim, anchor: "end", tracking: 2 }));
  p.push(rule(32, 100, 1568, "chrome"));
  return p.join("\n");
}

function defs() {
  // 3 modules per tile, anchored at the margin: every major line is a multiple
  // of GRID from the frame, and the content area (1536 x 936) is a whole
  // number of tiles in both directions, so the frame lands on major lines.
  return `<defs>
<pattern id="grid" width="${GRID * 3}" height="${GRID * 3}" patternUnits="userSpaceOnUse" patternTransform="translate(32 32)">
  <path d="M${GRID} 0V${GRID * 3} M${GRID * 2} 0V${GRID * 3} M0 ${GRID}H${GRID * 3} M0 ${GRID * 2}H${GRID * 3}" stroke="${INK.grid}" stroke-width="0.5"/>
  <path d="M0 0H${GRID * 3} M0 0V${GRID * 3}" stroke="#1b405f" stroke-width="0.9"/>
</pattern>
</defs>`;
}

function style() {
  return `<style>
.sil{fill:none;stroke:${INK.line};stroke-width:3;stroke-linejoin:round;stroke-linecap:round}
.det{fill:none;stroke:${INK.detail};stroke-width:1.2;stroke-linejoin:round;stroke-linecap:round}
.con{fill:none;stroke:${INK.con};stroke-width:0.8;stroke-dasharray:4 5}
.dimline{fill:none;stroke:${INK.dim};stroke-width:1.2}
.dimtxt{fill:${INK.dim};paint-order:stroke;stroke:${INK.ground};stroke-width:4}
.lead{fill:none;stroke:${INK.dim};stroke-width:1}
.dot{fill:${INK.dim}}
.ground{stroke:${INK.detail};stroke-width:1.6}
.chrome{fill:none;stroke:${INK.edge};stroke-width:1}
.ember{fill:none;stroke:${INK.warm};stroke-width:1.3}
</style>`;
}

export function renderSheet(record) {
  const errors = validateRecord(record);
  if (errors.length) throw new Error(`invalid record:\n- ${errors.join("\n- ")}`);
  const d = derive(record);
  const body = [
    header(),
    heroPanel(record, d),
    jointMapPanel(d),
    turnaroundPanel(record, d),
    rigPanel(d),
    specPanel(d),
    legendPanel(record.print.body.form),
  ].join("\n");
  const checks = acceptanceChecks(d, body);
  const failed = checks.filter((c) => !c.ok);
  if (failed.length) throw new Error(`derived acceptance failed: ${failed.map((c) => `${c.key} ${c.value}`).join(", ")}`);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${CANVAS.w}" height="${CANVAS.h}" viewBox="0 0 ${CANVAS.w} ${CANVAS.h}">
<title>${esc(record.print.name)} - character record sheet</title>
<desc>Generated from ${esc(record.print.slug)}: ${esc(record.print.body.form)} ${esc(record.print.body.gender)}, ${esc(record.print.archetype)} archetype, ${esc(record.screen.side)} side, level ${record.screen.level}. The print layer is durable form; runtime state stays in the screen layer. Sheet scale ${d.pxPerM} px/m at 100% zoom (a printed page is not to scale; use the 1 m bar). Document ${docId(record)} revision ${revisionOf(record)}.</desc>
${defs()}
${style()}
<rect width="${CANVAS.w}" height="${CANVAS.h}" fill="${INK.ground}"/>
<rect width="${CANVAS.w}" height="${CANVAS.h}" fill="url(#grid)"/>
${body}
${titleBlock(record, d, checks)}
</svg>
`;
}

// ---------------------------------------------------------------- cli

const USAGE = `usage: node scripts/character-sheet.mjs [record.json] [outDir]
       node scripts/character-sheet.mjs --check

Render a character record sheet from a Character record.

With no record, the whole set in docs/world/characters is rendered or checked.
The record is the source of truth; the SVG is generated, never hand-drawn.

options:
  --check       fail if the sheet is stale instead of writing it
  -h, --help    show this help and exit
`;

/** Strip line breaks so an error message stays one line. */
const oneLine = (message) => String(message).replace(/\s*\r?\n\s*/g, " ");

/**
 * Read and parse one record, turning the two failure modes into distinct
 * clean messages: an unreadable file and malformed JSON are different bugs.
 */
function readRecord(path) {
  let raw;
  try {
    raw = readFileSync(path, "utf8");
  } catch (e) {
    throw new Error(`error: cannot read ${path}: ${oneLine(e.message)}`);
  }
  try {
    return JSON.parse(raw);
  } catch (e) {
    throw new Error(`error: invalid JSON in ${path}: ${oneLine(e.message)}`);
  }
}

function one(recordPath, outDir, check) {
  let record;
  try {
    record = readRecord(recordPath);
  } catch (e) {
    console.error(e.message);
    return 1;
  }
  const errors = validateRecord(record);
  if (errors.length) {
    console.error(`${recordPath}:\n- ${errors.join("\n- ")}`);
    return 2;
  }
  let svg;
  try {
    svg = renderSheet(record);
  } catch (e) {
    console.error(`${recordPath}: ${oneLine(e.message)}`);
    return 2;
  }
  const out = join(outDir, `${basename(recordPath, ".json")}.svg`);
  if (check) {
    if (!existsSync(out) || readFileSync(out, "utf8") !== svg) {
      console.error(`stale: ${out} - run node scripts/character-sheet.mjs`);
      return 1;
    }
    console.log(`fresh: ${out}`);
    return 0;
  }
  mkdirSync(dirname(out), { recursive: true });
  writeAtomic(out, svg);
  console.log(`wrote ${out}`);
  return 0;
}

function main() {
  const args = process.argv.slice(2);
  if (args.some((a) => a === "--help" || a === "-h")) {
    process.stdout.write(USAGE);
    return;
  }
  let check = false;
  const rest = [];
  for (const a of args) {
    if (a === "--check") check = true;
    else if (a.startsWith("-")) {
      console.error(`unknown option: ${a} (try --help)`);
      process.exitCode = 2;
      return;
    } else rest.push(a);
  }
  // No record means the whole set, for render and --check alike: one record
  // is not the artifact, and the stale-file message points at this command.
  if (rest.length === 0) {
    const dir = CHARACTERS_DIR;
    let files;
    try {
      files = readdirSync(dir).filter((f) => f.endsWith(".json"));
    } catch (e) {
      console.error(`error: cannot read ${dir}: ${oneLine(e.message)}`);
      process.exitCode = 1;
      return;
    }
    let records;
    try {
      records = files.map((f) => readRecord(join(dir, f)));
    } catch (e) {
      console.error(e.message);
      process.exitCode = 1;
      return;
    }
    // Identity is set-level: two valid slugs may share a trailing number.
    const duplicates = duplicateDocIds(records);
    if (duplicates.length > 0) {
      console.error(`duplicate document ids: ${duplicates.join("; ")}`);
      process.exitCode = 1;
      return;
    }
    const codes = files.map((f) => one(join(dir, f), dir, check));
    const failure = codes.find((c) => c !== 0);
    process.exitCode = failure ?? 0;
    return;
  }
  if (rest.length > 2) {
    console.error(`error: unexpected argument: ${rest[2]} (try --help)`);
    process.exitCode = 2;
    return;
  }
  const recordPath = resolve(rest[0]);
  process.exitCode = one(recordPath, resolve(rest[1] ?? dirname(recordPath)), check);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
