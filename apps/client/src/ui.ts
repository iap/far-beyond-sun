/**
 * The client's DOM layer: one place that writes the page, driven by game state
 * (never the other way round). `main.ts` owns the rules and calls in here; the
 * intents below are the only things UI events can ask for.
 */
import type { PlayerId } from "@far-beyond-the-sun/engine";
import type { ChatMessage } from "./net";

export interface UiIntents {
  play(): void;
  retry(): void;
  invite(target: string): void;
  enter(): void;
  returnToHub(): void;
  accept(from: PlayerId): void;
  decline(from: PlayerId): void;
  chat(text: string): void;
  resume(): void;
  toggleHud(): void;
  /** The touch Pause button: same toggle as the P key. */
  pause(): void;
}

export type Screen = "title" | "hub" | "area";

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

/**
 * Error codes that do not end the session: the socket stays alive or the
 * connection retries on its own, so they must never disable Play. Every other
 * `error:` code is fatal, including a code a newer server adds later.
 */
export const TRANSIENT_ERROR_CODES: readonly string[] = [
  "bad_json",
  "bad_message",
  "hello_timeout",
  "not_authenticated",
  "already_authenticated",
  "room_full",
  "bad_input",
  "internal",
];

/** Fatal codes a retry (reload) would not fix: the Retry button stays hidden. */
export const NON_RETRYABLE_ERROR_CODES: readonly string[] = ["session_replaced", "server_outdated"];

/** The note under "Paused" when the host has not paused us. */
export const PAUSE_DETAIL = "The world keeps running.";

/** How long a #notice explanation stays up before auto-hiding. */
export const NOTICE_MS = 4000;

export type NoticeTone = "info" | "error";

/**
 * Human-readable explanation for a server `error` frame. The code stays in
 * onStatus for classification; this is what the player actually reads.
 * `message` is the server's own text (used where it is the useful detail).
 */
export function serverErrorText(code: string, message: string, context: { onTitle: boolean; inHub: boolean } = { onTitle: false, inHub: false }): string {
  switch (code) {
    case "room_full":
      // On the title the hub itself is full and the client keeps retrying;
      // in the hub the server message names the room that refused you.
      if (context.onTitle) return "The hub is full - waiting for a seat…";
      return message || "The world is full - waiting for a seat…";
    case "origin":
      return "This site address is not allowed (set ALLOWED_ORIGINS on the server).";
    case "version":
      return "Client and server versions differ - reload the page.";
    case "invalid_token":
    case "token_expired":
      return "Your session expired - starting a new character.";
    case "server_outdated":
      return "The server is outdated - update it and retry.";
    case "bad_input":
      return message || `Connection error (${code}) - retrying…`;
    case "session_replaced":
      return "This character is open in another tab.";
    default:
      return `Connection error (${code}) - retrying…`;
  }
}

/** The error code in a status line (`error: <code>`), or undefined for any other text. */
export function errorCode(text: string): string | undefined {
  if (!text.startsWith("error:")) return undefined;
  const code = text.slice("error:".length).trim();
  return code.length > 0 ? code : undefined;
}

/**
 * Failures Play must never bypass: the server refused this connection, so "the
 * world answered" is not permission to enter. Every `error:` code not listed
 * as transient is fatal, including an unknown code a newer server adds: the
 * protocol adds error codes without bumping PROTOCOL_VERSION, so failing closed
 * keeps an older client from playing on a refusal it does not understand.
 */
export function isFatalStatus(text: string): boolean {
  if (text === "protocol mismatch" || text.startsWith("misconfigured")) return true;
  const code = errorCode(text);
  return code !== undefined && !TRANSIENT_ERROR_CODES.includes(code);
}

/** Fatal states where reloading may help: a fatal status that is not non-retryable. */
export function isRetryableStatus(text: string): boolean {
  if (!isFatalStatus(text)) return false;
  const code = errorCode(text);
  return code === undefined || !NON_RETRYABLE_ERROR_CODES.includes(code);
}

/** Status lines the transport raises while the socket is gone or coming back. */
export function isDisconnectStatus(text: string): boolean {
  return text === "connection error" || text === "reconnecting…" || text === "reconnecting...";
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
  private readonly areaBar = qs<HTMLElement>("#area-bar");
  private readonly xpToast = qs<HTMLElement>("#xp-toast");
  private readonly invites = qs<HTMLOListElement>("#invites");
  private readonly target = qs<HTMLSelectElement>("#target");
  private readonly groupButton = qs<HTMLButtonElement>("#group");
  private readonly groupInfo = qs<HTMLElement>("#group-info");
  private readonly pause = qs<HTMLDialogElement>("#pause");
  private readonly pauseDetail = qs<HTMLElement>("#pause-detail");
  private readonly sessionBanner = qs<HTMLElement>("#session-banner");
  private readonly notice = qs<HTMLElement>("#notice");
  private readonly webglNote = qs<HTMLElement>("#webgl-note");
  private readonly debug = qs<HTMLElement>("#debug");
  private readonly chat = qs<HTMLElement>("#chat");
  private readonly chatLog = qs<HTMLOListElement>("#chat-log");
  private readonly chatForm = qs<HTMLFormElement>("#chat-form");
  private readonly chatInput = qs<HTMLInputElement>("#chat-input");

  private screen: Screen = "title";
  private hudVisible = loadHudSetting();
  private lastTitle = "";
  private lastTitleDisplay = "";
  private lastWhere = "";
  private lastWho = "";
  private lastHpKey = "";
  private pauseLocked = false;
  private xpTimer?: ReturnType<typeof setTimeout>;
  private noticeTimer?: ReturnType<typeof setTimeout>;

  /** Every DOM listener this Ui owns; dispose aborts them all at once. */
  private readonly listeners = new AbortController();

  constructor(private readonly intents: UiIntents) {
    const { signal } = this.listeners;
    this.playButton.addEventListener("click", () => this.intents.play(), { signal });
    this.retryButton.addEventListener("click", () => this.intents.retry(), { signal });
    this.groupButton.addEventListener(
      "click",
      () => {
        if (this.target.value) this.intents.invite(this.target.value);
      },
      { signal },
    );
    qs<HTMLButtonElement>("#enter-area").addEventListener("click", () => this.intents.enter(), { signal });
    qs<HTMLButtonElement>("#leave-area").addEventListener("click", () => this.intents.returnToHub(), { signal });
    qs<HTMLButtonElement>("#resume").addEventListener("click", () => this.intents.resume(), { signal });
    qs<HTMLButtonElement>("#hud-toggle").addEventListener("click", () => this.intents.toggleHud(), { signal });
    qs<HTMLButtonElement>("#pause-button").addEventListener("click", () => this.intents.pause(), { signal });
    // One delegated listener for the invite list: rebuilding it on every room
    // update must not attach a fresh listener per button every time.
    this.invites.addEventListener(
      "click",
      (event) => {
        const button = (event as { target?: { dataset?: Record<string, string> } }).target;
        const from = button?.dataset?.from;
        if (!from) return;
        if (button.dataset?.action === "accept") this.intents.accept(from);
        else if (button.dataset?.action === "decline") this.intents.decline(from);
      },
      { signal },
    );
    this.chatForm.addEventListener(
      "submit",
      (event) => {
        event.preventDefault();
        const text = this.chatInput.value.trim();
        if (!text) return;
        this.intents.chat(text);
        this.chatInput.value = "";
        this.chatInput.blur(); // hand the keyboard back to movement
      },
      { signal },
    );
    this.chatInput.addEventListener(
      "keydown",
      (event) => {
        if (event.key === "Escape") this.chatInput.blur();
        // Enter sends here too (the fake-DOM form never submits, and some
        // browsers fire keydown without a submit): preventDefault stops the
        // form's own submit from sending the same line twice.
        if (event.key === "Enter") {
          event.preventDefault();
          this.sendChat();
        }
      },
      { signal },
    );
    // Escape closes a dialog natively; route the consequences through the intents.
    this.pause.addEventListener("close", () => this.intents.resume(), { signal });
    // A host-locked pause cannot be dismissed with Escape/cancel.
    this.pause.addEventListener(
      "cancel",
      (event: Event) => {
        if (this.pauseLocked) event.preventDefault();
      },
      { signal },
    );
    this.pauseDetail.textContent = PAUSE_DETAIL;
    this.sessionBanner.hidden = true;
    this.notice.hidden = true;
    this.webglNote.hidden = true;
    this.applyHud();
  }

  /** Stop listening (hot reload, teardown): an aborted listener is removed by the browser. */
  dispose(): void {
    this.listeners.abort();
    if (this.xpTimer !== undefined) clearTimeout(this.xpTimer);
    this.xpTimer = undefined;
    if (this.noticeTimer !== undefined) clearTimeout(this.noticeTimer);
    this.noticeTimer = undefined;
  }

  /** One chat line from the field: trimmed, cleared, and keyboard handed back. */
  private sendChat(): void {
    const text = this.chatInput.value.trim();
    if (!text) return;
    this.intents.chat(text);
    this.chatInput.value = "";
    this.chatInput.blur(); // hand the keyboard back to movement
  }

  /**
   * Connection status under the title; Play lights up once the world answers.
   * `display` lets the caller show a friendly explanation while `text` stays
   * the raw status the gate classifies (so error codes are never shown raw).
   */
  setTitleStatus(text: string, canEnter: boolean, display: string = text): void {
    if (text !== this.lastTitle || display !== this.lastTitleDisplay) {
      this.titleStatus.textContent = display;
      this.lastTitle = text;
      this.lastTitleDisplay = display;
      // Retry appears only for fatal states a reload may fix (not session_replaced).
      this.retryButton.hidden = !isRetryableStatus(text);
    }
    // One gate for Play: a fatal status outranks a world that would let us in.
    const blocked = isFatalStatus(this.lastTitle) || !canEnter;
    const wasBlocked = this.playButton.disabled;
    this.playButton.disabled = blocked;
    // Focus only on the real blocked -> open transition: re-asserting the same
    // state must not steal focus back from wherever the player put it.
    if (wasBlocked && !blocked) this.playButton.focus();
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
    this.areaBar.hidden = screen !== "area" || !this.hudVisible;
    this.invites.hidden = screen !== "hub" || !this.hudVisible || this.invites.childElementCount === 0;
    this.hud.hidden = screen === "title" || !this.hudVisible;
    this.chat.hidden = screen === "title" || !this.hudVisible;
    if (screen !== "area" || !this.hudVisible) this.hp.hidden = true;
    else this.setHpText(this.hpText.textContent ?? "");
  }

  setIdentity(who: string, place: string): void {
    if (who !== this.lastWho) {
      this.who.textContent = who;
      this.lastWho = who;
    }
    if (place !== this.lastWhere) {
      this.where.textContent = place;
      this.lastWhere = place;
    }
  }

  /** Fraction read at a glance: meter fill, colour band, and the number. */
  setHp(hp: { hp: number; maxHp: number } | undefined): void {
    if (!hp || this.screen !== "area" || !this.hudVisible) {
      this.hp.hidden = true;
      return;
    }
    this.hp.hidden = false;
    // Snapshots arrive at 20 Hz: skip every DOM write when the numbers did
    // not change, so the HUD only touches the page on an actual hp change.
    const key = `${hp.hp}/${hp.maxHp}`;
    if (key === this.lastHpKey) return;
    this.lastHpKey = key;
    const fraction = hp.maxHp > 0 ? Math.min(Math.max(hp.hp / hp.maxHp, 0), 1) : 0;
    this.hpFill.style.width = `${fraction * 100}%`;
    this.hpFill.style.background = fraction > 0.5 ? "var(--good)" : fraction > 0.25 ? "var(--warn)" : "var(--danger)";
    // Expose the value to assistive tech without a live region (20 Hz updates
    // would be noise): a progressbar is read on demand.
    this.hp.setAttribute("aria-valuemax", String(hp.maxHp));
    this.hp.setAttribute("aria-valuenow", String(hp.hp));
    this.hp.setAttribute("aria-valuetext", `${hp.hp} of ${hp.maxHp} health`);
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

  /** Who you are grouped with, so an accepted invite is visible before entering. */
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
        accept.setAttribute("aria-label", `Accept invite from ${invite.from}`);
        accept.dataset.action = "accept";
        accept.dataset.from = invite.from;
        const decline = document.createElement("button");
        decline.textContent = "Decline";
        decline.setAttribute("aria-label", `Decline invite from ${invite.from}`);
        decline.dataset.action = "decline";
        decline.dataset.from = invite.from;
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
    if (message.from === me) row.dataset.self = "true";
    const author = document.createElement("span");
    author.className = "from";
    // The separator is part of the author span so a line reads
    // "name: message" without a third node, and the CSS keeps the gap.
    author.textContent = `${chatAuthor(message.from, me)}: `;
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
    return this.pause.open;
  }

  /** Focus the chat field if it is on screen; false lets the caller leave the key alone. */
  focusChat(): boolean {
    if (this.chat.hidden) return false;
    this.chatInput.focus();
    return true;
  }

  /** A short xp note above the hp bar; the next award replaces it. */
  showXp(text: string): void {
    this.xpToast.textContent = text;
    // Rewards respect the saved HUD setting, like every other HUD element.
    this.xpToast.hidden = !this.hudVisible;
    if (this.xpTimer !== undefined) clearTimeout(this.xpTimer);
    this.xpTimer = setTimeout(() => {
      this.xpToast.hidden = true;
    }, 1500);
  }

  /** A human-readable notice (server errors, connection trouble), auto-hiding after a few seconds. */
  showNotice(text: string, tone: NoticeTone = "info"): void {
    this.notice.textContent = text;
    this.notice.dataset.tone = tone;
    this.notice.hidden = false;
    if (this.noticeTimer !== undefined) clearTimeout(this.noticeTimer);
    this.noticeTimer = setTimeout(() => {
      this.notice.hidden = true;
      this.noticeTimer = undefined;
    }, NOTICE_MS);
  }

  /** Hide a notice now (welcome clears a stale connection explanation). */
  clearNotice(): void {
    if (this.noticeTimer !== undefined) clearTimeout(this.noticeTimer);
    this.noticeTimer = undefined;
    this.notice.hidden = true;
    this.notice.textContent = "";
  }

  /** Show or hide the WebGL-failure note (the 2D chat/connection still works). */
  setWebglUnavailable(unavailable: boolean): void {
    this.webglNote.hidden = !unavailable;
  }

  /** The duplicate-tab notice: this character was claimed by another tab. */
  setSessionReplaced(replaced: boolean): void {
    this.sessionBanner.hidden = !replaced;
  }

  /** While host-locked, Escape/cancel cannot dismiss the pause dialog. */
  setPauseLocked(locked: boolean): void {
    this.pauseLocked = locked;
  }

  /** The note under "Paused": host-lock text, or {@link PAUSE_DETAIL}. */
  setPauseMessage(text: string): void {
    this.pauseDetail.textContent = text;
  }

  openPause(): void {
    if (this.pause.open || this.screen === "title") return;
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
    if (!this.hudVisible) this.xpToast.hidden = true; // toggling HUD off hides a visible toast too
    this.setScreen(this.screen);
  }

  setDebug(text: string): void {
    this.debug.hidden = false;
    if (this.debug.textContent !== text) this.debug.textContent = text;
  }
}
