import * as THREE from "three";
import { ARENA, TELEGRAPH_RADIUS, TELEGRAPH_WINDUP_TICKS, type EnemySnapshot, type PlayerId, type PlayerSnapshot } from "@far-beyond-the-sun/engine";
import { cameraDistance } from "./camera";

const MAX_PLAYERS = 32;
const MAX_ENEMIES = 16;
/** Render this far behind the newest snapshot so remote motion interpolates instead of snapping. */
const INTERPOLATION_MS = 100;

export interface RenderSnapshot {
  tick: number;
  players: PlayerSnapshot[];
  enemies: EnemySnapshot[];
  receivedAt: number;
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
  private readonly enemyInstances: THREE.InstancedMesh;
  private readonly enemyById = new Map<string, EnemySnapshot>();
  private readonly telegraphs: THREE.InstancedMesh;
  private readonly flat = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), -Math.PI / 2);
  private readonly position = new THREE.Vector3();
  private readonly scale = new THREE.Vector3();
  private readonly telegraphColor = new THREE.Color();
  private readonly beacon: THREE.Mesh;
  private readonly matrix = new THREE.Matrix4();
  private readonly color = new THREE.Color();
  private readonly byId = new Map<PlayerId, PlayerSnapshot>();
  private readonly snapshots: RenderSnapshot[] = [];
  /** Where the camera sits relative to the arena center; its length is fitted to the viewport. */
  private readonly offset = new THREE.Vector3(0, 1150, 520);
  private roomId = "";

  constructor(canvas: HTMLCanvasElement) {
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: false, powerPreference: "high-performance" });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.5));
    this.renderer.setClearColor(0x050a12);

    this.scene.add(new THREE.AmbientLight(0x8899aa, 1.2));
    const sun = new THREE.DirectionalLight(0xffffff, 2);
    sun.position.set(200, 600, 300);
    this.scene.add(sun);

    const floor = new THREE.Mesh(new THREE.PlaneGeometry(ARENA, ARENA), new THREE.MeshStandardMaterial({ color: 0x0a1626, roughness: 1 }));
    floor.rotation.x = -Math.PI / 2;
    this.scene.add(floor);

    const grid = new THREE.GridHelper(ARENA, 20, 0x1e3a5f, 0x122640);
    grid.position.y = 0.5;
    this.scene.add(grid);

    this.beacon = new THREE.Mesh(
      new THREE.RingGeometry(1, 1.15, 48),
      new THREE.MeshBasicMaterial({ color: 0x38bdf8, side: THREE.DoubleSide, transparent: true, opacity: 0.45 }),
    );
    this.beacon.rotation.x = -Math.PI / 2;
    this.beacon.position.y = 1;
    this.beacon.visible = false;
    this.scene.add(this.beacon);

    const geometry = new THREE.SphereGeometry(14, 12, 8);
    const material = new THREE.MeshStandardMaterial({ roughness: 0.6 });
    this.instances = new THREE.InstancedMesh(geometry, material, MAX_PLAYERS);
    this.instances.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    for (let i = 0; i < MAX_PLAYERS; i++) this.instances.setColorAt(i, this.color.set(0x38bdf8));
    this.scene.add(this.instances);

    const enemyGeometry = new THREE.SphereGeometry(18, 12, 8);
    const enemyMaterial = new THREE.MeshStandardMaterial({ roughness: 0.6 });
    this.enemyInstances = new THREE.InstancedMesh(enemyGeometry, enemyMaterial, MAX_ENEMIES);
    this.enemyInstances.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    for (let i = 0; i < MAX_ENEMIES; i++) this.enemyInstances.setColorAt(i, this.color.set(0xef4444));
    this.scene.add(this.enemyInstances);

    const telegraphGeometry = new THREE.RingGeometry(0.94, 1, 48);
    const telegraphMaterial = new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.6, side: THREE.DoubleSide, depthWrite: false });
    this.telegraphs = new THREE.InstancedMesh(telegraphGeometry, telegraphMaterial, MAX_ENEMIES);
    this.telegraphs.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.scene.add(this.telegraphs);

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

  /** Keep the whole arena in view: portrait viewports need the camera farther back. */
  private fitCamera(): void {
    const distance = cameraDistance(this.camera.aspect, this.camera.fov, this.offset.y, this.offset.z, ARENA / 2);
    this.camera.position.copy(this.offset).setLength(distance);
    this.camera.lookAt(0, 0, 0);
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
      this.place(i++, p.id, px, py, me);
      byId.delete(p.id);
      if (i >= MAX_PLAYERS) break;
    }
    if (i < MAX_PLAYERS) {
      for (const n of byId.values()) {
        const useLocal = n.id === me && local;
        this.place(i++, n.id, useLocal ? local.x : n.x, useLocal ? local.y : n.y, me);
        if (i >= MAX_PLAYERS) break;
      }
    }
    this.matrix.makeScale(0, 0, 0);
    for (; i < MAX_PLAYERS; i++) this.instances.setMatrixAt(i, this.matrix);
    this.instances.instanceMatrix.needsUpdate = true;
    if (this.instances.instanceColor) this.instances.instanceColor.needsUpdate = true;

    // Enemies interpolate exactly like players, keyed by id.
    const enemyById = this.enemyById;
    enemyById.clear();
    for (const e of next.enemies) enemyById.set(e.id, e);
    let ei = 0;
    for (const e of prev.enemies) {
      const n = enemyById.get(e.id);
      this.placeEnemy(ei++, n ? e.x + (n.x - e.x) * alpha : e.x, n ? e.y + (n.y - e.y) * alpha : e.y);
      enemyById.delete(e.id);
      if (ei >= MAX_ENEMIES) break;
    }
    if (ei < MAX_ENEMIES) {
      for (const n of enemyById.values()) {
        this.placeEnemy(ei++, n.x, n.y);
        if (ei >= MAX_ENEMIES) break;
      }
    }
    this.matrix.makeScale(0, 0, 0);
    for (; ei < MAX_ENEMIES; ei++) this.enemyInstances.setMatrixAt(ei, this.matrix);
    this.enemyInstances.instanceMatrix.needsUpdate = true;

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
    for (; ti < MAX_ENEMIES; ti++) this.telegraphs.setMatrixAt(ti, this.matrix);
    this.telegraphs.instanceMatrix.needsUpdate = true;
    if (this.telegraphs.instanceColor) this.telegraphs.instanceColor.needsUpdate = true;

    this.renderer.render(this.scene, this.camera);
  }

  /** Show the activity objective when the room has one; the server owns its position and radius. */
  setRoom(room: { id: string; kind: string; beacon?: { x: number; y: number; radius: number } }): void {
    this.beacon.visible = room.kind === "activity" && room.beacon !== undefined;
    if (room.beacon) {
      this.beacon.position.set(room.beacon.x - ARENA / 2, 1, room.beacon.y - ARENA / 2);
      this.beacon.scale.set(room.beacon.radius, room.beacon.radius, room.beacon.radius);
    }
    if (room.id !== this.roomId) {
      this.roomId = room.id;
      this.snapshots.length = 0; // a new room has a new entity set and tick base
    }
  }

  /**
   * Forget every snapshot. A reconnect (or server restart) into the same
   * room id must not interpolate through the disconnect gap and draw ghosts
   * from before it; `setRoom` alone only clears on room-id change.
   */
  reset(): void {
    this.snapshots.length = 0;
    this.roomId = "";
    this.beacon.visible = false;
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
  }

  private placeEnemy(index: number, x: number, y: number): void {
    if (index >= MAX_ENEMIES) return;
    this.matrix.makeTranslation(x - ARENA / 2, 18, y - ARENA / 2);
    this.enemyInstances.setMatrixAt(index, this.matrix);
  }

  private place(index: number, id: string, x: number, y: number, me: string | undefined): void {
    if (index >= MAX_PLAYERS) return; // beyond capacity: never write out of range
    this.matrix.makeTranslation(x - ARENA / 2, 14, y - ARENA / 2);
    this.instances.setMatrixAt(index, this.matrix);
    this.instances.setColorAt(index, this.color.set(id === me ? 0xfacc15 : 0x38bdf8));
  }

  /** Release every GPU resource this renderer owns (hot reload, embedding, tests). */
  dispose(): void {
    this.snapshots.length = 0;
    this.scene.traverse((object) => {
      if (object instanceof THREE.Mesh || object instanceof THREE.InstancedMesh || object instanceof THREE.LineSegments) {
        object.geometry.dispose();
        const materials = Array.isArray(object.material) ? object.material : [object.material];
        for (const material of materials) material.dispose();
      }
    });
    this.scene.clear();
    this.renderer.dispose();
  }
}
