import * as THREE from "three";
import { ARENA, type PlayerSnapshot } from "@far-beyond-the-sun/engine";
import { cameraDistance } from "./camera";

const MAX_PLAYERS = 32;
/** Render this far behind the newest snapshot so remote motion interpolates instead of snapping. */
const INTERPOLATION_MS = 100;

export interface RenderSnapshot {
  tick: number;
  players: PlayerSnapshot[];
  receivedAt: number;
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
  private readonly beacon: THREE.Mesh;
  private readonly matrix = new THREE.Matrix4();
  private readonly color = new THREE.Color();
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

    this.camera = new THREE.PerspectiveCamera(55, 1, 10, 20000);
    this.resize(canvas);
  }

  resize(canvas: HTMLCanvasElement): void {
    const width = canvas.clientWidth || window.innerWidth;
    const height = canvas.clientHeight || window.innerHeight;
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
    const byId = new Map(next.players.map((p) => [p.id, p]));
    let i = 0;
    for (const p of prev.players) {
      const n = byId.get(p.id);
      const pos = p.id === me && local ? local : { x: n ? p.x + (n.x - p.x) * alpha : p.x, y: n ? p.y + (n.y - p.y) * alpha : p.y };
      this.place(i++, p.id, pos.x, pos.y, me);
      byId.delete(p.id);
    }
    for (const n of byId.values()) {
      const pos = n.id === me && local ? local : n;
      this.place(i++, n.id, pos.x, pos.y, me);
    }
    this.matrix.makeScale(0, 0, 0);
    for (; i < MAX_PLAYERS; i++) this.instances.setMatrixAt(i, this.matrix);
    this.instances.instanceMatrix.needsUpdate = true;
    if (this.instances.instanceColor) this.instances.instanceColor.needsUpdate = true;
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

  private pick(target: number): { prev: RenderSnapshot; next: RenderSnapshot; alpha: number } {
    const empty: RenderSnapshot = { tick: 0, players: [], receivedAt: 0 };
    if (this.snapshots.length === 0) return { prev: empty, next: empty, alpha: 0 };
    if (this.snapshots.length === 1) return { prev: this.snapshots[0], next: this.snapshots[0], alpha: 1 };
    let prev = this.snapshots[0];
    let next = this.snapshots[this.snapshots.length - 1];
    for (let i = this.snapshots.length - 1; i >= 0; i--) {
      if (this.snapshots[i].receivedAt <= target) {
        prev = this.snapshots[i];
        next = this.snapshots[Math.min(i + 1, this.snapshots.length - 1)];
        break;
      }
    }
    const span = next.receivedAt - prev.receivedAt;
    const alpha = span > 0 ? Math.min(Math.max((target - prev.receivedAt) / span, 0), 1) : 1;
    return { prev, next, alpha };
  }

  private place(index: number, id: string, x: number, y: number, me: string | undefined): void {
    this.matrix.makeTranslation(x - ARENA / 2, 14, y - ARENA / 2);
    this.instances.setMatrixAt(index, this.matrix);
    this.instances.setColorAt(index, this.color.set(id === me ? 0xfacc15 : 0x38bdf8));
  }
}
