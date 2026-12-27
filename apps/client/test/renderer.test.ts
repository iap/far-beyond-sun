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

describe("renderer combat events and feedback", () => {
  it("queues a hit event with damage and position when an enemy loses hp, and drains it once", () => {
    stubRendererDom();
    const renderer = new ArenaRenderer(fakeCanvas);
    renderer.setRoom({ id: "area-1", kind: "area" });
    renderer.push({ tick: 1, players: [], enemies: [enemy("e_1", 100, 100)], receivedAt: 100 });
    renderer.update(200, undefined);
    expect(renderer.takeEvents()).toEqual([]); // first sight is not a hit

    renderer.push({ tick: 2, players: [], enemies: [enemy("e_1", 60, 100)], receivedAt: 200 });
    renderer.update(300, undefined);
    expect(renderer.takeEvents()).toEqual([{ type: "hit", id: "e_1", x: 100, y: 100, damage: 40 }]);
    expect(renderer.takeEvents()).toEqual([]); // drained

    renderer.update(310, undefined); // same snapshot, no new hit
    expect(renderer.takeEvents()).toEqual([]);
  });

  it("queues a kill event when an enemy disappears from the snapshot", () => {
    stubRendererDom();
    const renderer = new ArenaRenderer(fakeCanvas);
    renderer.setRoom({ id: "area-1", kind: "area" });
    renderer.push({ tick: 1, players: [], enemies: [{ ...enemy("e_1", 40, 100), x: 220, y: 330 }], receivedAt: 100 });
    renderer.update(200, undefined);
    expect(renderer.takeEvents()).toEqual([]);

    renderer.push({ tick: 2, players: [], enemies: [], receivedAt: 200 });
    renderer.update(300, undefined);
    expect(renderer.takeEvents()).toEqual([{ type: "kill", id: "e_1", x: 220, y: 330 }]);
    renderer.update(310, undefined); // no duplicate kill
    expect(renderer.takeEvents()).toEqual([]);
  });

  it("does not report a kill for enemies dropped by a room change or reset", () => {
    stubRendererDom();
    const renderer = new ArenaRenderer(fakeCanvas);
    renderer.setRoom({ id: "area-1", kind: "area" });
    renderer.push({ tick: 1, players: [], enemies: [enemy("e_1", 100, 100)], receivedAt: 100 });
    renderer.update(200, undefined);
    renderer.setRoom({ id: "hub-1", kind: "hub" });
    renderer.push({ tick: 1, players: [], enemies: [], receivedAt: 300 });
    renderer.update(400, undefined);
    expect(renderer.takeEvents()).toEqual([]);
    renderer.reset();
    expect(renderer.takeEvents()).toEqual([]);
  });

  it("draws a thorncap with its own instance mesh and keeps the mossling on the base mesh", () => {
    stubRendererDom();
    const renderer = new ArenaRenderer(fakeCanvas);
    renderer.setRoom({ id: "area-1", kind: "area" });
    const mossling: EnemySnapshot = { id: "e_1", kind: "mossling", behavior: "passive", x: 100, y: 100, hp: 100, maxHp: 100 };
    const thorncap: EnemySnapshot = { id: "e_2", kind: "thorncap", behavior: "hostile", x: 200, y: 200, hp: 240, maxHp: 240 };
    renderer.push({ tick: 1, players: [], enemies: [mossling, thorncap], receivedAt: 100 });
    expect(() => renderer.update(200, undefined)).not.toThrow();
    const raw = renderer as unknown as {
      enemyInstances: { instanceMatrix: { array: ArrayLike<number> } };
      thornInstances: { instanceMatrix: { array: ArrayLike<number> } };
    };
    // Index 0 is the mossling (base mesh), index 1 the thorncap (cone mesh).
    expect(raw.enemyInstances.instanceMatrix.array[0 * 16]).not.toBe(0);
    expect(raw.thornInstances.instanceMatrix.array[0 * 16]).toBe(0);
    expect(raw.enemyInstances.instanceMatrix.array[1 * 16]).toBe(0);
    expect(raw.thornInstances.instanceMatrix.array[1 * 16]).not.toBe(0);
  });

  it("shows and hides the swing arc around the local player", () => {
    stubRendererDom();
    const renderer = new ArenaRenderer(fakeCanvas);
    renderer.setRoom({ id: "area-1", kind: "area" });
    renderer.push({ tick: 1, players: [{ id: "p_1", x: 500, y: 500, hp: 100, maxHp: 100 }], enemies: [], receivedAt: 100 });
    renderer.update(200, "p_1");
    const arc = (renderer as unknown as { swingArc: { visible: boolean } }).swingArc;
    expect(arc.visible).toBe(false);
    renderer.swing(200);
    renderer.update(220, "p_1");
    expect(arc.visible).toBe(true);
    renderer.update(500, "p_1"); // past SWING_MS
    expect(arc.visible).toBe(false);
  });

  it("does not shake the camera when the user prefers reduced motion", () => {
    stubRendererDom();
    vi.stubGlobal("window", {
      devicePixelRatio: 1,
      innerWidth: 800,
      innerHeight: 600,
      matchMedia: () => ({ matches: true }),
    });
    const renderer = new ArenaRenderer(fakeCanvas);
    renderer.setRoom({ id: "area-1", kind: "area" });
    const base = (renderer as unknown as { cameraBase: { x: number; y: number; z: number } }).cameraBase;
    renderer.push({ tick: 1, players: [], enemies: [enemy("e_1", 100, 100)], receivedAt: 100 });
    renderer.update(200, undefined);
    renderer.push({ tick: 2, players: [], enemies: [enemy("e_1", 60, 100)], receivedAt: 200 });
    renderer.update(210, undefined);
    const camera = (renderer as unknown as { camera: { position: { x: number; y: number; z: number } } }).camera;
    expect(camera.position.x).toBe(base.x);
    expect(camera.position.y).toBe(base.y);
    expect(camera.position.z).toBe(base.z);
  });
});
