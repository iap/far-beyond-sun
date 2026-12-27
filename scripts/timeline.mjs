#!/usr/bin/env node
// The story timeline: validate, render and explore docs/world/timeline.json.
//
//   node scripts/timeline.mjs check                 validate the data
//   node scripts/timeline.mjs render                regenerate docs/world/TIMELINE.md
//   node scripts/timeline.mjs render --stdout       print the view instead
//   node scripts/timeline.mjs render --check        fail if the view is stale
//   node scripts/timeline.mjs show <id>             one event or branch
//   node scripts/timeline.mjs list [--status= --game= --era=]
//   node scripts/timeline.mjs branches [--status=]
//   node scripts/timeline.mjs promote <branch-id>   merge a branch as proposals
//
// Only the creator grants canon: promote never sets status to canon.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Write via a sibling temp file + rename, so a crash never truncates the target. */
export function writeAtomic(path, content) {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, content);
  renameSync(tmp, path);
}
export const DATA_PATH = process.env.TIMELINE_DATA ? resolve(process.env.TIMELINE_DATA) : join(ROOT, "docs/world/timeline.json");
export const VIEW_PATH = process.env.TIMELINE_VIEW ? resolve(process.env.TIMELINE_VIEW) : join(ROOT, "docs/world/TIMELINE.md");

export const EVENT_STATUSES = ["spine", "proposal", "canon", "alternate", "cut"];
export const BRANCH_STATUSES = ["exploring", "shortlisted", "adopted", "rejected", "parked"];
const GAME_USES = ["setting", "faction", "mechanic", "art", "quest", "mode"];

const KEBAB = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const ADR = /^ADR-\d{4}$/;

const TOP_FIELDS = new Set(["version", "world", "updated", "events", "branches"]);
const EVENT_FIELDS = new Set([
  "id",
  "title",
  "rank",
  "era",
  "status",
  "summary",
  "details",
  "depends_on",
  "games",
  "concepts",
  "open_questions",
  "game_seed",
  "decided_by",
  "decided_on",
  "decision",
]);
const BRANCH_FIELDS = new Set(["id", "question", "from", "replaces", "status", "events", "notes", "open_questions", "decision"]);
const BRANCH_EVENT_FIELDS = new Set(["id", "title", "status", "summary", "details", "open_questions", "game_seed"]);
const GAME_FIELDS = new Set(["slug", "use", "note"]);
const DECISION_FIELDS = new Set(["status", "by", "on", "adr", "merged", "rationale"]);

const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const isString = (v) => typeof v === "string" && v.length > 0;
const isStringArray = (v) => Array.isArray(v) && v.every((x) => typeof x === "string");
const isDate = (v) => {
  if (typeof v !== "string" || !ISO_DATE.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
};
const unknown = (obj, allowed) => Object.keys(obj).filter((k) => !allowed.has(k));

export function validateTimeline(data, root = ROOT) {
  const errors = [];
  const warnings = [];
  const err = (m) => errors.push(m);
  const warn = (m) => warnings.push(m);

  if (!isObject(data)) return { errors: ["timeline must be an object"], warnings };

  for (const f of unknown(data, TOP_FIELDS)) err(`unknown top-level field '${f}'`);
  if (data.version !== 1) err("version must be 1");
  if (!isString(data.world)) err("world must be a non-empty string");
  if (!isDate(data.updated)) err("updated must be an ISO date (YYYY-MM-DD)");
  const events = Array.isArray(data.events) ? data.events : (err("events must be an array"), []);
  const branches = Array.isArray(data.branches) ? data.branches : (err("branches must be an array"), []);

  const ids = new Map();
  const addId = (id, where) => {
    if (typeof id !== "string" || !KEBAB.test(id)) err(`${where}: id '${id}' must be kebab-case`);
    else if (ids.has(id)) err(`duplicate id '${id}' (${ids.get(id)} and ${where})`);
    else ids.set(id, where);
  };

  const validateGames = (games, where) => {
    if (games === undefined) return;
    if (!Array.isArray(games)) return err(`${where}: games must be an array`);
    games.forEach((g, i) => {
      const gw = `${where} games[${i}]`;
      if (!isObject(g)) return err(`${gw} must be an object`);
      for (const f of unknown(g, GAME_FIELDS)) err(`${gw}: unknown field '${f}'`);
      if (!isString(g.slug)) err(`${gw}: slug is required`);
      else if (!existsSync(join(root, "games", g.slug, "package.json"))) err(`${gw}: no game at games/${g.slug}`);
      if (g.use !== undefined && !GAME_USES.includes(g.use)) err(`${gw}: unknown use '${g.use}'`);
    });
  };

  const validateEventBody = (e, where, { needRank, needEra, allowCanon = true, mergedId = false, branchIds }) => {
    for (const f of unknown(e, needRank ? EVENT_FIELDS : BRANCH_EVENT_FIELDS)) err(`${where}: unknown field '${f}'`);
    if (mergedId) {
      if (typeof e.id !== "string" || !KEBAB.test(e.id)) err(`${where}: id '${e.id}' must be kebab-case`);
      else if (!ids.has(e.id)) err(`${where}: merged id '${e.id}' does not match a main-line event`);
      if (branchIds?.has(e.id)) err(`${where}: duplicate id '${e.id}' within the branch`);
      branchIds?.add(e.id);
    } else addId(e.id, where);
    if (!isString(e.title)) err(`${where}: title is required`);
    if (!EVENT_STATUSES.includes(e.status)) err(`${where}: status must be one of ${EVENT_STATUSES.join(", ")}`);
    if (!isString(e.summary)) err(`${where}: summary is required`);
    if (e.details !== undefined && !isStringArray(e.details)) err(`${where}: details must be an array of strings`);
    if (e.open_questions !== undefined && !isStringArray(e.open_questions)) err(`${where}: open_questions must be an array of strings`);
    if (e.game_seed !== undefined && !isString(e.game_seed)) err(`${where}: game_seed must be a string`);
    if (e.status === "canon") {
      if (!allowCanon) err(`${where}: branch events cannot be canon; promote the branch first`);
      if (!isString(e.decided_by)) err(`${where}: canon needs decided_by`);
      if (!isDate(e.decided_on)) err(`${where}: canon needs decided_on (YYYY-MM-DD)`);
      if (!isString(e.decision)) err(`${where}: canon needs a decision (for example ADR-0003)`);
      else if (!ADR.test(e.decision)) err(`${where}: decision must name an ADR (ADR-NNNN)`);
    }
    if (needRank) {
      if (!Number.isInteger(e.rank)) err(`${where}: rank must be an integer`);
      if (!isString(e.era)) err(`${where}: era is required`);
      if (e.depends_on !== undefined && !isStringArray(e.depends_on)) err(`${where}: depends_on must be an array of strings`);
      validateGames(e.games, where);
      if (e.concepts !== undefined) {
        if (!isStringArray(e.concepts)) err(`${where}: concepts must be an array of strings`);
        else for (const c of e.concepts) if (!existsSync(join(root, "docs/concepts", `${c}.md`))) err(`${where}: no concept at docs/concepts/${c}.md`);
      }
    }
  };

  const ranks = new Map();
  events.forEach((e, i) => {
    const where = `event[${i}]${isObject(e) && e.id ? ` (${e.id})` : ""}`;
    if (!isObject(e)) return err(`${where} must be an object`);
    validateEventBody(e, where, { needRank: true, needEra: true });
    if (Number.isInteger(e.rank)) {
      if (ranks.has(e.rank)) err(`duplicate rank ${e.rank} (${ranks.get(e.rank)} and ${where})`);
      else ranks.set(e.rank, where);
    }
  });

  const eventIds = new Set(events.filter(isObject).map((e) => e.id));
  for (const e of events) {
    if (!isObject(e) || !Array.isArray(e.depends_on)) continue;
    for (const d of e.depends_on) if (!eventIds.has(d)) err(`event '${e.id}': depends_on '${d}' is not a main-line event`);
  }

  // Acyclic dependency graph.
  const color = new Map();
  const graph = new Map(events.filter(isObject).map((e) => [e.id, Array.isArray(e.depends_on) ? e.depends_on : []]));
  const trail = [];
  const visit = (id) => {
    if (color.get(id) === 2) return;
    if (color.get(id) === 1) return err(`dependency cycle: ${[...trail.slice(trail.indexOf(id)), id].join(" -> ")}`);
    color.set(id, 1);
    trail.push(id);
    for (const d of graph.get(id) ?? []) if (graph.has(d)) visit(d);
    trail.pop();
    color.set(id, 2);
  };
  for (const id of graph.keys()) visit(id);

  branches.forEach((b, i) => {
    const where = `branch[${i}]${isObject(b) && b.id ? ` (${b.id})` : ""}`;
    if (!isObject(b)) return err(`${where} must be an object`);
    for (const f of unknown(b, BRANCH_FIELDS)) err(`${where}: unknown field '${f}'`);
    addId(b.id, where);
    if (typeof b.id === "string" && !b.id.startsWith("br-")) err(`${where}: branch ids start with br-`);
    if (!isString(b.question)) err(`${where}: question is required`);
    if (!BRANCH_STATUSES.includes(b.status)) err(`${where}: status must be one of ${BRANCH_STATUSES.join(", ")}`);
    if (!eventIds.has(b.from)) err(`${where}: from '${b.from}' is not a main-line event`);
    if (b.replaces !== undefined && !isStringArray(b.replaces)) err(`${where}: replaces must be an array of strings`);
    else for (const r of b.replaces ?? []) if (!eventIds.has(r)) err(`${where}: replaces '${r}' is not a main-line event`);
    if (b.notes !== undefined && !isStringArray(b.notes)) err(`${where}: notes must be an array of strings`);
    if (b.open_questions !== undefined && !isStringArray(b.open_questions)) err(`${where}: open_questions must be an array of strings`);
    if (b.events !== undefined && !Array.isArray(b.events)) err(`${where}: events must be an array`);
    const mergedIds = new Set(Array.isArray(b.decision?.merged) ? b.decision.merged : []);
    if (mergedIds.size && b.status !== "adopted") err(`${where}: decision.merged is only valid on an adopted branch`);
    if (Array.isArray(b.decision?.merged)) {
      const seen = new Set();
      for (const m of b.decision.merged) {
        if (seen.has(m)) err(`${where}: decision.merged lists '${m}' twice`);
        seen.add(m);
      }
    }
    const branchIds = new Set();
    (Array.isArray(b.events) ? b.events : []).forEach((be, j) => {
      const bw = `${where} event[${j}]${isObject(be) && be.id ? ` (${be.id})` : ""}`;
      if (!isObject(be)) return err(`${bw} must be an object`);
      validateEventBody(be, bw, { needRank: false, needEra: false, allowCanon: false, mergedId: mergedIds.has(be.id), branchIds });
    });
    if (b.status === "exploring" && !(b.open_questions ?? []).length) warn(`${where}: exploring branch has no open questions`);
    if (b.decision !== null && b.decision !== undefined) {
      if (!isObject(b.decision)) err(`${where}: decision must be an object or null`);
      else {
        for (const f of unknown(b.decision, DECISION_FIELDS)) err(`${where} decision: unknown field '${f}'`);
        if (b.decision.on !== undefined && !isDate(b.decision.on)) err(`${where} decision: on must be an ISO date`);
        if (b.decision.merged !== undefined && !isStringArray(b.decision.merged)) err(`${where} decision: merged must be an array of ids`);
      }
    }
    if (b.status === "adopted") {
      const merged = b.decision?.merged;
      if (!Array.isArray(merged) || merged.length === 0) err(`${where}: adopted branch needs decision.merged ids`);
      else for (const m of merged) if (!eventIds.has(m)) err(`${where}: merged id '${m}' is not a main-line event`);
    }
  });

  return { errors, warnings };
}

/** Escape a Markdown table cell: backslashes first, then pipes (so a `\|` cannot be forged), then line breaks. */
const cell = (v) =>
  String(v)
    .replace(/\\/g, "\\\\")
    .replace(/\|/g, "\\|")
    .replace(/\r\n|\r|\n/g, " ");

export function renderMarkdown(data) {
  const out = [];
  const events = [...(data.events ?? [])].sort((a, b) => a.rank - b.rank);
  const branches = data.branches ?? [];

  out.push("# The Timeline of Far Beyond the Sun", "");
  out.push("Generated from [timeline.json](timeline.json) by `scripts/timeline.mjs` -- do not edit by hand.");
  out.push("Run `npm run timeline:render` after changing the data.", "");
  out.push(`Updated: ${data.updated}`, "");

  out.push("## Main line", "", "| Rank | Era | Id | Status | Title | Games |", "|---|---|---|---|---|---|");
  for (const e of events) {
    out.push(
      `| ${cell(e.rank)} | ${cell(e.era)} | ${cell(e.id)} | ${cell(e.status)} | ${cell(e.title)} | ${cell((e.games ?? []).map((g) => g.slug).join(", ") || "-")} |`,
    );
  }
  out.push("");

  for (const e of events) {
    out.push(`### ${e.title} -- ${e.id}`, "");
    out.push(`Status: **${e.status}** · Era: ${e.era}`);
    if (e.depends_on?.length) out.push(`After: ${e.depends_on.join(", ")}`);
    if (e.games?.length) out.push(`Games: ${e.games.map((g) => `${g.slug} (${g.use ?? "use"})`).join(", ")}`);
    out.push("", e.summary);
    for (const d of e.details ?? []) out.push("", `- ${d}`);
    if (e.open_questions?.length) {
      out.push("", "Open questions:");
      for (const q of e.open_questions) out.push(`- ${q}`);
    }
    if (e.game_seed) out.push("", `Game seed: ${e.game_seed}`);
    out.push("");
  }

  out.push("## What if", "");
  if (!branches.length) out.push("_No branches yet._", "");
  for (const b of branches) {
    const merged = new Set(Array.isArray(b.decision?.merged) ? b.decision.merged : []);
    out.push(`### ${b.question}`, "");
    out.push(`Branch: \`${b.id}\` · Status: **${b.status}** · From: ${b.from}`);
    if (b.replaces?.length) out.push(`Replaces: ${b.replaces.join(", ")}`);
    out.push("");
    for (const be of b.events ?? []) {
      out.push(`- **${be.title}** (\`${be.id}\`)${merged.has(be.id) ? " -- merged into the main line" : ""}: ${be.summary}`);
      for (const d of be.details ?? []) out.push(`  - ${d}`);
      if (be.game_seed) out.push(`  - Game seed: ${be.game_seed}`);
      if (be.open_questions?.length) {
        out.push("  - Open questions:");
        for (const q of be.open_questions) out.push(`    - ${q}`);
      }
    }
    for (const n of b.notes ?? []) out.push(`- ${n}`);
    if (b.open_questions?.length) {
      out.push("", "Open questions:");
      for (const q of b.open_questions) out.push(`- ${q}`);
    }
    if (b.decision?.merged?.length) out.push("", `Adopted: merged ${b.decision.merged.join(", ")}`);
    out.push("");
  }

  const node = (id) => `n_${id.replace(/[^a-zA-Z0-9_]/g, "_")}`;
  const label = (s) =>
    String(s)
      .replace(/"/g, "'")
      .replace(/\r\n|\r|\n/g, " ");
  out.push("## Graph", "", "```mermaid", "flowchart TD");
  for (const e of events) out.push(`  ${node(e.id)}["${label(e.title)}"]`);
  for (const e of events) for (const d of e.depends_on ?? []) out.push(`  ${node(d)} --> ${node(e.id)}`);
  for (const b of branches) {
    out.push(`  ${node(b.id)}["${label(b.question)}"]`);
    out.push(`  ${node(b.from)} -.-> ${node(b.id)}`);
    for (const be of b.events ?? []) {
      out.push(`  ${node(be.id)}["${label(be.title)}"]`);
      out.push(`  ${node(b.id)} -.-> ${node(be.id)}`);
    }
  }
  out.push("```", "");

  out.push("## Ideas", "");
  const ideas = [];
  for (const e of events) for (const q of e.open_questions ?? []) ideas.push(`- ${e.id}: ${q}`);
  for (const b of branches) {
    const merged = new Set(Array.isArray(b.decision?.merged) ? b.decision.merged : []);
    for (const be of b.events ?? []) {
      if (merged.has(be.id)) continue;
      for (const q of be.open_questions ?? []) ideas.push(`- ${be.id}: ${q}`);
    }
    for (const q of b.open_questions ?? []) ideas.push(`- ${b.id}: ${q}`);
  }
  const noGame = events.filter((e) => !(e.games ?? []).length);
  if (noGame.length) ideas.push(`- Events with no game link: ${noGame.map((e) => e.id).join(", ")}`);
  out.push(...(ideas.length ? ideas : ["_Nothing open._"]), "");

  return out.join("\n");
}

export function promoteBranch(data, id) {
  const b = (data.branches ?? []).find((x) => x.id === id);
  if (!b) return { ok: false, error: `no branch '${id}'` };
  if (b.status === "adopted") return { ok: false, error: `'${id}' is already adopted` };
  const source = Array.isArray(b.events) ? b.events : [];
  if (!source.length) return { ok: false, error: `'${id}' has no events to promote` };
  for (const be of source) {
    if ((data.events ?? []).some((e) => e.id === be.id)) return { ok: false, error: `event '${be.id}' already exists on the main line` };
  }
  const from = (data.events ?? []).find((e) => e.id === b.from);
  if (!from) return { ok: false, error: `branch '${id}' forks from unknown event '${b.from}'` };

  const promoted = source.map((be, i) => {
    const p = {
      id: be.id,
      title: be.title,
      rank: 0,
      era: from.era,
      status: "proposal",
      summary: be.summary,
      details: be.details ?? [],
      depends_on: [i === 0 ? b.from : source[i - 1].id],
      games: [],
      concepts: [],
      open_questions: be.open_questions ?? [],
    };
    if (be.game_seed) p.game_seed = be.game_seed;
    return p;
  });

  const ordered = [...data.events].sort((a, c) => a.rank - c.rank);
  const replacedAt = (b.replaces ?? []).map((r) => ordered.findIndex((e) => e.id === r)).filter((i) => i >= 0);
  const insertAt = replacedAt.length ? Math.min(...replacedAt) : ordered.findIndex((e) => e.id === b.from) + 1;
  ordered.splice(insertAt, 0, ...promoted);
  ordered.forEach((e, i) => {
    e.rank = (i + 1) * 10;
  });
  data.events = ordered;

  const tip = promoted[promoted.length - 1].id;
  for (const r of b.replaces ?? []) {
    const ev = data.events.find((e) => e.id === r);
    if (ev) {
      ev.status = "alternate";
      ev.details = [...(ev.details ?? []), `Replaced by branch ${b.id} (${promoted.map((p) => p.id).join(", ")}).`];
    }
    for (const e of data.events) {
      if (e.id === r || !Array.isArray(e.depends_on) || !e.depends_on.includes(r)) continue;
      e.depends_on = [...new Set(e.depends_on.flatMap((d) => (d === r ? [tip] : [d])))];
    }
  }

  b.status = "adopted";
  b.decision = { status: "adopted", merged: promoted.map((p) => p.id), rationale: "promoted by scripts/timeline.mjs; canon still needs a creator decision" };
  return { ok: true, merged: b.decision.merged };
}

function loadTimeline(path = DATA_PATH) {
  return JSON.parse(readFileSync(path, "utf8"));
}

/** Per-command option specs: "boolean" flags take no value, "value" flags need one. */
const COMMAND_OPTIONS = {
  check: {},
  render: { stdout: "boolean", check: "boolean" },
  show: {},
  list: { status: "value", game: "value", era: "value" },
  branches: { status: "value" },
  promote: {},
};

/** Commands that take no positional argument. */
const NO_POSITIONALS = new Set(["check", "render", "list", "branches"]);

const USAGE = `usage: node scripts/timeline.mjs <check|render|show|list|branches|promote> [args]

The story timeline: validate, render and explore docs/world/timeline.json.

commands:
  check                              validate the data
  render [--stdout | --check]      regenerate or check docs/world/TIMELINE.md
  show <id>                         one event, branch or branch event
  list [--status= --game= --era=]  list matching events
  branches [--status=]             list matching branches
  promote <branch-id>              merge a branch as proposals

options:
  --key=value or --key value       value options (--status, --game, --era)
  --stdout, --check                boolean options; they take no value
  -h, --help                        show this help and exit

Only the creator grants canon: promote never sets status to canon.
`;

function usage() {
  process.stdout.write(USAGE);
}

/**
 * Validate and parse arguments in one pass against the command's own option
 * spec, so validation and handlers can never disagree. Options are `--key` or
 * `--key=value`; single-dash names are never options.
 */
function parseArgs(cmd, args) {
  const spec = COMMAND_OPTIONS[cmd] ?? {};
  const flags = {};
  const rest = [];
  const fail = (message) => ({ error: `error: ${message} (try --help)` });
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--help" || arg === "-h") return { help: true };
    if (!arg.startsWith("-")) {
      rest.push(arg);
      continue;
    }
    if (!arg.startsWith("--") || arg === "--") return fail(`unknown option: ${arg}`);
    const body = arg.slice(2);
    const eq = body.indexOf("=");
    const name = eq === -1 ? body : body.slice(0, eq);
    const inline = eq === -1 ? undefined : body.slice(eq + 1);
    const kind = Object.hasOwn(spec, name) ? spec[name] : undefined;
    if (!kind) return fail(`unknown option: ${arg}`);
    if (kind === "boolean") {
      if (inline !== undefined) return fail(`option --${name} takes no value: ${arg}`);
      flags[name] = true;
      continue;
    }
    if (inline !== undefined) {
      if (!inline) return fail(`option --${name} requires a non-empty value`);
      flags[name] = inline;
      continue;
    }
    const next = args[i + 1];
    if (next === undefined || next === "" || next.startsWith("-")) return fail(`option --${name} requires a value`);
    flags[name] = next;
    i++;
  }
  return { flags, rest };
}

function main(argv) {
  const [cmd, ...args] = argv;
  if (!cmd) return usage();
  if (cmd === "--help" || cmd === "-h") return usage();
  if (!Object.hasOwn(COMMAND_OPTIONS, cmd)) {
    console.error(`error: unknown command: ${cmd} (try --help)`);
    process.exitCode = 2;
    return;
  }
  // Parse and validate before touching the filesystem: a bad flag never reads
  // or writes anything.
  const parsed = parseArgs(cmd, args);
  if (parsed.help) return usage();
  if (parsed.error) {
    console.error(parsed.error);
    process.exitCode = 2;
    return;
  }
  const { flags, rest } = parsed;
  if (NO_POSITIONALS.has(cmd) && rest.length > 0) {
    console.error(`error: unexpected argument: ${rest[0]} (try --help)`);
    process.exitCode = 2;
    return;
  }
  if (!NO_POSITIONALS.has(cmd) && rest.length > 1) {
    console.error(`error: unexpected argument: ${rest[1]} (try --help)`);
    process.exitCode = 2;
    return;
  }
  if ((cmd === "show" || cmd === "promote") && rest.length === 0) {
    console.error(`error: ${cmd} requires an id (try --help)`);
    process.exitCode = 2;
    return;
  }
  if (cmd === "render" && flags.stdout && flags.check) {
    console.error("error: --stdout and --check are mutually exclusive");
    process.exitCode = 2;
    return;
  }
  if (cmd === "list" || cmd === "branches") {
    if (flags.status !== undefined) {
      const allowed = cmd === "list" ? EVENT_STATUSES : BRANCH_STATUSES;
      if (!allowed.includes(flags.status)) {
        console.error(`error: unknown status '${flags.status}' for ${cmd} (expected one of ${allowed.join(", ")})`);
        process.exitCode = 2;
        return;
      }
    }
  }

  let data;
  try {
    data = loadTimeline();
  } catch (e) {
    console.error(`cannot read timeline: ${e.message}`);
    process.exitCode = 1;
    return;
  }

  switch (cmd) {
    case "check": {
      const { errors, warnings } = validateTimeline(data);
      for (const w of warnings) console.warn(`warning: ${w}`);
      if (errors.length) {
        for (const e of errors) console.error(`error: ${e}`);
        process.exitCode = 1;
      } else console.log(`timeline ok: ${data.events.length} events, ${data.branches.length} branches`);
      break;
    }
    case "render": {
      const { errors, warnings } = validateTimeline(data);
      for (const w of warnings) console.warn(`warning: ${w}`);
      if (errors.length) {
        for (const e of errors) console.error(`error: ${e}`);
        process.exitCode = 1;
        break;
      }
      const md = renderMarkdown(data);
      if (flags.stdout) return void process.stdout.write(md);
      if (flags.check) {
        const current = existsSync(VIEW_PATH) ? readFileSync(VIEW_PATH, "utf8") : "";
        if (current !== md) {
          console.error("TIMELINE.md is stale: run npm run timeline:render");
          process.exitCode = 1;
        } else console.log("TIMELINE.md is up to date");
        return;
      }
      try {
        mkdirSync(dirname(VIEW_PATH), { recursive: true });
        writeAtomic(VIEW_PATH, md);
      } catch (e) {
        console.error(`error: cannot write ${VIEW_PATH}: ${e.message}`);
        process.exitCode = 1;
        return;
      }
      const rel = relative(ROOT, VIEW_PATH);
      const shown = !rel.startsWith("..") && !isAbsolute(rel) ? rel : VIEW_PATH;
      console.log(`wrote ${shown}`);
      break;
    }
    case "show": {
      const id = rest[0];
      const e = data.events.find((x) => x.id === id);
      if (e) {
        console.log(`${e.title} (${e.id}) -- ${e.status}, rank ${e.rank}, era ${e.era}`);
        console.log(e.summary);
        for (const d of e.details ?? []) console.log(`- ${d}`);
        if (e.game_seed) console.log(`game seed: ${e.game_seed}`);
        for (const q of e.open_questions ?? []) console.log(`? ${q}`);
        const touching = data.branches.filter((b) => b.from === id || (b.replaces ?? []).includes(id) || (b.events ?? []).some((x) => x.id === id));
        if (touching.length) console.log(`branches: ${touching.map((b) => b.id).join(", ")}`);
        break;
      }
      const b = data.branches.find((x) => x.id === id);
      if (b) {
        console.log(`${b.question} (${b.id}) -- ${b.status}, from ${b.from}`);
        for (const be of b.events ?? []) {
          console.log(`- ${be.title} (${be.id}): ${be.summary}`);
          for (const d of be.details ?? []) console.log(`  - ${d}`);
          if (be.game_seed) console.log(`  game seed: ${be.game_seed}`);
          for (const q of be.open_questions ?? []) console.log(`  ? ${q}`);
        }
        break;
      }
      const be = data.branches.flatMap((bb) => (bb.events ?? []).map((x) => ({ bb, x }))).find(({ x }) => x.id === id);
      if (be) {
        console.log(`${be.x.title} (${be.x.id}) -- ${be.x.status}, in ${be.bb.id}`);
        console.log(be.x.summary);
        for (const d of be.x.details ?? []) console.log(`- ${d}`);
        if (be.x.game_seed) console.log(`game seed: ${be.x.game_seed}`);
        for (const q of be.x.open_questions ?? []) console.log(`? ${q}`);
        break;
      }
      console.error(`no event or branch '${id}'`);
      process.exitCode = 1;
      break;
    }
    case "list": {
      const rows = data.events.filter(
        (e) =>
          (!flags.status || e.status === flags.status) &&
          (!flags.game || (e.games ?? []).some((g) => g.slug === flags.game)) &&
          (!flags.era || e.era === flags.era),
      );
      if (!rows.length) console.log("no matching events");
      for (const e of rows) console.log(`${String(e.rank).padStart(3)}  ${e.status.padEnd(8)}  ${e.id.padEnd(22)}  ${e.title}`);
      break;
    }
    case "branches": {
      const rows = data.branches.filter((b) => !flags.status || b.status === flags.status);
      if (!rows.length) console.log("no matching branches");
      for (const b of rows) console.log(`${b.status.padEnd(12)}  ${b.id.padEnd(26)}  ${b.question}`);
      break;
    }
    case "promote": {
      const id = rest[0];
      const result = promoteBranch(data, id);
      if (!result.ok) {
        console.error(result.error);
        process.exitCode = 1;
        break;
      }
      const { errors } = validateTimeline(data);
      if (errors.length) {
        for (const e of errors) console.error(`error: ${e}`);
        process.exitCode = 1;
        break;
      }
      writeAtomic(DATA_PATH, `${JSON.stringify(data, null, 2)}\n`);
      writeAtomic(VIEW_PATH, renderMarkdown(data));
      console.log(`promoted ${result.merged.length} event(s) from ${id}; canon still needs a creator decision`);
      break;
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2));
