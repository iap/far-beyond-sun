/**
 * OpenGame platform adapter, written against the installed `@opengamehq/sdk`
 * 0.6.0 (`dist/index.d.ts`, `dist/achievements.d.ts`, `dist/leaderboards.d.ts`).
 *
 * This module is the only place that touches the OpenGame runtime. The SDK
 * client is imported from the package (never a CDN) and degrades by itself
 * outside OpenGame: `init()` resolves with `connected: false` and identity
 * reads as a guest. Every call here is additionally defensive — a missing,
 * throwing, or older runtime must never break the game (the SDK contract is
 * "nothing is required": the game keeps playing on `{ ok: false }` results).
 *
 * Lifecycle mirrors the SDK guidance: `init()` subscribes to the player
 * *before* awaiting the handshake (identity usually arrives during load), and
 * the caller invokes `ready()` once, on the first playable frame.
 */
import { og as sdkOg } from "@opengamehq/sdk";
import type { Environment, Player as SdkPlayer, ScoreMeta } from "@opengamehq/sdk";

export type { Environment, ScoreMeta };

/** The game's player identity, normalised: absent fields are null/false, never undefined. */
export interface OpenGamePlayer {
  id: string | null;
  handle: string | null;
  ogNumber: number | null;
  signedIn: boolean;
}

const GUEST: OpenGamePlayer = { id: null, handle: null, ogNumber: null, signedIn: false };

type SdkPlayerInput = Partial<Omit<SdkPlayer, "avatar">>;

/** The subset of the SDK 0.6.0 `Client` this adapter uses. A test fake only needs this. */
export interface OpenGameRuntime {
  init?: () => Promise<Environment>;
  ready?: () => void;
  env?: Environment;
  player?: {
    id?: string | null;
    handle?: string | null;
    ogNumber?: number | null;
    signedIn?: boolean;
    onChange?: (listener: (player: SdkPlayerInput) => void) => unknown;
  };
  audio?: {
    muted?: boolean;
    onHostMute?: (listener: (muted: boolean) => void) => unknown;
  };
  onPause?: (listener: (paused: boolean) => void) => unknown;
  invite?: {
    code?: string | null;
    link?: (code: string) => string | null;
  };
  achievements?: {
    unlock?: (id: string) => Promise<unknown>;
  };
  leaderboard?: (key: string) => {
    submit?: (value: number, meta?: ScoreMeta) => Promise<unknown>;
  };
}

export interface Platform {
  /** True when an SDK client backs this platform (bundled or injected). Outside
   * OpenGame the SDK itself reports `connected: false`; calls still no-op safely. */
  readonly available: boolean;
  /** Start the SDK handshake and identity/pause/mute subscriptions. Idempotent;
   * resolves even when the runtime is absent or throws, and never rejects. */
  init(): Promise<void>;
  /** Report the first playable frame. Safe to call repeatedly; forwards once. */
  ready(): void;
  player(): OpenGamePlayer;
  /** Listener fires immediately with the current player, then on every change. */
  onPlayerChange(listener: (player: OpenGamePlayer) => void): () => void;
  inviteCode(): string | undefined;
  inviteLink(code?: string): string | undefined;
  /** Never rejects: an `{ ok: false }` result (or a throw) is warned and swallowed. */
  unlock(achievementId: string): Promise<void>;
  /** Never rejects, same contract as `unlock`. `metadata.level` is a string in the SDK. */
  submitScore(key: string, score: number, metadata?: ScoreMeta): Promise<void>;
  paused(): boolean;
  /** Listener fires immediately with the current pause state, then on change. */
  onPause(listener: (paused: boolean) => void): () => void;
  muted(): boolean;
  /** Listener fires immediately with the current mute state, then on change. */
  onMute(listener: (muted: boolean) => void): () => void;
}

/**
 * The runtime to use: an injected global wins (host-provided `/_og/sdk.js`),
 * otherwise the SDK bundled with this package. Evaluated per call so a late
 * injection is still seen; `createPlatform(null)` forces the offline path.
 */
export function getRuntime(): OpenGameRuntime {
  const injected = (globalThis as { og?: OpenGameRuntime }).og;
  return injected ?? sdkOg;
}

function normalizePlayer(input: SdkPlayerInput | undefined): OpenGamePlayer {
  if (!input) return { ...GUEST };
  const id = typeof input.id === "string" ? input.id : null;
  return {
    id,
    handle: typeof input.handle === "string" ? input.handle : null,
    // Number.isSafeInteger also rejects NaN/Infinity, which an SDK or record
    // with a corrupt ogNumber could otherwise leak into the player identity.
    ogNumber: typeof input.ogNumber === "number" && Number.isSafeInteger(input.ogNumber) ? input.ogNumber : null,
    // The SDK reports signedIn itself (a guest carries id null on the real
    // page, a mock id only locally). Fall back to the id check for runtimes
    // or fakes that omit the field.
    signedIn: typeof input.signedIn === "boolean" ? input.signedIn : id !== null,
  };
}

function samePlayer(a: OpenGamePlayer, b: OpenGamePlayer): boolean {
  return a.id === b.id && a.handle === b.handle && a.ogNumber === b.ogNumber && a.signedIn === b.signedIn;
}

/** `{ ok: false, error, reason? }` is a normal SDK answer, not an exception: warn and move on. */
function warnIfFailed(op: string, result: unknown): void {
  if (typeof result !== "object" || result === null) return;
  const r = result as { ok?: unknown; error?: unknown; reason?: unknown };
  if (r.ok === false) {
    console.warn(`[opengame] ${op} failed: ${typeof r.reason === "string" ? r.reason : String(r.error ?? "unknown error")}`);
  }
}

export function createPlatform(runtime?: OpenGameRuntime | null): Platform {
  // An explicit runtime wins, `null` forces the offline path, and `undefined`
  // resolves per call so a late-injected global is still seen - the promise
  // `getRuntime` documents.
  const forced = runtime;
  const current = (): OpenGameRuntime | undefined => (forced === null ? undefined : (forced ?? getRuntime()));

  // The runtime can be partially initialised or injected late: a throwing
  // player/audio getter must degrade to a guest, never break construction.
  let currentPlayer: OpenGamePlayer;
  try {
    currentPlayer = normalizePlayer(current()?.player);
  } catch {
    currentPlayer = { ...GUEST };
  }
  let currentPaused = false;
  let currentMuted: boolean;
  try {
    currentMuted = current()?.audio?.muted === true;
  } catch {
    currentMuted = false;
  }
  const reportedRuntimes = new WeakSet<OpenGameRuntime>();
  let boundRuntime: OpenGameRuntime | undefined;
  let initPromise: Promise<void> | undefined;

  const playerListeners = new Set<(player: OpenGamePlayer) => void>();
  const pauseListeners = new Set<(paused: boolean) => void>();
  const muteListeners = new Set<(muted: boolean) => void>();

  function notify<T>(listeners: Set<(value: T) => void>, value: T): void {
    for (const listener of [...listeners]) {
      try {
        listener(value);
      } catch {
        // A broken subscriber must not break the platform or other subscribers.
      }
    }
  }

  function setPlayer(input: SdkPlayerInput | undefined): void {
    let next: OpenGamePlayer;
    try {
      next = normalizePlayer(input);
    } catch {
      next = { ...GUEST };
    }
    if (samePlayer(next, currentPlayer)) return;
    currentPlayer = next;
    notify(playerListeners, { ...currentPlayer });
  }

  function setPaused(paused: boolean): void {
    if (paused === currentPaused) return;
    currentPaused = paused;
    notify(pauseListeners, paused);
  }

  function setMuted(muted: boolean): void {
    if (muted === currentMuted) return;
    currentMuted = muted;
    notify(muteListeners, muted);
  }

  function subscribe<T>(listeners: Set<(value: T) => void>, listener: (value: T) => void, current: () => T): () => void {
    listeners.add(listener);
    try {
      listener(current());
    } catch {
      // Immediate delivery mirrors `og.player.onChange`; a throw here is the caller's bug.
    }
    return () => {
      listeners.delete(listener);
    };
  }

  /**
   * Subscribe to one runtime's identity/pause/mute streams. The host can
   * inject `globalThis.og` after init() already bound the bundled SDK, so
   * binding is re-runnable: init() rebinds when current() changes identity.
   */
  let boundUnsubscribes: Array<() => unknown> = [];

  function bindRuntime(rt: OpenGameRuntime): void {
    if (boundRuntime === rt) return;
    // Detach the previous runtime first: its callbacks must not drive play
    // after the switch (a stale identity/pause/mute event would win). The
    // currency guard in each callback covers runtimes whose unsubscribe is
    // missing or a no-op in practice.
    for (const off of boundUnsubscribes) {
      try {
        off();
      } catch {
        // A throwing unsubscribe must not block the switch.
      }
    }
    boundUnsubscribes = [];
    boundRuntime = rt;
    const guard =
      <A extends unknown[]>(fn: (...args: A) => void) =>
      (...args: A) => {
        if (boundRuntime === rt) fn(...args);
      };
    try {
      const off = rt.player?.onChange?.(guard((player) => setPlayer(player)));
      if (typeof off === "function") boundUnsubscribes.push(off as () => unknown);
    } catch {
      // Keep the snapshot path; a runtime without onChange still works.
    }
    try {
      const off = rt.onPause?.(guard((paused: boolean) => setPaused(paused === true)));
      if (typeof off === "function") boundUnsubscribes.push(off as () => unknown);
    } catch {
      // Pause stays unknown (false): rendering is never gated on it here.
    }
    try {
      const off = rt.audio?.onHostMute?.(guard((muted: boolean) => setMuted(muted === true)));
      if (typeof off === "function") boundUnsubscribes.push(off as () => unknown);
    } catch {
      // Mute stays at the snapshot value.
    }
    syncSnapshots(rt);
  }

  /** Bind a swapped-in runtime: subscribe, handshake, re-sync snapshots. */
  async function rebindRuntime(rt: OpenGameRuntime): Promise<void> {
    let started: Promise<Environment> | undefined;
    try {
      started = rt.init?.();
    } catch {
      started = undefined;
    }
    bindRuntime(rt);
    try {
      await started;
    } catch {
      // The SDK promises init never rejects; a fake or older runtime might.
    }
    if (rt === boundRuntime) syncSnapshots(rt);
  }

  /**
   * The shipped client calls init() once, so a host runtime injected after
   * that init resolved would never be bound by a second init() call. The
   * per-frame hot paths (ready/player) check identity cheaply and bind a
   * swapped-in runtime on first sight (bindRuntime syncs subscriptions and
   * snapshots synchronously; only the handshake await is async).
   */
  function ensureBound(): void {
    const rt = current();
    if (rt && rt !== boundRuntime) void rebindRuntime(rt);
  }

  /**
   * Re-read the snapshot fields of the runtime being bound. Every read is
   * guarded: a throwing getter must not break binding or init, and a stale
   * runtime that is no longer the bound one must not overwrite identity/mute.
   */
  function syncSnapshots(rt: OpenGameRuntime): void {
    if (rt !== boundRuntime) return;
    try {
      const player = rt.player;
      setPlayer(player);
    } catch {
      // A throwing player getter leaves the current identity in place.
    }
    if (rt !== boundRuntime) return;
    try {
      if (typeof rt.audio?.muted === "boolean") setMuted(rt.audio.muted);
    } catch {
      // A throwing audio getter leaves the current mute state in place.
    }
  }

  return {
    get available() {
      return current() !== undefined;
    },

    init() {
      const rt = current();
      // Late host injection after a resolved init rebinding to the new runtime.
      if (initPromise && rt && rt !== boundRuntime) {
        initPromise = rebindRuntime(rt);
        return initPromise;
      }
      initPromise ??= (async () => {
        const initial = current();
        if (!initial) return;
        let started: Promise<Environment> | undefined;
        try {
          started = initial.init?.();
        } catch {
          started = undefined;
        }
        // Subscribe synchronously after calling init(), before awaiting it:
        // identity arrives during load, and only the await waits for it.
        bindRuntime(initial);
        try {
          await started;
        } catch {
          // The SDK promises init never rejects; a fake or older runtime might.
        }
        if (initial === boundRuntime) syncSnapshots(initial);
        const swapped = current();
        if (swapped && swapped !== boundRuntime) await rebindRuntime(swapped);
      })();
      return initPromise;
    },

    ready() {
      ensureBound();
      const rt = current();
      if (!rt || reportedRuntimes.has(rt)) return;
      reportedRuntimes.add(rt);
      try {
        rt.ready?.();
      } catch {
        // Reporting readiness must never break the first frame.
      }
    },

    player() {
      ensureBound();
      return { ...currentPlayer };
    },

    onPlayerChange(listener) {
      return subscribe(playerListeners, listener, () => ({ ...currentPlayer }));
    },

    inviteCode() {
      const code = current()?.invite?.code;
      return typeof code === "string" && code.length > 0 ? code : undefined;
    },

    inviteLink(code) {
      if (!code) return undefined;
      try {
        return current()?.invite?.link?.(code) ?? undefined;
      } catch {
        return undefined;
      }
    },

    async unlock(achievementId) {
      const rt = current();
      if (!rt) return;
      try {
        warnIfFailed("achievement unlock", await rt.achievements?.unlock?.(achievementId));
      } catch (error) {
        console.warn(`[opengame] achievement unlock failed: ${String(error)}`);
      }
    },

    async submitScore(key, score, metadata) {
      const rt = current();
      if (!rt) return;
      try {
        const board = rt.leaderboard?.(key);
        warnIfFailed("leaderboard submit", await board?.submit?.(score, metadata));
      } catch (error) {
        console.warn(`[opengame] leaderboard submit failed: ${String(error)}`);
      }
    },

    paused() {
      ensureBound();
      return currentPaused;
    },

    onPause(listener) {
      ensureBound();
      return subscribe(pauseListeners, listener, () => currentPaused);
    },

    muted() {
      ensureBound();
      return currentMuted;
    },

    onMute(listener) {
      ensureBound();
      return subscribe(muteListeners, listener, () => currentMuted);
    },
  };
}
