import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkDocs, countLines, linkTarget } from "./check-docs.mjs";

const SCRIPT = fileURLToPath(new URL("./check-docs.mjs", import.meta.url));

/** Run the CLI as a separate process from a neutral cwd. */
const runCli = (args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", cwd: tmpdir() });

/** Create a temporary fixture root from a { relativePath: content } map. */
function fixture(files) {
  const root = mkdtempSync(join(tmpdir(), "check-docs-"));
  for (const [rel, content] of Object.entries(files)) {
    const path = join(root, rel);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, content);
  }
  return root;
}

test("linkTarget keeps relative links and skips external, anchor-only, absolute and placeholders", () => {
  assert.equal(linkTarget("docs/guide.md#section"), "docs/guide.md");
  assert.equal(linkTarget("docs/guide.md "), "docs/guide.md");
  assert.equal(linkTarget('docs/guide.md "title"'), "docs/guide.md");
  assert.equal(linkTarget("https://example.com/x"), null);
  assert.equal(linkTarget("http://example.com/x"), null);
  assert.equal(linkTarget("mailto:a@b.c"), null);
  assert.equal(linkTarget("#anchor"), null);
  assert.equal(linkTarget("/absolute/path.md"), null);
  assert.equal(linkTarget("C:/absolute/path.md"), null);
  assert.equal(linkTarget("<placeholder>"), null);
  assert.equal(linkTarget(""), null);
});

test("countLines ignores a trailing newline and normalizes CRLF", () => {
  assert.equal(countLines(""), 0);
  assert.equal(countLines("one\n"), 1);
  assert.equal(countLines("one\ntwo\n"), 2);
  assert.equal(countLines("one\r\ntwo\r\n"), 2);
  assert.equal(countLines("one\ntwo"), 2);
});

test("valid links and citations pass with the summary line and exit 0", () => {
  const root = fixture({
    "README.md": [
      "# Docs",
      "",
      "See [guide](docs/guide.md#section), [external](https://example.com/x), [mail](mailto:a@b.c).",
      "Placeholders: [x](<placeholder>) and [anchor](#local) and [abs](/abs/path).",
      "Citations: `src/a.ts:2`, `src/a.ts:1-3`, `src/a.ts:1` and `127.0.0.1:8787` (not a citation).",
      "",
      "```md",
      "[broken](missing.md) and `missing.ts:99` inside a fence are ignored",
      "```",
      "",
    ].join("\n"),
    "docs/guide.md": ["# Guide", "", "Back to [the readme](../README.md) and `src/a.ts:3`.", ""].join("\n"),
    "src/a.ts": "line one\nline two\nline three\n",
  });
  try {
    const result = checkDocs(root);
    assert.deepEqual(result, { files: 2, links: 2, citations: 4, failures: [] });
    const r = runCli(["--root", root]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stderr, "");
    assert.equal(r.stdout, "docs ok: 2 files, 2 links, 4 citations\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a broken relative link is reported with file and line and exits 1", () => {
  const root = fixture({
    "README.md": "# Docs\n\nGood: [self](README.md).\nBroken: [missing](docs/missing.md).\n",
    "docs/guide.md": "# Guide\n\nBroken here too: [nope](../nope.md#anchor).\n",
  });
  try {
    const r = runCli(["--root", root]);
    assert.equal(r.status, 1);
    assert.equal(r.stdout, "");
    const lines = r.stderr.trimEnd().split("\n");
    assert.deepEqual(lines, ["README.md:4: link target does not exist: docs/missing.md", "docs/guide.md:3: link target does not exist: ../nope.md"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an out-of-range citation is reported and exits 1", () => {
  const root = fixture({
    "README.md": ["# Docs", "In range: `src/a.ts:2` and `src/a.ts:1-2`.", "Past the end: `src/a.ts:3` and `src/a.ts:1-4`."].join("\n") + "\n",
    "src/a.ts": "line one\nline two\n",
  });
  try {
    const result = checkDocs(root);
    assert.equal(result.citations, 4);
    assert.deepEqual(result.failures, [
      "README.md:3: citation line 3 is past the end of src/a.ts (2 lines)",
      "README.md:3: citation line 4 is past the end of src/a.ts (2 lines)",
    ]);
    const r = runCli([`--root=${root}`]);
    assert.equal(r.status, 1);
    assert.equal(r.stdout, "");
    assert.match(r.stderr, /^README\.md:3: citation line 3 is past the end of src\/a\.ts \(2 lines\)$/m);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a citation to a missing file is reported and exits 1", () => {
  const root = fixture({
    "README.md": "# Docs\n\nMissing: `engine/src/nope.ts:1` and `docs/nope.md:2-3`.\n",
    "engine/src/a.ts": "one\n",
  });
  try {
    const r = runCli(["--root", root]);
    assert.equal(r.status, 1);
    assert.equal(r.stdout, "");
    assert.deepEqual(r.stderr.trimEnd().split("\n"), [
      "README.md:3: citation file not found: engine/src/nope.ts",
      "README.md:3: citation file not found: docs/nope.md",
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("links and citations that escape the docs root are reported and exit 1", () => {
  const root = fixture({
    "README.md":
      ["# Docs", "", "Escape link: [outside](../outside.md).", "Escape citation: `sub/../../outside.ts:1`.", "Ok: [self](README.md) and `src/a.ts:1`."].join(
        "\n",
      ) + "\n",
    "src/a.ts": "one\n",
  });
  try {
    const result = checkDocs(root);
    assert.deepEqual(result.failures, [
      "README.md:3: link target escapes the docs root: ../outside.md",
      "README.md:4: citation escapes the docs root: sub/../../outside.ts",
    ]);
    const r = runCli(["--root", root]);
    assert.equal(r.status, 1);
    assert.equal(r.stdout, "");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("links through a symlink pointing outside the root are reported", () => {
  const outside = mkdtempSync(join(tmpdir(), "check-docs-outside-"));
  writeFileSync(join(outside, "secret.md"), "# secret\n");
  const root = fixture({ "README.md": "# Docs\n\n[escape](linked/secret.md)\n" });
  try {
    mkdirSync(join(root, "linked"), { recursive: true });
    try {
      symlinkSync(join(outside, "secret.md"), join(root, "linked", "secret.md"), "file");
    } catch {
      // Symlink creation needs privileges on some Windows configurations.
      return;
    }
    const result = checkDocs(root);
    assert.deepEqual(result.failures, ["README.md:3: link target escapes the docs root: linked/secret.md"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("skipped directories are neither scanned nor counted", () => {
  const root = fixture({
    "README.md": "# Docs\n\nOk: [self](README.md).\n",
    "node_modules/pkg/README.md": "[broken](missing.md)\n`missing.ts:9`\n",
    "dist/README.md": "[broken](missing.md)\n",
    ".git/README.md": "[broken](missing.md)\n",
    ".agents/skill/SKILL.md": "[broken](missing.md)\n",
    ".claude/README.md": "[broken](missing.md)\n",
    ".cursor/README.md": "[broken](missing.md)\n",
    ".opencode/README.md": "[broken](missing.md)\n",
    "docs/keep.md": "# Keep\n\nOk: [home](../README.md).\n",
  });
  try {
    const result = checkDocs(root);
    assert.deepEqual(result, { files: 2, links: 2, citations: 0, failures: [] });
    const r = runCli(["--root", root]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, "docs ok: 2 files, 2 links, 0 citations\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("links inside inline code and fenced blocks are ignored", () => {
  const root = fixture({
    "README.md": [
      "# Docs",
      "",
      "Inline: `[not a link](missing.md)` and ``a `backtick` inside``.",
      "",
      "```",
      "[also not](missing.md) `missing.ts:9`",
      "```",
      "",
      "Real: [ok](ok.md)",
      "",
    ].join("\n"),
    "ok.md": "# Ok\n",
  });
  try {
    const result = checkDocs(root);
    assert.deepEqual(result, { files: 2, links: 1, citations: 0, failures: [] });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the CLI rejects bad arguments with exit 2 and a missing root with exit 1", () => {
  const unknown = runCli(["--bogus"]);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /^error: unknown option: --bogus/);
  const noValue = runCli(["--root"]);
  assert.equal(noValue.status, 2);
  assert.match(noValue.stderr, /^error: --root requires a directory/);
  const missingRoot = runCli(["--root", join(tmpdir(), "check-docs-does-not-exist-xyz")]);
  assert.equal(missingRoot.status, 1);
  assert.match(missingRoot.stderr, /^error: cannot read /);
  const help = runCli(["--help"]);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /^usage: node scripts\/check-docs\.mjs /);
});
