/**
 * Tiny WebAudio synth kit for game feedback. There are no asset files: each
 * sound is a short oscillator + gain envelope, created lazily on the first
 * play() (a user gesture in the browser) so no AudioContext exists before
 * the player interacts.
 *
 * Every call is defensive: a missing, blocked or throwing AudioContext must
 * never break gameplay or the frame loop.
 */

export type SoundKind = "swing" | "hit" | "kill" | "xp" | "levelup" | "down" | "respawn" | "menu" | "error";

export interface GameAudio {
  play(kind: SoundKind): void;
  setMuted(muted: boolean): void;
  dispose(): void;
}

interface ToneSpec {
  type: OscillatorType;
  from: number;
  to: number;
  /** Seconds. */
  duration: number;
  /** Peak gain before the master volume. */
  gain: number;
  /** Seconds after the sound starts. */
  delay?: number;
}

/** Master volume, so a maxed synth tone is a cue rather than a jump scare. */
export const MASTER_VOLUME = 0.25;

const SOUNDS: Readonly<Record<SoundKind, readonly ToneSpec[]>> = {
  swing: [{ type: "triangle", from: 220, to: 660, duration: 0.12, gain: 0.5 }],
  hit: [{ type: "square", from: 190, to: 90, duration: 0.1, gain: 0.5 }],
  kill: [
    { type: "sawtooth", from: 320, to: 80, duration: 0.22, gain: 0.5 },
    { type: "triangle", from: 640, to: 120, duration: 0.22, gain: 0.3, delay: 0.02 },
  ],
  xp: [{ type: "sine", from: 660, to: 880, duration: 0.14, gain: 0.45 }],
  levelup: [
    { type: "sine", from: 523, to: 523, duration: 0.12, gain: 0.45 },
    { type: "sine", from: 659, to: 659, duration: 0.12, gain: 0.45, delay: 0.1 },
    { type: "sine", from: 784, to: 784, duration: 0.22, gain: 0.5, delay: 0.2 },
  ],
  down: [{ type: "sawtooth", from: 300, to: 60, duration: 0.4, gain: 0.5 }],
  respawn: [{ type: "sine", from: 330, to: 660, duration: 0.3, gain: 0.45 }],
  menu: [{ type: "square", from: 440, to: 440, duration: 0.06, gain: 0.3 }],
  error: [{ type: "sawtooth", from: 160, to: 120, duration: 0.18, gain: 0.4 }],
};

type AudioContextCtor = new () => AudioContext;

function audioContextCtor(): AudioContextCtor | undefined {
  const global = globalThis as { AudioContext?: AudioContextCtor; webkitAudioContext?: AudioContextCtor };
  return global.AudioContext ?? global.webkitAudioContext;
}

export function createAudio(): GameAudio {
  let ctx: AudioContext | undefined;
  let master: GainNode | undefined;
  let muted = false;
  let disposed = false;
  let broken = false;

  function ensure(): AudioContext | undefined {
    if (disposed || broken) return undefined;
    if (ctx) return ctx;
    try {
      const Ctor = audioContextCtor();
      if (!Ctor) {
        broken = true;
        return undefined;
      }
      ctx = new Ctor();
      master = ctx.createGain();
      master.gain.value = muted ? 0 : MASTER_VOLUME;
      master.connect(ctx.destination);
      return ctx;
    } catch {
      // No audio is better than a broken game: remember and stop trying.
      broken = true;
      ctx = undefined;
      master = undefined;
      return undefined;
    }
  }

  function play(kind: SoundKind): void {
    try {
      const context = ensure();
      const out = master;
      if (!context || !out) return;
      if (context.state === "suspended") void context.resume().catch(() => {});
      const now = context.currentTime;
      for (const tone of SOUNDS[kind] ?? []) {
        const start = now + (tone.delay ?? 0);
        const osc = context.createOscillator();
        const gain = context.createGain();
        osc.type = tone.type;
        osc.frequency.setValueAtTime(tone.from, start);
        osc.frequency.exponentialRampToValueAtTime(Math.max(1, tone.to), start + tone.duration);
        gain.gain.setValueAtTime(0.0001, start);
        gain.gain.exponentialRampToValueAtTime(Math.max(0.0001, tone.gain), start + Math.min(0.015, tone.duration / 2));
        gain.gain.exponentialRampToValueAtTime(0.0001, start + tone.duration);
        osc.connect(gain);
        gain.connect(out);
        osc.onended = () => {
          try {
            osc.disconnect();
            gain.disconnect();
          } catch {
            // Already disconnected / context closed.
          }
        };
        osc.start(start);
        osc.stop(start + tone.duration + 0.02);
      }
    } catch {
      // Audio is feedback, never a failure path.
    }
  }

  function setMuted(next: boolean): void {
    muted = next;
    try {
      if (ctx && master) master.gain.setValueAtTime(muted ? 0 : MASTER_VOLUME, ctx.currentTime);
    } catch {
      // Context closed or unavailable; the muted flag still applies to the next one.
    }
  }

  function dispose(): void {
    disposed = true;
    try {
      master?.disconnect();
    } catch {
      // Already disconnected.
    }
    try {
      void ctx?.close().catch(() => {});
    } catch {
      // Already closed.
    }
    master = undefined;
    ctx = undefined;
  }

  return { play, setMuted, dispose };
}
