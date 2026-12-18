import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatClock, isFatalStatus, Ui } from "../src/ui";

describe("formatClock", () => {
  it("formats m:ss with a fixed two-digit second", () => {
    expect(formatClock(0)).toBe("0:00");
    expect(formatClock(9)).toBe("0:09");
    expect(formatClock(84)).toBe("1:24");
    expect(formatClock(599.2)).toBe("10:00"); // ceil: the last partial second shows
    expect(formatClock(3599)).toBe("59:59");
  });

  it("never shows negative time", () => {
    expect(formatClock(-5)).toBe("0:00");
  });
});

/**
 * A minimal DOM: the client has no jsdom, so each element the page declares is
 * a plain object with the handful of members the Ui actually touches. Ids come
 * from index.html itself, so a renamed or removed element fails here too.
 */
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
  focusCount = 0;

  constructor(readonly tag: string = "div") {}

  /** Markup from the server must never be parsed: only textContent is allowed. */
  set innerHTML(_value: string) {
    throw new Error("innerHTML assigned: untrusted text must go through textContent");
  }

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

  focus(): void {
    this.focusCount += 1;
  }

  blur(): void {}

  close(): void {
    this.open = false;
  }
}

const PAGE_IDS = [...readFileSync(new URL("../index.html", import.meta.url), "utf8").matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]);

function fakeDom() {
  const elements = new Map<string, FakeElement>();
  for (const id of PAGE_IDS) elements.set(`#${id}`, new FakeElement());
  elements.get("#play")!.disabled = true; // the markup ships Play disabled
  return {
    elements,
    document: {
      querySelector: (selector: string) => elements.get(selector) ?? null,
      createElement: (tag: string) => new FakeElement(tag),
      activeElement: null as FakeElement | null,
    },
  };
}

let dom: ReturnType<typeof fakeDom>;
let intents: ReturnType<typeof makeIntents>;
let ui: Ui;

const el = (id: string): FakeElement => dom.elements.get(`#${id}`)!;

function makeIntents() {
  return {
    play: vi.fn<() => void>(),
    retry: vi.fn<() => void>(),
    invite: vi.fn<(target: string) => void>(),
    launch: vi.fn<(activity: "spar" | "dungeon") => void>(),
    accept: vi.fn<(from: string) => void>(),
    decline: vi.fn<(from: string) => void>(),
    chat: vi.fn<(text: string) => void>(),
    resume: vi.fn<() => void>(),
    toggleHud: vi.fn<() => void>(),
    dismissResult: vi.fn<() => void>(),
  };
}

beforeEach(() => {
  dom = fakeDom();
  vi.stubGlobal("document", dom.document);
  intents = makeIntents();
  ui = new Ui(intents);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("hub chat", () => {
  it("shows in the hub and activity, never on the title", () => {
    expect(el("chat").hidden).toBe(true); // constructed on the title screen
    ui.setScreen("hub");
    expect(el("chat").hidden).toBe(false);
    ui.setScreen("activity");
    expect(el("chat").hidden).toBe(false);
    ui.setScreen("title");
    expect(el("chat").hidden).toBe(true);
  });

  it("sends the trimmed text on Enter and clears the field", () => {
    el("chat-input").value = "  hello  ";
    el("chat-input").dispatch("keydown", { key: "Enter", preventDefault: vi.fn() });
    expect(intents.chat).toHaveBeenCalledWith("hello");
    expect(el("chat-input").value).toBe("");
  });

  it("sends nothing for an empty field", () => {
    el("chat-input").value = "   ";
    el("chat-input").dispatch("keydown", { key: "Enter", preventDefault: vi.fn() });
    expect(intents.chat).not.toHaveBeenCalled();
  });

  it("renders a server line as text, never as markup", () => {
    ui.addChat({ from: "p_2", text: "<img src=x onerror=alert(1)>", tick: 1 }, "p_1");
    const line = el("chat-log").children[0];
    expect(line.textContent).toBe("p_2: <img src=x onerror=alert(1)>");
    expect(line.children).toHaveLength(0); // textContent created no elements
    expect(line.dataset.self).toBeUndefined();
  });

  it("marks the local player's own line", () => {
    ui.addChat({ from: "p_1", text: "hi", tick: 1 }, "p_1");
    expect(el("chat-log").children[0].dataset.self).toBe("true");
  });

  it("keeps only the newest lines", () => {
    for (let i = 0; i < 55; i += 1) ui.addChat({ from: "p_1", text: `line ${i}`, tick: i }, "p_1");
    expect(el("chat-log").childElementCount).toBe(50);
    expect(el("chat-log").firstElementChild?.textContent).toBe("p_1: line 5");
  });

  it("clears the log for a new room", () => {
    ui.addChat({ from: "p_1", text: "old", tick: 1 }, "p_1");
    ui.clearChat();
    expect(el("chat-log").childElementCount).toBe(0);
  });
});

describe("group roster", () => {
  it("shows the local player's group in the hub", () => {
    ui.setScreen("hub");
    ui.setGroup([["p_3"], ["p_1", "p_2"]], "p_2");
    expect(el("group-info").hidden).toBe(false);
    expect(el("group-info").textContent).toBe("Group: p_1, p_2");
  });

  it("clears when the group disbands", () => {
    ui.setScreen("hub");
    ui.setGroup([["p_1", "p_2"]], "p_2");
    expect(el("group-info").hidden).toBe(false);
    ui.setGroup([], "p_2");
    expect(el("group-info").hidden).toBe(true);
    expect(el("group-info").textContent).toBe("");
  });

  it("stays hidden for a player who is not grouped, and outside the hub", () => {
    ui.setScreen("hub");
    ui.setGroup([["p_1", "p_2"]], "p_3");
    expect(el("group-info").hidden).toBe(true);
    ui.setGroup([["p_1", "p_2"]], "p_1");
    expect(el("group-info").hidden).toBe(false);
    ui.setScreen("activity");
    expect(el("group-info").hidden).toBe(true);
  });
});

describe("objective strip", () => {
  it("renders the formatted line and hides it when there is none", () => {
    ui.setObjective({ mode: "Spar", clock: "1:24", detail: "Hold the beacon · holding" });
    expect(el("hud-objective").hidden).toBe(false);
    expect(el("objective-mode").textContent).toBe("Spar");
    expect(el("objective-clock").textContent).toBe("1:24");
    expect(el("objective-detail").textContent).toBe("Hold the beacon · holding");
    ui.setObjective(undefined);
    expect(el("hud-objective").hidden).toBe(true);
  });
});

describe("health meter", () => {
  it("exposes the value as a progressbar, not a live region", () => {
    ui.setScreen("activity");
    ui.setHp({ hp: 60, maxHp: 120 });
    expect(el("hp").hidden).toBe(false);
    expect(el("hp").attributes["aria-valuemax"]).toBe("120");
    expect(el("hp").attributes["aria-valuenow"]).toBe("60");
    expect(el("hp").attributes["aria-valuetext"]).toBe("60 of 120 health");
    expect(el("hp-text").textContent).toBe("60 / 120");
  });
});

describe("invite buttons", () => {
  it("names the inviter in each button's accessible label", () => {
    ui.setScreen("hub");
    ui.setInvites([{ from: "p_2", to: "p_1" }], "p_1");
    const [accept, decline] = el("invites").children[0].children.slice(1);
    expect(accept.attributes["aria-label"]).toBe("Accept invite from p_2");
    expect(decline.attributes["aria-label"]).toBe("Decline invite from p_2");
  });
});

describe("teardown", () => {
  it("dispose removes its listeners (hot reload)", () => {
    el("play").dispatch("click");
    expect(intents.play).toHaveBeenCalledTimes(1);
    ui.dispose();
    el("play").dispatch("click");
    expect(intents.play).toHaveBeenCalledTimes(1);
  });
});

describe("Play gate", () => {
  it("keeps Play disabled for a fatal status even when the world is enterable", () => {
    ui.setTitleStatus("connected", true);
    expect(el("play").disabled).toBe(false);
    ui.setTitleStatus("protocol mismatch", true);
    expect(el("play").disabled).toBe(true);
    ui.setTitleStatus("error: session_replaced", true);
    expect(el("play").disabled).toBe(true);
  });

  it("focuses Play only on the transition into being enterable", () => {
    ui.setTitleStatus("connecting…", false);
    expect(el("play").disabled).toBe(true);
    expect(el("play").focusCount).toBe(0);
    ui.setTitleStatus("connected", true);
    expect(el("play").disabled).toBe(false);
    expect(el("play").focusCount).toBe(1);
    ui.setTitleStatus("connected", true); // same state again: no focus steal
    expect(el("play").focusCount).toBe(1);
  });

  it("names the statuses that block entry", () => {
    expect(isFatalStatus("protocol mismatch")).toBe(true);
    expect(isFatalStatus("error: session_replaced")).toBe(true);
    expect(isFatalStatus("misconfigured: VITE_WS_URL was not set at build time")).toBe(true);
    expect(isFatalStatus("connected")).toBe(false);
    expect(isFatalStatus("reconnecting…")).toBe(false);
  });
});
