/** Tiny synthesized sound engine: no audio assets to download or decode. */
export class SoundEngine {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private noiseBuf: AudioBuffer | null = null;
  private lastPlay = new Map<string, number>();
  private musicNodes: OscillatorNode[] = [];
  private musicTimer: number | null = null;
  muted = false;

  ensure(): void {
    if (this.ctx) {
      if (this.ctx.state === "suspended") void this.ctx.resume();
      return;
    }
    try {
      const AC = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.ctx = new AC();
      this.master = this.ctx.createGain();
      this.master.gain.value = this.muted ? 0 : 0.5;
      this.master.connect(this.ctx.destination);
      const len = Math.floor(this.ctx.sampleRate * 0.25);
      this.noiseBuf = this.ctx.createBuffer(1, len, this.ctx.sampleRate);
      const data = this.noiseBuf.getChannelData(0);
      for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
    } catch {
      this.ctx = null;
    }
  }

  setMuted(m: boolean): void {
    this.muted = m;
    if (this.master && this.ctx) this.master.gain.setValueAtTime(m ? 0 : 0.5, this.ctx.currentTime);
  }

  private throttle(key: string, ms: number): boolean {
    const now = performance.now();
    const last = this.lastPlay.get(key) ?? -9999;
    if (now - last < ms) return false;
    this.lastPlay.set(key, now);
    return true;
  }

  private tone(freq: number, endFreq: number, dur: number, type: OscillatorType, vol: number, delay = 0): void {
    if (!this.ctx || !this.master) return;
    const t0 = this.ctx.currentTime + delay;
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, t0);
    osc.frequency.exponentialRampToValueAtTime(Math.max(20, endFreq), t0 + dur);
    gain.gain.setValueAtTime(vol, t0);
    gain.gain.exponentialRampToValueAtTime(0.001, t0 + dur);
    osc.connect(gain).connect(this.master);
    osc.start(t0);
    osc.stop(t0 + dur + 0.02);
  }

  private noise(dur: number, vol: number, freq: number, delay = 0): void {
    if (!this.ctx || !this.master || !this.noiseBuf) return;
    const t0 = this.ctx.currentTime + delay;
    const src = this.ctx.createBufferSource();
    src.buffer = this.noiseBuf;
    src.loop = true;
    const filter = this.ctx.createBiquadFilter();
    filter.type = "lowpass";
    filter.frequency.value = freq;
    const gain = this.ctx.createGain();
    gain.gain.setValueAtTime(vol, t0);
    gain.gain.exponentialRampToValueAtTime(0.001, t0 + dur);
    src.connect(filter).connect(gain).connect(this.master);
    src.start(t0, Math.random() * 0.1);
    src.stop(t0 + dur + 0.02);
  }

  play(kind: string): void {
    if (!this.ctx || this.muted) return;
    switch (kind) {
      case "cast":
        if (this.throttle("cast", 90)) this.tone(520 + Math.random() * 120, 280, 0.12, "square", 0.05);
        break;
      case "explosion":
        if (this.throttle("explosion", 120)) {
          this.noise(0.35, 0.22, 700);
          this.tone(120, 40, 0.3, "sine", 0.18);
        }
        break;
      case "hit":
        if (this.throttle("hit", 140)) this.noise(0.07, 0.08, 2400);
        break;
      case "death":
        if (this.throttle("death", 150)) this.tone(300, 60, 0.35, "sawtooth", 0.1);
        break;
      case "levelup":
        if (this.throttle("levelup", 300)) {
          this.tone(523, 523, 0.1, "triangle", 0.1);
          this.tone(659, 659, 0.1, "triangle", 0.1, 0.08);
          this.tone(784, 784, 0.16, "triangle", 0.12, 0.16);
        }
        break;
      case "buy":
        if (this.throttle("buy", 120)) {
          this.tone(880, 880, 0.07, "square", 0.06);
          this.tone(1320, 1320, 0.1, "square", 0.06, 0.06);
        }
        break;
      case "announce":
        if (this.throttle("announce", 400)) {
          this.tone(392, 392, 0.12, "triangle", 0.12);
          this.tone(587, 587, 0.22, "triangle", 0.12, 0.1);
        }
        break;
      case "click":
        if (this.throttle("click", 60)) this.tone(700, 500, 0.06, "square", 0.05);
        break;
      case "victory":
        this.tone(523, 523, 0.15, "triangle", 0.12);
        this.tone(659, 659, 0.15, "triangle", 0.12, 0.12);
        this.tone(784, 784, 0.3, "triangle", 0.14, 0.24);
        break;
      case "defeat":
        this.tone(330, 330, 0.2, "triangle", 0.12);
        this.tone(262, 262, 0.2, "triangle", 0.12, 0.16);
        this.tone(196, 180, 0.4, "triangle", 0.12, 0.32);
        break;
      default:
        break;
    }
  }

  startMusic(): void {
    this.ensure();
    if (!this.ctx || !this.master || this.musicNodes.length > 0) return;
    try {
      const filter = this.ctx.createBiquadFilter();
      filter.type = "lowpass";
      filter.frequency.value = 420;
      const gain = this.ctx.createGain();
      gain.gain.value = 0.05;
      filter.connect(gain).connect(this.master);
      const mk = (freq: number, type: OscillatorType) => {
        const o = this.ctx!.createOscillator();
        o.type = type;
        o.frequency.value = freq;
        o.connect(filter);
        o.start();
        this.musicNodes.push(o);
        return o;
      };
      const a = mk(110, "sawtooth");
      const b = mk(164.8, "triangle");
      const chords = [
        [110, 164.8],
        [98, 146.8],
        [87.3, 130.8],
        [130.8, 196],
      ];
      let ci = 0;
      this.musicTimer = window.setInterval(() => {
        ci = (ci + 1) % chords.length;
        const t = this.ctx?.currentTime ?? 0;
        a.frequency.setTargetAtTime(chords[ci][0], t, 0.8);
        b.frequency.setTargetAtTime(chords[ci][1], t, 0.8);
      }, 8000);
    } catch {
      /* music is decorative */
    }
  }
}
