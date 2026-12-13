import { Application, Container, Graphics, Sprite, Text, Texture } from "pixi.js";
import { CORE_POS, LANE_POINTS, WORLD, findEnt, isInvulnerable, type Ent, type GameEvent, type World } from "../sim/sim";

interface View {
  root: Container;
  body: Sprite;
  bodyScale: number;
  shadow: Sprite;
  ring: Sprite;
  hpBg: Sprite;
  hpFg: Sprite;
  label?: Text;
  lastRatio: number;
  lastTint: number;
  kind: string;
}

interface Particle {
  s: Sprite;
  vx: number;
  vy: number;
  life: number;
  max: number;
  size: number;
  grav: number;
}
interface RingFx {
  s: Sprite;
  life: number;
  max: number;
  from: number;
  to: number;
}
interface BeamFx {
  g: Graphics;
  life: number;
  max: number;
}
interface TextFx {
  t: Text;
  life: number;
  max: number;
  vy: number;
}

function clamp(v: number, a: number, b: number): number {
  return v < a ? a : v > b ? b : v;
}

export class GameRenderer {
  app = new Application();
  canvas: HTMLCanvasElement | null = null;
  private worldLayer = new Container();
  private entLayer = new Container();
  private fxLayer = new Container();
  private beamLayer = new Container();
  private tex: Record<string, Texture> = {};
  private views = new Map<number, View>();
  private projViews = new Map<number, Sprite>();
  private projFree: Sprite[] = [];
  private particles: Particle[] = [];
  private particleFree: Particle[] = [];
  private rings: RingFx[] = [];
  private ringFree: RingFx[] = [];
  private beams: BeamFx[] = [];
  private beamFree: BeamFx[] = [];
  private texts: TextFx[] = [];
  private textFree: TextFx[] = [];
  private camX = WORLD / 2;
  private camY = WORLD / 2;
  private zoom = 0.8;
  private lastCamKey = "";
  baseResolution = 1;
  qualityScale = 1;
  particleMult = 1;
  focusId = -1;
  private bgSprite: Sprite | null = null;

  async init(parent: HTMLElement): Promise<void> {
    this.baseResolution = Math.min(window.devicePixelRatio || 1, 1.5);
    await this.app.init({
      resizeTo: window,
      background: "#07101d",
      // No MSAA: measured fill-bound on weak integrated GPUs; chunky sprites at
      // DPR>=1.5 supersampling look fine without it. Adaptive scale handles the rest.
      antialias: false,
      preference: "webgl",
      resolution: this.baseResolution,
      autoDensity: true,
    });
    this.canvas = this.app.canvas as HTMLCanvasElement;
    this.canvas.id = "game-canvas";
    parent.appendChild(this.canvas);
    this.app.stage.addChild(this.worldLayer);
    this.worldLayer.addChild(this.entLayer);
    this.worldLayer.addChild(this.beamLayer);
    this.worldLayer.addChild(this.fxLayer);
    this.makeTextures();
    this.makeBackground();
    // pre-create pools so nothing allocates/compiles mid-fight (performance skill: warm up)
    for (let i = 0; i < 180; i++) {
      const s = new Sprite(this.tex.dot);
      s.visible = false;
      s.anchor.set(0.5);
      this.fxLayer.addChild(s);
      this.particleFree.push({ s, vx: 0, vy: 0, life: 0, max: 1, size: 8, grav: 0 });
    }
    for (let i = 0; i < 100; i++) {
      const s = new Sprite(this.tex.proj);
      s.visible = false;
      s.anchor.set(0.5);
      this.fxLayer.addChild(s);
      this.projFree.push(s);
    }
    for (let i = 0; i < 24; i++) {
      const s = new Sprite(this.tex.ring);
      s.visible = false;
      s.anchor.set(0.5);
      this.fxLayer.addChild(s);
      this.ringFree.push({ s, life: 0, max: 1, from: 10, to: 100 });
    }
    for (let i = 0; i < 8; i++) {
      const g = new Graphics();
      g.visible = false;
      this.beamLayer.addChild(g);
      this.beamFree.push({ g, life: 0, max: 0.18 });
    }
    for (let i = 0; i < 20; i++) {
      const t = new Text("", {
        fontFamily: "system-ui, sans-serif",
        fontSize: 21,
        fontWeight: "800",
        fill: 0xffffff,
        stroke: { color: 0x000000, width: 5, alpha: 0.7 },
      });
      t.visible = false;
      t.anchor.set(0.5);
      this.fxLayer.addChild(t);
      this.textFree.push({ t, life: 0, max: 0.8, vy: -70 });
    }
    this.applyCamera(true);
  }

  setQuality(scale: number): void {
    this.qualityScale = scale;
    this.app.renderer.resolution = this.baseResolution * scale;
    this.lastCamKey = "";
    this.applyCamera(true);
  }

  private gen(draw: (g: Graphics) => void, resolution = 2): Texture {
    const g = new Graphics();
    draw(g);
    const tex = this.app.renderer.generateTexture({ target: g, resolution });
    g.destroy();
    return tex;
  }

  private chipDraw(size: number, pins: boolean): (g: Graphics) => void {
    return (g) => {
      const m = size * 0.14;
      if (pins) {
        g.fill(0xb6c2d2);
        const pin = size * 0.13,
          step = size / 5;
        for (let i = 1; i < 5; i++) {
          const p = i * step;
          g.rect(p - pin / 2, 0, pin, m); // top
          g.rect(p - pin / 2, size - m, pin, m); // bottom
          g.rect(0, p - pin / 2, m, pin); // left
          g.rect(size - m, p - pin / 2, m, pin); // right
        }
        g.fill();
      }
      g.roundRect(m, m, size - m * 2, size - m * 2, size * 0.12).fill(0xe8eef6);
      g.roundRect(m, m, size - m * 2, size - m * 2, size * 0.12).stroke({ width: 2, color: 0x8fa3ba });
      g.roundRect(size * 0.3, size * 0.3, size * 0.4, size * 0.4, size * 0.08)
        .fill(0xf8fafc)
        .stroke({ width: 2, color: 0x64748b });
      g.rect(size * 0.41, size * 0.41, size * 0.18, size * 0.18).fill(0x475569);
      // direction notch on the right edge
      g.moveTo(size - m * 0.4, size / 2 - size * 0.09)
        .lineTo(size - m * 1.5, size / 2)
        .lineTo(size - m * 0.4, size / 2 + size * 0.09)
        .lineTo(size - m * 0.4, size / 2 - size * 0.09)
        .fill(0x334155);
    };
  }

  private makeTextures(): void {
    this.tex.hero = this.gen(this.chipDraw(72, true));
    this.tex.minion = this.gen(this.chipDraw(48, false));
    this.tex.boss = this.gen((g) => {
      this.chipDraw(150, true)(g);
      g.circle(75, 75, 30).stroke({ width: 5, color: 0xfacc15 });
    });
    this.tex.turret = this.gen((g) => {
      g.circle(48, 48, 34).fill(0xcbd5e1).stroke({ width: 3, color: 0x64748b });
      g.circle(48, 48, 22).fill(0xe2e8f0);
      g.rect(48, 40, 48, 16).fill(0xf1f5f9).stroke({ width: 2, color: 0x64748b });
      g.circle(48, 48, 9).fill(0x475569);
    });
    this.tex.core = this.gen((g) => {
      this.chipDraw(150, true)(g);
      g.circle(75, 75, 58).stroke({ width: 4, color: 0xf8fafc, alpha: 0.85 });
    });
    this.tex.drone = this.gen((g) => {
      g.circle(24, 24, 15).fill(0xe2e8f0).stroke({ width: 2, color: 0x64748b });
      for (const [x, y] of [
        [6, 6],
        [42, 6],
        [6, 42],
        [42, 42],
      ] as const)
        g.circle(x, y, 8).fill(0x94a3b8);
      g.circle(24, 24, 5).fill(0x334155);
    });
    this.tex.trap = this.gen((g) => {
      g.moveTo(24, 2).lineTo(46, 24).lineTo(24, 46).lineTo(2, 24).closePath().fill(0xfde68a).stroke({ width: 3, color: 0x92400e });
      g.circle(24, 24, 6).fill(0x92400e);
    });
    this.tex.proj = this.gen((g) => {
      g.circle(16, 16, 15).fill(0xffffff, 0.35);
      g.circle(16, 16, 8).fill(0xffffff, 0.9);
      g.circle(16, 16, 4).fill(0xffffff);
    }, 1);
    this.tex.ring = this.gen((g) => {
      g.circle(32, 32, 27).stroke({ width: 5, color: 0xffffff });
    }, 1);
    this.tex.dot = this.gen((g) => {
      g.circle(8, 8, 7).fill(0xffffff);
    }, 1);
    this.tex.shadow = this.gen((g) => {
      g.ellipse(32, 16, 30, 13).fill(0x000000, 0.35);
    }, 1);
    this.tex.pixel = this.gen((g) => {
      g.rect(0, 0, 1, 1).fill(0xffffff);
    }, 1);
  }

  private makeBackground(): void {
    let seed = 987654321;
    const rnd = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) | 0;
      return ((seed >>> 0) % 10000) / 10000;
    };
    const tex = this.gen((g) => {
      g.rect(0, 0, WORLD, WORLD).fill(0x0a1626);
      // jungle tint blobs
      for (const [x, y, r] of [
        [1050, 2050, 560],
        [2150, 1150, 560],
        [1050, 1050, 500],
        [2150, 2150, 500],
      ] as const) {
        g.circle(x, y, r).fill(0x0d2018, 0.55);
      }
      // lanes as wide PCB traces
      for (const lane of ["top", "mid", "bot"] as const) {
        const pts = LANE_POINTS[lane];
        for (const [w, col, a] of [
          [190, 0x14304d, 1],
          [120, 0x0e2238, 1],
        ] as const) {
          g.moveTo(pts[0].x, pts[0].y);
          for (let i = 1; i < pts.length; i++) g.lineTo(pts[i].x, pts[i].y);
          g.stroke({ width: w, color: col, alpha: a, cap: "round", join: "round" });
        }
        // center dashes
        for (let i = 1; i < pts.length; i++) {
          const dx = pts[i].x - pts[i - 1].x,
            dy = pts[i].y - pts[i - 1].y;
          const dd = Math.hypot(dx, dy);
          const steps = Math.floor(dd / 150);
          for (let s = 0; s < steps; s++) {
            const f0 = s / steps,
              f1 = Math.min(1, f0 + 0.45 / steps);
            g.moveTo(pts[i - 1].x + dx * f0, pts[i - 1].y + dy * f0).lineTo(pts[i - 1].x + dx * f1, pts[i - 1].y + dy * f1);
          }
        }
        g.stroke({ width: 5, color: 0x2dd4bf, alpha: 0.4, cap: "round" });
      }
      // decorative traces
      g.stroke({ width: 3, color: 0x38bdf8, alpha: 0.16 });
      for (let i = 0; i < 260; i++) {
        const x = rnd() * WORLD,
          y = rnd() * WORLD,
          l = 60 + rnd() * 240,
          horiz = rnd() > 0.5;
        g.moveTo(x, y);
        if (horiz) {
          g.lineTo(x + l, y);
          g.lineTo(x + l, y + (rnd() - 0.5) * 120);
        } else {
          g.lineTo(x, y + l);
          g.lineTo(x + (rnd() - 0.5) * 120, y + l);
        }
        g.circle(x, y, 5);
      }
      g.stroke({ width: 3, color: 0x38bdf8, alpha: 0.16 });
      // grid
      g.moveTo(0, 0);
      for (let v = 200; v < WORLD; v += 200) {
        g.moveTo(v, 0).lineTo(v, WORLD);
        g.moveTo(0, v).lineTo(WORLD, v);
      }
      g.stroke({ width: 1, color: 0xffffff, alpha: 0.045 });
      // boss pit
      g.circle(1600, 1600, 215).fill(0x1c1503, 0.9).stroke({ width: 8, color: 0xfacc15, alpha: 0.8 });
      g.circle(1600, 1600, 150).stroke({ width: 3, color: 0xfacc15, alpha: 0.45 });
      // camps
      for (const [x, y] of [
        [920, 1280],
        [2280, 1920],
        [1280, 2280],
        [1920, 920],
      ] as const) {
        g.circle(x, y, 105).fill(0xead9a0, 0.1).stroke({ width: 4, color: 0xd4d4d8, alpha: 0.5 });
      }
      // bases
      for (const [i, c] of CORE_POS.entries()) {
        const col = i === 0 ? 0x0ea5e9 : 0xf43f5e;
        g.rect(c.x - 210, c.y - 210, 420, 420)
          .fill(col, 0.14)
          .stroke({ width: 5, color: col, alpha: 0.7 });
      }
      // border
      g.rect(24, 24, WORLD - 48, WORLD - 48).stroke({ width: 10, color: 0x1e3a5f });
    }, 0.5);
    this.bgSprite = new Sprite(tex);
    this.bgSprite.width = WORLD;
    this.bgSprite.height = WORLD;
    this.worldLayer.addChildAt(this.bgSprite, 0);
  }

  private makeView(e: Ent): View {
    const root = new Container();
    const shadow = new Sprite(this.tex.shadow);
    shadow.anchor.set(0.5, 0.5);
    root.addChild(shadow);
    const ring = new Sprite(this.tex.ring);
    ring.anchor.set(0.5);
    ring.visible = e.kind === "hero";
    ring.alpha = 0.85;
    root.addChild(ring);
    let texKey = "minion";
    let tint = 0xffffff;
    if (e.kind === "hero") {
      texKey = "hero";
      tint = e.def?.color ?? 0xffffff;
    } else if (e.kind === "minion") {
      tint = e.team === 0 ? 0x60a5fa : 0xfb7185;
      if (e.minionKind === "ranged") tint = e.team === 0 ? 0x93c5fd : 0xfda4af;
      if (e.minionKind === "siege") tint = e.team === 0 ? 0x3b82f6 : 0xe11d48;
    } else if (e.kind === "turret") {
      texKey = "turret";
      tint = e.team === 0 ? 0x7dd3fc : 0xfda4af;
    } else if (e.kind === "core") {
      texKey = "core";
      tint = e.team === 0 ? 0x38bdf8 : 0xfb7185;
    } else if (e.kind === "boss") {
      texKey = "boss";
      tint = 0xfacc15;
    } else if (e.kind === "camp") {
      texKey = "minion";
      tint = e.campKind === "attack" ? 0xf59e0b : 0x34d399;
    } else if (e.kind === "drone") {
      texKey = "drone";
      tint = e.team === 0 ? 0x7dd3fc : 0xfda4af;
    } else if (e.kind === "trap") {
      texKey = "trap";
      tint = 0xffffff;
    }
    const body = new Sprite(this.tex[texKey]);
    body.anchor.set(0.5);
    body.tint = tint;
    root.addChild(body);
    const desired =
      e.kind === "boss"
        ? 200
        : e.kind === "core"
          ? 178
          : e.kind === "turret"
            ? 118
            : e.kind === "hero"
              ? 92
              : e.kind === "minion"
                ? e.radius * 2 + 8
                : e.kind === "camp"
                  ? e.radius * 2 + 18
                  : e.kind === "drone"
                    ? 56
                    : 52;
    // textures are generated at resolution 2, so texture.width is 2x the drawn size; scale to desired world width
    body.scale.set(desired / body.texture.width);
    const hpBg = new Sprite(this.tex.pixel);
    hpBg.tint = 0x000000;
    hpBg.alpha = 0.55;
    root.addChild(hpBg);
    const hpFg = new Sprite(this.tex.pixel);
    root.addChild(hpFg);
    let label: Text | undefined;
    if (e.kind === "hero") {
      label = new Text(e.def?.name ?? "", {
        fontFamily: "system-ui, sans-serif",
        fontSize: 17,
        fontWeight: "700",
        fill: 0xffffff,
        stroke: { color: 0x000000, width: 4, alpha: 0.65 },
      });
      label.anchor.set(0.5, 1);
      root.addChild(label);
    }
    this.entLayer.addChild(root);
    const v: View = { root, body, bodyScale: body.scale.x, shadow, ring, hpBg, hpFg, label, lastRatio: -1, lastTint: tint, kind: e.kind };
    // shadow sized once
    shadow.scale.set((e.radius * 2.3) / shadow.texture.width, (e.radius * 1.15) / shadow.texture.height);
    shadow.position.set(0, e.radius * 0.55);
    ring.scale.set((e.radius * 2.7) / ring.texture.width);
    ring.position.set(0, 0);
    return v;
  }

  private viewFor(e: Ent): View {
    let v = this.views.get(e.id);
    if (!v) {
      v = this.makeView(e);
      this.views.set(e.id, v);
    }
    return v;
  }

  private desiredZoom(): number {
    const w = this.app.screen.width || window.innerWidth;
    const h = this.app.screen.height || window.innerHeight;
    void w;
    return clamp(h / 1180, 0.55, 1.2);
  }

  screenToWorld(clientX: number, clientY: number): { x: number; y: number } {
    const rect = this.canvas?.getBoundingClientRect();
    if (!rect) return { x: this.camX, y: this.camY };
    const lx = ((clientX - rect.left) / rect.width) * this.app.screen.width;
    const ly = ((clientY - rect.top) / rect.height) * this.app.screen.height;
    return {
      x: this.camX + (lx - this.app.screen.width / 2) / this.zoom,
      y: this.camY + (ly - this.app.screen.height / 2) / this.zoom,
    };
  }

  private applyCamera(force = false): void {
    const w = this.app.screen.width,
      h = this.app.screen.height;
    if (!w || !h) return;
    this.zoom = this.desiredZoom();
    const vw = w / this.zoom,
      vh = h / this.zoom;
    const cx = vw >= WORLD ? WORLD / 2 : clamp(this.camX, vw / 2, WORLD - vw / 2);
    const cy = vh >= WORLD ? WORLD / 2 : clamp(this.camY, vh / 2, WORLD - vh / 2);
    const key = `${Math.round(cx)}|${Math.round(cy)}|${w}x${h}|${this.zoom.toFixed(3)}`;
    if (!force && key === this.lastCamKey) return;
    this.lastCamKey = key;
    this.worldLayer.scale.set(this.zoom);
    this.worldLayer.position.set(w / 2 - cx * this.zoom, h / 2 - cy * this.zoom);
  }

  setCamera(x: number, y: number): void {
    this.camX = x;
    this.camY = y;
  }

  camCenter(): { x: number; y: number } {
    return { x: this.camX, y: this.camY };
  }

  private visible(x: number, y: number, pad = 260): boolean {
    const w = this.app.screen.width,
      h = this.app.screen.height;
    const vw = w / this.zoom + pad * 2,
      vh = h / this.zoom + pad * 2;
    return Math.abs(x - this.camX) <= vw / 2 && Math.abs(y - this.camY) <= vh / 2;
  }

  renderBackdrop(): void {
    this.entLayer.visible = false;
    this.beamLayer.visible = false;
    this.fxLayer.visible = false;
    this.setCamera(WORLD / 2, WORLD / 2);
    this.applyCamera(true);
    this.render();
  }

  syncWorld(world: World, focus: Ent | undefined): void {
    this.entLayer.visible = true;
    this.beamLayer.visible = true;
    this.fxLayer.visible = true;
    if (focus) this.setCamera(focus.x, focus.y);
    this.applyCamera();
    const seen = new Set<number>();
    const handle = (e: Ent) => {
      const v = this.viewFor(e);
      // visibility: alive, or destroyed structures stay as wrecks, dead heroes hidden
      let show = e.alive;
      if (!e.alive && (e.kind === "turret" || e.kind === "core")) show = true;
      if (e.kind === "boss" && !e.alive) show = false;
      if (e.kind === "camp" && !e.alive) show = false;
      if (!show || !this.visible(e.x, e.y)) {
        v.root.visible = false;
        return;
      }
      seen.add(e.id);
      v.root.visible = true;
      v.root.position.set(e.x, e.y);
      if (e.kind === "hero" || e.kind === "minion" || e.kind === "drone") v.body.rotation = e.facing;
      else if (e.kind === "turret" || e.kind === "core") {
        const t = e.targetId >= 0 ? findEnt(world, e.targetId) : undefined;
        if (t && t.alive) v.body.rotation = Math.atan2(t.y - e.y, t.x - e.x);
      }
      // destroyed structures look wrecked
      if (!e.alive && (e.kind === "turret" || e.kind === "core")) {
        if (v.lastTint !== -2) {
          v.body.tint = 0x555f6e;
          v.body.alpha = 0.6;
          v.lastTint = -2;
        }
      }
      // hero states
      if (e.kind === "hero") {
        v.body.alpha = e.stealthT > 0 ? 0.35 : 1;
        const tint = e.throttled ? 0xff4444 : (e.def?.color ?? 0xffffff);
        if (v.lastTint !== tint && e.alive) {
          v.body.tint = tint;
          v.lastTint = tint;
        }
        v.ring.visible = true;
        const isPlayer = e.id === world.playerHeroId;
        const buffed = e.bossBuffT > 0 || e.shield > 0;
        v.ring.tint = isPlayer ? 0xfacc15 : buffed ? 0x67e8f9 : e.team === 0 ? 0x38bdf8 : 0xfb7185;
        const pulse = 1 + Math.sin(world.time * 6 + e.id) * 0.06;
        const rs = (e.radius * 2.7 * (isPlayer ? pulse : 1)) / v.ring.texture.width;
        if (Math.abs(v.ring.scale.x - rs) > 0.01) v.ring.scale.set(rs);
        if (v.label) {
          v.label.visible = true;
          v.label.position.set(0, -e.radius - 26);
        }
      } else if (e.kind === "core") {
        v.ring.visible = isInvulnerable(world, e);
        v.ring.tint = 0xe2e8f0;
      } else if (e.kind === "boss") {
        v.ring.visible = true;
        v.ring.tint = 0xfacc15;
        v.ring.alpha = 0.5 + Math.sin(world.time * 3) * 0.2;
      } else {
        v.ring.visible = false;
      }
      // hp bars
      const showHp = ((e.kind === "hero" || e.kind === "minion") && e.alive && e.hp < e.maxHp) || (e.kind === "hero" && e.alive);
      const ratio = e.maxHp > 0 ? clamp(e.hp / e.maxHp, 0, 1) : 0;
      v.hpBg.visible = showHp;
      v.hpFg.visible = showHp;
      if (showHp && Math.abs(ratio - v.lastRatio) > 0.004) {
        v.lastRatio = ratio;
        const bw = Math.max(28, e.radius * 1.9);
        v.hpBg.scale.set(bw, e.kind === "hero" ? 6 : 4.5);
        v.hpBg.position.set(-bw / 2, -e.radius - (e.kind === "hero" ? 22 : 12));
        v.hpBg.anchor.set(0, 0);
        v.hpFg.scale.set(bw * ratio, e.kind === "hero" ? 6 : 4.5);
        v.hpFg.position.copyFrom(v.hpBg.position);
        v.hpFg.tint =
          e.team === -1 ? 0xfacc15 : e.team === (world.playerHeroId >= 0 ? (findEnt(world, world.playerHeroId)?.team ?? 0) : 0) ? 0x22c55e : 0xef4444;
      }
    };
    for (const s of world.structures) handle(s);
    for (const c of world.camps) handle(c);
    handle(world.boss);
    for (const m of world.minions) if (m.alive || this.views.has(m.id)) handle(m);
    for (const d of world.drones) if (d.alive) handle(d);
    for (const t of world.traps) if (t.alive) handle(t);
    for (const h of world.heroes) handle(h);
    // prune unseen minion views
    for (const [id, v] of this.views) {
      const e = findEnt(world, id);
      if (!e || (e.kind === "minion" && !e.alive)) {
        v.root.destroy({ children: true });
        this.views.delete(id);
      }
    }
    // projectiles
    const activeProj = new Set<number>();
    for (const p of world.projectiles) {
      if (!p.alive) continue;
      activeProj.add(p.id);
      let s = this.projViews.get(p.id);
      if (!s) {
        s =
          this.projFree.pop() ??
          (() => {
            const sp = new Sprite(this.tex.proj);
            sp.anchor.set(0.5);
            this.fxLayer.addChild(sp);
            return sp;
          })();
        s.visible = true;
        this.projViews.set(p.id, s);
      }
      if (!this.visible(p.x, p.y, 80)) {
        s.visible = false;
        continue;
      }
      s.visible = true;
      s.position.set(p.x, p.y);
      s.rotation = p.facing;
      const src = findEnt(world, p.sourceId);
      const col =
        p.projKind === "mortar" ? 0xffa640 : src?.kind === "hero" ? (src.def?.color ?? 0xffffff) : p.team === 0 ? 0x7dd3fc : p.team === 1 ? 0xfda4af : 0xfacc15;
      if (s.tint !== col) s.tint = col;
      const base = p.projKind === "mortar" ? 2.6 : p.projKind === "bolt" ? 1.5 : 1.1;
      s.scale.set(base * 1.5, base);
      s.alpha = p.projKind === "mortar" ? 0.9 : 1;
    }
    for (const [id, s] of [...this.projViews]) {
      if (!activeProj.has(id)) {
        s.visible = false;
        this.projFree.push(s);
        this.projViews.delete(id);
      }
    }
  }

  private spawnParticle(x: number, y: number, color: number, speed: number, life: number, size: number, grav = 0): void {
    if (this.particles.length >= Math.round(420 * this.particleMult)) return;
    const p =
      this.particleFree.pop() ??
      (this.particles.length < 420
        ? (() => {
            const s = new Sprite(this.tex.dot);
            s.anchor.set(0.5);
            this.fxLayer.addChild(s);
            return { s, vx: 0, vy: 0, life: 0, max: 1, size: 8, grav: 0 } as Particle;
          })()
        : undefined);
    if (!p) return;
    const ang = Math.random() * Math.PI * 2;
    const sp = speed * (0.3 + Math.random() * 0.7);
    p.vx = Math.cos(ang) * sp;
    p.vy = Math.sin(ang) * sp - (grav ? 60 : 0);
    p.life = life * (0.6 + Math.random() * 0.6);
    p.max = p.life;
    p.size = size * (0.6 + Math.random() * 0.8) * (0.6 + this.particleMult * 0.4);
    p.grav = grav;
    p.s.visible = true;
    p.s.position.set(x, y);
    p.s.tint = color;
    p.s.alpha = 1;
    p.s.scale.set(p.size / p.s.texture.width);
    this.particles.push(p);
  }

  private spawnRing(x: number, y: number, color: number, toRadius: number, life = 0.35): void {
    const r =
      this.ringFree.pop() ??
      (this.rings.length < 48
        ? (() => {
            const s = new Sprite(this.tex.ring);
            s.anchor.set(0.5);
            this.fxLayer.addChild(s);
            return { s, life: 0, max: 1, from: 10, to: 100 } as RingFx;
          })()
        : undefined);
    if (!r) return;
    r.life = life;
    r.max = life;
    r.from = Math.max(14, toRadius * 0.25);
    r.to = toRadius;
    r.s.visible = true;
    r.s.position.set(x, y);
    r.s.tint = color;
    r.s.alpha = 0.9;
    r.s.scale.set(r.from / r.s.texture.width);
    this.rings.push(r);
  }

  private spawnText(x: number, y: number, text: string, color: number): void {
    const f =
      this.textFree.pop() ??
      (this.texts.length < 24
        ? (() => {
            const t = new Text("", {
              fontFamily: "system-ui, sans-serif",
              fontSize: 21,
              fontWeight: "800",
              fill: 0xffffff,
              stroke: { color: 0x000000, width: 5, alpha: 0.7 },
            });
            t.anchor.set(0.5);
            this.fxLayer.addChild(t);
            return { t, life: 0, max: 0.8, vy: -70 } as TextFx;
          })()
        : undefined);
    if (!f) return;
    f.t.text = text;
    f.t.style.fill = color;
    f.life = 0.75;
    f.max = 0.75;
    f.t.visible = true;
    f.t.position.set(x + (Math.random() - 0.5) * 24, y);
    f.t.alpha = 1;
    this.texts.push(f);
  }

  consumeEvents(events: GameEvent[]): void {
    for (const ev of events) {
      const cx = this.camX,
        cy = this.camY;
      const near = Math.abs(ev.x - cx) < 1500 && Math.abs(ev.y - cy) < 1500;
      switch (ev.type) {
        case "cast": {
          if (!near) break;
          const b = this.beamFree.pop();
          if (b && ev.kind === "beam" && ev.x2 !== undefined && ev.y2 !== undefined) {
            b.life = 0.18;
            b.max = 0.18;
            b.g.visible = true;
            b.g.clear();
            b.g
              .moveTo(ev.x, ev.y)
              .lineTo(ev.x2, ev.y2)
              .stroke({ width: (ev.radius ?? 46) * 2, color: ev.color ?? 0xffffff, alpha: 0.35, cap: "round" });
            b.g
              .moveTo(ev.x, ev.y)
              .lineTo(ev.x2, ev.y2)
              .stroke({ width: Math.max(6, (ev.radius ?? 46) * 0.7), color: 0xffffff, alpha: 0.85, cap: "round" });
            this.beams.push(b);
          }
          if (ev.radius && ev.radius > 0) this.spawnRing(ev.x2 ?? ev.x, ev.y2 ?? ev.y, ev.color ?? 0xffffff, ev.radius, 0.4);
          const n = Math.round(4 * this.particleMult);
          for (let i = 0; i < n; i++) this.spawnParticle(ev.x, ev.y, ev.color ?? 0xffffff, 130, 0.35, 12);
          break;
        }
        case "explosion": {
          if (!near) break;
          this.spawnRing(ev.x, ev.y, ev.color ?? 0xffa640, Math.max(40, ev.radius ?? 120), 0.4);
          const n = Math.round(12 * this.particleMult);
          for (let i = 0; i < n; i++) this.spawnParticle(ev.x, ev.y, ev.color ?? 0xffa640, 260, 0.5, 16, 180);
          break;
        }
        case "melee":
          if (near) for (let i = 0; i < 2; i++) this.spawnParticle(ev.x, ev.y, 0xffffff, 120, 0.25, 10);
          break;
        case "hit":
          if (near && ev.amount !== undefined && ev.amount >= 30)
            this.spawnText(ev.x, ev.y - 10, String(Math.round(ev.amount)), ev.team === 0 ? 0x7dd3fc : 0xfda4af);
          break;
        case "death": {
          if (!near) break;
          const n = Math.round(14 * this.particleMult);
          for (let i = 0; i < n; i++) this.spawnParticle(ev.x, ev.y, ev.color ?? 0xffffff, 240, 0.6, 15, 200);
          this.spawnRing(ev.x, ev.y, ev.color ?? 0xffffff, (ev.radius ?? 30) * 1.8, 0.45);
          break;
        }
        case "heal":
          if (near) for (let i = 0; i < 4; i++) this.spawnParticle(ev.x + (Math.random() - 0.5) * 30, ev.y, 0x34d399, 40, 0.7, 13);
          break;
        case "levelup":
          if (near) {
            this.spawnRing(ev.x, ev.y, 0xfacc15, 110, 0.55);
            for (let i = 0; i < 8; i++) this.spawnParticle(ev.x, ev.y, 0xfacc15, 170, 0.7, 13);
          }
          break;
        case "respawn":
          if (near) this.spawnRing(ev.x, ev.y, 0x67e8f9, 90, 0.5);
          break;
        default:
          break;
      }
    }
  }

  updateFx(dt: number): void {
    for (let i = this.particles.length - 1; i >= 0; i--) {
      const p = this.particles[i];
      p.life -= dt;
      if (p.life <= 0) {
        p.s.visible = false;
        this.particles.splice(i, 1);
        this.particleFree.push(p);
        continue;
      }
      p.vy += p.grav * dt;
      p.s.position.x += p.vx * dt;
      p.s.position.y += p.vy * dt;
      p.s.alpha = clamp(p.life / p.max, 0, 1);
    }
    for (let i = this.rings.length - 1; i >= 0; i--) {
      const r = this.rings[i];
      r.life -= dt;
      if (r.life <= 0) {
        r.s.visible = false;
        this.rings.splice(i, 1);
        this.ringFree.push(r);
        continue;
      }
      const f = 1 - r.life / r.max;
      const rad = r.from + (r.to - r.from) * f;
      r.s.scale.set(rad / r.s.texture.width);
      r.s.alpha = 0.9 * (1 - f);
    }
    for (let i = this.beams.length - 1; i >= 0; i--) {
      const b = this.beams[i];
      b.life -= dt;
      if (b.life <= 0) {
        b.g.visible = false;
        this.beams.splice(i, 1);
        this.beamFree.push(b);
        continue;
      }
      b.g.alpha = clamp(b.life / b.max, 0, 1);
    }
    for (let i = this.texts.length - 1; i >= 0; i--) {
      const t = this.texts[i];
      t.life -= dt;
      if (t.life <= 0) {
        t.t.visible = false;
        this.texts.splice(i, 1);
        this.textFree.push(t);
        continue;
      }
      t.t.position.y += t.vy * dt;
      t.t.alpha = clamp(t.life / t.max, 0, 1);
    }
  }

  render(): void {
    this.app.renderer.render({ container: this.app.stage });
  }

  screenSize(): { w: number; h: number } {
    return { w: this.app.screen.width, h: this.app.screen.height };
  }
}

export { clamp as _clampRenderer };
