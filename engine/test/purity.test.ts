import { describe, expect, it } from "vitest";

// AGENTS.md architecture rule: the engine stays pure. The tsconfig enforces the
// DOM part (lib ES2022, types []); this test enforces the rest mechanically:
// no renderer, no OpenGame, no imports from apps/prototypes/games, no wall
// clock and no randomness. A rule nobody checks drifts.
//
// Raw source text comes from Vite's import.meta.glob, so this test needs no
// node types - the engine's tsconfig deliberately has none. The declaration
// keeps the call written out literally: Vite only rewrites the full name.
declare global {
  interface ImportMeta {
    glob: (pattern: string, options: { query: string; import: string; eager: true }) => Record<string, string>;
  }
}

const files = Object.entries(import.meta.glob("../src/**/*.ts", { query: "?raw", import: "default", eager: true }));

const FORBIDDEN: Array<{ name: string; pattern: RegExp }> = [
  { name: "Three.js", pattern: /from\s+["']three["']/ },
  { name: "the OpenGame SDK", pattern: /@opengamehq|from\s+["'][^"']*opengame/ },
  { name: "an app, prototype or game", pattern: /from\s+["'][^"']*(\/apps\/|\.\.\/\.\.\/apps|prototypes|games)/ },
  // Only relative imports: a node: or bare package specifier (`fs`, `node:fs`, ...)
  // would make the engine depend on a host the client cannot provide.
  { name: "a non-relative import", pattern: /\bfrom\s+["'](?!\.\.?\/)|(?:^|[^.\w])import\s*\(\s*["'](?!\.\.?\/)/ },
  { name: "a wall clock", pattern: /\bDate\.now\b|\bnew Date\b|\bperformance\.now\b/ },
  { name: "randomness", pattern: /\bMath\.random\b|\bcrypto\.random/ },
  { name: "the DOM", pattern: /\bwindow\.|\bdocument\.|\blocalStorage\b/ },
  { name: "timers", pattern: /\bsetTimeout\b|\bsetInterval\b|\brequestAnimationFrame\b/ },
  { name: "globalThis", pattern: /\bglobalThis\b/ },
  { name: "process", pattern: /\bprocess\b/ },
  { name: "console", pattern: /\bconsole\b/ },
  { name: "fetch", pattern: /\bfetch\b/ },
  { name: "crypto", pattern: /\bcrypto\b/ },
  { name: "setImmediate", pattern: /\bsetImmediate\b/ },
  { name: "queueMicrotask", pattern: /\bqueueMicrotask\b/ },
  { name: "structuredClone", pattern: /\bstructuredClone\b/ },
  // Patterns only (this file never evaluates them): reject dynamic eval/Function.
  { name: "eval(", pattern: /\beval\s*\(/ },
  { name: "Function(", pattern: /\bFunction\s*\(/ },
];

describe("engine purity", () => {
  it("has source files to check", () => {
    expect(files.length).toBeGreaterThan(0);
  });

  for (const { name, pattern } of FORBIDDEN) {
    it(`does not use ${name}`, () => {
      const offenders = files.filter(([, source]) => pattern.test(source)).map(([file]) => file);
      expect(offenders).toEqual([]);
    });
  }
});
