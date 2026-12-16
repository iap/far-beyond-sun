import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DATA_PATH, promoteBranch, renderMarkdown, validateTimeline, writeAtomic } from "./timeline.mjs";

const committed = () => JSON.parse(readFileSync(DATA_PATH, "utf8"));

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
