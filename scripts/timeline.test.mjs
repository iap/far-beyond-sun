import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { DATA_PATH, ROOT, promoteBranch, renderMarkdown, validateTimeline, writeAtomic } from "./timeline.mjs";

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

test("impossible calendar dates are rejected", () => {
  for (const bad of ["2026-02-30", "2026-13-01", "2026-00-10", "2026-04-31"]) {
    const data = committed();
    data.updated = bad;
    assert.ok(
      validateTimeline(data).errors.some((e) => e.startsWith("updated must be an ISO date")),
      `${bad} must be rejected`,
    );
    const data2 = committed();
    Object.assign(data2.events[1], { status: "canon", decided_by: "iap", decided_on: bad, decision: "ADR-0003" });
    assert.ok(
      validateTimeline(data2).errors.some((e) => e.includes("canon needs decided_on")),
      `${bad} must be rejected as decided_on`,
    );
  }
  const ok = committed();
  ok.updated = "2024-02-29";
  assert.deepEqual(validateTimeline(ok).errors, []);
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
  try {
    const path = join(dir, "TIMELINE.md");
    writeAtomic(path, "one");
    writeAtomic(path, "two-two");
    assert.equal(readFileSync(path, "utf8"), "two-two");
    assert.deepEqual(readdirSync(dir), ["TIMELINE.md"]);
    assert.equal(existsSync(`${path}.tmp-${process.pid}`), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("decision.merged is only valid on an adopted branch", () => {
  const data = committed();
  data.branches[0].decision = { merged: ["first-contact"] };
  const { errors } = validateTimeline(data);
  assert.ok(errors.some((e) => e.includes("only valid on an adopted branch")));
});

test("the graph is a mermaid flowchart with one node per event, branch and branch event", () => {
  const data = committed();
  const block = graphBlock(renderMarkdown(data));
  assert.equal(block[0], "flowchart TD", "the graph opens with flowchart TD");
  const labelLines = block.filter((l) => /^\s+n_\w+\["[^"]*"\]$/.test(l));
  const expected = [
    ...[...data.events].sort((a, b) => a.rank - b.rank).map((e) => node(e.id)),
    ...data.branches.flatMap((b) => [node(b.id), ...(b.events ?? []).map((be) => node(be.id))]),
  ];
  assert.deepEqual(
    labelLines.map((l) => l.trim().match(/^(n_\w+)\[/)[1]),
    expected,
    "one node line per main-line event, per branch and per branch event",
  );
});

test("a branch event node is declared before its edge", () => {
  const data = committed();
  const block = graphBlock(renderMarkdown(data));
  for (const b of data.branches) {
    for (const be of b.events ?? []) {
      const declared = block.indexOf(`  ${node(be.id)}["${be.title}"]`);
      const edge = block.indexOf(`  ${node(b.id)} -.-> ${node(be.id)}`);
      assert.notEqual(declared, -1, `missing node for branch event ${be.id}`);
      assert.notEqual(edge, -1, `missing edge to branch event ${be.id}`);
      assert.ok(declared < edge, `node ${be.id} must be declared before its edge`);
    }
  }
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
  data.branches[0].events[0].title = 'Branch "event"\nline two';
  const block = graphBlock(renderMarkdown(data));
  for (const line of block) {
    assert.match(line, /^(flowchart TD|\s+n_\w+\["[^"]*"\]|\s+n_\w+ (-->|-\.->) n_\w+)$/, `well-formed graph line: ${JSON.stringify(line)}`);
  }
  const labelLines = block.filter((l) => /^\s+n_\w+\[("[^"]*")\]$/.test(l));
  const branchEvents = data.branches.flatMap((b) => b.events ?? []);
  assert.equal(labelLines.length, data.events.length + data.branches.length + branchEvents.length, "no label is split across lines");
  const eventLabel = labelLines.find((l) => l.trim().startsWith(`${node(data.events[0].id)}[`));
  assert.ok(eventLabel, "the event label is present");
  assert.ok(eventLabel.includes("Line one Line 'two' Line three Line four"), "every line break becomes one space and quotes become apostrophes");
  const branchLabel = labelLines.find((l) => l.trim().startsWith(`${node(data.branches[0].id)}[`));
  assert.ok(branchLabel, "the branch label is present");
  assert.ok(branchLabel.includes("What if 'quoted' question?"), "branch questions are sanitized too");
  const branchEventLabel = labelLines.find((l) => l.trim().startsWith(`${node(data.branches[0].events[0].id)}[`));
  assert.ok(branchEventLabel, "the branch event label is present");
  assert.ok(branchEventLabel.includes("Branch 'event' line two"), "branch event titles are sanitized too");
});

test("table cells escape pipes and line breaks", () => {
  const data = committed();
  data.events[0].title = "Pipe | in | title\nsecond line";
  data.events[0].era = "Era | with pipe";
  const md = renderMarkdown(data);
  const row = md.split("\n").find((l) => l.startsWith("| 10 |"));
  assert.ok(row, "the main-line row exists");
  assert.equal(row.split(" | ").length, 6, `a six-cell row: ${row}`);
  assert.ok(!row.includes("\n"));
  assert.ok(row.includes("Pipe \\| in \\| title second line"), row);
  assert.ok(row.includes("Era \\| with pipe"), row);
});

test("table cells escape backslashes before pipes", () => {
  const data = committed();
  data.events[0].title = "Back\\slash | pipe";
  const md = renderMarkdown(data);
  const row = md.split("\n").find((l) => l.startsWith("| 10 |"));
  assert.ok(row, "the main-line row exists");
  assert.equal(row.split(" | ").length, 6, `a six-cell row: ${row}`);
  assert.ok(row.includes("Back\\\\slash \\| pipe"), row);
});

test("branch metadata renders as list items, not merged into the previous bullet", () => {
  const data = committed();
  const b = data.branches[0];
  b.events[0].game_seed = "Seed text";
  b.events[0].open_questions = ["First?", "Second?"];
  const lines = renderMarkdown(data).split("\n");
  assert.ok(lines.includes("  - Game seed: Seed text"), "game seed is a list item");
  assert.ok(lines.includes("  - Open questions:"), "open questions label is a list item");
  assert.ok(lines.includes("    - First?"), "first question is nested");
  assert.ok(lines.includes("    - Second?"), "second question is nested");
  assert.ok(!lines.some((l) => /^  Game seed:/.test(l) || /^  Open questions:/.test(l)), "no bare indented lines that merge into a bullet");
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
  try {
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
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("boolean flags reject a value, exit 2 and write nothing", () => {
  const dir = mkdtempSync(join(tmpdir(), "timeline-bool-"));
  try {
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
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("value options without a value exit 2 and write nothing", () => {
  const dir = mkdtempSync(join(tmpdir(), "timeline-value-"));
  try {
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
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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
  try {
    const view = join(dir, "TIMELINE.md");
    const r = runCli(["render", "--stdout"], { TIMELINE_VIEW: view });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stderr, "");
    assert.equal(r.stdout, renderMarkdown(committed()));
    assert.equal(existsSync(view), false);
    assert.deepEqual(readdirSync(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("render writes the view and render --check validates it", () => {
  const dir = mkdtempSync(join(tmpdir(), "timeline-render-"));
  try {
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
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rejects Object.prototype property names as options", () => {
  for (const arg of ["--__proto__=x", "--constructor=x", "--toString=x", "--hasOwnProperty"]) {
    const r = runCli(["list", arg]);
    assert.equal(r.status, 2, `${arg} must exit 2`);
    assert.equal(r.stdout, "");
    assert.match(r.stderr, /error: unknown option: /);
  }
});

test("render refuses invalid data before writing anything", () => {
  const dir = mkdtempSync(join(tmpdir(), "timeline-invalid-"));
  try {
    const data = committed();
    data.updated = "2026-02-30";
    const dataPath = join(dir, "timeline.json");
    writeFileSync(dataPath, JSON.stringify(data));
    const outDir = join(dir, "nested", "out");
    const view = join(outDir, "TIMELINE.md");
    const r = runCli(["render"], { TIMELINE_DATA: dataPath, TIMELINE_VIEW: view });
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /^error: updated must be an ISO date/m);
    assert.equal(existsSync(outDir), false, "the output directory is not created for invalid data");
    assert.equal(existsSync(view), false, "nothing is written");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("render creates a missing output directory and reports a relative path inside ROOT", () => {
  const dir = mkdtempSync(join(tmpdir(), "timeline-mkdir-"));
  try {
    const view = join(dir, "a", "b", "TIMELINE.md");
    const r = runCli(["render"], { TIMELINE_VIEW: view });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readFileSync(view, "utf8"), renderMarkdown(committed()));
    assert.equal(r.stdout, `wrote ${view}\n`, "a path outside ROOT is printed absolute");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const inside = join(ROOT, "docs/world/TIMELINE.md");
  const r = runCli(["render"], { TIMELINE_VIEW: inside });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, `wrote ${relative(ROOT, inside)}\n`, "a path inside ROOT is printed relative");
});

test("render reports a write error and exits 1", () => {
  const dir = mkdtempSync(join(tmpdir(), "timeline-write-"));
  try {
    const blocker = join(dir, "not-a-directory");
    writeFileSync(blocker, "x");
    const view = join(blocker, "TIMELINE.md");
    const r = runCli(["render"], { TIMELINE_VIEW: view });
    assert.equal(r.status, 1);
    assert.equal(r.stdout, "");
    assert.ok(r.stderr.startsWith(`error: cannot write ${view}: `), r.stderr);
    assert.equal(r.stderr.trimEnd().split("\n").length, 1, "one line, no stack trace");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("show and promote without an id exit 2 without reading the data", () => {
  const dir = mkdtempSync(join(tmpdir(), "timeline-noid-"));
  try {
    const missing = join(dir, "missing.json");
    for (const cmd of ["show", "promote"]) {
      const r = runCli([cmd], { TIMELINE_DATA: missing, TIMELINE_VIEW: join(dir, "TIMELINE.md") });
      assert.equal(r.status, 2, `${cmd} must exit 2`);
      assert.equal(r.stdout, "");
      assert.equal(r.stderr, `error: ${cmd} requires an id (try --help)\n`);
      assert.deepEqual(readdirSync(dir), [], "nothing is written");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("render --stdout --check is rejected with exit 2", () => {
  const dir = mkdtempSync(join(tmpdir(), "timeline-both-"));
  try {
    const view = join(dir, "TIMELINE.md");
    for (const args of [
      ["render", "--stdout", "--check"],
      ["render", "--check", "--stdout"],
    ]) {
      const r = runCli(args, { TIMELINE_VIEW: view });
      assert.equal(r.status, 2, `${args.join(" ")} must exit 2`);
      assert.equal(r.stdout, "");
      assert.equal(r.stderr, "error: --stdout and --check are mutually exclusive\n");
      assert.equal(existsSync(view), false);
    }
    assert.deepEqual(readdirSync(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("unknown --status values exit 2 for list and branches", () => {
  const dir = mkdtempSync(join(tmpdir(), "timeline-status-"));
  try {
    const missing = join(dir, "missing.json");
    const list = runCli(["list", "--status=bogus"], { TIMELINE_DATA: missing });
    assert.equal(list.status, 2);
    assert.equal(list.stdout, "");
    assert.match(list.stderr, /^error: unknown status 'bogus' for list/);
    assert.ok(!list.stderr.includes("cannot read timeline"), "the data file is never read");

    const branches = runCli(["branches", "--status=canon"], { TIMELINE_DATA: missing });
    assert.equal(branches.status, 2, "a branch status is not accepted by branches");
    assert.equal(branches.stdout, "");
    assert.match(branches.stderr, /^error: unknown status 'canon' for branches/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
