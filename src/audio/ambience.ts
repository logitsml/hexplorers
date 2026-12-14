// Island ambience: ocean swells, foam wash, wind, distant gulls and songbirds by day, crickets by
// night. It follows the listener (setScene): surf close and bright down by the water, a far wash
// from high above; the wind with the weather. Lookahead-scheduled.
import { clamp, expDecay, glide, mtof, perc, ramp, rnd, Voice, type Bus, type Engine } from './core';
import { chirp } from './sounds';
import type { SoundScene } from './sfx';

const TICK_MS = 500;
const LOOKAHEAD = 3;

interface Layer {
  body: GainNode;
  lp: BiquadFilterNode;
  wash: GainNode;
  washBp: BiquadFilterNode;
  next: number;
}

/**
 * A warm meadow cricket chirp train: softer register (3.7–4.55 kHz) with smooth exponential
 * pulse tails, occasionally answered by a partner across the stereo field.
 */
function cricket(v: Voice, t: number, freq?: number) {
  const f = freq ?? rnd(3700, 4550);
  const chirps = 2 + Math.floor(rnd(0, 4));
  const gap = rnd(0.32, 0.5);
  const bp = v.filter('bandpass', f, 5.5);
  for (let c = 0; c < chirps; c++) {
    const pulses = 3 + Math.floor(rnd(0, 3));
    for (let i = 0; i < pulses; i++) {
      const ts = t + c * gap + i * 0.034;
      const g = v.gain(0, bp);
      v.osc('sine', f * rnd(0.995, 1.005), ts, ts + 0.036, g);
      ramp(g.gain, ts, [[0, 0], [0.004, 1]]);
      expDecay(g.gain, ts + 0.004, 1, 0.028);
    }
  }
}

/**
 * A distant coastal gull across three natural vocalisations: the rising-falling "kee-ow" mew,
 * quick chuckling "ha-ha-ha" laughing call, or a single plaintive high soar cry — all ending smoothly.
 */
function gull(v: Voice, t: number) {
  const kind = Math.random();
  const lp = v.filter('lowpass', 2550, 0.7);
  const rough = v.gain(1, lp);
  if (kind < 0.28) {
    // Chuckling laughing gull bursts.
    const n = 3 + Math.floor(rnd(0, 3));
    const base = rnd(1150, 1450);
    let tc = t;
    v.osc('sine', rnd(42, 58), t, t + n * 0.22 + 0.1, v.gain(0.42, rough.gain));
    for (let i = 0; i < n; i++) {
      const dur = rnd(0.08, 0.12);
      const f = base * (1 - i * 0.05) * rnd(0.97, 1.03);
      const g = v.gain(0, rough);
      const o = v.osc('sawtooth', f, tc, tc + dur + 0.05, v.filter('bandpass', 1950, 1.2, g));
      glide(o.frequency, tc, [[0, f * 0.92], [dur * 0.35, f * 1.14], [dur, f * 0.84]]);
      ramp(g.gain, tc, [[0, 0], [0.016, 0.95]]);
      expDecay(g.gain, tc + 0.016, 0.95, dur);
      tc += dur + rnd(0.05, 0.09);
    }
    return;
  }
  if (kind > 0.78) {
    // Single plaintive high gliding cry.
    const dur = rnd(0.45, 0.65);
    const f = rnd(1250, 1520);
    v.osc('sine', rnd(34, 46), t, t + dur + 0.12, v.gain(0.32, rough.gain));
    const g = v.gain(0, rough);
    const o = v.osc('sawtooth', f, t, t + dur + 0.1, v.filter('bandpass', 2100, 1.3, g));
    o.connect(v.filter('lowpass', 1400, 0.7, v.gain(0.35, g)));
    glide(o.frequency, t, [[0, f * 0.9], [dur * 0.25, f * 1.06], [dur, f * 0.68]]);
    ramp(g.gain, t, [[0, 0], [0.04, 0.9], [dur * 0.6, 0.72]]);
    expDecay(g.gain, t + dur * 0.6, 0.72, dur * 0.42 + 0.06);
    return;
  }
  const n = 1 + Math.floor(rnd(1, 4));
  const base = rnd(950, 1300);
  const calls: [number, number, number][] = [];
  let tc = t;
  for (let i = 0; i < n; i++) {
    const dur = i === n - 1 ? rnd(0.3, 0.42) : rnd(0.16, 0.24);
    calls.push([tc, dur, base * (1 - i * 0.03) * rnd(0.97, 1.03)]);
    tc += dur + rnd(0.08, 0.16);
  }
  v.osc('sine', rnd(38, 55), t, tc + 0.1, v.gain(0.45, rough.gain));
  for (const [ts, dur, f] of calls) {
    const g = v.gain(0, rough);
    const o = v.osc('sawtooth', f, ts, ts + dur + 0.08, v.filter('bandpass', 2000, 1.1, g));
    o.connect(v.filter('lowpass', 1300, 0.7, v.gain(0.35, g)));
    glide(o.frequency, ts, [[0, f * 0.78], [dur * 0.3, f * 1.12], [dur, f * 0.72]]);
    ramp(g.gain, ts, [[0, 0], [0.03, 1], [dur * 0.65, 0.76]]);
    expDecay(g.gain, ts + dur * 0.65, 0.76, dur * 0.38 + 0.05);
  }
}

/** Distant coastal owl (D-major fifth: D4 → A3), breathy and quiet in calm night air. */
function nightOwl(v: Voice, t: number) {
  const lp = v.filter('lowpass', 720, 0.7);
  const hoot = (ts: number, f: number, dur: number, amp: number) => {
    const g = v.gain(0, lp);
    const o = v.osc('sine', f, ts, ts + dur + 0.14, g);
    v.osc('triangle', f * 2, ts, ts + dur + 0.14, v.gain(0.08, g));
    glide(o.frequency, ts, [[0, f * 0.94], [0.08, f], [dur, f * 0.96]]);
    ramp(g.gain, ts, [[0, 0], [0.06, amp], [dur * 0.7, amp * 0.82]]);
    expDecay(g.gain, ts + dur * 0.7, amp * 0.82, dur * 0.35 + 0.08);
  };
  hoot(t, mtof(62), 0.24, 0.55);
  hoot(t + 0.42, mtof(57), 0.48, 0.46);
}

/** Faint distant harbour bell-buoy or moored timber creak drifting in across the water. */
function coastalDetail(v: Voice, t: number) {
  if (Math.random() < 0.52) {
    // Distant moored bell-buoy ringing softly in D5 on the swell.
    const f = mtof(74) * rnd(0.994, 1.006);
    for (const [ratio, a, d] of [[1, 0.34, 1.9], [2.01, 0.12, 0.95], [2.98, 0.05, 0.5]] as const) {
      const g = v.gain(0, v.filter('lowpass', 2200, 0.6));
      v.osc('sine', f * ratio, t, t + d + 0.08, g);
      perc(g.gain, t, a, 0.008, d);
    }
  } else {
    // Faint wooden pier / hull creak.
    const g = v.gain(0);
    const saw = v.osc('sawtooth', 12, t, t + 0.52, v.filter('bandpass', rnd(420, 620), 10, g));
    ramp(saw.frequency, t, [[0, 10], [0.22, 16], [0.46, 11]]);
    ramp(g.gain, t, [[0, 0], [0.1, 0.42], [0.34, 0.3]]);
    expDecay(g.gain, t + 0.34, 0.3, 0.16);
  }
}

/** Subtle individual raindrop patter ticks on water and foliage during steady showers. */
function rainDrop(v: Voice, t: number) {
  const f = rnd(900, 2200);
  const g = v.gain(0);
  const o = v.osc('sine', f, t, t + 0.032, g);
  glide(o.frequency, t, [[0, f * 0.85], [0.02, f * 1.45]]);
  perc(g.gain, t, rnd(0.18, 0.34), 0.0015, 0.022);
}

/** Very soft, distant pastoral meadow sheep murmur in fair daytime air. */
function distantSheep(v: Voice, t: number) {
  const f0 = rnd(175, 215);
  const dur = rnd(0.42, 0.54);
  const lp = v.filter('lowpass', 1750, 0.7);
  const trem = v.gain(1, lp);
  const g = v.gain(0, trem);
  const f1 = v.filter('bandpass', 580, 5, g);
  const f2 = v.filter('bandpass', 1420, 6, v.gain(0.48, g));
  const o = v.osc('sawtooth', f0, t, t + dur + 0.14, f1);
  o.connect(f2);
  glide(o.frequency, t, [[0, f0 * 0.9], [0.1, f0 * 1.03], [dur, f0 * 0.86]]);
  v.osc('sine', rnd(11.5, 13.5), t, t + dur + 0.12, v.gain(0.24, trem.gain));
  ramp(g.gain, t, [[0, 0], [0.05, 0.62], [dur * 0.7, 0.48]]);
  expDecay(g.gain, t + dur * 0.7, 0.48, dur * 0.32 + 0.08);
}

export class Ambience {
  private readonly ctx: BaseAudioContext;
  private readonly dry: GainNode;
  private readonly wet: GainNode;
  private readonly bus: Bus;
  private readonly bed: Voice;
  private readonly layers: Layer[] = [];
  private readonly winds: { g: GainNode; bp: BiquadFilterNode; next: number; lo: number; hi: number }[] = [];
  private readonly rainGain: GainNode;
  private readonly rainBps: BiquadFilterNode[] = [];
  private rainLevel = -1;
  /** The surf's level and brightness (by the listener's height), and the wind's (by the weather). */
  private readonly surf: GainNode;
  private readonly surfLp: BiquadFilterNode;
  private readonly windMul: GainNode;
  private near = 1;
  private night = 0;
  private storm = 0;
  private land = false;
  private nextCricket: number;
  private nextOwl: number;
  private nextDetail: number;
  private nextFlock: number;
  private nextDrop: number;
  private stopTimer: ReturnType<typeof setTimeout> | null = null;

  /** Enable or mute island fauna (gulls, songbirds, crickets); sea swells and wind play either way. */
  setLand(on: boolean) {
    this.land = on;
  }

  /** The listener's surroundings: eased, so a camera flight is heard as a smooth change. */
  setScene(s: SoundScene) {
    const t = this.ctx.currentTime;
    // From down at the water (height ~2) to high above (~40 and up): close surf to a far wash.
    const near = clamp(1 - (s.height - 2) / 34, 0, 1);
    this.near = near;
    this.surf.gain.setTargetAtTime(0.55 + 0.75 * near, t, 0.6);
    this.surfLp.frequency.setTargetAtTime(2200 + 15000 * near * near, t, 0.6);
    // Cap storm wind multiplier so heavy gusts stay atmospheric rather than roaring over gameplay.
    const wMul = Math.min(2.6, (0.6 + 1.4 * s.wind) * (1 + 0.9 * s.storm) * (0.8 + 0.4 * (1 - near)));
    this.windMul.gain.setTargetAtTime(wMul, t, 1.2);
    this.night = s.night;
    this.storm = s.storm;
  }

  /** 0..1 rain intensity; eased so showers fade in and out. */
  setRain(level: number) {
    const v = Math.round(level * 50) / 50;
    if (v === this.rainLevel) return;
    this.rainLevel = v;
    this.rainGain.gain.setTargetAtTime(v * 0.16, this.ctx.currentTime, 1.2);
  }
  private readonly events = new Set<Voice>();
  private nextGull: number;
  private nextBird: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private dead = false;

  constructor(private readonly e: Engine, level = 0.42, land = true) {
    this.land = land;
    const ctx = (this.ctx = e.ctx);
    const now = ctx.currentTime;
    this.dry = ctx.createGain();
    this.wet = ctx.createGain();
    for (const [g, dest] of [[this.dry, e.amb.dry], [this.wet, e.amb.wet]] as const) {
      g.gain.setValueAtTime(0, now);
      g.gain.linearRampToValueAtTime(level, now + 3);
      g.connect(dest);
    }
    this.bus = { dry: this.dry, wet: this.wet };

    const bed = (this.bed = new Voice(e, this.bus, 1, 0, 0.3));
    bed.noise(now, Infinity, bed.filter('lowpass', 220, 0.6, bed.gain(0.22)), e.brown, 0.9);
    this.surfLp = bed.filter('lowpass', 17000, 0.5);
    this.surf = bed.gain(1, this.surfLp);
    this.windMul = bed.gain(1);
    for (const pan of [-0.55, 0.55]) {
      const p = bed.pan(pan, this.surf);
      const body = bed.gain(0.05, p);
      const lp = bed.filter('lowpass', 340, 0.5, body);
      const wash = bed.gain(0, p);
      const washBp = bed.filter('bandpass', 3000, 0.6, wash);
      const src = bed.noise(now, Infinity, lp, e.pink, rnd(0.92, 1.05));
      src.connect(washBp);
      body.gain.setValueAtTime(0.05, now);
      lp.frequency.setValueAtTime(340, now);
      wash.gain.setValueAtTime(0, now);
      this.layers.push({ body, lp, wash, washBp, next: now + rnd(0, 3) });
    }
    // Complementary stereo wind bands so gusts sweep naturally across the island rather than sitting dead-centre.
    for (const [pan, f0, rate, lo, hi] of [[-0.4, 580, 0.8, 360, 1050], [0.4, 420, 0.72, 260, 740]] as const) {
      const p = bed.pan(pan, this.windMul);
      const wg = bed.gain(0.011, p);
      const wbp = bed.filter('bandpass', f0, 0.9, wg);
      bed.noise(now, Infinity, wbp, e.pink, rate);
      wg.gain.setValueAtTime(0.011, now);
      wbp.frequency.setValueAtTime(f0, now);
      this.winds.push({ g: wg, bp: wbp, next: now + rnd(0, 1.5), lo, hi });
    }
    // Rain: decorrelated stereo pink rain curtains plus a warm low brown patter, silent until a shower arrives.
    this.rainGain = bed.gain(0);
    for (const [pan, f0, rate] of [[-0.44, 2850, 0.94], [0.44, 3150, 1.06]] as const) {
      const bp = bed.filter('bandpass', f0, 0.72, bed.gain(0.68, bed.pan(pan, this.rainGain)));
      bed.noise(now, Infinity, bp, e.pink, rate);
      this.rainBps.push(bp);
    }
    const patter = bed.gain(0.36, this.rainGain);
    bed.noise(now, Infinity, bed.filter('lowpass', 820, 0.5, patter), e.brown, 1.1);

    this.nextGull = now + rnd(4, 12);
    this.nextBird = now + rnd(2, 7);
    this.nextCricket = now + rnd(1, 4);
    this.nextOwl = now + rnd(18, 36);
    this.nextDetail = now + rnd(22, 48);
    this.nextFlock = now + rnd(28, 56);
    this.nextDrop = now + 0.5;
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.tick();
  }

  private tick() {
    if (this.dead || this.ctx.state !== 'running') return;
    const now = this.ctx.currentTime;
    const horizon = now + LOOKAHEAD;
    for (const L of this.layers) {
      if (L.next < now) {
        // Re-anchor automation points cleanly after a tab pause or CPU stall so ramps never jump.
        L.body.gain.cancelScheduledValues(now);
        L.body.gain.setValueAtTime(Math.max(0.02, L.body.gain.value), now);
        L.lp.frequency.cancelScheduledValues(now);
        L.lp.frequency.setValueAtTime(Math.max(200, L.lp.frequency.value), now);
        L.wash.gain.cancelScheduledValues(now);
        L.wash.gain.setValueAtTime(Math.max(0, L.wash.gain.value), now);
        L.next = now;
      }
      while (L.next < horizon) L.next = this.wave(L, L.next);
    }
    for (const w of this.winds) {
      if (w.next < now) {
        w.g.gain.cancelScheduledValues(now);
        w.g.gain.setValueAtTime(Math.max(0.004, w.g.gain.value), now);
        w.bp.frequency.cancelScheduledValues(now);
        w.bp.frequency.setValueAtTime(Math.max(220, w.bp.frequency.value), now);
        w.next = now;
      }
      while (w.next < horizon) {
        const dur = rnd(2.8, 6.2);
        const gust = Math.random() < 0.16;
        w.g.gain.linearRampToValueAtTime(gust ? rnd(0.044, 0.068) : rnd(0.006, 0.03), w.next + dur);
        w.bp.frequency.exponentialRampToValueAtTime(gust ? rnd(w.hi * 0.78, w.hi) : rnd(w.lo, w.hi * 0.78), w.next + dur);
        if (this.rainLevel > 0.15) {
          for (const bp of this.rainBps) {
            bp.frequency.setTargetAtTime(gust ? rnd(3200, 3800) : rnd(2550, 3050), w.next, 1.4);
          }
        }
        w.next += dur;
      }
    }
    // By day gulls and songbirds; they fall quiet towards night, shelter in rain/storms, and recede when zoomed high overhead.
    const day = 1 - this.night;
    const alt = 0.45 + 0.55 * this.near;
    const fairWeather = clamp(1 - Math.max(0, this.rainLevel) * 2.2, 0, 1) * clamp(1 - this.storm * 1.5, 0, 1);
    if (this.nextGull < now) this.nextGull = now + rnd(2, 8);
    while (this.nextGull < horizon) {
      if (this.land && Math.random() < (0.04 + 0.96 * day) * day * fairWeather) {
        const v = this.event(rnd(0.22, 0.46) * alt, rnd(-0.8, 0.8), 0.6);
        gull(v, this.nextGull);
        v.seal();
      }
      this.nextGull += Math.random() < 0.25 ? rnd(1.2, 3) : rnd(9, 28);
    }
    if (this.nextBird < now) this.nextBird = now + rnd(1, 5);
    while (this.nextBird < horizon) {
      if (this.land && Math.random() < day * day * fairWeather) {
        const v = this.event(rnd(0.42, 0.76) * alt, rnd(-0.7, 0.7), 0.35);
        chirp(v, this.nextBird, 3 + Math.floor(Math.random() * 6), rnd(0.052, 0.095));
        v.seal();
      }
      this.nextBird += Math.random() < 0.3 ? rnd(0.6, 1.5) : rnd(5, 16);
    }
    if (this.nextCricket < now) this.nextCricket = now + rnd(0.5, 2);
    while (this.nextCricket < horizon) {
      if (this.land && this.night > 0.45 && this.rainLevel < 0.3 && this.storm < 0.3) {
        const pan = rnd(-0.8, 0.8);
        const v = this.event(rnd(0.05, 0.11) * this.night * alt, pan, 0.25);
        cricket(v, this.nextCricket);
        v.seal();
        // 35% of the time a neighbouring cricket answers softly on the opposite side.
        if (Math.random() < 0.35) {
          const v2 = this.event(rnd(0.035, 0.075) * this.night * alt, clamp(-pan * 0.75 + rnd(-0.2, 0.2), -0.85, 0.85), 0.32);
          cricket(v2, this.nextCricket + rnd(0.18, 0.42), rnd(3800, 4450));
          v2.seal();
        }
      }
      this.nextCricket += rnd(0.8, 2.3);
    }
    // Sparse individual raindrop patter ticks during steady rain.
    if (this.nextDrop < now) this.nextDrop = now + 0.3;
    while (this.nextDrop < horizon) {
      if (this.rainLevel > 0.25) {
        const v = this.event(rnd(0.03, 0.065) * this.rainLevel * alt, rnd(-0.85, 0.85), 0.22);
        rainDrop(v, this.nextDrop);
        v.seal();
      }
      this.nextDrop += this.rainLevel > 0.25 ? rnd(0.28, 0.85) / Math.max(0.4, this.rainLevel) : 1.5;
    }
    // Rare understated coastal micro-ambience: distant night owl, moored bell-buoy/creak, and far meadow sheep.
    if (this.nextOwl < now) this.nextOwl = now + rnd(16, 30);
    while (this.nextOwl < horizon) {
      if (this.land && this.night > 0.65 && this.rainLevel < 0.2 && this.storm < 0.2) {
        const v = this.event(rnd(0.07, 0.12) * this.night * alt, rnd(-0.75, 0.75), 0.72);
        nightOwl(v, this.nextOwl);
        v.seal();
      }
      this.nextOwl += rnd(28, 56);
    }
    if (this.nextDetail < now) this.nextDetail = now + rnd(18, 34);
    while (this.nextDetail < horizon) {
      if (this.land && this.storm < 0.45) {
        const v = this.event(rnd(0.06, 0.11) * alt, rnd(-0.8, 0.8), 0.75);
        coastalDetail(v, this.nextDetail);
        v.seal();
      }
      this.nextDetail += rnd(34, 68);
    }
    if (this.nextFlock < now) this.nextFlock = now + rnd(20, 40);
    while (this.nextFlock < horizon) {
      if (this.land && day > 0.6 && fairWeather > 0.75) {
        const v = this.event(rnd(0.05, 0.09) * alt, rnd(-0.75, 0.75), 0.68);
        distantSheep(v, this.nextFlock);
        v.seal();
      }
      this.nextFlock += rnd(36, 72);
    }
  }

  /** Schedules one swell starting at T; returns when the next one should start. */
  private wave(L: Layer, T: number): number {
    const P = rnd(5.5, 10);
    const A = rnd(0.45, 1);
    const crest = T + P * rnd(0.45, 0.6);
    const end = T + P;
    L.body.gain.linearRampToValueAtTime(0.05 + 0.45 * A, crest);
    L.body.gain.linearRampToValueAtTime(rnd(0.04, 0.08), end);
    L.lp.frequency.exponentialRampToValueAtTime(320 + 900 * A, crest);
    L.lp.frequency.exponentialRampToValueAtTime(rnd(300, 380), end);
    L.wash.gain.linearRampToValueAtTime(0, crest - 0.5);
    L.wash.gain.linearRampToValueAtTime(0.2 * A, crest + 0.25);
    expDecay(L.wash.gain, crest + 0.25, 0.2 * A, Math.max(0.4, end - (crest + 0.25)));
    L.washBp.frequency.setValueAtTime(rnd(2600, 4200), crest - 0.5);
    L.washBp.frequency.exponentialRampToValueAtTime(1500, end);
    return end;
  }

  private event(volume: number, pan: number, wet: number): Voice {
    const v = new Voice(this.e, this.bus, volume, pan, wet);
    this.events.add(v);
    v.onDone = () => this.events.delete(v);
    return v;
  }

  /** Smoothly fade out exponentially then destroy so leaving or disposing never clicks. */
  fadeOut(sec = 1.2) {
    if (this.dead) return;
    if (this.timer) (clearInterval(this.timer), (this.timer = null));
    const now = this.ctx.currentTime;
    for (const g of [this.dry, this.wet]) {
      g.gain.cancelScheduledValues(now);
      const cur = Math.max(0, g.gain.value);
      g.gain.setValueAtTime(cur, now);
      if (cur > 0.0001) expDecay(g.gain, now, cur, sec);
      else g.gain.setValueAtTime(0, now + sec);
    }
    if (this.stopTimer) clearTimeout(this.stopTimer);
    this.stopTimer = setTimeout(() => this.destroy(), (sec + 0.08) * 1000);
  }

  destroy() {
    if (this.dead) return;
    this.dead = true;
    if (this.stopTimer) (clearTimeout(this.stopTimer), (this.stopTimer = null));
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.bed.destroy();
    for (const v of [...this.events]) v.destroy();
    this.events.clear();
    this.dry.disconnect();
    this.wet.disconnect();
  }
}
