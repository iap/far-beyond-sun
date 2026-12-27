import { afterEach, describe, expect, it, vi } from "vitest";
import { createPlatform, getRuntime, type OpenGamePlayer, type OpenGameRuntime } from "../src/index";

const GUEST = { id: null, handle: null, ogNumber: null, signedIn: false };
const ADA = { id: "p_ada", handle: "ada", ogNumber: 7, signedIn: true };

type PlayerListener = (player: Record<string, unknown>) => void;

/** A fake mirroring the SDK 0.6.0 shapes: onChange/onPause/onHostMute fire immediately and return an unsubscribe. */
function fakeOg(initialPlayer: Record<string, unknown> = ADA, initial: { paused?: boolean; muted?: boolean } = {}) {
  let current: Record<string, unknown> = initialPlayer;
  let paused = initial.paused === true;
  const playerListeners = new Set<PlayerListener>();
  const pauseListeners = new Set<(paused: boolean) => void>();
  const muteListeners = new Set<(muted: boolean) => void>();

  const og = {
    init: vi.fn(async () => ({ embedded: false, connected: false, preview: false, sdkVersion: "0.6.0", capabilities: [] })),
    ready: vi.fn(),
    player: {
      ...initialPlayer,
      onChange: vi.fn((listener: PlayerListener) => {
        playerListeners.add(listener);
        listener(current);
        return () => playerListeners.delete(listener);
      }),
    },
    audio: {
      muted: initial.muted === true,
      onHostMute: vi.fn((listener: (muted: boolean) => void) => {
        muteListeners.add(listener);
        listener(og.audio.muted);
        return () => muteListeners.delete(listener);
      }),
    },
    onPause: vi.fn((listener: (paused: boolean) => void) => {
      pauseListeners.add(listener);
      listener(paused);
      return () => pauseListeners.delete(listener);
    }),
    invite: {
      code: "ABCD12" as string | null,
      link: vi.fn((code: string) => (code === "ABCD12" ? "https://opengame.io/games/demo?join=ABCD12" : null)),
    },
    achievements: {
      unlock: vi.fn(async (id: string): Promise<unknown> => ({ ok: true, value: { achievementId: id, unlocked: true, firstUnlock: true } })),
    },
    leaderboard: vi.fn((_key: string) => ({
      submit: vi.fn(async (_score: number, _meta?: unknown) => ({ ok: true, value: { rank: 1 } })),
    })),
    emitPlayer(player: Record<string, unknown>) {
      current = player;
      Object.assign(og.player, player);
      for (const l of [...playerListeners]) l(player);
    },
    emitPause(value: boolean) {
      paused = value;
      for (const l of [...pauseListeners]) l(value);
    },
    emitMute(muted: boolean) {
      og.audio.muted = muted;
      for (const l of [...muteListeners]) l(muted);
    },
  };
  return og;
}

afterEach(() => {
  vi.restoreAllMocks();
  delete (globalThis as { og?: unknown }).og;
});

describe("createPlatform with no runtime", () => {
  it("degrades to a guest no-op platform that never throws or rejects", async () => {
    const platform = createPlatform(null);
    expect(platform.available).toBe(false);
    await expect(platform.init()).resolves.toBeUndefined();
    expect(() => platform.ready()).not.toThrow();
    expect(platform.player()).toEqual(GUEST);
    expect(platform.paused()).toBe(false);
    expect(platform.muted()).toBe(false);
    expect(platform.inviteCode()).toBeUndefined();
    expect(platform.inviteLink("ABCD12")).toBeUndefined();
    await expect(platform.unlock("first_win")).resolves.toBeUndefined();
    await expect(platform.submitScore("xp", 10)).resolves.toBeUndefined();

    const seen: unknown[] = [];
    const off = platform.onPlayerChange((p) => seen.push(p));
    expect(seen).toEqual([GUEST]);
    off();
  });
});

describe("createPlatform with the bundled SDK (no fake)", () => {
  it("resolves init offline in Node and reads as a guest", async () => {
    const platform = createPlatform();
    expect(platform.available).toBe(true);
    await expect(platform.init()).resolves.toBeUndefined();
    expect(platform.player()).toEqual(GUEST);
    expect(() => platform.ready()).not.toThrow();
  });
});

describe("createPlatform with a fake og", () => {
  it("inits once, subscribes before awaiting, and forwards ready() exactly once", async () => {
    const og = fakeOg();
    const platform = createPlatform(og as unknown as OpenGameRuntime);
    await Promise.all([platform.init(), platform.init()]);
    expect(og.init).toHaveBeenCalledTimes(1);
    expect(og.player.onChange).toHaveBeenCalledTimes(1);
    expect(platform.player()).toEqual(ADA);
    platform.ready();
    platform.ready();
    expect(og.ready).toHaveBeenCalledTimes(1);
  });

  it("rebinds subscriptions when the host injects a runtime after init", async () => {
    // Regression: init() bound the first runtime once; a late-injected
    // globalThis.og was read by per-call methods but its identity/pause/mute
    // subscriptions were never bound, leaving the client a guest.
    const a = fakeOg(GUEST);
    (globalThis as { og?: unknown }).og = a;
    const platform = createPlatform();
    await platform.init();
    expect(platform.player()).toEqual(GUEST);

    const b = fakeOg(ADA);
    (globalThis as { og?: unknown }).og = b;
    await platform.init(); // second init sees the swapped runtime and rebinds
    expect(b.init).toHaveBeenCalledTimes(1);
    expect(platform.player()).toEqual(ADA);

    const seen: OpenGamePlayer[] = [];
    platform.onPlayerChange((player) => seen.push(player));
    b.emitPlayer({ ...ADA, handle: "ada2" });
    expect(seen.at(-1)?.handle).toBe("ada2");

    platform.ready();
    platform.ready();
    expect(b.ready).toHaveBeenCalledTimes(1); // forwarded once, to the live runtime
    expect(a.ready).toHaveBeenCalledTimes(0);
  });

  it("rebinds lazily on ready()/player() when the runtime is injected after init", async () => {
    // The shipped client calls init() once. A host injecting og afterwards
    // must still be bound by the per-frame ready()/player() hot paths.
    const a = fakeOg(GUEST);
    (globalThis as { og?: unknown }).og = a;
    const platform = createPlatform();
    await platform.init();
    expect(platform.player()).toEqual(GUEST);

    const b = fakeOg(ADA);
    (globalThis as { og?: unknown }).og = b;
    // No second init() call: detection happens on the hot paths.
    expect(platform.player()).toEqual(ADA);
    platform.ready();
    expect(b.ready).toHaveBeenCalledTimes(1);
    expect(a.ready).toHaveBeenCalledTimes(0);
  });

  it("ignores events from the previous runtime after a swap", async () => {
    const a = fakeOg(ADA);
    (globalThis as { og?: unknown }).og = a;
    const platform = createPlatform();
    await platform.init();
    expect(platform.player()).toEqual(ADA);

    const b = fakeOg(GUEST);
    (globalThis as { og?: unknown }).og = b;
    await platform.init();
    expect(platform.player()).toEqual(GUEST);

    // The old runtime's listeners were unsubscribed AND guarded: its events
    // can no longer replace identity, pause, or mute after the switch.
    a.emitPlayer({ ...ADA, handle: "stale" });
    a.emitPause(true);
    a.emitMute(true);
    expect(platform.player()).toEqual(GUEST);
    expect(platform.paused()).toBe(false);
    expect(platform.muted()).toBe(false);
  });

  it("tracks player changes, including a signed-in account with no handle", async () => {
    const og = fakeOg();
    const platform = createPlatform(og as unknown as OpenGameRuntime);
    const seen: OpenGamePlayer[] = [];
    platform.onPlayerChange((p) => seen.push({ ...p }));
    await platform.init();

    og.emitPlayer({ id: null, handle: null, ogNumber: null, signedIn: false });
    expect(platform.player()).toEqual(GUEST);

    og.emitPlayer({ id: "p_nohandle", handle: null, ogNumber: null, signedIn: true });
    expect(platform.player()).toEqual({ id: "p_nohandle", handle: null, ogNumber: null, signedIn: true });
    expect(seen.at(-1)).toEqual({ id: "p_nohandle", handle: null, ogNumber: null, signedIn: true });
  });

  it("derives signedIn from the id when a runtime omits the field", async () => {
    const og = fakeOg({ id: "p_legacy", handle: undefined });
    const platform = createPlatform(og as unknown as OpenGameRuntime);
    await platform.init();
    expect(platform.player()).toEqual({ id: "p_legacy", handle: null, ogNumber: null, signedIn: true });
  });

  it("tracks pause and mute and replays current state to late subscribers", async () => {
    const og = fakeOg();
    const platform = createPlatform(og as unknown as OpenGameRuntime);
    await platform.init();

    const pauses: boolean[] = [];
    const mutes: boolean[] = [];
    const offPause = platform.onPause((p) => pauses.push(p));
    platform.onMute((m) => mutes.push(m));
    expect(pauses).toEqual([false]);

    og.emitPause(true);
    og.emitMute(true);
    expect(platform.paused()).toBe(true);
    expect(platform.muted()).toBe(true);

    const late: boolean[] = [];
    platform.onPause((p) => late.push(p));
    expect(late).toEqual([true]);

    offPause();
    og.emitPause(false);
    expect(pauses).toEqual([false, true]); // unsubscribed: no third call
    expect(platform.paused()).toBe(false);
  });

  it("survives a throwing init and throwing subscriptions", async () => {
    const og = fakeOg();
    og.init.mockImplementation(() => {
      throw new Error("handshake exploded");
    });
    og.player.onChange.mockImplementation(() => {
      throw new Error("no subscription");
    });
    const platform = createPlatform(og as unknown as OpenGameRuntime);
    await expect(platform.init()).resolves.toBeUndefined();
    // Snapshot path still surfaces the identity the fake exposes as fields.
    expect(platform.player().handle).toBe("ada");
  });

  it("maps unlock and submitScore to the SDK 0.6.0 calls and never rejects on failure", async () => {
    const og = fakeOg();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const platform = createPlatform(og as unknown as OpenGameRuntime);
    await platform.init();

    await platform.unlock("first_win");
    expect(og.achievements.unlock).toHaveBeenCalledWith("first_win");

    await platform.submitScore("xp", 250, { level: "3", mode: "hub" });
    expect(og.leaderboard).toHaveBeenCalledWith("xp");
    const board = og.leaderboard.mock.results[0]!.value as { submit: ReturnType<typeof vi.fn> };
    expect(board.submit).toHaveBeenCalledWith(250, { level: "3", mode: "hub" });

    og.achievements.unlock.mockResolvedValue({ ok: false, error: "unavailable_in_preview" });
    await expect(platform.unlock("first_win")).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalled();

    og.achievements.unlock.mockRejectedValue(new Error("network down"));
    await expect(platform.unlock("first_win")).resolves.toBeUndefined();
  });

  it("normalises invite code and link, including the SDK null cases", async () => {
    const og = fakeOg();
    const platform = createPlatform(og as unknown as OpenGameRuntime);
    await platform.init();
    expect(platform.inviteCode()).toBe("ABCD12");
    expect(platform.inviteLink("ABCD12")).toBe("https://opengame.io/games/demo?join=ABCD12");
    expect(platform.inviteLink("bad code!")).toBeUndefined(); // SDK returns null for unsafe codes
    expect(platform.inviteLink()).toBeUndefined();

    og.invite.link.mockImplementation(() => {
      throw new Error("no page");
    });
    expect(platform.inviteLink("ABCD12")).toBeUndefined();
  });

  it("normalises a NaN/non-finite ogNumber to null", async () => {
    for (const ogNumber of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1.5]) {
      const og = fakeOg({ id: "p_ada", handle: "ada", ogNumber, signedIn: true });
      const platform = createPlatform(og as unknown as OpenGameRuntime);
      await platform.init();
      expect(platform.player()).toEqual({ id: "p_ada", handle: "ada", ogNumber: null, signedIn: true });
    }
  });

  it("reports ready to each runtime only once across an A -> B -> A swap", async () => {
    const a = fakeOg(ADA);
    const b = fakeOg(GUEST);
    (globalThis as { og?: unknown }).og = a;
    const platform = createPlatform();
    await platform.init();
    platform.ready();
    expect(a.ready).toHaveBeenCalledTimes(1);

    (globalThis as { og?: unknown }).og = b;
    platform.ready();
    expect(b.ready).toHaveBeenCalledTimes(1);
    expect(a.ready).toHaveBeenCalledTimes(1);

    (globalThis as { og?: unknown }).og = a;
    platform.ready();
    platform.ready();
    expect(a.ready).toHaveBeenCalledTimes(1);
    expect(b.ready).toHaveBeenCalledTimes(1);
  });

  it("survives a throwing player getter at construction and during init/syncSnapshots", async () => {
    const og = fakeOg();
    Object.defineProperty(og, "player", {
      configurable: true,
      get() {
        throw new Error("player getter exploded");
      },
    });
    let platform: ReturnType<typeof createPlatform> | undefined;
    expect(() => {
      platform = createPlatform(og as unknown as OpenGameRuntime);
    }).not.toThrow();
    await expect(platform!.init()).resolves.toBeUndefined();
    expect(platform!.player()).toEqual(GUEST);
    expect(platform!.paused()).toBe(false);
    expect(platform!.muted()).toBe(false);
    expect(() => platform!.ready()).not.toThrow();
    // A throwing getter must not stop later listeners from working.
    og.emitPause(true);
    expect(platform!.paused()).toBe(true);
  });

  it("survives a player getter that starts throwing during init and syncSnapshots", async () => {
    const og = fakeOg();
    const player = og.player;
    let reads = 0;
    Object.defineProperty(og, "player", {
      configurable: true,
      get() {
        reads++;
        if (reads === 1) return player;
        throw new Error("player getter exploded after construction");
      },
    });
    const platform = createPlatform(og as unknown as OpenGameRuntime);
    expect(platform.player()).toEqual(ADA); // the construction read succeeded
    await expect(platform.init()).resolves.toBeUndefined();
    expect(platform.player()).toEqual(ADA); // the failed snapshot read kept identity
    expect(() => platform.paused()).not.toThrow();
    expect(() => platform.muted()).not.toThrow();
  });

  it("does not let an in-flight init overwrite a runtime that replaced it", async () => {
    const a = fakeOg(ADA);
    let resolveA!: () => void;
    a.init.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveA = () => resolve({ embedded: false, connected: false, preview: false, sdkVersion: "0.6.0", capabilities: [] });
        }),
    );
    (globalThis as { og?: unknown }).og = a;
    const platform = createPlatform();
    const firstInit = platform.init();
    expect(platform.player()).toEqual(ADA);

    // B replaces A while A's handshake is still in flight.
    const bob = { id: "p_bob", handle: "bob", ogNumber: 9, signedIn: true };
    const b = fakeOg(bob, { paused: true, muted: true });
    (globalThis as { og?: unknown }).og = b;
    await platform.init();
    expect(platform.player()).toEqual(bob);
    expect(platform.paused()).toBe(true);
    expect(platform.muted()).toBe(true);

    // A's stale handshake resolves afterwards: it must not overwrite B.
    resolveA();
    await firstInit;
    expect(platform.player()).toEqual(bob);
    expect(platform.paused()).toBe(true);
    expect(platform.muted()).toBe(true);
    expect(b.ready).toHaveBeenCalledTimes(0);
  });

  it("falls back cleanly when the runtime is removed during an in-flight init", async () => {
    const a = fakeOg(ADA, { muted: true });
    let resolveA!: () => void;
    a.init.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveA = () => resolve({ embedded: false, connected: false, preview: false, sdkVersion: "0.6.0", capabilities: [] });
        }),
    );
    (globalThis as { og?: unknown }).og = a;
    const platform = createPlatform();
    const pending = platform.init();
    expect(platform.player()).toEqual(ADA);
    expect(platform.muted()).toBe(true);

    delete (globalThis as { og?: unknown }).og;
    resolveA();
    await expect(pending).resolves.toBeUndefined();
    expect(platform.player()).toEqual(GUEST);
    expect(platform.muted()).toBe(false);
    expect(platform.paused()).toBe(false);
  });
});

describe("late runtime injection", () => {
  it("resolves the runtime per call, so a global injected after createPlatform is seen", async () => {
    const platform = createPlatform(); // no global yet: the bundled SDK answers
    (globalThis as { og?: unknown }).og = fakeOg(); // injected afterwards
    await platform.init();
    expect(platform.player().handle).toBe("ada");
  });

  it("createPlatform(null) stays offline even when a global exists", async () => {
    (globalThis as { og?: unknown }).og = fakeOg();
    const offline = createPlatform(null);
    expect(offline.available).toBe(false);
    await offline.init();
    expect(offline.player()).toEqual(GUEST);
  });

  for (const entry of ["paused", "muted", "onPause", "onMute"] as const) {
    it(`binds a late-injected runtime on ${entry}() and sees its pause and mute`, async () => {
      (globalThis as { og?: unknown }).og = fakeOg(GUEST, { paused: false, muted: false });
      const platform = createPlatform();
      await platform.init();

      const late = fakeOg(ADA, { paused: true, muted: true });
      (globalThis as { og?: unknown }).og = late;
      if (entry === "paused") {
        expect(platform.paused()).toBe(true);
      } else if (entry === "muted") {
        expect(platform.muted()).toBe(true);
      } else if (entry === "onPause") {
        const seen: boolean[] = [];
        platform.onPause((p) => seen.push(p));
        expect(seen).toEqual([true]);
      } else {
        const seen: boolean[] = [];
        platform.onMute((m) => seen.push(m));
        expect(seen).toEqual([true]);
      }
      expect(late.init).toHaveBeenCalledTimes(1);
    });
  }
});

describe("getRuntime", () => {
  it("prefers an injected global og over the bundled SDK", () => {
    const og = fakeOg();
    (globalThis as { og?: unknown }).og = og;
    expect(getRuntime()).toBe(og);
    const platform = createPlatform();
    expect(platform.available).toBe(true);
    expect(platform.player().handle).toBe("ada");
  });
});
