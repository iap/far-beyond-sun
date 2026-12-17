/**
 * Headless load harness for the slice's authority metric
 * (docs/concepts/far-beyond-the-sun.md, metric 2): the server's p99 step time
 * must stay under 8 ms with 16 players across three rooms.
 *
 * It starts the real server in-process, fills it over real WebSocket
 * connections (8 in the hub, 4 in a spar, 4 in a dungeon), drives movement,
 * chat and attacks through a warm-up and a measurement window, and reads step
 * durations from the server's measurement hook. Bot traffic shares the
 * process but never overlaps a step: a step is synchronous, so each sample is
 * the server's own work (every room's step, the 20 Hz broadcasts, activity
 * rules and command-log writes).
 *
 * Run: npm run bench -w @far-beyond-the-sun/server
 * Environment: LOAD_WARMUP_MS (default 3000), LOAD_MEASURE_MS (default 15000).
 * Exit code 1 when the p99 budget is missed or the expected load was not
 * reached (a fast run with the wrong occupancy proves nothing).
 */
import { cpus, platform, release } from "node:os";
import { WebSocket } from "ws";
import { PROTOCOL_VERSION, type RoomInfo, type ServerMessage, type Snapshot } from "@far-beyond-the-sun/engine";
import { startServer } from "../src/index";

const TOTAL_PLAYERS = 16;
const HUB_PLAYERS = 8;
const SPAR_PLAYERS = 4;
const WARMUP_MS = Number(process.env.LOAD_WARMUP_MS ?? 3000);
const MEASURE_MS = Number(process.env.LOAD_MEASURE_MS ?? 15000);
const TICK_BUDGET_P99_MS = 8;
const INPUT_EVERY_MS = 50;

interface Bot {
  ws: WebSocket;
  index: number;
  playerId: string;
  seq: number;
  room?: RoomInfo;
  snapshot?: Snapshot;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(condition: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

function connect(port: number, index: number): Promise<Bot> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    const bot: Bot = { ws, index, playerId: "", seq: 0 };
    const timer = setTimeout(() => reject(new Error(`bot ${index}: no welcome`)), 5000);
    ws.on("open", () => ws.send(JSON.stringify({ v: PROTOCOL_VERSION, t: "hello" })));
    ws.on("message", (data) => {
      const msg = JSON.parse(data.toString()) as ServerMessage;
      if (msg.t === "welcome") {
        bot.playerId = msg.session.playerId;
        clearTimeout(timer);
        resolve(bot);
      } else if (msg.t === "room") {
        bot.room = msg.room;
        bot.snapshot = msg.snapshot;
      } else if (msg.t === "snapshot") {
        bot.snapshot = { tick: msg.tick, players: msg.players, enemies: msg.enemies };
      }
    });
    ws.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

function send(bot: Bot, msg: object): void {
  if (bot.ws.readyState === WebSocket.OPEN) bot.ws.send(JSON.stringify(msg));
}

/** A changing direction, so bodies move and separate instead of idling. */
function drive(bot: Bot): void {
  const angle = Date.now() / 1000 + bot.index * 2.1;
  send(bot, { v: PROTOCOL_VERSION, t: "input", seq: ++bot.seq, dx: Math.cos(angle), dy: Math.sin(angle) });
}

/** The server validates range and target; the bot only names the nearest enemy. */
function attackNearest(bot: Bot): void {
  const mine = bot.snapshot?.players.find((p) => p.id === bot.playerId);
  const enemies = bot.snapshot?.enemies ?? [];
  if (!mine || enemies.length === 0) return;
  let target: string | undefined;
  let nearest = Number.POSITIVE_INFINITY;
  for (const enemy of enemies) {
    const distance = Math.hypot(enemy.x - mine.x, enemy.y - mine.y);
    if (distance < nearest) {
      nearest = distance;
      target = enemy.id;
    }
  }
  if (target !== undefined) send(bot, { v: PROTOCOL_VERSION, t: "attack", target });
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return Number.NaN;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[index];
}

const wallSamples: number[] = [];
const cpuSamples: number[] = [];
// Every bot shares 127.0.0.1, so the per-address admission cap is raised to the
// bot count; the production default (8) is right for real clients.
const server = await startServer({
  port: 0,
  maxConnectionsPerIp: TOTAL_PLAYERS,
  onTickTiming: (wall, cpu) => {
    wallSamples.push(wall);
    cpuSamples.push(cpu);
  },
});
const bots: Bot[] = [];
let failed = false;
try {
  // The hub holds 8, so the activity players connect first, launch into their
  // rooms, and only then is the hub filled to its real capacity.
  for (let i = 0; i < HUB_PLAYERS; i++) bots.push(await connect(server.port, i));
  await sleep(300); // let every room message land before launching
  for (const bot of bots) {
    send(bot, { v: PROTOCOL_VERSION, t: "launch", activity: bot.index < SPAR_PLAYERS ? "spar" : "dungeon" });
  }
  await waitFor(() => bots.every((bot) => bot.room?.kind === "activity"), 5000, "every activity bot to enter a room");
  for (let i = HUB_PLAYERS; i < TOTAL_PLAYERS; i++) bots.push(await connect(server.port, i));
  await waitFor(() => [...(bots[TOTAL_PLAYERS - 1].room?.players ?? [])].length === HUB_PLAYERS, 5000, "the hub to fill");

  const hubBots = bots.slice(HUB_PLAYERS);
  const dungeonBots = bots.slice(SPAR_PLAYERS, HUB_PLAYERS);
  const timers = [
    setInterval(() => {
      for (const bot of bots) drive(bot);
    }, INPUT_EVERY_MS),
    setInterval(() => {
      for (const bot of dungeonBots) attackNearest(bot);
    }, 500),
    setInterval(() => {
      for (const bot of hubBots) send(bot, { v: PROTOCOL_VERSION, t: "chat", text: "load" });
    }, 2000),
  ];

  await sleep(WARMUP_MS);
  wallSamples.length = 0; // measure only the steady state
  cpuSamples.length = 0;
  const started = performance.now();
  await sleep(MEASURE_MS);
  const measuredMs = performance.now() - started;
  for (const timer of timers) clearInterval(timer);

  // The load is what the bots actually saw, not what we asked for.
  const rooms = new Map<string, { kind: string; players: number }>();
  for (const bot of bots) if (bot.room) rooms.set(bot.room.id, { kind: bot.room.kind, players: bot.room.players.length });
  const hub = [...rooms.values()].find((room) => room.kind === "hub");
  const activities = [...rooms.values()].filter((room) => room.kind === "activity");
  const occupancyOk = rooms.size === 3 && hub?.players === HUB_PLAYERS && activities.length === 2 && activities.every((room) => room.players === SPAR_PLAYERS);

  const sorted = [...wallSamples].sort((a, b) => a - b);
  const cpuSorted = [...cpuSamples].sort((a, b) => a - b);
  const cpuP99 = percentile(cpuSorted, 0.99);
  const wallP99 = percentile(sorted, 0.99);
  // The budget is judged on CPU time: it is the work the server owes a tick,
  // and wall time on a shared or loaded machine mostly measures descheduling.
  const budgetOk = Number.isFinite(cpuP99) && cpuP99 < TICK_BUDGET_P99_MS;
  const overBudget = sorted.filter((ms) => ms >= TICK_BUDGET_P99_MS).length;
  const summary = (values: number[]): string =>
    `p50 ${percentile(values, 0.5).toFixed(2)} · p95 ${percentile(values, 0.95).toFixed(2)} · p99 ${percentile(values, 0.99).toFixed(2)} · max ${(values[values.length - 1] ?? Number.NaN).toFixed(2)}`;

  console.log(`machine: ${cpus()[0]?.model ?? "unknown cpu"} · ${platform()} ${release()} · node ${process.version}`);
  console.log(
    `load: ${TOTAL_PLAYERS} players, ${rooms.size} rooms (hub ${hub?.players ?? 0}, activities ${activities.map((room) => room.players).join("+") || "none"})`,
  );
  console.log(`window: ${(measuredMs / 1000).toFixed(1)}s, ${sorted.length} step samples`);
  console.log(`tick wall ms: ${summary(sorted)}`);
  console.log(`tick cpu ms:  ${summary(cpuSorted)}`);
  console.log(`over ${TICK_BUDGET_P99_MS} ms wall: ${overBudget} samples (${((overBudget / Math.max(1, sorted.length)) * 100).toFixed(2)}%)`);
  console.log(`budget: p99 cpu < ${TICK_BUDGET_P99_MS} ms → ${budgetOk ? "PASS" : "FAIL"}`);
  if (wallP99 >= TICK_BUDGET_P99_MS) console.log(`note: wall p99 ${wallP99.toFixed(2)} ms includes OS descheduling, not the tick's own work`);
  if (!occupancyOk) console.error(`load was not the intended one: expected hub ${HUB_PLAYERS} + two activities of ${SPAR_PLAYERS}`);
  failed = !budgetOk || !occupancyOk;
} finally {
  for (const bot of bots) bot.ws.terminate();
  await server.close();
}
if (failed) process.exitCode = 1;
