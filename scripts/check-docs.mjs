#!/usr/bin/env node
// Check the docs: every relative Markdown link resolves and every inline-code
// citation of the form `path/to/file.ext:LINE` or `path/to/file.ext:LINE-LINE`
// points at an existing file with at least that many lines.
//
//   node scripts/check-docs.mjs [--root <dir>]
//
// Prints each failure as `<md-file>:<md-line>: message`, prints a summary on
// success and exits 1 if anything failed.
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Directories that are never scanned for docs. */
export const SKIP_DIRS = new Set(["node_modules", "dist", ".git", ".agents", ".claude", ".cursor", ".opencode"]);

const SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const FENCE = /^\s*(```|~~~)/;
const LINK = /!?\[[^\]]*\]\(([^)]*)\)/g;
const CITATION = /(?<![\w./-])([A-Za-z0-9_][A-Za-z0-9_./-]*\.[A-Za-z0-9]+):(\d+)(?:-(\d+))?(?![\w-])/g;

/** Inline code spans on one line, supporting runs of more than one backtick. */
export function codeSpans(line) {
  const spans = [];
  let i = 0;
  while (i < line.length) {
    if (line[i] !== "`") {
      i++;
      continue;
    }
    let j = i;
    while (j < line.length && line[j] === "`") j++;
    const ticks = j - i;
    let k = j;
    let close = -1;
    while (k < line.length) {
      if (line[k] !== "`") {
        k++;
        continue;
      }
      let m = k;
      while (m < line.length && line[m] === "`") m++;
      if (m - k === ticks) {
        close = k;
        break;
      }
      k = m;
    }
    if (close === -1) {
      i = j;
      continue;
    }
    spans.push({ start: i, end: close + ticks, content: line.slice(j, close) });
    i = close + ticks;
  }
  return spans;
}

/** Skip inline code spans when looking for Markdown links. */
const stripCodeSpans = (line) => {
  let out = "";
  let last = 0;
  for (const span of codeSpans(line)) {
    out += line.slice(last, span.start) + " ".repeat(span.end - span.start);
    last = span.end;
  }
  return out + line.slice(last);
};

/**
 * Clean a Markdown link destination, or return null when it is not a
 * checkable relative file link (external, anchor-only, absolute or placeholder).
 */
export function linkTarget(raw) {
  let target = raw.trim();
  if (!target || target.includes("<") || target.includes(">")) return null;
  const space = target.search(/\s/);
  if (space !== -1) target = target.slice(0, space);
  const hash = target.indexOf("#");
  if (hash !== -1) target = target.slice(0, hash);
  if (!target) return null;
  if (SCHEME.test(target) || target.startsWith("//") || target.startsWith("/") || target.startsWith("\\")) return null;
  if (/^[A-Za-z]:/.test(target)) return null;
  try {
    target = decodeURIComponent(target);
  } catch {
    // keep the raw target when it is not valid percent-encoding
  }
  return target;
}

/** Number of lines in a file's text; a trailing newline does not add a line. */
export function countLines(text) {
  if (text === "") return 0;
  return text.replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n").length;
}

/** True when `target` is inside `root` (lexically, and after resolving symlinks when it exists). */
export function insideRoot(root, target) {
  const base = resolve(root);
  const resolved = resolve(target);
  const rel = relative(base, resolved);
  if (rel !== "" && (rel.startsWith("..") || isAbsolute(rel))) return false;
  try {
    const realBase = realpathSync(base);
    const realTarget = realpathSync(resolved);
    const realRel = relative(realBase, realTarget);
    return realRel === "" || (!realRel.startsWith("..") && !isAbsolute(realRel));
  } catch {
    // The target does not exist yet: the lexical containment check is all there is.
    return true;
  }
}

function markdownFiles(root) {
  const files = [];
  const walk = (dir) => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        walk(join(dir, entry.name));
      } else if (entry.isFile() && extname(entry.name).toLowerCase() === ".md") {
        files.push(join(dir, entry.name));
      }
    }
  };
  walk(root);
  return files;
}

/**
 * Check every Markdown file under root. Returns the counts and a list of
 * `<md-file>:<md-line>: message` failures.
 */
export function checkDocs(root = ROOT) {
  root = resolve(root);
  const failures = [];
  let links = 0;
  let citations = 0;
  let files = 0;
  for (const file of markdownFiles(root)) {
    files++;
    const shown = file
      .slice(root.length)
      .replace(/^[\\/]/, "")
      .split(sep)
      .join("/");
    const text = readFileSync(file, "utf8");
    const lines = text.replace(/\r\n?/g, "\n").split("\n");
    let inFence = false;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const lineNo = i + 1;
      if (FENCE.test(line)) {
        inFence = !inFence;
        continue;
      }
      if (inFence) continue;
      for (const match of stripCodeSpans(line).matchAll(LINK)) {
        const target = linkTarget(match[1]);
        if (target === null) continue;
        links++;
        const targetPath = resolve(dirname(file), target);
        if (!insideRoot(root, targetPath)) failures.push(`${shown}:${lineNo}: link target escapes the docs root: ${target}`);
        else if (!existsSync(targetPath)) failures.push(`${shown}:${lineNo}: link target does not exist: ${target}`);
      }
      for (const span of codeSpans(line)) {
        for (const match of span.content.matchAll(CITATION)) {
          const [, cited, startStr, endStr] = match;
          if (IPV4.test(cited)) continue;
          citations++;
          const target = resolve(root, cited);
          if (!insideRoot(root, target)) {
            failures.push(`${shown}:${lineNo}: citation escapes the docs root: ${cited}`);
            continue;
          }
          if (!existsSync(target) || !statSync(target).isFile()) {
            failures.push(`${shown}:${lineNo}: citation file not found: ${cited}`);
            continue;
          }
          const start = Number(startStr);
          const end = endStr === undefined ? start : Number(endStr);
          const wanted = Math.max(start, end);
          if (wanted < 1) {
            failures.push(`${shown}:${lineNo}: citation line must be >= 1: ${cited}`);
            continue;
          }
          const lineCount = countLines(readFileSync(target, "utf8"));
          if (lineCount < wanted) failures.push(`${shown}:${lineNo}: citation line ${wanted} is past the end of ${cited} (${lineCount} lines)`);
        }
      }
    }
  }
  return { files, links, citations, failures };
}

const USAGE = `usage: node scripts/check-docs.mjs [--root <dir>]

Check Markdown docs: relative links resolve and \`path/to/file.ext:LINE\`
citations are in range.

options:
  --root <dir>   directory to scan (default: the repository root)
  -h, --help     show this help and exit
`;

function main(argv) {
  let root = ROOT;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      process.stdout.write(USAGE);
      return;
    }
    if (arg === "--root" || arg.startsWith("--root=")) {
      const value = arg === "--root" ? argv[++i] : arg.slice("--root=".length);
      if (!value || value.startsWith("-")) {
        console.error("error: --root requires a directory (try --help)");
        process.exitCode = 2;
        return;
      }
      root = resolve(value);
      continue;
    }
    console.error(`error: unknown option: ${arg} (try --help)`);
    process.exitCode = 2;
    return;
  }
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    console.error(`error: cannot read ${root}: not a directory`);
    process.exitCode = 1;
    return;
  }
  let result;
  try {
    result = checkDocs(root);
  } catch (e) {
    console.error(`error: cannot read ${root}: ${e.message}`);
    process.exitCode = 1;
    return;
  }
  for (const failure of result.failures) console.error(failure);
  if (result.failures.length) {
    process.exitCode = 1;
    return;
  }
  console.log(`docs ok: ${result.files} files, ${result.links} links, ${result.citations} citations`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main(process.argv.slice(2));
