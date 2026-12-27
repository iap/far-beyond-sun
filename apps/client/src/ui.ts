/**
 * The client's DOM layer: one place that writes the page, driven by game state
 * (never the other way round). `main.ts` owns the rules and calls in here; the
 * intents below are the only things UI events can ask for.
 */
import type { PlayerId } from "@far-beyond-the-sun/engine";
import type { ActivityResult, ChatMessage } from "./net";
import type { ObjectiveLine } from "./objective";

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

/**
 * Failures the player cannot recover from inside this page: the server
 * refused this connection outright, so "the world answered" is not permission
 * to enter. Transient server errors (room_full, bad_input, bad_message,
 * bad_json, hello_timeout, not_authenticated, already_authenticated,
 * internal) are not fatal: the socket stays alive or retries on its own.
 */
export const FATAL_ERROR_CODES: ReadonlySet<string> = new Set(["version", "origin", "invalid_token", "token_expired", "server_outdated", "session_replaced"]);

/**
 * Fatal codes where the reload-based Retry button cannot help and can hurt:
 * session_replaced would steal the session back from the tab that owns it.
 */
export const NON_RETRYABLE_ERROR_CODES: ReadonlySet<string> = new Set(["session_replaced"]);

/** The code of a status string of the form `error: <code>`, or undefined. */
export function errorCode(text: string): string | undefined {
  if (!text.startsWith("error:")) return undefined;
  const code = text.slice("error:".length).trim();
  return code.length > 0 ? code : undefined;
}

/** A fatal status disables Play and cannot be bypassed by entering. */
export function isFatalStatus(text: string): boolean {
  if (text === "protocol mismatch" || text.startsWith("misconfigured")) return true;
  const code = errorCode(text);
  return code !== undefined && FATAL_ERROR_CODES.has(code);
}

/** Whether the Reload-based Retry button should be offered for a status. */
export function isRetryableStatus(text: string): boolean {
  if (!isFatalStatus(text)) return false;
  const code = errorCode(text);
  return code === undefined || !NON_RETRYABLE_ERROR_CODES.has(code);
}

/** Statuses the transport emits when the socket is gone and retrying. */
export function isDisconnectStatus(text: string): boolean {
  return text === "connection error" || text.startsWith("reconnecting");
}

/** Lines kept in the log; the server's history it resends on join is 50 lines. */
const CHAT_LINES = 50;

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
  private readonly objective = qs<HTMLElement>("#hud-objective");
  private readonly objectiveMode = qs<HTMLElement>("#objective-mode");
  private readonly objectiveClock = qs<HTMLElement>("#objective-clock");
  private readonly objectiveDetail = qs<HTMLElement>("#objective-detail");
  private readonly chat = qs<HTMLElement>("#chat");
  private readonly chatLog = qs<HTMLOListElement>("#chat-log");
  private readonly chatForm = qs<HTMLFormElement>("#chat-form");
  private readonly chatInput = qs<HTMLInputElement>("#chat-input");
  private readonly result = qs<HTMLDialogElement>("#result");
  private readonly pause = qs<HTMLDialogElement>("#pause");
  private readonly pauseDetail = qs<HTMLElement>("#pause-detail");
  private readonly sessionBanner = document.querySelector<HTMLElement>("#session-banner");
  private readonly debug = qs<HTMLElement>("#debug");

  private screen: Screen = "title";
  private hudVisible = loadHudSetting();
  private pauseLocked = false;
  private lastTitle = "";
  private lastWhere = "";
  private groupText = "";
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
    qs<HTMLButtonElement>("#launch").addEventListener("click", () => this.intents.launch("spar"), { signal });
    qs<HTMLButtonElement>("#launch-dungeon").addEventListener("click", () => this.intents.launch("dungeon"), { signal });
    // Enter in the chat field sends; the form submit covers browsers that do
    // implicit submission without a submit button.
    this.chatForm.addEventListener(
      "submit",
      (event) => {
        event.preventDefault();
        this.sendChat();
      },
      { signal },
    );
    this.chatInput.addEventListener(
      "keydown",
      (event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          this.chatInput.blur();
          return;
        }
        if (event.key !== "Enter") return;
        event.preventDefault();
        this.sendChat();
      },
      { signal },
    );
    qs<HTMLButtonElement>("#continue").addEventListener(
      "click",
      () => {
        this.result.close();
        this.intents.dismissResult();
      },
      { signal },
    );
    qs<HTMLButtonElement>("#resume").addEventListener("click", () => this.intents.resume(), { signal });
    qs<HTMLButtonElement>("#hud-toggle").addEventListener("click", () => this.intents.toggleHud(), { signal });
    // Escape closes a dialog natively; route the consequences through the intents.
    // A host-locked pause stays open: Escape cannot silently hide it while the
    // game remains paused.
    this.pause.addEventListener(
      "cancel",
      (event) => {
        if (this.pauseLocked) event.preventDefault();
      },
      { signal },
    );
    this.pause.addEventListener("close", () => this.intents.resume(), { signal });
    this.result.addEventListener("close", () => this.intents.dismissResult(), { signal });
    this.applyHud();
    this.setSessionReplaced(false);
  }

  /** Hot reload / teardown: removing every listener this instance added. */
  dispose(): void {
    this.listeners.abort();
  }

  private sendChat(): void {
    const text = this.chatInput.value.trim();
    if (!text) return;
    this.intents.chat(text);
    this.chatInput.value = "";
  }

  /** Connection status under the title; Play lights up once the world answers. */
  setTitleStatus(text: string, canEnter: boolean): void {
    if (text !== this.lastTitle) {
      this.titleStatus.textContent = text;
      this.lastTitle = text;
      // Failures you can act on: retry appears only for fatal, retry-safe states.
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
    this.invites.hidden = screen !== "hub" || !this.hudVisible || this.invites.childElementCount === 0;
    this.hud.hidden = screen === "title" || !this.hudVisible;
    // Chat is the hub's (and the activity's) voice; the title has none.
    this.chat.hidden = screen === "title" || !this.hudVisible;
    this.applyGroup();
    if (screen !== "activity") this.hp.hidden = true;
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
        accept.addEventListener("click", () => this.intents.accept(invite.from), { signal: this.listeners.signal });
        const decline = document.createElement("button");
        decline.textContent = "Decline";
        decline.setAttribute("aria-label", `Decline invite from ${invite.from}`);
        decline.addEventListener("click", () => this.intents.decline(invite.from), { signal: this.listeners.signal });
        row.append(label, accept, decline);
        return row;
      }),
    );
    this.invites.hidden = this.screen !== "hub" || !this.hudVisible || mine.length === 0;
  }

  /**
   * The group the local player is in, from RoomInfo.groups (member id lists).
   * Empty or a group of one hides the field: there is nothing to show.
   */
  setGroup(groups: PlayerId[][], me: PlayerId | undefined): void {
    const mine = me === undefined ? undefined : groups.find((group) => group.includes(me));
    this.groupText = mine && mine.length > 1 ? `Group: ${mine.join(", ")}` : "";
    this.groupInfo.textContent = this.groupText;
    this.applyGroup();
  }

  private applyGroup(): void {
    this.groupInfo.hidden = this.groupText === "" || this.screen !== "hub" || !this.hudVisible;
  }

  /**
   * The activity objective strip (top centre): mode, clock and detail from the
   * pure formatter. Writes are guarded so the polite detail region stays quiet
   * except on real changes; the clock is a timer, not a live region.
   */
  setObjective(line: ObjectiveLine | undefined): void {
    this.objective.hidden = line === undefined;
    if (!line) return;
    if (this.objectiveMode.textContent !== line.mode) this.objectiveMode.textContent = line.mode;
    if (this.objectiveClock.textContent !== line.clock) this.objectiveClock.textContent = line.clock;
    if (this.objectiveDetail.textContent !== line.detail) this.objectiveDetail.textContent = line.detail;
  }

  /** Append one line of server chat. The text is untrusted: textContent, never markup. */
  addChat(message: ChatMessage, me?: PlayerId): void {
    const line = document.createElement("li");
    line.textContent = `${message.from}: ${message.text}`;
    if (message.from === me) line.dataset.self = "true";
    this.chatLog.append(line);
    while (this.chatLog.childElementCount > CHAT_LINES) this.chatLog.firstElementChild?.remove();
    this.chatLog.scrollTop = this.chatLog.scrollHeight;
  }

  /** A new room resends its own history; lines from the last one would be a lie. */
  clearChat(): void {
    this.chatLog.replaceChildren();
  }

  showResult(result: ActivityResult): void {
    this.result.dataset.won = String(result.won);
    qs<HTMLElement>("#result-title").textContent = result.won ? "Victory" : "Defeat";
    qs<HTMLElement>("#result-detail").textContent = `${result.activity} · score ${result.score} · +${result.xp} xp · level ${result.character.level}`;
    if (!this.result.open) this.result.showModal();
  }

  openPause(): void {
    // Never over the title screen: before Enter there is no game to pause.
    if (this.screen === "title" || this.result.open || this.pause.open) return;
    this.pause.showModal();
  }

  closePause(): void {
    if (this.pause.open) this.pause.close();
  }

  isPauseOpen(): boolean {
    return this.pause.open;
  }

  /** Keep Escape from dismissing a pause the host still holds. */
  setPauseLocked(locked: boolean): void {
    this.pauseLocked = locked;
  }

  /** Visible note inside the pause dialog (e.g. why Resume cannot unpause). */
  setPauseMessage(text: string): void {
    this.pauseDetail.textContent = text;
  }

  /** Always-visible explanation when the session was replaced by another tab. */
  setSessionReplaced(replaced: boolean): void {
    if (this.sessionBanner) this.sessionBanner.hidden = !replaced;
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
