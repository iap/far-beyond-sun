/**
 * The client's DOM layer: one place that writes the page, driven by game state
 * (never the other way round). `main.ts` owns the rules and calls in here; the
 * intents below are the only things UI events can ask for.
 */
import type { PlayerId } from "@far-beyond-the-sun/engine";
import type { ActivityResult, ChatMessage } from "./net";

export interface UiIntents {
  play(): void;
  retry(): void;
  invite(target: string): void;
  launch(activity: "spar" | "dungeon"): void;
  accept(from: PlayerId): void;
  decline(from: PlayerId): void;
  chat(text: string): void;
  resume(): void;
  toggleHud(): void;
  dismissResult(): void;
}

export type Screen = "title" | "hub" | "activity";

/** Bound the scrollback: the server keeps 50 lines, the UI a few more for live traffic. */
export const CHAT_LOG_LINES = 80;

/** Who to print before a chat line: your own messages read as "you". */
export function chatAuthor(from: PlayerId, me: PlayerId | undefined): string {
  return from === me ? "you" : from;
}

/** The group you are in, named by its other members; undefined when you are not grouped. */
export function groupLabel(groups: PlayerId[][], me: PlayerId | undefined): string | undefined {
  if (!me) return undefined;
  for (const group of groups) {
    if (!group.includes(me)) continue;
    const others = group.filter((id) => id !== me).sort();
    return others.length > 0 ? `Group: ${others.join(", ")}` : undefined;
  }
  return undefined;
}

const qs = <T extends Element>(selector: string): T => document.querySelector<T>(selector)!;

const SETTINGS_KEY = "far-beyond-the-sun-settings";

/** Versioned, sanitised: a bad stored value falls back to the default, never throws. */
function loadHudSetting(): boolean {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    const value: unknown = raw ? JSON.parse(raw) : undefined;
    if (typeof value === "object" && value !== null && typeof (value as { hud?: unknown }).hud === "boolean") {
      return (value as { hud: boolean }).hud;
    }
  } catch {
    // Sandboxed frames throw on access; default is fine.
  }
  return true;
}

function saveHudSetting(hud: boolean): void {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ v: 1, hud }));
  } catch {
    // Not persisted (sandboxed storage); the toggle still works for the page.
  }
}

/** m:ss, fixed width so the HUD never shifts. */
export function formatClock(seconds: number): string {
  const whole = Math.max(0, Math.ceil(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

export class Ui {
  private readonly title = qs<HTMLElement>("#title");
  private readonly titleStatus = qs<HTMLElement>("#title-status");
  private readonly playButton = qs<HTMLButtonElement>("#play");
  private readonly retryButton = qs<HTMLButtonElement>("#retry");
  private readonly hud = qs<HTMLElement>("#hud");
  private readonly who = qs<HTMLElement>("#who");
  private readonly where = qs<HTMLElement>("#where");
  private readonly hp = qs<HTMLElement>("#hp");
  private readonly hpFill = qs<HTMLElement>("#hp-fill");
  private readonly hpText = qs<HTMLElement>("#hp-text");
  private readonly bar = qs<HTMLElement>("#bar");
  private readonly invites = qs<HTMLOListElement>("#invites");
  private readonly target = qs<HTMLSelectElement>("#target");
  private readonly groupButton = qs<HTMLButtonElement>("#group");
  private readonly groupInfo = qs<HTMLElement>("#group-info");
  private readonly result = qs<HTMLDialogElement>("#result");
  private readonly pause = qs<HTMLDialogElement>("#pause");
  private readonly debug = qs<HTMLElement>("#debug");
  private readonly chat = qs<HTMLElement>("#chat");
  private readonly chatLog = qs<HTMLOListElement>("#chat-log");
  private readonly chatForm = qs<HTMLFormElement>("#chat-form");
  private readonly chatInput = qs<HTMLInputElement>("#chat-input");

  private screen: Screen = "title";
  private hudVisible = loadHudSetting();
  private lastTitle = "";
  private lastWhere = "";

  constructor(private readonly intents: UiIntents) {
    this.playButton.addEventListener("click", () => this.intents.play());
    this.retryButton.addEventListener("click", () => this.intents.retry());
    this.groupButton.addEventListener("click", () => {
      if (this.target.value) this.intents.invite(this.target.value);
    });
    qs<HTMLButtonElement>("#launch").addEventListener("click", () => this.intents.launch("spar"));
    qs<HTMLButtonElement>("#launch-dungeon").addEventListener("click", () => this.intents.launch("dungeon"));
    qs<HTMLButtonElement>("#continue").addEventListener("click", () => {
      this.result.close();
      this.intents.dismissResult();
    });
    qs<HTMLButtonElement>("#resume").addEventListener("click", () => this.intents.resume());
    qs<HTMLButtonElement>("#hud-toggle").addEventListener("click", () => this.intents.toggleHud());
    this.chatForm.addEventListener("submit", (event) => {
      event.preventDefault();
      const text = this.chatInput.value.trim();
      if (!text) return;
      this.intents.chat(text);
      this.chatInput.value = "";
      this.chatInput.blur(); // hand the keyboard back to movement
    });
    this.chatInput.addEventListener("keydown", (event) => {
      if (event.key === "Escape") this.chatInput.blur();
    });
    // Escape closes a dialog natively; route the consequences through the intents.
    this.pause.addEventListener("close", () => this.intents.resume());
    this.applyHud();
  }

  /** Connection status under the title; Play lights up once the world answers. */
  setTitleStatus(text: string, canEnter: boolean): void {
    if (text !== this.lastTitle) {
      this.titleStatus.textContent = text;
      this.lastTitle = text;
      // Failures you can act on: retry appears for dead-end states.
      const fatal = text === "protocol mismatch" || text.startsWith("error:") || text.startsWith("misconfigured");
      this.retryButton.hidden = !fatal;
      if (fatal) this.playButton.disabled = true;
    }
    if (this.playButton.disabled === canEnter) {
      this.playButton.disabled = !canEnter;
      if (canEnter) this.playButton.focus(); // never leave focus on a dead control
    }
  }

  /** Leave the title; the world underneath becomes interactive (caller sets the screen). */
  enterGame(): void {
    this.title.hidden = true;
    (document.activeElement as HTMLElement | null)?.blur();
  }

  setScreen(screen: Screen): void {
    this.screen = screen;
    this.title.hidden = screen !== "title";
    this.bar.hidden = screen !== "hub" || !this.hudVisible;
    this.invites.hidden = screen !== "hub" || !this.hudVisible || this.invites.childElementCount === 0;
    this.hud.hidden = screen === "title" || !this.hudVisible;
    this.chat.hidden = screen === "title" || !this.hudVisible;
    if (screen !== "activity") this.hp.hidden = true;
    else if (this.hudVisible) this.setHpText(this.hpText.textContent ?? "");
  }

  setIdentity(who: string, place: string): void {
    this.who.textContent = who;
    if (place !== this.lastWhere) {
      this.where.textContent = place;
      this.lastWhere = place;
    }
  }

  /** Fraction read at a glance: meter fill, colour band, and the number. */
  setHp(hp: { hp: number; maxHp: number } | undefined): void {
    if (!hp || this.screen !== "activity" || !this.hudVisible) {
      this.hp.hidden = true;
      return;
    }
    this.hp.hidden = false;
    const fraction = hp.maxHp > 0 ? Math.min(Math.max(hp.hp / hp.maxHp, 0), 1) : 0;
    this.hpFill.style.width = `${fraction * 100}%`;
    this.hpFill.style.background = fraction > 0.5 ? "var(--good)" : fraction > 0.25 ? "var(--warn)" : "var(--danger)";
    this.setHpText(`${hp.hp} / ${hp.maxHp}`);
  }

  private setHpText(text: string): void {
    if (this.hpText.textContent !== text) this.hpText.textContent = text;
  }

  setTargets(ids: PlayerId[]): void {
    const selected = this.target.value;
    this.target.replaceChildren(...ids.map((id) => new Option(id, id)));
    if (ids.includes(selected)) this.target.value = selected;
    this.groupButton.disabled = ids.length === 0;
  }

  /** Who you are grouped with, so an accepted invite is visible before a launch. */
  setGroup(groups: PlayerId[][], me: PlayerId | undefined): void {
    const label = groupLabel(groups, me);
    this.groupInfo.hidden = label === undefined;
    this.groupInfo.textContent = label ?? "";
  }

  setInvites(invites: Array<{ from: PlayerId; to: PlayerId }>, me: PlayerId | undefined): void {
    const mine = invites.filter((invite) => invite.to === me);
    this.invites.replaceChildren(
      ...mine.map((invite) => {
        const row = document.createElement("li");
        const label = document.createElement("span");
        label.textContent = `${invite.from} invited you`;
        const accept = document.createElement("button");
        accept.textContent = "Accept";
        accept.addEventListener("click", () => this.intents.accept(invite.from));
        const decline = document.createElement("button");
        decline.textContent = "Decline";
        decline.addEventListener("click", () => this.intents.decline(invite.from));
        row.append(label, accept, decline);
        return row;
      }),
    );
    this.invites.hidden = this.screen !== "hub" || !this.hudVisible || mine.length === 0;
  }

  /** Append one chat line, keeping a bounded scrollback and the view pinned if it was at the bottom. */
  addChat(message: ChatMessage, me: PlayerId | undefined): void {
    const atBottom = this.chatLog.scrollHeight - this.chatLog.scrollTop - this.chatLog.clientHeight < 24;
    const row = document.createElement("li");
    const author = document.createElement("span");
    author.className = "from";
    author.textContent = chatAuthor(message.from, me);
    const text = document.createElement("span");
    text.textContent = message.text; // never innerHTML: chat is untrusted input
    row.append(author, text);
    this.chatLog.append(row);
    while (this.chatLog.childElementCount > CHAT_LOG_LINES) this.chatLog.firstElementChild?.remove();
    if (atBottom) this.chatLog.scrollTop = this.chatLog.scrollHeight;
  }

  clearChat(): void {
    this.chatLog.replaceChildren();
  }

  /** True while a modal owns the keyboard, so global shortcuts stay out of it. */
  isModalOpen(): boolean {
    return this.pause.open || this.result.open;
  }

  /** Focus the chat field if it is on screen; false lets the caller leave the key alone. */
  focusChat(): boolean {
    if (this.chat.hidden) return false;
    this.chatInput.focus();
    return true;
  }

  showResult(result: ActivityResult): void {
    this.result.dataset.won = String(result.won);
    qs<HTMLElement>("#result-title").textContent = result.won ? "Victory" : "Defeat";
    qs<HTMLElement>("#result-detail").textContent = `${result.activity} · score ${result.score} · +${result.xp} xp · level ${result.character.level}`;
    if (!this.result.open) this.result.showModal();
  }

  openPause(): void {
    if (this.result.open || this.pause.open) return;
    this.pause.showModal();
  }

  closePause(): void {
    if (this.pause.open) this.pause.close();
  }

  isPauseOpen(): boolean {
    return this.pause.open;
  }

  toggleHud(): void {
    this.hudVisible = !this.hudVisible;
    saveHudSetting(this.hudVisible);
    qs<HTMLButtonElement>("#hud-toggle").textContent = `HUD: ${this.hudVisible ? "on" : "off"}`;
    this.applyHud();
  }

  private applyHud(): void {
    qs<HTMLButtonElement>("#hud-toggle").textContent = `HUD: ${this.hudVisible ? "on" : "off"}`;
    this.setScreen(this.screen);
  }

  setDebug(text: string): void {
    this.debug.hidden = false;
    if (this.debug.textContent !== text) this.debug.textContent = text;
  }
}
