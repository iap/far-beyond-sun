import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PROTOCOL_VERSION } from "@far-beyond-the-sun/engine";

/**
 * main.ts drives the real Ui, RoomClient and platform adapter against globals,
 * so this test stubs the platform (pause listener), WebSocket and a minimal
 * DOM built from index.html, then imports main.ts fresh per test.
 */
const platformMock = vi.hoisted(() => ({
  listeners: new Set<(paused: boolean) => void>(),
  init: () => Promise.resolve(),
  ready: () => {},
  player: () => ({ signedIn: false }),
  onPause: (listener: (paused: boolean) => void) => {
    platformMock.listeners.add(listener);
    return () => platformMock.listeners.delete(listener);
  },
  onMute: () => () => {},
  setPaused: (paused: boolean) => {
    for (const listener of platformMock.listeners) listener(paused);
  },
  reset: () => platformMock.listeners.clear(),
}));

vi.mock("@far-beyond-the-sun/opengame", () => ({ createPlatform: () => platformMock }));

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  static readonly OPEN = 1;

  readyState = 0;
  readonly sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;

  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
  }

  simulateMessage(data: unknown): void {
    this.onmessage?.({ data: JSON.stringify(data) });
  }
}

type Listener = (event: unknown) => void;

class FakeElement {
  textContent = "";
  hidden = false;
  disabled = false;
  value = "";
  open = false;
  scrollTop = 0;
  scrollHeight = 0;
  readonly dataset: Record<string, string> = {};
  readonly attributes: Record<string, string> = {};
  readonly style: Record<string, string> = {};
  readonly children: FakeElement[] = [];
  readonly listeners = new Map<string, Array<{ fn: Listener; signal?: AbortSignal }>>();
  parent: FakeElement | null = null;

  constructor(readonly tag: string = "div") {}

  addEventListener(type: string, fn: Listener, options?: { signal?: AbortSignal }): void {
    const list = this.listeners.get(type) ?? [];
    list.push({ fn, signal: options?.signal });
    this.listeners.set(type, list);
  }

  setAttribute(name: string, value: string): void {
    this.attributes[name] = value;
  }

  dispatch(type: string, event: unknown = {}): void {
    for (const { fn, signal } of this.listeners.get(type) ?? []) if (!signal?.aborted) fn(event);
  }

  append(...nodes: FakeElement[]): void {
    for (const node of nodes) {
      node.parent = this;
      this.children.push(node);
    }
  }

  replaceChildren(...nodes: FakeElement[]): void {
    for (const child of this.children) child.parent = null;
    this.children.length = 0;
    this.append(...nodes);
  }

  remove(): void {
    if (!this.parent) return;
    const index = this.parent.children.indexOf(this);
    if (index >= 0) this.parent.children.splice(index, 1);
    this.parent = null;
  }

  get childElementCount(): number {
    return this.children.length;
  }

  get firstElementChild(): FakeElement | undefined {
    return this.children[0];
  }

  focus(): void {}

  blur(): void {}

  showModal(): void {
    this.open = true;
  }

  close(): void {
    this.open = false;
  }
}

const PAGE_IDS = [...readFileSync(new URL("../index.html", import.meta.url), "utf8").matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]);

const CHARACTER = { id: "c_1", name: "Wanderer-1", archetype: "spark", level: 1, xp: 0, items: [], stats: { hp: 100, damage: 10, speed: 220 } };

let elements: Map<string, FakeElement>;

const el = (id: string): FakeElement => elements.get(`#${id}`)!;

async function boot(): Promise<FakeWebSocket> {
  vi.resetModules();
  FakeWebSocket.instances = [];
  platformMock.reset();
  elements = new Map(PAGE_IDS.map((id) => [`#${id}`, new FakeElement()]));
  elements.get("#play")!.disabled = true;
  const document = {
    querySelector: (selector: string) => elements.get(selector) ?? null,
    createElement: (tag: string) => new FakeElement(tag),
    addEventListener: () => {},
    activeElement: null as FakeElement | null,
    visibilityState: "visible",
  };
  const window = {
    addEventListener: () => {},
    removeEventListener: () => {},
    devicePixelRatio: 1,
    innerWidth: 800,
    innerHeight: 600,
  };
  vi.stubGlobal("document", document);
  vi.stubGlobal("window", window);
  vi.stubGlobal("location", { search: "", protocol: "http:", hostname: "localhost" });
  vi.stubGlobal("WebSocket", FakeWebSocket);
  vi.stubGlobal("requestAnimationFrame", () => 1);
  vi.stubGlobal("cancelAnimationFrame", () => {});
  vi.stubGlobal(
    "Option",
    class {
      constructor(
        readonly text: string,
        readonly value: string,
      ) {}
    },
  );
  await import("../src/main");
  return FakeWebSocket.instances[0];
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("host pause around the title and result dialogs", () => {
  it("opens the pause dialog when Play leaves a host-paused title screen", async () => {
    await boot();
    platformMock.setPaused(true);
    // Still on the title: openPause is blocked, so the host pause is stored.
    expect(el("pause").open).toBe(false);
    expect(el("title").hidden).toBe(false);

    el("play").dispatch("click");
    expect(el("title").hidden).toBe(true);
    expect(el("pause").open).toBe(true);
    expect(el("pause-detail").textContent).toBe("Paused by the host. The world keeps running.");
  });

  it("opens the pause dialog when Continue closes the result dialog while host-paused", async () => {
    const ws = await boot();
    el("play").dispatch("click"); // enter the game: a result only shows in play
    ws.simulateMessage({ v: PROTOCOL_VERSION, t: "result", activity: "spar", won: true, xp: 10, score: 3, character: CHARACTER });
    expect(el("result").open).toBe(true);

    platformMock.setPaused(true);
    expect(el("pause").open).toBe(false); // openPause is blocked by the result dialog

    el("continue").dispatch("click");
    expect(el("result").open).toBe(false);
    expect(el("pause").open).toBe(true);
    expect(el("pause-detail").textContent).toBe("Paused by the host. The world keeps running.");
  });

  it("opens the pause dialog when the result dialog fires its close event while host-paused", async () => {
    const ws = await boot();
    el("play").dispatch("click"); // enter the game: a result only shows in play
    ws.simulateMessage({ v: PROTOCOL_VERSION, t: "result", activity: "spar", won: true, xp: 10, score: 3, character: CHARACTER });
    platformMock.setPaused(true);
    expect(el("pause").open).toBe(false);

    el("result").close();
    el("result").dispatch("close");
    expect(el("pause").open).toBe(true);
  });
});
