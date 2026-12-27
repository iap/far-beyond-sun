import { afterEach, describe, expect, it, vi } from "vitest";
import { MASTER_VOLUME, createAudio } from "../src/audio";

class FakeParam {
  value = 0;
  calls: Array<[string, number, number]> = [];
  setValueAtTime(value: number, at: number): void {
    this.value = value;
    this.calls.push(["setValueAtTime", value, at]);
  }
  exponentialRampToValueAtTime(value: number, at: number): void {
    this.value = value;
    this.calls.push(["exponentialRampToValueAtTime", value, at]);
  }
}

class FakeGain {
  gain = new FakeParam();
  connect = vi.fn();
  disconnect = vi.fn();
}

class FakeOscillator {
  type = "sine";
  frequency = new FakeParam();
  onended: (() => void) | null = null;
  connect = vi.fn();
  disconnect = vi.fn();
  start = vi.fn();
  stop = vi.fn();
}

class FakeAudioContext {
  static instances: FakeAudioContext[] = [];
  currentTime = 0;
  state = "running";
  destination = {};
  readonly gains: FakeGain[] = [];
  readonly oscillators: FakeOscillator[] = [];
  resume = vi.fn(() => Promise.resolve());
  close = vi.fn(() => Promise.resolve());

  constructor() {
    FakeAudioContext.instances.push(this);
  }

  createGain(): FakeGain {
    const gain = new FakeGain();
    this.gains.push(gain);
    return gain;
  }

  createOscillator(): FakeOscillator {
    const osc = new FakeOscillator();
    this.oscillators.push(osc);
    return osc;
  }
}

afterEach(() => {
  FakeAudioContext.instances = [];
  vi.unstubAllGlobals();
});

describe("createAudio", () => {
  it("creates the AudioContext lazily on the first play and routes through a master gain", () => {
    vi.stubGlobal("AudioContext", FakeAudioContext);
    const audio = createAudio();
    expect(FakeAudioContext.instances).toHaveLength(0);
    audio.play("hit");
    expect(FakeAudioContext.instances).toHaveLength(1);
    const ctx = FakeAudioContext.instances[0];
    expect(ctx.gains.length).toBeGreaterThanOrEqual(2); // master + one envelope
    expect(ctx.gains[0].connect).toHaveBeenCalledWith(ctx.destination);
    expect(ctx.oscillators.length).toBeGreaterThanOrEqual(1);
    expect(ctx.oscillators[0].start).toHaveBeenCalled();
    expect(ctx.oscillators[0].stop).toHaveBeenCalled();
  });

  it("plays every sound kind, including multi-tone ones, without throwing", () => {
    vi.stubGlobal("AudioContext", FakeAudioContext);
    const audio = createAudio();
    for (const kind of ["swing", "hit", "kill", "xp", "levelup", "down", "respawn", "menu", "error"] as const) {
      expect(() => audio.play(kind)).not.toThrow();
    }
    expect(FakeAudioContext.instances).toHaveLength(1); // still one context
    expect(FakeAudioContext.instances[0].oscillators.length).toBeGreaterThan(9);
  });

  it("sets the master gain to 0 when muted and restores it when unmuted", () => {
    vi.stubGlobal("AudioContext", FakeAudioContext);
    const audio = createAudio();
    audio.play("xp");
    const master = FakeAudioContext.instances[0].gains[0];
    expect(master.gain.value).toBe(MASTER_VOLUME);
    audio.setMuted(true);
    expect(master.gain.value).toBe(0);
    audio.setMuted(false);
    expect(master.gain.value).toBe(MASTER_VOLUME);
  });

  it("applies a mute set before the first play to the new master gain", () => {
    vi.stubGlobal("AudioContext", FakeAudioContext);
    const audio = createAudio();
    audio.setMuted(true);
    audio.play("menu");
    expect(FakeAudioContext.instances[0].gains[0].gain.value).toBe(0);
  });

  it("never throws when the AudioContext is missing", () => {
    vi.stubGlobal("AudioContext", undefined);
    vi.stubGlobal("webkitAudioContext", undefined);
    const audio = createAudio();
    expect(() => audio.play("hit")).not.toThrow();
    expect(() => audio.setMuted(true)).not.toThrow();
    expect(() => audio.dispose()).not.toThrow();
  });

  it("never throws when the AudioContext constructor throws", () => {
    class ThrowingContext {
      constructor() {
        throw new Error("blocked");
      }
    }
    vi.stubGlobal("AudioContext", ThrowingContext);
    const audio = createAudio();
    expect(() => audio.play("hit")).not.toThrow();
  });

  it("disconnects and closes on dispose, and stops playing afterwards", () => {
    vi.stubGlobal("AudioContext", FakeAudioContext);
    const audio = createAudio();
    audio.play("hit");
    const ctx = FakeAudioContext.instances[0];
    const master = ctx.gains[0];
    audio.dispose();
    expect(master.disconnect).toHaveBeenCalled();
    expect(ctx.close).toHaveBeenCalled();
    const oscillatorsBefore = ctx.oscillators.length;
    audio.play("hit");
    expect(ctx.oscillators.length).toBe(oscillatorsBefore);
  });
});
