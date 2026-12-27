import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  NON_RETRYABLE_ERROR_CODES,
  PAUSE_DETAIL,
  TRANSIENT_ERROR_CODES,
  Ui,
  chatAuthor,
  errorCode,
  groupLabel,
  isDisconnectStatus,
  isFatalStatus,
  isRetryableStatus,
} from "../src/ui";

describe("chatAuthor", () => {
  it("marks your own lines and leaves other players' ids alone", () => {
    expect(chatAuthor("p_2", "p_1")).toBe("p_2");
    expect(chatAuthor("p_1", "p_1")).toBe("you");
    expect(chatAuthor("p_1", undefined)).toBe("p_1");
  });
});

describe("groupLabel", () => {
  it("names your group by its other members, sorted", () => {
    expect(groupLabel([["bot_1", "p_1"]], "p_1")).toBe("Group: bot_1");
    expect(groupLabel([["p_2", "p_1", "bot_1"]], "p_1")).toBe("Group: bot_1, p_2");
  });

  it("is undefined when you are not grouped", () => {
    expect(groupLabel([], "p_1")).toBeUndefined();
    expect(groupLabel([["bot_1", "p_2"]], "p_1")).toBeUndefined();
    expect(groupLabel([["p_1"]], "p_1")).toBeUndefined(); // a group of one is no group
    expect(groupLabel([["bot_1", "p_1"]], undefined)).toBeUndefined();
  });

  it("finds the one group that holds you among several", () => {
    expect(
      groupLabel(
        [
          ["p_2", "p_3"],
          ["bot_1", "p_1"],
        ],
        "p_1",
      ),
    ).toBe("Group: bot_1");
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

  showModal(): void {
    this.open = true;
  }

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
    enter: vi.fn<() => void>(),
    returnToHub: vi.fn<() => void>(),
    accept: vi.fn<(from: string) => void>(),
    decline: vi.fn<(from: string) => void>(),
    chat: vi.fn<(text: string) => void>(),
    resume: vi.fn<() => void>(),
    toggleHud: vi.fn<() => void>(),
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
  it("shows in the hub and the field, never on the title", () => {
    expect(el("chat").hidden).toBe(true); // constructed on the title screen
    ui.setScreen("hub");
    expect(el("chat").hidden).toBe(false);
    ui.setScreen("area");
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
    // The field line builds author/text spans (styled .from author); the fake
    // textContent field does not concat children, so assert the spans: the
    // payload is a text node value, never parsed markup.
    expect(line.children[0].textContent).toBe("p_2");
    expect(line.children[1].textContent).toBe("<img src=x onerror=alert(1)>");
    expect(line.children).toHaveLength(2); // two spans, both text-only: no element was parsed from the payload
    expect(line.dataset.self).toBeUndefined();
  });

  it("marks the local player's own line", () => {
    ui.addChat({ from: "p_1", text: "hi", tick: 1 }, "p_1");
    expect(el("chat-log").children[0].dataset.self).toBe("true");
  });

  it("keeps only the newest lines", () => {
    for (let i = 0; i < 85; i += 1) ui.addChat({ from: "p_1", text: `line ${i}`, tick: i }, "p_1");
    expect(el("chat-log").childElementCount).toBe(80); // HEAD CHAT_LOG_LINES (the field line keeps a taller scrollback than the activity line's 50)
    expect(el("chat-log").firstElementChild?.children[1].textContent).toBe("line 5"); // spans: [author, text]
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
    expect(el("group-info").textContent).toBe("Group: p_1"); // HEAD groupLabel names the OTHER members (its pure tests pin this)
  });

  it("clears when the group disbands", () => {
    ui.setScreen("hub");
    ui.setGroup([["p_1", "p_2"]], "p_2");
    expect(el("group-info").hidden).toBe(false);
    ui.setGroup([], "p_2");
    expect(el("group-info").hidden).toBe(true);
    expect(el("group-info").textContent).toBe("");
  });

  it("stays hidden for a player who is not grouped, and is carried by the hub bar outside the hub", () => {
    ui.setScreen("hub");
    ui.setGroup([["p_1", "p_2"]], "p_3");
    expect(el("group-info").hidden).toBe(true);
    ui.setGroup([["p_1", "p_2"]], "p_1");
    expect(el("group-info").hidden).toBe(false);
    ui.setScreen("area");
    // HEAD: the label itself stays set (the group follows you into the field),
    // but the hub bar that carries it is hidden off the hub screen.
    expect(el("group-info").hidden).toBe(false);
    expect(el("bar").hidden).toBe(true);
  });
});

describe("health meter", () => {
  it("exposes the value as a progressbar, not a live region", () => {
    ui.setScreen("area");
    ui.setHp({ hp: 60, maxHp: 120 });
    expect(el("hp").hidden).toBe(false);
    expect(el("hp").attributes["aria-valuemax"]).toBe("120");
    expect(el("hp").attributes["aria-valuenow"]).toBe("60");
    expect(el("hp").attributes["aria-valuetext"]).toBe("60 of 120 health");
    expect(el("hp-text").textContent).toBe("60 / 120");
  });
});

describe("xp toast and the HUD setting", () => {
  it("suppresses toasts while HUD is off and hides a visible toast when toggled off", () => {
    ui.showXp("+25 xp");
    expect(el("xp-toast").hidden).toBe(false); // HUD defaults on
    ui.toggleHud(); // off
    expect(el("xp-toast").hidden).toBe(true);
    ui.showXp("+25 xp");
    expect(el("xp-toast").hidden).toBe(true); // suppressed while off
    ui.toggleHud(); // on again
    ui.showXp("+25 xp");
    expect(el("xp-toast").hidden).toBe(false);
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

  it("keeps Play enabled for transient error codes and disables it for fatal ones", () => {
    ui.setTitleStatus("connected", true);
    expect(el("play").disabled).toBe(false);
    for (const code of TRANSIENT_ERROR_CODES) {
      ui.setTitleStatus(`error: ${code}`, true);
      expect(isFatalStatus(`error: ${code}`)).toBe(false);
      expect(el("play").disabled).toBe(false);
      expect(el("retry").hidden).toBe(true);
    }
    for (const code of ["version", "origin", "invalid_token", "token_expired", "server_outdated", "session_replaced", "some_future_code"]) {
      ui.setTitleStatus(`error: ${code}`, true);
      expect(isFatalStatus(`error: ${code}`)).toBe(true);
      expect(el("play").disabled).toBe(true);
    }
  });
});

describe("error classification", () => {
  it("extracts the code from an error status only", () => {
    expect(errorCode("error: session_replaced")).toBe("session_replaced");
    expect(errorCode("error:bad_json")).toBe("bad_json");
    expect(errorCode("error:")).toBeUndefined();
    expect(errorCode("connected")).toBeUndefined();
    expect(errorCode("reconnecting…")).toBeUndefined();
  });

  it("lists the transient and non-retryable codes and fails closed on unknown codes", () => {
    expect(TRANSIENT_ERROR_CODES).toEqual([
      "bad_json",
      "bad_message",
      "hello_timeout",
      "not_authenticated",
      "already_authenticated",
      "room_full",
      "bad_input",
      "internal",
    ]);
    expect(NON_RETRYABLE_ERROR_CODES).toEqual(["session_replaced", "server_outdated"]);
    expect(isFatalStatus("error: version")).toBe(true);
    expect(isFatalStatus("error: origin")).toBe(true);
    expect(isFatalStatus("error: invalid_token")).toBe(true);
    expect(isFatalStatus("error: token_expired")).toBe(true);
    expect(isFatalStatus("error: server_outdated")).toBe(true);
    // Unknown codes are fatal (fail closed) and retryable; the protocol adds
    // error codes without bumping PROTOCOL_VERSION.
    expect(isFatalStatus("error: some_future_code")).toBe(true);
    expect(isRetryableStatus("error: some_future_code")).toBe(true);
  });

  it("only retries fatal states a reload could fix", () => {
    expect(isRetryableStatus("protocol mismatch")).toBe(true);
    expect(isRetryableStatus("misconfigured: VITE_WS_URL was not set at build time")).toBe(true);
    expect(isRetryableStatus("error: version")).toBe(true);
    expect(isRetryableStatus("error: server_outdated")).toBe(false);
    expect(isRetryableStatus("error: session_replaced")).toBe(false);
    expect(isRetryableStatus("error: bad_json")).toBe(false);
    expect(isRetryableStatus("connected")).toBe(false);
  });

  it("names disconnect statuses", () => {
    expect(isDisconnectStatus("connection error")).toBe(true);
    expect(isDisconnectStatus("reconnecting…")).toBe(true);
    expect(isDisconnectStatus("reconnecting...")).toBe(true);
    expect(isDisconnectStatus("connected")).toBe(false);
    expect(isDisconnectStatus("error: session_replaced")).toBe(false);
  });

  it("hides Retry for non-retryable fatal codes and shows it for the rest", () => {
    ui.setTitleStatus("error: session_replaced", true);
    expect(el("retry").hidden).toBe(true);
    expect(el("play").disabled).toBe(true);
    ui.setTitleStatus("error: server_outdated", true);
    expect(el("retry").hidden).toBe(true);
    expect(el("play").disabled).toBe(true);
    ui.setTitleStatus("error: version", true);
    expect(el("retry").hidden).toBe(false);
    expect(el("play").disabled).toBe(true);
    ui.setTitleStatus("error: bad_json", true);
    expect(el("retry").hidden).toBe(true);
    expect(el("play").disabled).toBe(false);
  });
});

describe("session replaced and pause dialog", () => {
  it("shows and hides the session_replaced banner", () => {
    expect(el("session-banner").hidden).toBe(true);
    ui.setSessionReplaced(true);
    expect(el("session-banner").hidden).toBe(false);
    ui.setSessionReplaced(false);
    expect(el("session-banner").hidden).toBe(true);
  });

  it("does not open pause while the title is showing", () => {
    ui.openPause();
    expect(el("pause").open).toBe(false);
    ui.setScreen("hub");
    ui.openPause();
    expect(el("pause").open).toBe(true);
  });

  it("blocks cancel (Escape) only while locked", () => {
    const cancel = () => {
      const event = {
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
      };
      el("pause").dispatch("cancel", event);
      return event.defaultPrevented;
    };
    expect(cancel()).toBe(false);
    ui.setPauseLocked(true);
    expect(cancel()).toBe(true);
    ui.setPauseLocked(false);
    expect(cancel()).toBe(false);
  });

  it("writes the pause note and restores the default sentence", () => {
    expect(el("pause-detail").textContent).toBe(PAUSE_DETAIL);
    ui.setPauseMessage("Paused by the host.");
    expect(el("pause-detail").textContent).toBe("Paused by the host.");
    ui.setPauseMessage(PAUSE_DETAIL);
    expect(el("pause-detail").textContent).toBe("The world keeps running.");
  });
});
