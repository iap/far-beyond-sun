import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DATA_PATH, promoteBranch, renderMarkdown, validateTimeline, writeAtomic } from "./timeline.mjs";

const SCRIPT = fileURLToPath(new URL("./timeline.mjs", import.meta.url));

/** Run the CLI as a separate process from a neutral cwd, with optional env overrides. */
const runCli = (args, env = {}) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", cwd: tmpdir(), env: { ...process.env, ...env } });

const committed = () => JSON.parse(readFileSync(DATA_PATH, "utf8"));

const node = (id) => `n_${id.replace(/[^a-zA-Z0-9_]/g, "_")}`;

/** The lines between the Graph section's mermaid fence, fence lines excluded. */
const graphBlock = (md) => {
  const lines = md.split("\n");
  const heading = lines.indexOf("## Graph");
  assert.notEqual(heading, -1, "the Graph section exists");
  assert.equal(lines[heading + 2], "```mermaid", "the graph fence is mermaid");
  const close = lines.indexOf("```", heading + 3);
  assert.notEqual(close, -1, "the graph fence closes");
  return lines.slice(heading + 3, close);
};

test("the committed timeline is valid", () => {
  const { errors, warnings } = validateTimeline(committed());
  assert.deepEqual(errors, []);
  assert.deepEqual(warnings, []);
});

test("render is deterministic and lists every event", () => {
  const data = committed();
  const md = renderMarkdown(data);
  assert.equal(md, renderMarkdown(data));
  for (const e of data.events) assert.ok(md.includes(e.id), `missing ${e.id}`);
  assert.ok(md.includes("## What if"));
  assert.ok(md.includes("Game seed:"), "branch game seeds must reach the view");
});

test("duplicate ids are rejected", () => {
  const data = committed();
  data.events.push({ ...data.events[0], rank: 9999 });
  const { errors } = validateTimeline(data);
  assert.ok(errors.some((e) => e.startsWith("duplicate id")));
});

test("dependency cycles are rejected", () => {
  const data = committed();
  data.events[0].depends_on = [data.events[1].id];
  const { errors } = validateTimeline(data);
  assert.ok(errors.some((e) => e.startsWith("dependency cycle")));
});

test("malformed depends_on reports an error instead of throwing", () => {
  const data = committed();
  data.events[0].depends_on = {};
  assert.doesNotThrow(() => validateTimeline(data));
  const { errors } = validateTimeline(data);
  assert.ok(errors.some((e) => e.includes("depends_on must be an array")));
});

test("a canon event needs a recorded decision", () => {
  const data = committed();
  Object.assign(data.events[1], { status: "canon" });
  const { errors } = validateTimeline(data);
  assert.ok(errors.some((e) => e.includes("canon needs decided_by")));
  assert.ok(errors.some((e) => e.includes("canon needs decided_on")));
});

test("a canon decision must name an ADR", () => {
  const data = committed();
  Object.assign(data.events[1], { status: "canon", decided_by: "iap", decided_on: "2026-12-14", decision: "not-an-adr" });
  const { errors } = validateTimeline(data);
  assert.ok(errors.some((e) => e.includes("must name an ADR")));
});

test("branch events cannot be canon", () => {
  const data = committed();
  data.branches[0].events[0].status = "canon";
  const { errors } = validateTimeline(data);
  assert.ok(errors.some((e) => e.includes("branch events cannot be canon")));
});

test("a game link must resolve to a real game", () => {
  const data = committed();
  data.events[1].games = [{ slug: "not-a-game", use: "setting" }];
  const { errors } = validateTimeline(data);
  assert.ok(errors.some((e) => e.includes("no game at games/not-a-game")));
});

test("a branch must fork from a main-line event", () => {
  const data = committed();
  data.branches[0].from = "no-such-event";
  const { errors } = validateTimeline(data);
  assert.ok(errors.some((e) => e.includes("is not a main-line event")));
});

test("promote inserts the branch in place and keeps its content", () => {
  const data = committed();
  const result = promoteBranch(data, "br-order-sample-first");
  assert.equal(result.ok, true);
  const promoted = data.events.find((e) => e.id === "android-before-landing");
  const landing = data.events.find((e) => e.id === "the-first-landing");
  const plenty = data.events.find((e) => e.id === "the-plenty");
  assert.ok(promoted, "merged event exists");
  assert.ok(promoted.rank < landing.rank, "merged event sits before the event it replaces");
  assert.ok(promoted.game_seed, "game seed survives promotion");
  assert.equal(landing.status, "alternate");
  assert.ok(plenty.depends_on.includes("android-before-landing"), "dependents re-point to the branch tip");
  const branch = data.branches.find((b) => b.id === "br-order-sample-first");
  assert.equal(branch.status, "adopted");
  assert.equal(branch.events.length, 1, "the branch keeps its authored events");
  assert.deepEqual(validateTimeline(data).errors, []);
});

test("promote rejects an empty branch", () => {
  const data = committed();
  data.branches.push({ id: "br-empty", question: "Nothing?", from: "first-contact", status: "exploring", events: [], decision: null });
  const result = promoteBranch(data, "br-empty");
  assert.equal(result.ok, false);
  assert.match(result.error, /no events to promote/);
});

test("merged ids still get format and uniqueness checks", () => {
  const data = committed();
  const b = data.branches.find((x) => x.id === "br-order-sample-first");
  b.status = "adopted";
  b.decision = { status: "adopted", merged: ["android-before-landing", "android-before-landing"] };
  b.events[0].id = "android before landing";
  const { errors } = validateTimeline(data);
  assert.ok(errors.some((e) => e.includes("must be kebab-case")));
  assert.ok(errors.some((e) => e.includes("lists 'android-before-landing' twice")));
});

test("a merged id must match a main-line event", () => {
  const data = committed();
  const b = data.branches.find((x) => x.id === "br-order-sample-first");
  b.status = "adopted";
  b.decision = { status: "adopted", merged: ["not-an-event"] };
  b.events[0].id = "not-an-event";
  const { errors } = validateTimeline(data);
  assert.ok(errors.some((e) => e.includes("does not match a main-line event")));
});

test("writeAtomic writes the full content and leaves no temp file", () => {
  const dir = mkdtempSync(join(tmpdir(), "timeline-atomic-"));
  const path = join(dir, "TIMELINE.md");
  writeAtomic(path, "one");
  writeAtomic(path, "two-two");
  assert.equal(readFileSync(path, "utf8"), "two-two");
  assert.deepEqual(readdirSync(dir), ["TIMELINE.md"]);
  assert.equal(existsSync(`${path}.tmp-${process.pid}`), false);
});

test("decision.merged is only valid on an adopted branch", () => {
  const data = committed();
  data.branches[0].decision = { merged: ["first-contact"] };
  const { errors } = validateTimeline(data);
  assert.ok(errors.some((e) => e.includes("only valid on an adopted branch")));
});

test("the graph is a mermaid flowchart with one node per event and branch", () => {
  const data = committed();
  const block = graphBlock(renderMarkdown(data));
  assert.equal(block[0], "flowchart TD", "the graph opens with flowchart TD");
  const labelLines = block.filter((l) => /^\s+n_\w+\["[^"]*"\]$/.test(l));
  const expected = [...[...data.events].sort((a, b) => a.rank - b.rank).map((e) => node(e.id)), ...data.branches.map((b) => node(b.id))];
  assert.deepEqual(
    labelLines.map((l) => l.trim().match(/^(n_\w+)\[/)[1]),
    expected,
    "one node line per main-line event and per branch",
  );
});

test("every dependency and branch fork is an edge in the graph", () => {
  const data = committed();
  const edges = new Set(graphBlock(renderMarkdown(data)).map((l) => l.trim()));
  for (const e of data.events) {
    for (const d of e.depends_on ?? []) assert.ok(edges.has(`${node(d)} --> ${node(e.id)}`), `missing edge ${d} --> ${e.id}`);
  }
  for (const b of data.branches) {
    assert.ok(edges.has(`${node(b.from)} -.-> ${node(b.id)}`), `missing fork ${b.from} -.-> ${b.id}`);
    for (const be of b.events ?? []) assert.ok(edges.has(`${node(b.id)} -.-> ${node(be.id)}`), `missing branch edge ${b.id} -.-> ${be.id}`);
  }
});

test("a title with line breaks and a quote stays on one label line", () => {
  const data = committed();
  data.events[0].title = 'Line one\nLine "two"\r\nLine three\rLine four';
  data.branches[0].question = 'What if\n"quoted"\r\nquestion?';
  const block = graphBlock(renderMarkdown(data));
  for (const line of block) {
    assert.match(line, /^(flowchart TD|\s+n_\w+\["[^"]*"\]|\s+n_\w+ (-->|-\.->) n_\w+)$/, `well-formed graph line: ${JSON.stringify(line)}`);
  }
  const labelLines = block.filter((l) => /^\s+n_\w+\["[^"]*"\]$/.test(l));
  assert.equal(labelLines.length, data.events.length + data.branches.length, "no label is split across lines");
  const eventLabel = labelLines.find((l) => l.trim().startsWith(`${node(data.events[0].id)}[`));
  assert.ok(eventLabel, "the event label is present");
  assert.ok(eventLabel.includes("Line one Line 'two' Line three Line four"), "every line break becomes one space and quotes become apostrophes");
  const branchLabel = labelLines.find((l) => l.trim().startsWith(`${node(data.branches[0].id)}[`));
  assert.ok(branchLabel, "the branch label is present");
  assert.ok(branchLabel.includes("What if 'quoted' question?"), "branch questions are sanitized too");
});

test("--help and -h print usage and exit 0", () => {
  for (const args of [["--help"], ["-h"], ["render", "--help"], ["list", "-h"]]) {
    const r = runCli(args);
    assert.equal(r.status, 0, `${args.join(" ")}: ${r.stderr}`);
    assert.equal(r.stderr, "");
    assert.match(r.stdout, /^usage: node scripts\/timeline\.mjs /);
  }
});

test("single-dash and unknown options exit 2 before any read or write", () => {
  const dir = mkdtempSync(join(tmpdir(), "timeline-flags-"));
  const view = join(dir, "TIMELINE.md");
  const missingData = join(dir, "missing.json");
  for (const args of [
    ["list", "-status=canon"],
    ["branches", "-status=exploring"],
    ["render", "--bogus"],
    ["list", "--bogus=1"],
    ["check", "--stdout"],
  ]) {
    const r = runCli(args, { TIMELINE_DATA: missingData, TIMELINE_VIEW: view });
    assert.equal(r.status, 2, `${args.join(" ")} must exit 2`);
    assert.match(r.stderr, /^error: unknown option: /, r.stderr);
    assert.ok(!r.stderr.includes("cannot read timeline"), "the data file is never read");
    assert.equal(r.stdout, "");
  }
  assert.deepEqual(readdirSync(dir), [], "nothing is written");
});

test("boolean flags reject a value, exit 2 and write nothing", () => {
  const dir = mkdtempSync(join(tmpdir(), "timeline-bool-"));
  const view = join(dir, "TIMELINE.md");
  for (const args of [
    ["render", "--check=1"],
    ["render", "--check=true"],
    ["render", "--stdout=1"],
  ]) {
    const r = runCli(args, { TIMELINE_VIEW: view });
    assert.equal(r.status, 2, `${args.join(" ")} must exit 2`);
    assert.match(r.stderr, /takes no value/, r.stderr);
    assert.equal(r.stdout, "");
    assert.equal(existsSync(view), false);
  }
  assert.deepEqual(readdirSync(dir), [], "nothing is written");
});

test("value options without a value exit 2 and write nothing", () => {
  const dir = mkdtempSync(join(tmpdir(), "timeline-value-"));
  const view = join(dir, "TIMELINE.md");
  for (const args of [
    ["list", "--status"],
    ["list", "--status="],
    ["list", "--status", "--game", "x"],
    ["list", "--game"],
    ["list", "--era"],
    ["branches", "--status"],
  ]) {
    const r = runCli(args, { TIMELINE_VIEW: view });
    assert.equal(r.status, 2, `${args.join(" ")} must exit 2`);
    assert.match(r.stderr, /requires a (non-empty )?value/, r.stderr);
    assert.equal(r.stdout, "");
  }
  assert.deepEqual(readdirSync(dir), [], "nothing is written");
});

test("--status=canon and --status canon are equivalent", () => {
  const eq = runCli(["list", "--status=spine"]);
  const sp = runCli(["list", "--status", "spine"]);
  assert.equal(eq.status, 0, eq.stderr);
  assert.equal(sp.status, 0, sp.stderr);
  assert.equal(eq.stdout, sp.stdout);
  assert.ok(eq.stdout.length > 0);
  assert.ok(
    eq.stdout
      .split("\n")
      .filter(Boolean)
      .every((line) => line.includes("spine")),
    eq.stdout,
  );
  const era = committed().events[0].era;
  const eraEq = runCli(["list", `--era=${era}`]);
  const eraSp = runCli(["list", "--era", era]);
  assert.equal(eraEq.status, 0, eraEq.stderr);
  assert.equal(eraEq.stdout, eraSp.stdout);
});

test("--stdout prints the rendered view and writes nothing", () => {
  const dir = mkdtempSync(join(tmpdir(), "timeline-stdout-"));
  const view = join(dir, "TIMELINE.md");
  const r = runCli(["render", "--stdout"], { TIMELINE_VIEW: view });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, "");
  assert.equal(r.stdout, renderMarkdown(committed()));
  assert.equal(existsSync(view), false);
  assert.deepEqual(readdirSync(dir), []);
});

test("render writes the view and render --check validates it", () => {
  const dir = mkdtempSync(join(tmpdir(), "timeline-render-"));
  const view = join(dir, "TIMELINE.md");
  const write = runCli(["render"], { TIMELINE_VIEW: view });
  assert.equal(write.status, 0, write.stderr);
  assert.equal(readFileSync(view, "utf8"), renderMarkdown(committed()));

  const fresh = runCli(["render", "--check"], { TIMELINE_VIEW: view });
  assert.equal(fresh.status, 0, fresh.stderr);
  assert.match(fresh.stdout, /up to date/);

  writeFileSync(view, "stale\n");
  const stale = runCli(["render", "--check"], { TIMELINE_VIEW: view });
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /TIMELINE\.md is stale/);
  assert.equal(readFileSync(view, "utf8"), "stale\n", "--check never writes");
});

test("rejects Object.prototype property names as options", () => {
  for (const arg of ["--__proto__=x", "--constructor=x", "--toString=x", "--hasOwnProperty"]) {
    const r = runCli(["list", arg]);
    assert.equal(r.status, 2, `${arg} must exit 2`);
    assert.equal(r.stdout, "");
    assert.match(r.stderr, /error: unknown option: /);
  }
});
