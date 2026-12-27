import { afterEach, describe, expect, it, vi } from "vitest";
import { AREA_CONTENT, type EnemySnapshot } from "@far-beyond-the-sun/engine";
import { ArenaRenderer, MAX_ENEMIES, hpFraction, pickSnapshot, type RenderSnapshot } from "../src/renderer";

// Headless renderer: three's WebGLRenderer needs a GPU context, everything
// else (matrices, instanced meshes, textures) runs as plain JS.
vi.mock("three", async (importOriginal) => {
  const actual = await importOriginal<typeof import("three")>();
  class FakeWebGLRenderer {
    setPixelRatio(): void {}
    setClearColor(): void {}
    setSize(): void {}
    render(): void {}
    dispose(): void {}
  }
  return { ...actual, WebGLRenderer: FakeWebGLRenderer };
});

const snap = (receivedAt: number, tick = 0): RenderSnapshot => ({ tick, players: [], enemies: [], receivedAt });

describe("pickSnapshot interpolation pair", () => {
  it("returns the empty pair for no snapshots", () => {
    const { prev, next, alpha } = pickSnapshot([], 1000);
    expect(prev.players).toEqual([]);
    expect(next.players).toEqual([]);
    expect(alpha).toBe(0);
  });

  it("holds a single snapshot still at alpha 1", () => {
    const only = snap(500);
    const { prev, next, alpha } = pickSnapshot([only], 0);
    expect(prev).toBe(only);
    expect(next).toBe(only);
    expect(alpha).toBe(1);
  });

  it("interpolates halfway between the bracketing snapshots", () => {
    const a = snap(100);
    const b = snap(200);
    const c = snap(300);
    const { prev, next, alpha } = pickSnapshot([a, b, c], 250);
    expect(prev).toBe(b);
    expect(next).toBe(c);
    expect(alpha).toBe(0.5);
  });

  it("holds the first snapshot before the first arrival", () => {
    const a = snap(100);
    const b = snap(200);
    const { prev, alpha } = pickSnapshot([a, b], 0);
    expect(prev).toBe(a);
    expect(alpha).toBe(0);
  });

  it("holds the last snapshot after the last arrival", () => {
    const a = snap(100);
    const b = snap(200);
    const { prev, next, alpha } = pickSnapshot([a, b], 9999);
    expect(prev).toBe(b);
    expect(next).toBe(b);
    expect(alpha).toBe(1);
  });

  it("lands exactly on a snapshot boundary", () => {
    const a = snap(100);
    const b = snap(200);
    const c = snap(300);
    const { prev, next, alpha } = pickSnapshot([a, b, c], 200);
    expect(prev).toBe(b);
    expect(next).toBe(c);
    expect(alpha).toBe(0);
  });

  it("treats duplicate timestamps as alpha 1 instead of dividing by zero", () => {
    const a = snap(100);
    const b = snap(100);
    const { alpha } = pickSnapshot([a, b], 100);
    expect(alpha).toBe(1);
  });
});

describe("enemy instance capacity", () => {
  it("covers every creature the field can spawn at once", () => {
    // Regression: the cap was 16 while AREA_CONTENT spawned 21, so the last
    // five creatures were simulated and targetable but never drawn.
    expect(AREA_CONTENT.spawns.length).toBeLessThanOrEqual(MAX_ENEMIES);
  });
});

describe("hpFraction", () => {
  it("splits hp by the snapshot ceiling and clamps to 0..1", () => {
    expect(hpFraction(50, 100)).toBe(0.5);
    expect(hpFraction(100, 100)).toBe(1);
    expect(hpFraction(150, 100)).toBe(1);
    expect(hpFraction(0, 100)).toBe(0);
    expect(hpFraction(-5, 100)).toBe(0);
  });

  it("returns 0 for non-finite hp and falls back to hp for a bad ceiling", () => {
    expect(hpFraction(Number.NaN, 100)).toBe(0);
    expect(hpFraction(Number.POSITIVE_INFINITY, 100)).toBe(0);
    expect(hpFraction(Number.NEGATIVE_INFINITY, 100)).toBe(0);
    expect(hpFraction(50, Number.NaN)).toBe(1);
    expect(hpFraction(50, Number.POSITIVE_INFINITY)).toBe(1);
    expect(hpFraction(50, 0)).toBe(1);
    expect(hpFraction(50, -10)).toBe(1);
    expect(hpFraction(0, Number.NaN)).toBe(0);
  });
});

interface RendererInternals {
  lastHp: Map<string, number>;
  flashUntil: Map<string, number>;
  hpRings: { instanceMatrix: { array: ArrayLike<number> } };
}

const internals = (renderer: ArenaRenderer): RendererInternals => renderer as unknown as RendererInternals;

const enemy = (id: string, hp: number, maxHp = 100): EnemySnapshot => ({ id, kind: "husk", behavior: "hostile", x: 100, y: 100, hp, maxHp });

function stubRendererDom(): void {
  const context = {
    createRadialGradient: () => ({ addColorStop: () => {} }),
    fillRect: () => {},
    fillStyle: "",
  };
  const makeCanvas = () => ({
    width: 0,
    height: 0,
    getContext: () => context,
  });
  vi.stubGlobal("window", { devicePixelRatio: 1, innerWidth: 800, innerHeight: 600 });
  vi.stubGlobal("document", { createElement: makeCanvas });
}

const fakeCanvas = { clientWidth: 800, clientHeight: 600 } as unknown as HTMLCanvasElement;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("enemy hp ring", () => {
  it("draws a first-seen damaged enemy's ring from the snapshot maxHp in both branches", () => {
    stubRendererDom();
    const renderer = new ArenaRenderer(fakeCanvas);
    renderer.setRoom({ id: "area-1", kind: "area" });
    renderer.push({ tick: 1, players: [], enemies: [enemy("e_1", 50, 100)], receivedAt: 100 });
    renderer.update(200, undefined);
    expect(internals(renderer).hpRings.instanceMatrix.array[0]).toBeCloseTo(14 + 14 * 0.5);

    // e_1 interpolates between snapshots; e_2 arrives only in `next` (non-interpolated branch).
    renderer.push({ tick: 2, players: [], enemies: [enemy("e_1", 50, 100), enemy("e_2", 25, 100)], receivedAt: 200 });
    renderer.update(250, undefined);
    expect(internals(renderer).hpRings.instanceMatrix.array[0]).toBeCloseTo(14 + 14 * 0.5);
    expect(internals(renderer).hpRings.instanceMatrix.array[16]).toBeCloseTo(14 + 14 * 0.25);
  });

  it("reset and a room change clear hp and hit-flash tracking", () => {
    stubRendererDom();
    const renderer = new ArenaRenderer(fakeCanvas);
    renderer.setRoom({ id: "area-1", kind: "area" });
    renderer.push({ tick: 1, players: [], enemies: [enemy("e_1", 100, 100)], receivedAt: 100 });
    renderer.update(200, undefined);
    renderer.push({ tick: 2, players: [], enemies: [enemy("e_1", 40, 100)], receivedAt: 200 });
    renderer.update(250, undefined);
    expect(internals(renderer).lastHp.get("e:e_1")).toBe(40);
    expect(internals(renderer).flashUntil.get("e:e_1")).toBeGreaterThan(250);

    renderer.reset();
    expect(internals(renderer).lastHp.size).toBe(0);
    expect(internals(renderer).flashUntil.size).toBe(0);

    renderer.setRoom({ id: "area-1", kind: "area" });
    renderer.push({ tick: 1, players: [], enemies: [enemy("e_1", 100, 100)], receivedAt: 100 });
    renderer.update(200, undefined);
    renderer.push({ tick: 2, players: [], enemies: [enemy("e_1", 40, 100)], receivedAt: 200 });
    renderer.update(250, undefined);
    expect(internals(renderer).flashUntil.size).toBe(1);

    renderer.setRoom({ id: "hub-1", kind: "hub" });
    expect(internals(renderer).lastHp.size).toBe(0);
    expect(internals(renderer).flashUntil.size).toBe(0);
  });
});
