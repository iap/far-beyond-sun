import { chromium } from "playwright";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
const cache = join(homedir(), "Library/Caches/ms-playwright");
const full = join(cache, "chromium-1228/chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing");
const browser = await chromium.launch({ headless: false, executablePath: full, args: ["--mute-audio"] });
const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
const errors = [];
page.on("pageerror", (e) => errors.push(e.message));
page.on("console", (m) => {
  if (m.type() === "error") errors.push(m.text());
});
await page.goto(`${process.argv[2] ?? "http://127.0.0.1:62123/"}/?seed=12345`.replace("//?", "/?"), { waitUntil: "domcontentloaded" });
await page.locator("#btnQuickPlay").waitFor({ state: "visible", timeout: 30000 });
await page.waitForTimeout(800);
await page.screenshot({ path: "/tmp/cw-menu.png" });
await page.locator("#btnChooseHero").click();
await page.waitForTimeout(600);
await page.screenshot({ path: "/tmp/cw-select.png" });
await page.locator("#btnBackMenu").click();
await page.waitForTimeout(300);
await page.keyboard.press("Enter"); // quick play via keyboard path
await page.waitForFunction(() => window.__chipwar?.state?.screen === "playing", null, { timeout: 20000 });
await page.waitForTimeout(1200);
// shop at base (real path: P key, buy boots with starting gold)
await page.keyboard.press("p");
await page.waitForTimeout(500);
await page.screenshot({ path: "/tmp/cw-shop.png" });
const bought = await page.evaluate(() => {
  document.querySelector('[data-buy="boots"]')?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  return null;
});
await page.waitForTimeout(400);
const afterBuy = await page.evaluate(() => {
  const w = window.__chipwar.getWorld();
  const p = w.heroes.find((h) => h.id === w.playerHeroId);
  return { items: p.items.map((i) => i.id), gold: Math.floor(p.gold) };
});
console.log("afterBuy", JSON.stringify(afterBuy), "buyEval", bought);
await page.keyboard.press("p");
// play toward mid lane for ~12s with real input
for (let i = 0; i < 4; i++) {
  await page.mouse.click(1500, 420, { button: "right" });
  await page.waitForTimeout(2500);
  await page.keyboard.press("q");
  await page.mouse.click(1450, 500, { button: "left" });
}
await page.screenshot({ path: "/tmp/cw-combat12s.png" });
// resize without reload
await page.setViewportSize({ width: 1024, height: 640 });
await page.waitForTimeout(1200);
await page.screenshot({ path: "/tmp/cw-resized.png" });
await page.setViewportSize({ width: 1920, height: 1080 });
await page.waitForTimeout(600);
// fast-forward the same world to its natural finish via the declared step hook
const finish = await page.evaluate(async () => {
  const cw = window.__chipwar;
  const w = cw.getWorld();
  let steps = 0;
  while (!w.finished && steps < 40000) {
    cw.stepWorld(w, 1 / 30);
    steps++;
  }
  return { finished: w.finished, winner: w.winner, time: Math.round(w.time), steps };
});
console.log("finish", JSON.stringify(finish));
await page.waitForTimeout(1500);
const endState = await page.evaluate(() => window.__chipwar.state);
console.log("endState", JSON.stringify({ screen: endState.screen, perf: endState.perf }));
await page.screenshot({ path: "/tmp/cw-end.png" });
console.log("errors", JSON.stringify(errors));
await browser.close();
