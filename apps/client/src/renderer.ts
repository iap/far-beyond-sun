import * as THREE from "three";
import {
  ARENA,
  TELEGRAPH_RADIUS,
  TELEGRAPH_WINDUP_TICKS,
  type EnemyBehavior,
  type EnemySnapshot,
  type PlayerId,
  type PlayerSnapshot,
} from "@far-beyond-the-sun/engine";
import { cameraDistance } from "./camera";
import { clampZoom } from "./controls";

const MAX_PLAYERS = 32;
/**
 * Instanced-enemy capacity. The field spawns 21 creatures (AREA_CONTENT in
 * the engine) that can be alive at once, so 16 silently dropped the last
 * five from the picture; 32 leaves headroom. renderer.test pins the content
 * count against this cap so growing the field forces a bump here.
 */
export const MAX_ENEMIES = 32;

/** Soft interior with a crisp rim: the danger zone reads without hiding the floor. */
function radialFadeTexture(): THREE.CanvasTexture {
  const size = 64;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d")!;
  const gradient = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  gradient.addColorStop(0, "rgba(255,255,255,0.10)");
  gradient.addColorStop(0.8, "rgba(255,255,255,0.25)");
  gradient.addColorStop(1, "rgba(255,255,255,0.55)");
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, size, size);
  return new THREE.CanvasTexture(canvas);
}
/** Render this far behind the newest snapshot so remote motion interpolates instead of snapping. */
const INTERPOLATION_MS = 100;

export interface RenderSnapshot {
  tick: number;
  players: PlayerSnapshot[];
  enemies: EnemySnapshot[];
  receivedAt: number;
}

/**
 * One combat event for the presentation layer (sound in main.ts). The
 * renderer detects them from snapshot diffs and queues them until taken.
 */
export type RenderEvent = { type: "hit"; id: string; x: number; y: number; damage: number } | { type: "kill"; id: string; x: number; y: number };

/** Enemy visual families: the field's two creature kinds read differently at a glance. */
export const MOSSLING_COLOR = 0x86efac;
export const THORNCAP_COLOR = 0xf97316;

const HIT_FLASH_MS = 120;
const PUNCH_MS = 160;
const DAMAGE_LABEL_MS = 650;
const BURST_MS = 380;
const SWING_MS = 200;

/**
 * Hp fraction for an actor's hp ring. The snapshot carries maxHp, so a
 * creature first seen damaged still draws its real fraction instead of a
 * full ring; a non-finite hp draws nothing and a missing/non-positive ceiling
 * falls back to the current hp.
 */
export function hpFraction(hp: number, maxHp: number): number {
  if (!Number.isFinite(hp)) return 0;
  const ceiling = Number.isFinite(maxHp) && maxHp > 0 ? maxHp : hp;
  return ceiling > 0 ? Math.min(Math.max(hp / ceiling, 0), 1) : 0;
}

/**
 * Choose the interpolation pair for a render target time: the newest snapshot
 * at or before the target (`prev`) and the one after it (`next`, clamped to
 * the last). Before the first snapshot the pair is (first, last) with alpha
 * clamped to 0 — i.e. the first snapshot held still. Pure and exported for
 * tests; arrival time is the only clock interpolation uses.
 */
export function pickSnapshot(snapshots: readonly RenderSnapshot[], target: number): { prev: RenderSnapshot; next: RenderSnapshot; alpha: number } {
  const empty: RenderSnapshot = { tick: 0, players: [], enemies: [], receivedAt: 0 };
  if (snapshots.length === 0) return { prev: empty, next: empty, alpha: 0 };
  if (snapshots.length === 1) return { prev: snapshots[0], next: snapshots[0], alpha: 1 };
  let prev = snapshots[0];
  let next = snapshots[snapshots.length - 1];
  for (let i = snapshots.length - 1; i >= 0; i--) {
    if (snapshots[i].receivedAt <= target) {
      prev = snapshots[i];
      next = snapshots[Math.min(i + 1, snapshots.length - 1)];
      break;
    }
  }
  const span = next.receivedAt - prev.receivedAt;
  const alpha = span > 0 ? Math.min(Math.max((target - prev.receivedAt) / span, 0), 1) : 1;
  return { prev, next, alpha };
}

/**
 * Three.js view of the authoritative room. It owns no rules: it interpolates
 * between received snapshots and draws. Replacing it with another engine's
 * renderer must not require touching the simulation or the protocol.
 */
export class ArenaRenderer {
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene = new THREE.Scene();
  private readonly camera: THREE.PerspectiveCamera;
  private readonly instances: THREE.InstancedMesh;
  /** Heads over the bodies: one token reads as a figure, not a dot, from above. */
  private readonly heads: THREE.InstancedMesh;
  /** Ground ring under your own token, so "which one is me" needs no colour memory. */
  private readonly meRing: THREE.Mesh;
  private readonly enemyInstances: THREE.InstancedMesh;
  /** Thorncaps are tall cones; mosslings/husks keep the low icosahedron body. */
  private readonly thornInstances: THREE.InstancedMesh;
  private readonly enemyById = new Map<string, EnemySnapshot>();
  private readonly telegraphs: THREE.InstancedMesh;
  private readonly flat = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), -Math.PI / 2);
  private readonly position = new THREE.Vector3();
  private readonly scale = new THREE.Vector3();
  private readonly telegraphColor = new THREE.Color();
  private readonly telegraphFill: THREE.InstancedMesh;
  private readonly hpRings: THREE.InstancedMesh;
  /** Last hp seen per actor (``e:<id>`` / ``p:<id>``) and hit-flash deadlines. */
  private readonly lastHp = new Map<string, number>();
  private readonly flashUntil = new Map<string, number>();
  /** When each enemy's last hit landed, for the short scale punch. */
  private readonly hitAt = new Map<string, number>();
  /** Last world position per enemy id, so a kill effect knows where it died. */
  private readonly lastPos = new Map<string, { x: number; y: number }>();
  /** Reused per frame in trackHits instead of allocating a Set every frame. */
  private readonly seen = new Set<string>();
  /** Combat events queued for main.ts (sound feedback); drained by takeEvents(). */
  private readonly events: RenderEvent[] = [];
  private readonly zeroMatrix = new THREE.Matrix4().makeScale(0, 0, 0);
  private readonly damageLabels: Array<{
    sprite: THREE.Sprite;
    material: THREE.SpriteMaterial;
    texture: THREE.CanvasTexture;
    bornAt: number;
    x: number;
    y: number;
  }> = [];
  private readonly bursts: Array<{ mesh: THREE.Mesh; material: THREE.MeshBasicMaterial; bornAt: number; x: number; y: number }> = [];
  private readonly burstGeometry = new THREE.RingGeometry(0.7, 1, 24);
  private readonly swingArc: THREE.Mesh;
  private swingStartedAt = 0;
  private swingUntil = 0;
  private readonly cameraBase = new THREE.Vector3();
  private shakeStartedAt = 0;
  private shakeUntil = 0;
  private shakeStrength = 0;
  private shakeDuration = 1;
  /** Framing half-width: the whole arena in both rooms (see update()). */
  private sceneHalf = ARENA / 2;
  private readonly floorMesh: THREE.Mesh;
  /** Hub decoration (plaza, gate ring, pillars): shown only in the hub. */
  private readonly hubProps: THREE.Group;
  /** Field decoration (trees, rocks): shown only on the area map. */
  private readonly props: THREE.Group;
  private readonly upright = new THREE.Quaternion();
  private readonly matrix = new THREE.Matrix4();
  private readonly color = new THREE.Color();
  private readonly byId = new Map<PlayerId, PlayerSnapshot>();
  private readonly snapshots: RenderSnapshot[] = [];
  /** Where the camera sits relative to the arena center; its length is fitted to the viewport. */
  private readonly offset = new THREE.Vector3(0, 1150, 520);
  /** Wheel/keyboard zoom factor (1 = the fitted view), clamped by the control map. */
  private zoom = 1;
  private roomId = "";

  constructor(canvas: HTMLCanvasElement) {
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: false, powerPreference: "high-performance" });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.5));
    this.renderer.setClearColor(0x050a12);

    this.scene.add(new THREE.AmbientLight(0x8899aa, 1.2));
    const sun = new THREE.DirectionalLight(0xffffff, 2);
    sun.position.set(200, 600, 300);
    this.scene.add(sun);

    this.floorMesh = new THREE.Mesh(new THREE.PlaneGeometry(ARENA, ARENA), new THREE.MeshStandardMaterial({ color: 0x0a1626, roughness: 1 }));
    this.floorMesh.rotation.x = -Math.PI / 2;
    this.scene.add(this.floorMesh);

    this.hubProps = new THREE.Group();
    this.buildHubProps();
    this.scene.add(this.hubProps);

    this.props = new THREE.Group();
    this.buildProps();
    this.props.visible = false;
    this.scene.add(this.props);

    // A player is a pawn, not a ball: a wide disc to spot from above plus a
    // pale head, so the silhouette survives the camera's steep angle.
    const material = new THREE.MeshStandardMaterial({ roughness: 0.6 });
    this.instances = new THREE.InstancedMesh(new THREE.CylinderGeometry(16, 16, 6, 20), material, MAX_PLAYERS);
    this.instances.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    for (let i = 0; i < MAX_PLAYERS; i++) this.instances.setColorAt(i, this.color.set(0x38bdf8));
    this.scene.add(this.instances);

    this.heads = new THREE.InstancedMesh(new THREE.SphereGeometry(10, 12, 8), material, MAX_PLAYERS);
    this.heads.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    for (let i = 0; i < MAX_PLAYERS; i++) this.heads.setColorAt(i, this.color.set(0xf1e3c5));
    this.scene.add(this.heads);

    this.meRing = new THREE.Mesh(
      new THREE.RingGeometry(20, 24, 32),
      new THREE.MeshBasicMaterial({ color: 0xfacc15, transparent: true, opacity: 0.55, side: THREE.DoubleSide, depthWrite: false }),
    );
    this.meRing.rotation.x = -Math.PI / 2;
    this.meRing.position.y = 1.2;
    this.meRing.visible = false;
    this.scene.add(this.meRing);

    const enemyMaterial = new THREE.MeshStandardMaterial({ roughness: 0.35, flatShading: true });
    this.enemyInstances = new THREE.InstancedMesh(new THREE.IcosahedronGeometry(18, 0), enemyMaterial, MAX_ENEMIES);
    this.enemyInstances.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    for (let i = 0; i < MAX_ENEMIES; i++) this.enemyInstances.setColorAt(i, this.color.set(0xef4444));
    this.scene.add(this.enemyInstances);

    const thornMaterial = new THREE.MeshStandardMaterial({ roughness: 0.3, flatShading: true });
    this.thornInstances = new THREE.InstancedMesh(new THREE.ConeGeometry(18, 40, 6), thornMaterial, MAX_ENEMIES);
    this.thornInstances.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    for (let i = 0; i < MAX_ENEMIES; i++) this.thornInstances.setColorAt(i, this.color.set(THORNCAP_COLOR));
    this.scene.add(this.thornInstances);

    this.swingArc = new THREE.Mesh(
      new THREE.RingGeometry(22, 29, 24, 1, 0, Math.PI * 0.9),
      new THREE.MeshBasicMaterial({ color: 0xfde047, transparent: true, opacity: 0.85, side: THREE.DoubleSide, depthWrite: false }),
    );
    this.swingArc.rotation.x = -Math.PI / 2;
    this.swingArc.position.y = 2.6;
    this.swingArc.visible = false;
    this.scene.add(this.swingArc);

    const telegraphGeometry = new THREE.RingGeometry(0.94, 1, 48);
    const telegraphMaterial = new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.6, side: THREE.DoubleSide, depthWrite: false });
    this.telegraphs = new THREE.InstancedMesh(telegraphGeometry, telegraphMaterial, MAX_ENEMIES);
    this.telegraphs.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.scene.add(this.telegraphs);

    const fillMaterial = new THREE.MeshBasicMaterial({ map: radialFadeTexture(), transparent: true, depthWrite: false, side: THREE.DoubleSide });
    this.telegraphFill = new THREE.InstancedMesh(new THREE.CircleGeometry(1, 48), fillMaterial, MAX_ENEMIES);
    this.telegraphFill.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.scene.add(this.telegraphFill);

    const hpMaterial = new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.9, side: THREE.DoubleSide, depthWrite: false });
    this.hpRings = new THREE.InstancedMesh(new THREE.RingGeometry(0.8, 1, 24), hpMaterial, MAX_ENEMIES);
    this.hpRings.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.scene.add(this.hpRings);

    this.camera = new THREE.PerspectiveCamera(55, 1, 10, 20000);
    this.resize(canvas);
  }

  resize(canvas: HTMLCanvasElement): void {
    const width = canvas.clientWidth || window.innerWidth;
    const height = canvas.clientHeight || window.innerHeight;
    // Re-read the ratio: a window dragged between displays would otherwise
    // keep the constructor-time value and stay blurry or oversampled.
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.5));
    this.renderer.setSize(width, height, false);
    this.camera.aspect = width > 0 && height > 0 ? width / height : 1;
    this.camera.updateProjectionMatrix();
    this.fitCamera();
  }

  /** Keep the framed area in view: portrait viewports need the camera farther back. */
  private fitCamera(): void {
    const distance = cameraDistance(this.camera.aspect, this.camera.fov, this.offset.y, this.offset.z, this.sceneHalf);
    // Zoom scales the fitted distance: closer for a detail view, farther for the whole arena.
    this.cameraBase.copy(this.offset).setLength(distance / this.zoom);
    this.camera.position.copy(this.cameraBase);
    this.camera.lookAt(0, 0, 0);
  }

  /** Set the zoom factor (already clamped by the caller's control map). */
  setZoom(zoom: number): void {
    const next = clampZoom(zoom);
    if (next === this.zoom) return;
    this.zoom = next;
    this.fitCamera();
  }

  zoomLevel(): number {
    return this.zoom;
  }

  push(snapshot: RenderSnapshot): void {
    this.snapshots.push(snapshot);
    while (this.snapshots.length > 8) this.snapshots.shift();
  }

  /**
   * Draw one frame. Remote players interpolate between snapshots; the local
   * player, when `local` prediction is supplied, is drawn exactly there
   * instead of 100 ms in the past.
   */
  update(now: number, me: string | undefined, local?: { x: number; y: number }): void {
    const target = now - INTERPOLATION_MS;
    const { prev, next, alpha } = this.pick(target);
    this.trackHits(next, now);
    this.meRing.visible = false;
    const byId = this.byId;
    byId.clear();
    for (const p of next.players) byId.set(p.id, p);
    let i = 0;
    for (const p of prev.players) {
      const n = byId.get(p.id);
      let px = p.x;
      let py = p.y;
      if (p.id === me && local) {
        px = local.x;
        py = local.y;
      } else if (n) {
        px = p.x + (n.x - p.x) * alpha;
        py = p.y + (n.y - p.y) * alpha;
      }
      this.place(i++, p.id, px, py, me, now);
      byId.delete(p.id);
      if (i >= MAX_PLAYERS) break;
    }
    if (i < MAX_PLAYERS) {
      for (const n of byId.values()) {
        const useLocal = n.id === me && local;
        this.place(i++, n.id, useLocal ? local.x : n.x, useLocal ? local.y : n.y, me, now);
        if (i >= MAX_PLAYERS) break;
      }
    }
    this.matrix.makeScale(0, 0, 0);
    for (; i < MAX_PLAYERS; i++) {
      this.instances.setMatrixAt(i, this.matrix);
      this.heads.setMatrixAt(i, this.matrix);
    }
    this.instances.instanceMatrix.needsUpdate = true;
    this.heads.instanceMatrix.needsUpdate = true;
    if (this.instances.instanceColor) this.instances.instanceColor.needsUpdate = true;
    if (this.heads.instanceColor) this.heads.instanceColor.needsUpdate = true;

    // Enemies interpolate exactly like players, keyed by id.
    const enemyById = this.enemyById;
    enemyById.clear();
    for (const e of next.enemies) enemyById.set(e.id, e);
    let ei = 0;
    for (const e of prev.enemies) {
      const n = enemyById.get(e.id);
      this.placeEnemy(
        ei++,
        e.id,
        e.kind,
        n ? e.x + (n.x - e.x) * alpha : e.x,
        n ? e.y + (n.y - e.y) * alpha : e.y,
        n?.hp ?? e.hp,
        n?.maxHp ?? e.maxHp,
        n?.behavior ?? e.behavior,
        now,
      );
      enemyById.delete(e.id);
      if (ei >= MAX_ENEMIES) break;
    }
    if (ei < MAX_ENEMIES) {
      for (const n of enemyById.values()) {
        this.placeEnemy(ei++, n.id, n.kind, n.x, n.y, n.hp, n.maxHp, n.behavior, now);
        if (ei >= MAX_ENEMIES) break;
      }
    }
    for (; ei < MAX_ENEMIES; ei++) {
      this.enemyInstances.setMatrixAt(ei, this.zeroMatrix);
      this.thornInstances.setMatrixAt(ei, this.zeroMatrix);
      this.hpRings.setMatrixAt(ei, this.zeroMatrix);
    }
    this.enemyInstances.instanceMatrix.needsUpdate = true;
    this.thornInstances.instanceMatrix.needsUpdate = true;
    this.hpRings.instanceMatrix.needsUpdate = true;
    if (this.enemyInstances.instanceColor) this.enemyInstances.instanceColor.needsUpdate = true;
    if (this.thornInstances.instanceColor) this.thornInstances.instanceColor.needsUpdate = true;
    if (this.hpRings.instanceColor) this.hpRings.instanceColor.needsUpdate = true;

    // Telegraphed strikes: the locked danger circle, yellow at wind-up start
    // warming to red as the hit lands. Without it, dodging is blind.
    let ti = 0;
    for (const e of next.enemies) {
      if (!e.strike) continue;
      const progress = Math.min(Math.max(1 - (e.strike.atTick - next.tick) / TELEGRAPH_WINDUP_TICKS, 0), 1);
      this.placeTelegraph(ti++, e.strike.x, e.strike.y, progress);
      if (ti >= MAX_ENEMIES) break;
    }
    this.matrix.makeScale(0, 0, 0);
    for (; ti < MAX_ENEMIES; ti++) {
      this.telegraphs.setMatrixAt(ti, this.matrix);
      this.telegraphFill.setMatrixAt(ti, this.matrix);
    }
    this.telegraphFill.instanceMatrix.needsUpdate = true;
    if (this.telegraphFill.instanceColor) this.telegraphFill.instanceColor.needsUpdate = true;
    this.telegraphs.instanceMatrix.needsUpdate = true;
    if (this.telegraphs.instanceColor) this.telegraphs.instanceColor.needsUpdate = true;

    this.updateFeedback(now);
    this.renderer.render(this.scene, this.camera);
  }

  /** One room at a time: its framing, palette and props follow its kind. */
  setRoom(room: { id: string; kind: string }): void {
    // The fight happens near the middle: frame it, do not render a 1000-unit
    // map around a small clearing. The hub keeps the wide view.
    const isArea = room.kind === "area";
    // Both rooms frame the WHOLE 1000-unit map at default zoom: the field is
    // roamed edge to edge, so the old activity framing (half=320, fight near
    // the middle) let a player at the map edge walk off-screen in portrait
    // aspects. Zoom (wheel/+/-) is the opt-in closer view.
    if (this.sceneHalf !== ARENA / 2) {
      this.sceneHalf = ARENA / 2;
      this.fitCamera();
    }
    // Each room is a place: green field with trees, or a plaza with a gate.
    (this.floorMesh.material as THREE.MeshStandardMaterial).color.set(isArea ? 0x12301f : 0x0c1a2e);
    this.props.visible = isArea;
    this.hubProps.visible = !isArea;
    if (room.id !== this.roomId) {
      this.roomId = room.id;
      this.snapshots.length = 0; // a new room has a new entity set and tick base
      this.lastHp.clear(); // hp and flash state belong to the old room's actors
      this.flashUntil.clear();
      this.clearFeedback();
    }
  }

  /** The hub plaza: a raised disc, the gate ring to the field, and lamp pillars. */
  private buildHubProps(): void {
    const plaza = new THREE.Mesh(new THREE.CircleGeometry(150, 48), new THREE.MeshStandardMaterial({ color: 0x122741, roughness: 0.9 }));
    plaza.rotation.x = -Math.PI / 2;
    plaza.position.y = 0.6;
    this.hubProps.add(plaza);
    const gate = new THREE.Mesh(
      new THREE.RingGeometry(120, 128, 48),
      new THREE.MeshBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.35, side: THREE.DoubleSide, depthWrite: false }),
    );
    gate.rotation.x = -Math.PI / 2;
    gate.position.y = 0.9;
    this.hubProps.add(gate);

    const count = 8;
    const pillars = new THREE.InstancedMesh(
      new THREE.CylinderGeometry(5, 7, 56, 8),
      new THREE.MeshStandardMaterial({ color: 0x1b3550, roughness: 0.8 }),
      count,
    );
    const lamps = new THREE.InstancedMesh(new THREE.SphereGeometry(6, 10, 8), new THREE.MeshBasicMaterial({ color: 0x7dd3fc }), count);
    for (let i = 0; i < count; i++) {
      const angle = (i / count) * Math.PI * 2;
      const x = Math.cos(angle) * 210;
      const z = Math.sin(angle) * 210;
      this.matrix.makeTranslation(x, 28, z);
      pillars.setMatrixAt(i, this.matrix);
      this.matrix.makeTranslation(x, 60, z);
      lamps.setMatrixAt(i, this.matrix);
    }
    this.hubProps.add(pillars, lamps);
  }

  /** Static field decoration, instanced: three draw calls for the whole map. */
  private buildProps(): void {
    const spots = [
      { x: 170, y: 170, s: 1.2 },
      { x: 820, y: 150, s: 0.9 },
      { x: 860, y: 830, s: 1.1 },
      { x: 140, y: 860, s: 1.0 },
      { x: 500, y: 120, s: 0.8 },
      { x: 120, y: 520, s: 1.05 },
      { x: 880, y: 520, s: 0.95 },
      { x: 520, y: 880, s: 1.15 },
      { x: 340, y: 200, s: 0.85 },
      { x: 700, y: 700, s: 1.0 },
    ];
    const trunk = new THREE.InstancedMesh(
      new THREE.CylinderGeometry(3, 5, 24, 6),
      new THREE.MeshStandardMaterial({ color: 0x5b4636, roughness: 1 }),
      spots.length,
    );
    const canopy = new THREE.InstancedMesh(
      new THREE.ConeGeometry(20, 40, 7),
      new THREE.MeshStandardMaterial({ color: 0x1d5c3a, roughness: 0.9 }),
      spots.length,
    );
    const rocks = new THREE.InstancedMesh(
      new THREE.DodecahedronGeometry(12, 0),
      new THREE.MeshStandardMaterial({ color: 0x4b5563, roughness: 1, flatShading: true }),
      8,
    );
    spots.forEach((spot, i) => {
      this.matrix.compose(this.position.set(spot.x - ARENA / 2, 12 * spot.s, spot.y - ARENA / 2), this.upright, this.scale.setScalar(spot.s));
      trunk.setMatrixAt(i, this.matrix);
      this.matrix.compose(this.position.set(spot.x - ARENA / 2, 24 * spot.s + 20 * spot.s, spot.y - ARENA / 2), this.upright, this.scale.setScalar(spot.s));
      canopy.setMatrixAt(i, this.matrix);
    });
    const rockSpots = [
      { x: 240, y: 420 },
      { x: 760, y: 380 },
      { x: 300, y: 640 },
      { x: 680, y: 620 },
      { x: 420, y: 740 },
      { x: 600, y: 300 },
      { x: 460, y: 240 },
      { x: 560, y: 700 },
    ];
    rockSpots.forEach((spot, i) => {
      this.matrix.compose(this.position.set(spot.x - ARENA / 2, 10, spot.y - ARENA / 2), this.upright, this.scale.setScalar(1));
      rocks.setMatrixAt(i, this.matrix);
    });
    this.props.add(trunk, canopy, rocks);
  }

  /**
   * Forget every snapshot. A reconnect (or server restart) into the same
   * room id must not interpolate through the disconnect gap and draw ghosts
   * from before it; `setRoom` alone only clears on room-id change.
   */
  reset(): void {
    this.snapshots.length = 0;
    this.roomId = "";
    this.lastHp.clear();
    this.flashUntil.clear();
    this.clearFeedback();
  }

  private pick(target: number): { prev: RenderSnapshot; next: RenderSnapshot; alpha: number } {
    return pickSnapshot(this.snapshots, target);
  }

  private placeTelegraph(index: number, x: number, y: number, progress: number): void {
    if (index >= MAX_ENEMIES) return;
    this.position.set(x - ARENA / 2, 3, y - ARENA / 2);
    this.scale.setScalar(TELEGRAPH_RADIUS);
    this.matrix.compose(this.position, this.flat, this.scale);
    this.telegraphs.setMatrixAt(index, this.matrix);
    // Hue 0.12 (amber) -> 0 (red) as the strike lands.
    this.telegraphs.setColorAt(index, this.telegraphColor.setHSL(0.12 * (1 - progress), 1, 0.55));

    // Interior fill that closes in as the strike lands: the danger reads at a glance.
    this.position.y = 2.4; // below the rim: no z-fighting
    this.scale.setScalar(TELEGRAPH_RADIUS * (0.35 + 0.65 * progress));
    this.matrix.compose(this.position, this.flat, this.scale);
    this.telegraphFill.setMatrixAt(index, this.matrix);
    this.telegraphFill.setColorAt(index, this.telegraphColor.setHSL(0.12 * (1 - progress), 1, 0.32));
  }

  private placeEnemy(index: number, id: string, kind: string, x: number, y: number, hp: number, maxHp: number, behavior: EnemyBehavior, now: number): void {
    if (index >= MAX_ENEMIES) return;
    const flashing = (this.flashUntil.get(`e:${id}`) ?? 0) > now;
    const hitAt = this.hitAt.get(`e:${id}`);
    const punch = hitAt !== undefined && now >= hitAt && now - hitAt < PUNCH_MS ? 1 + 0.3 * (1 - (now - hitAt) / PUNCH_MS) : 1;
    // The two field creatures read differently by shape, size and colour:
    // a mossling is a squat green blob, a thorncap a tall orange spike.
    const thorncap = kind === "thorncap";
    if (thorncap) {
      const s = 1.25 * punch;
      this.matrix.compose(this.position.set(x - ARENA / 2, 22, y - ARENA / 2), this.upright, this.scale.set(s, 1.3 * punch, s));
      this.thornInstances.setMatrixAt(index, this.matrix);
      this.thornInstances.setColorAt(index, this.color.set(flashing ? 0xffffff : THORNCAP_COLOR));
      this.enemyInstances.setMatrixAt(index, this.zeroMatrix);
    } else {
      const passive = behavior === "passive";
      this.matrix.compose(
        this.position.set(x - ARENA / 2, passive ? 12 : 18, y - ARENA / 2),
        this.upright,
        this.scale.set((passive ? 1.15 : 1) * punch, (passive ? 0.7 : 1) * punch, (passive ? 1.15 : 1) * punch),
      );
      this.enemyInstances.setMatrixAt(index, this.matrix);
      this.enemyInstances.setColorAt(index, this.color.set(flashing ? 0xffffff : passive ? MOSSLING_COLOR : 0xef4444));
      this.thornInstances.setMatrixAt(index, this.zeroMatrix);
    }

    // Hp as a shrinking ground ring (a shape cue, not only a colour): the
    // ceiling is the snapshot's own maxHp, so a first-seen damaged enemy
    // reads correctly.
    const fraction = hpFraction(hp, maxHp);
    this.position.set(x - ARENA / 2, 1.5, y - ARENA / 2);
    this.scale.setScalar(14 + 14 * fraction);
    this.matrix.compose(this.position, this.flat, this.scale);
    this.hpRings.setMatrixAt(index, this.matrix);
    this.hpRings.setColorAt(index, this.color.set(fraction > 0.5 ? 0x22c55e : fraction > 0.25 ? 0xf59e0b : 0xef4444));
  }

  private place(index: number, id: string, x: number, y: number, me: string | undefined, now: number): void {
    if (index >= MAX_PLAYERS) return; // beyond capacity: never write out of range
    const px = x - ARENA / 2;
    const py = y - ARENA / 2;
    this.matrix.makeTranslation(px, 3, py);
    this.instances.setMatrixAt(index, this.matrix);
    this.matrix.makeTranslation(px, 15, py);
    this.heads.setMatrixAt(index, this.matrix);
    const flashing = (this.flashUntil.get(`p:${id}`) ?? 0) > now;
    this.instances.setColorAt(index, this.color.set(flashing ? 0xffffff : id === me ? 0xfacc15 : 0x38bdf8));
    // A pale head reads as a face at any distance; the body carries identity.
    this.heads.setColorAt(index, this.color.set(flashing ? 0xffffff : 0xf1e3c5));
    if (id === me) {
      this.meRing.position.set(px, 1.2, py);
      this.meRing.visible = true;
    }
  }

  /**
   * Combat events queued since the last call (hit/kill), drained in order so
   * main.ts can trigger sound feedback without inspecting snapshots itself.
   */
  takeEvents(): RenderEvent[] {
    return this.events.splice(0, this.events.length);
  }

  /** Show a short swing arc at the local player (called when an attack is sent). */
  swing(now: number): void {
    if (!Number.isFinite(now)) return;
    this.swingStartedAt = now;
    this.swingUntil = now + SWING_MS;
  }

  /**
   * Remember each actor's hp so a drop between snapshots can flash white and
   * punch for a few frames, and queue the hit/kill events. Stale ids are
   * pruned so the maps stay bounded by the actors on screen.
   */
  private trackHits(next: RenderSnapshot, now: number): void {
    const seen = this.seen;
    seen.clear();
    for (const p of next.players) {
      const key = `p:${p.id}`;
      seen.add(key);
      const before = this.lastHp.get(key);
      if (before !== undefined && p.hp < before) this.flashUntil.set(key, now + HIT_FLASH_MS);
      this.lastHp.set(key, p.hp);
    }
    for (const e of next.enemies) {
      const key = `e:${e.id}`;
      seen.add(key);
      const before = this.lastHp.get(key);
      if (before !== undefined && e.hp < before) {
        this.flashUntil.set(key, now + HIT_FLASH_MS);
        this.hitAt.set(key, now);
        this.events.push({ type: "hit", id: e.id, x: e.x, y: e.y, damage: before - e.hp });
        this.spawnDamageLabel(e.x, e.y, before - e.hp, now);
        this.triggerShake(now, 2.5, 90);
      }
      this.lastHp.set(key, e.hp);
      this.lastPos.set(key, { x: e.x, y: e.y });
    }
    for (const key of this.lastHp.keys()) {
      if (seen.has(key)) continue;
      if (key.startsWith("e:")) {
        const pos = this.lastPos.get(key);
        const id = key.slice(2);
        this.events.push({ type: "kill", id, x: pos?.x ?? 0, y: pos?.y ?? 0 });
        if (pos) this.spawnBurst(pos.x, pos.y, now);
        this.triggerShake(now, 4, 130);
      }
      this.lastHp.delete(key);
      this.flashUntil.delete(key);
      this.hitAt.delete(key);
      this.lastPos.delete(key);
    }
  }

  /** Per-frame animation of damage numbers, kill bursts, swing arc and camera shake. */
  private updateFeedback(now: number): void {
    for (let i = this.damageLabels.length - 1; i >= 0; i--) {
      const label = this.damageLabels[i];
      const age = now - label.bornAt;
      if (!(age >= 0) || age >= DAMAGE_LABEL_MS) {
        this.scene.remove(label.sprite);
        label.material.dispose();
        label.texture.dispose();
        this.damageLabels.splice(i, 1);
        continue;
      }
      const t = age / DAMAGE_LABEL_MS;
      label.sprite.position.set(label.x - ARENA / 2, 46 + 44 * t, label.y - ARENA / 2);
      label.material.opacity = 1 - t;
    }
    for (let i = this.bursts.length - 1; i >= 0; i--) {
      const burst = this.bursts[i];
      const age = now - burst.bornAt;
      if (!(age >= 0) || age >= BURST_MS) {
        this.scene.remove(burst.mesh);
        burst.material.dispose();
        this.bursts.splice(i, 1);
        continue;
      }
      const t = age / BURST_MS;
      burst.mesh.scale.setScalar(12 + 70 * t);
      burst.material.opacity = 0.9 * (1 - t);
    }
    if (now >= this.swingStartedAt && now < this.swingUntil) {
      const t = (now - this.swingStartedAt) / SWING_MS;
      this.swingArc.visible = true;
      this.swingArc.position.set(this.meRing.position.x, 2.6, this.meRing.position.z);
      this.swingArc.rotation.z = -Math.PI * t;
      (this.swingArc.material as THREE.MeshBasicMaterial).opacity = 0.85 * (1 - t);
    } else {
      this.swingArc.visible = false;
    }
    if (this.shakeUntil > now && now >= this.shakeStartedAt) {
      const t = Math.max(0, 1 - (now - this.shakeStartedAt) / this.shakeDuration);
      const amount = this.shakeStrength * t;
      this.camera.position.set(this.cameraBase.x + Math.sin(now * 0.09) * amount, this.cameraBase.y + Math.cos(now * 0.13) * amount, this.cameraBase.z);
    } else {
      this.camera.position.copy(this.cameraBase);
    }
  }

  private prefersReducedMotion(): boolean {
    try {
      return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    } catch {
      return false;
    }
  }

  private triggerShake(now: number, strength: number, duration: number): void {
    if (!Number.isFinite(now) || this.prefersReducedMotion()) return;
    this.shakeStartedAt = now;
    this.shakeUntil = now + duration;
    this.shakeStrength = strength;
    this.shakeDuration = duration;
  }

  private spawnDamageLabel(x: number, y: number, damage: number, now: number): void {
    if (this.damageLabels.length >= 24) return;
    try {
      const canvas = document.createElement("canvas");
      canvas.width = 128;
      canvas.height = 64;
      const ctx = canvas.getContext("2d");
      // Headless tests have a bare 2d stub: skip the cosmetic label there.
      if (!ctx || typeof ctx.fillText !== "function") return;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.font = "bold 44px system-ui, sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillStyle = "#fde047";
      ctx.fillText(`-${damage}`, canvas.width / 2, canvas.height / 2 + 2);
      const texture = new THREE.CanvasTexture(canvas);
      const material = new THREE.SpriteMaterial({ map: texture, transparent: true, depthTest: false, depthWrite: false });
      const sprite = new THREE.Sprite(material);
      sprite.scale.set(56, 28, 1);
      sprite.position.set(x - ARENA / 2, 46, y - ARENA / 2);
      this.scene.add(sprite);
      this.damageLabels.push({ sprite, material, texture, bornAt: now, x, y });
    } catch {
      // Visual feedback only: never break the frame loop.
    }
  }

  private spawnBurst(x: number, y: number, now: number): void {
    if (this.bursts.length >= 16) return;
    try {
      const material = new THREE.MeshBasicMaterial({ color: 0xfde047, transparent: true, opacity: 0.9, side: THREE.DoubleSide, depthWrite: false });
      const mesh = new THREE.Mesh(this.burstGeometry, material);
      mesh.rotation.x = -Math.PI / 2;
      mesh.position.set(x - ARENA / 2, 4, y - ARENA / 2);
      mesh.scale.setScalar(12);
      this.scene.add(mesh);
      this.bursts.push({ mesh, material, bornAt: now, x, y });
    } catch {
      // Visual feedback only.
    }
  }

  private clearFeedback(): void {
    for (const label of this.damageLabels) {
      this.scene.remove(label.sprite);
      label.material.dispose();
      label.texture.dispose();
    }
    this.damageLabels.length = 0;
    for (const burst of this.bursts) {
      this.scene.remove(burst.mesh);
      burst.material.dispose();
    }
    this.bursts.length = 0;
    this.events.length = 0;
    this.hitAt.clear();
    this.lastPos.clear();
  }

  /** Release every GPU resource this renderer owns (hot reload, embedding, tests). */
  dispose(): void {
    this.clearFeedback();
    this.snapshots.length = 0;
    this.scene.traverse((object) => {
      if (object instanceof THREE.Mesh || object instanceof THREE.InstancedMesh || object instanceof THREE.LineSegments) {
        object.geometry.dispose();
        const materials = Array.isArray(object.material) ? object.material : [object.material];
        for (const material of materials) material.dispose();
      }
    });
    this.burstGeometry.dispose();
    this.scene.clear();
    this.renderer.dispose();
  }
}
