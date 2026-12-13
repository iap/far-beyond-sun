// Real-input browser check: cold load -> title -> Quick Play -> right-click move ->
// ability cast -> screenshots at OpenGame desktop sizes + in-page frame-time tails.
// Uses the locally cached Chromium headless shell when Playwright's expected
// browser build is not installed for this host (macOS 12 / Intel).
import { chromium } from "playwright";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const BASE = process.argv[2] ?? "http://127.0.0.1:61890/";
const OUT = process.argv[3] ?? "/tmp/chipwar-shots";

function cachedShell() {
  const base = join(homedir(), "Library/Caches/ms-playwright");
  for (const rev of ["1228", "1243"]) {
    const p = join(base, `chromium_headless_shell-${rev}/chrome-headless-shell-mac-x64/chrome-headless-shell`);
    if (existsSync(p)) return p;
  }
  return undefined;
}

const exe = cachedShell();
const browser = await chromium.launch({ headless: true, args: ["--mute-audio"], executablePath: exe });
const results = {};
const errors = [];

async function runAt(name, viewport, actions) {
  const context = await browser.newContext({ viewport, serviceWorkers: "block" });
  const page = await context.newPage();
  page.on("pageerror", (e) => errors.push(`${name}: ${e.message}`));
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(`${name} console: ${m.text()}`);
  });
  const t0 = Date.now();
  await page.goto(BASE, { waitUntil: "domcontentloaded", timeout: 30000 });
  const menuAt = await page
    .locator("#btnQuickPlay")
    .waitFor({ state: "visible", timeout: 20000 })
    .then(() => Date.now() - t0);
  // real click through the production menu path
  await page.locator("#btnQuickPlay").click();
  await page.waitForFunction(() => window.__chipwar?.state?.screen === "playing", null, { timeout: 15000 });
  const playAt = Date.now() - t0;
  await page.waitForTimeout(1000);
  await page.screenshot({ path: `${OUT}-${name}-play1s.png` });
  const before = await page.evaluate(() => window.__chipwar.state.player.position);
  // right-click ground to the right of the hero (classic lane move)
  await page.mouse.click(viewport.width * 0.72, viewport.height * 0.5, { button: "right" });
  await page.waitForTimeout(900);
  const afterMove = await page.evaluate(() => window.__chipwar.state.player.position);
  // cast Q toward the right and hold ArrowRight (accessibility steer) briefly
  await page.mouse.move(viewport.width * 0.8, viewport.height * 0.45);
  await page.keyboard.press("q");
  await page.keyboard.down("ArrowRight");
  await page.waitForTimeout(700);
  await page.keyboard.up("ArrowRight");
  const afterKey = await page.evaluate(() => window.__chipwar.state.player.position);
  await page.waitForTimeout(2500);
  await page.screenshot({ path: `${OUT}-${name}-combat.png` });
  const perf = await page.evaluate(() => window.__chipwar.perf());
  const state = await page.evaluate(() => window.__chipwar.state);
  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  results[name] = {
    viewport,
    menuMs: menuAt,
    playMs: playAt,
    moveDist: Math.round(dist(before, afterMove)),
    keyDist: Math.round(dist(afterMove, afterKey)),
    perf,
    state: { screen: state.screen, time: Math.round(state.time), heroes: state.heroes, hp: Math.round(state.player.hp), level: state.player.level },
  };
  await context.close();
}

await runAt("1280x720", { width: 1280, height: 720 });
await runAt("1920x1080", { width: 1920, height: 1080 });
await runAt("1366x768", { width: 1366, height: 768 });
await runAt("3440x1440", { width: 3440, height: 1440 });
await runAt("1024x640", { width: 1024, height: 640 });

await browser.close();
console.log(JSON.stringify({ results, errors }, null, 2));
const failed = Object.values(results).some((r) => r.moveDist < 40 || r.state.screen !== "playing");
if (failed || errors.length) process.exitCode = 1;
