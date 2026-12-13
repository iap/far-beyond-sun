// Bare timing run (no screenshots during the measured window): headed Chromium
// when available, else headless shell. Reports RAF delta tails from inside the
// page plus Pixi render info (draw calls / triangles / textures).
import { chromium } from "playwright";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const BASE = process.argv[2] ?? "http://127.0.0.1:61890/";
const W = Number(process.argv[3] ?? 1920);
const H = Number(process.argv[4] ?? 1080);
const HEADED = process.argv[5] !== "headless";

const cache = join(homedir(), "Library/Caches/ms-playwright");
const full1228 = join(cache, "chromium-1228/chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing");
const shell1228 = join(cache, "chromium_headless_shell-1228/chrome-headless-shell-mac-x64/chrome-headless-shell");
const exe = HEADED && existsSync(full1228) ? full1228 : existsSync(shell1228) ? shell1228 : undefined;
const headless = !(HEADED && existsSync(full1228));
console.log(`browser=${exe ?? "playwright-default"} headless=${headless} viewport=${W}x${H}`);

const browser = await chromium.launch({ headless, executablePath: exe, args: ["--mute-audio"] });
const context = await browser.newContext({ viewport: { width: W, height: H }, serviceWorkers: "block" });
const page = await context.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
page.on("console", (m) => {
  if (m.type() === "error") errors.push(m.text());
});

const t0 = Date.now();
await page.goto(BASE, { waitUntil: "domcontentloaded", timeout: 30000 });
await page.locator("#btnQuickPlay").waitFor({ state: "visible", timeout: 30000 });
const menuMs = Date.now() - t0;
await page.locator("#btnQuickPlay").click();
await page.waitForFunction(() => window.__chipwar?.state?.screen === "playing", null, { timeout: 20000 });
await page.waitForTimeout(3000); // warm-up: shaders/textures/pools
// drive toward mid lane like a player so combat entities are on screen
await page.mouse.click(W * 0.68, H * 0.42, { button: "right" });
await page.waitForTimeout(5000);
await page.keyboard.press("q");
await page.waitForTimeout(1000);

const stats = await page.evaluate(
  (durationMs) =>
    new Promise((resolve) => {
      const deltas = [];
      let prev = null;
      let stopped = false;
      const tick = (now) => {
        if (stopped) return;
        if (prev !== null) deltas.push(now - prev);
        prev = now;
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
      setTimeout(() => {
        stopped = true;
        const sorted = [...deltas].sort((a, b) => a - b);
        const at = (q) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0;
        const worstN = Math.max(1, Math.floor(sorted.length * 0.01));
        const worst = sorted.slice(-worstN);
        const worstAvg = worst.reduce((a, b) => a + b, 0) / worst.length;
        const info = window.__chipwar.renderer.app.renderer.info;
        resolve({
          frames: deltas.length,
          medianMs: at(0.5),
          p95Ms: at(0.95),
          p99Ms: at(0.99),
          fpsMedian: at(0.5) > 0 ? 1000 / at(0.5) : 0,
          onePercentLowFps: worstAvg > 0 ? 1000 / worstAvg : 0,
          over33: deltas.filter((d) => d > 33.4).length,
          over2xMedian: deltas.filter((d) => d > at(0.5) * 2).length,
          drawCalls: info?.render?.calls ?? null,
          triangles: info?.render?.triangles ?? null,
          geometries: info?.memory?.geometries ?? null,
          textures: info?.memory?.textures ?? null,
          inGame: window.__chipwar.perf(),
          state: window.__chipwar.state,
        });
      }, durationMs);
    }),
  8000,
);

await page.screenshot({ path: `/tmp/chipwar-perf-${W}x${H}.png` });
await browser.close();
console.log(
  JSON.stringify(
    {
      menuMs,
      ...stats,
      state: { screen: stats.state.screen, time: Math.round(stats.state.time), hp: Math.round(stats.state.player.hp), level: stats.state.player.level },
      errors,
    },
    null,
    2,
  ),
);
