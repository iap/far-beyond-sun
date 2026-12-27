import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CANVAS,
  DEFAULT_RECORD,
  PX_PER_M,
  TYPE,
  acceptanceChecks,
  clip,
  derive,
  docId,
  estW,
  jointsOf,
  renderSheet,
  revisionOf,
  validateRecord,
  writeAtomic,
} from "./character-sheet.mjs";

const record = () => JSON.parse(readFileSync(DEFAULT_RECORD, "utf8"));
const CLI = fileURLToPath(new URL("./character-sheet.mjs", import.meta.url));
const runCli = (args, options = {}) => spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", ...options });
const withBody = (body) => {
  const r = record();
  return { ...r, print: { ...r.print, body: { ...r.print.body, ...body } } };
};
const withScreen = (screen) => {
  const r = record();
  return { ...r, screen: { ...r.screen, ...screen } };
};

test("writeAtomic writes the full content and leaves no temp file", () => {
  const dir = mkdtempSync(join(tmpdir(), "sheet-atomic-"));
  const path = join(dir, "wanderer-01.svg");
  writeAtomic(path, "<svg>one</svg>");
  writeAtomic(path, "<svg>two</svg>");
  assert.equal(readFileSync(path, "utf8"), "<svg>two</svg>");
  assert.deepEqual(readdirSync(dir), ["wanderer-01.svg"]);
});

test("the committed record is valid", () => {
  assert.deepEqual(validateRecord(record()), []);
});

test("segments sum to the whole by construction", () => {
  const d = derive(record());
  assert.ok(Math.abs(d.headH + d.torsoLen + d.legLen - d.h) < 1e-9);
  assert.equal(d.h, d.heightM * PX_PER_M);
  assert.equal(d.shoulderW, 2 * d.body.shoulderX * d.h);
});

test("rounded meter labels still sum to the total", () => {
  const d = derive(record());
  const sum = Number(d.m.head) + Number(d.m.torso) + Number(d.m.leg);
  assert.ok(Math.abs(sum - Number(d.m.total)) < 0.005, `${sum} != ${d.m.total}`);
});

test("every committed sheet is fresh", () => {
  const dir = dirname(DEFAULT_RECORD);
  const records = readdirSync(dir).filter((f) => f.endsWith(".json"));
  for (const f of records) {
    const rec = JSON.parse(readFileSync(join(dir, f), "utf8"));
    const svg = join(dir, f.replace(/\.json$/, ".svg"));
    assert.equal(readFileSync(svg, "utf8"), renderSheet(rec), `${f} is stale`);
  }
});

test("render is deterministic and self-contained", () => {
  const svg = renderSheet(record());
  assert.equal(svg, renderSheet(record()));
  assert.match(svg, /<title>.+<\/title>/);
  assert.match(svg, /<desc>.+<\/desc>/);
  for (const bad of ["<image", "href=", "url(http", "foreignObject", "<filter"]) assert.ok(!svg.includes(bad), `external reference: ${bad}`);
});

test("every font size is a declared TYPE role", () => {
  const sizes = [...renderSheet(record()).matchAll(/font-size="([\d.]+)"/g)].map((m) => Number(m[1]));
  assert.ok(sizes.length > 0);
  const roles = new Set(Object.values(TYPE));
  assert.deepEqual(
    [...new Set(sizes)].filter((s) => !roles.has(s)),
    [],
  );
});

test("panel letters are unique and in zone order", () => {
  const svg = renderSheet(record());
  const letters = [...svg.matchAll(/<tspan fill="#67e8f9">([A-F])<\/tspan>/g)].map((m) => m[1]);
  assert.deepEqual(letters, ["A", "B", "C", "D", "E", "F"]);
});

test("a record the panel cannot fit fails loudly", () => {
  assert.throws(() => renderSheet(withBody({ heightM: 2.4 })), /heightM/);
});

test("the width estimate is conservative and counts tracking", () => {
  // Measured SF Pro advances from the drafting research: W 0.924 em, i 0.206 em.
  assert.ok(estW("WWWWWW", 100) >= 554);
  assert.ok(estW("iiiiii", 100) >= 134);
  assert.ok(estW("ABCD", 40, 10) >= 140);
});

test("an overlong value is clipped to its slot, not overflowed", () => {
  const long = "x".repeat(120);
  const slot = 384 - 32;
  const out = clip(long, 14, slot);
  assert.ok(out.endsWith("\u2026"));
  assert.ok(estW(out, 14) <= slot);
  const r = record();
  const svg = renderSheet({ ...r, print: { ...r.print, name: long } });
  assert.ok(!svg.includes(`>${long}<`), "the full name is not drawn");
  assert.ok(svg.includes("\u2026"), "it is clipped");
});

test("each form is drawn separately", () => {
  const by = (form) => renderSheet(withBody({ form }));
  const human = by("human");
  const android = by("android");
  const alien = by("alien");
  assert.notEqual(android, human, "android differs from human");
  assert.notEqual(alien, human, "alien differs from human");
  assert.notEqual(alien, android, "alien differs from android");
});

test("gender is a width preset over one skeleton", () => {
  const male = renderSheet(withBody({ gender: "male" }));
  const female = renderSheet(withBody({ gender: "female" }));
  assert.notEqual(male, female);
  assert.ok(male.includes("HUMAN / MALE"));
  assert.ok(female.includes("HUMAN / FEMALE"));
  const dm = derive(withBody({ gender: "male" }));
  const df = derive(withBody({ gender: "female" }));
  assert.ok(df.body.shoulderX < dm.body.shoulderX, "narrower shoulders");
  assert.ok(df.body.hip > dm.body.hip, "wider hips");
  assert.equal(dm.headH, df.headH, "the vertical landmarks do not move");
});

test("the side is reused: both chips on every sheet, active first and filled", () => {
  const blue = renderSheet(withScreen({ side: "blue" }));
  const red = renderSheet(withScreen({ side: "red" }));
  assert.ok(blue.includes("BLUE / RED"));
  assert.ok(red.includes("RED / BLUE"));
  assert.ok(blue.includes('fill="#3b82f6"') && blue.includes('stroke="#fb7185"'), "blue filled, red outlined");
  assert.ok(red.includes('fill="#fb7185"') && red.includes('stroke="#3b82f6"'), "red filled, blue outlined");
});

test("the joint tree is well formed", () => {
  const joints = jointsOf(derive(record()).body);
  const ids = new Set(joints.map((j) => j.id));
  assert.equal(ids.size, joints.length, "unique ids");
  assert.deepEqual(
    joints.filter((j) => !j.parent).map((j) => j.id),
    ["HIP"],
    "one root",
  );
  for (const j of joints) if (j.parent) assert.ok(ids.has(j.parent), `${j.id} -> ${j.parent}`);
  for (const j of joints) {
    let n = 0;
    let cur = j;
    while (cur.parent && n <= joints.length) {
      cur = joints.find((q) => q.id === cur.parent);
      n++;
    }
    assert.ok(n <= joints.length, `cycle from ${j.id}`);
  }
  assert.ok(
    joints.every((j) => typeof j.axis === "string" && j.axis.length > 0),
    "every joint states an axis",
  );
});

test("every height up to the panel limit renders", () => {
  for (let m = 1.2; m <= 1.86 + 1e-9; m += 0.01) {
    const heightM = Number(m.toFixed(2));
    assert.doesNotThrow(() => renderSheet(withBody({ heightM })), `${heightM} m`);
  }
});

test("the CLI checks the whole record set", () => {
  const result = runCli(["--check"], { cwd: tmpdir() });
  assert.equal(result.status, 0, result.stderr);
  const records = readdirSync(dirname(DEFAULT_RECORD)).filter((f) => f.endsWith(".json"));
  assert.ok(records.length >= 6);
  for (const f of records) assert.ok(result.stdout.includes(f.replace(/\.json$/, ".svg")), `not checked: ${f}`);
});

test("the CLI prints usage for --help and -h and exits 0", () => {
  for (const flag of ["--help", "-h"]) {
    const result = runCli([flag]);
    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
    assert.ok(result.stdout.includes("node scripts/character-sheet.mjs [record.json] [outDir]"), result.stdout);
    assert.ok(result.stdout.includes("node scripts/character-sheet.mjs --check"), result.stdout);
  }
});

test("the CLI rejects an unknown flag with exit 2", () => {
  const result = runCli(["--bogus"]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /unknown option: --bogus \(try --help\)/);
});

test("the CLI reports malformed JSON cleanly with exit 1", () => {
  const dir = mkdtempSync(join(tmpdir(), "sheet-bad-"));
  const path = join(dir, "broken.json");
  writeFileSync(path, "{ not json");
  const result = runCli([path]);
  assert.equal(result.status, 1);
  assert.ok(result.stderr.startsWith(`error: invalid JSON in ${path}: `), result.stderr);
  assert.ok(!/\n\s+at /.test(result.stderr), `raw stack trace leaked: ${result.stderr}`);
});

test("the CLI reports an unreadable file cleanly with exit 1", () => {
  const dir = mkdtempSync(join(tmpdir(), "sheet-missing-"));
  const path = join(dir, "missing.json");
  const result = runCli([path]);
  assert.equal(result.status, 1);
  assert.ok(result.stderr.startsWith(`error: cannot read ${path}: `), result.stderr);
});

test("the CLI creates the output directory before writing", () => {
  const outDir = join(mkdtempSync(join(tmpdir(), "sheet-out-")), "nested", "dir");
  const result = runCli([DEFAULT_RECORD, outDir]);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(existsSync(join(outDir, "wanderer-01.svg")));
});

test("acceptance is required and validated", () => {
  assert.ok(validateRecord(withScreen({ acceptance: undefined })).some((e) => e.startsWith("screen.acceptance")));
  assert.ok(validateRecord(withScreen({ acceptance: { ...record().screen.acceptance, silhouette: "fail" } })).some((e) => e.includes("silhouette")));
  assert.ok(validateRecord(withScreen({ acceptance: { ...record().screen.acceptance, reviewer: "" } })).some((e) => e.includes("reviewer")));
});

test("derived checks pass and the sheet shows both kinds", () => {
  const svg = renderSheet(record());
  assert.match(svg, /DERIVED/);
  assert.match(svg, /ASSERTED/);
  assert.ok(svg.includes(record().screen.acceptance.reviewer));
  assert.ok(svg.includes("HUMAN / MALE"), "the form and gender are on the sheet");
  const checks = acceptanceChecks(derive(record()), svg);
  assert.deepEqual(
    checks.filter((c) => !c.ok),
    [],
  );
  assert.deepEqual(
    checks.map((c) => c.key),
    ["STACK", "SCALE", "TYPE", "CONTRAST", "GEOM", "GRID"],
  );
});

test("bad records are rejected", () => {
  assert.ok(validateRecord(withBody({ form: "robot" })).some((e) => e.includes("form")));
  assert.ok(validateRecord(withBody({ gender: "other" })).some((e) => e.includes("gender")));
  assert.ok(validateRecord(withBody({ heightM: 0 })).some((e) => e.includes("heightM")));
  assert.ok(validateRecord(withScreen({ side: "green" })).some((e) => e.startsWith("screen.side")));
  assert.ok(validateRecord(withScreen({ stats: undefined })).some((e) => e.startsWith("screen.stats")));
  assert.ok(validateRecord(withScreen({ stats: { ...record().screen.stats, hp: -1 } })).some((e) => e === "screen.stats.hp must be a finite number >= 0"));
  assert.ok(validateRecord(withScreen({ level: 0 })).some((e) => e.startsWith("screen.level")));
  assert.ok(validateRecord(withScreen({ items: [1] })).some((e) => e.startsWith("screen.items")));
  assert.ok(validateRecord({ ...record(), print: { ...record().print, emblem: "star" } }).some((e) => e.includes("emblem")));
});

test("every committed sheet is visually valid: labels inside the canvas, none overlapping", () => {
  const dir = dirname(DEFAULT_RECORD);
  const sheets = readdirSync(dir).filter((f) => f.endsWith(".svg"));
  assert.ok(sheets.length >= 6, "expected the six committed sheets");
  for (const file of sheets) {
    const svg = readFileSync(join(dir, file), "utf8");
    const boxes = [];
    for (const m of svg.matchAll(/<text ([^>]*)>([\s\S]*?)<\/text>/g)) {
      const attrs = m[1];
      const x = Number(attrs.match(/\bx="([\d.-]+)"/)?.[1] ?? 0);
      const y = Number(attrs.match(/\by="([\d.-]+)"/)?.[1] ?? 0);
      const size = Number(attrs.match(/font-size="([\d.]+)"/)?.[1] ?? 15);
      const tracking = Number(attrs.match(/letter-spacing="([\d.]+)"/)?.[1] ?? 0);
      const anchor = attrs.match(/text-anchor="(\w+)"/)?.[1] ?? "start";
      // Visible text = the text nodes between tags, extracted (not sanitised).
      const label = [...`>${m[2]}<`.matchAll(/>([^<]*)</g)].map((node) => node[1]).join("");
      if (!label.trim()) continue;
      const w = estW(label, size, tracking);
      const rotate = Number(attrs.match(/rotate\((-?[\d.]+)/)?.[1] ?? 0);
      if (Math.abs(Math.abs(rotate) - 90) < 1) {
        // Rotated dimension text runs vertically: footprint is height x width.
        boxes.push({ label, left: x - size / 2, right: x + size / 2, top: y - w / 2, bottom: y + w / 2 });
        continue;
      }
      const left = anchor === "middle" ? x - w / 2 : anchor === "end" ? x - w : x;
      boxes.push({ label, left, right: left + w, top: y - size, bottom: y });
    }
    assert.ok(boxes.length > 0, `${file}: no text found`);
    for (const b of boxes) {
      assert.ok(b.left >= -1 && b.right <= CANVAS.w + 1, `${file}: label "${b.label}" leaves the canvas horizontally`);
      assert.ok(b.top >= -1 && b.bottom <= CANVAS.h + 1, `${file}: label "${b.label}" leaves the canvas vertically`);
    }
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        const a = boxes[i];
        const b = boxes[j];
        const overlap = a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1;
        assert.ok(!overlap, `${file}: labels overlap: "${a.label}" and "${b.label}"`);
      }
    }
  }
});

test("each sheet has its own document id and a content-derived revision", () => {
  const dir = dirname(DEFAULT_RECORD);
  const records = readdirSync(dir).filter((f) => f.endsWith(".json"));
  const ids = new Set();
  for (const file of records) {
    const record = JSON.parse(readFileSync(join(dir, file), "utf8"));
    const id = docId(record);
    assert.match(id, /^FBS-CHR-\d{4}$/);
    assert.ok(!ids.has(id), `duplicate document id ${id}`);
    ids.add(id);
    const svg = readFileSync(join(dir, `${record.print.slug}.svg`), "utf8");
    assert.ok(svg.includes(`${id} / ${revisionOf(record)}`), `${file}: title block does not carry ${id} / ${revisionOf(record)}`);
    // The revision follows the print layer exactly.
    const changed = { ...record, print: { ...record.print, name: `${record.print.name}!` } };
    assert.notEqual(revisionOf(changed), revisionOf(record));
  }
});
