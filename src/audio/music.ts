// Generative pastoral music: Markov chord walk in D major (with a mixolydian bVII), warm pads, soft bass,
// marimba/kalimba arpeggios with drifting density, an occasional breathy flute phrase and glockenspiel glints.
import { expDecay, glide, mtof, perc, pick, ramp, rnd, Voice, type Bus, type Engine } from './core';

const TICK_MS = 250;
const LOOKAHEAD = 1.3;
const TONIC = 50; // D3

type ChordName = 'I' | 'ii' | 'iii' | 'IV' | 'V' | 'vi' | 'bVII';

const CHORDS: Record<ChordName, { root: number; third: number; color: readonly number[] }> = {
  I: { root: 0, third: 4, color: [14, 11, 2] },
  ii: { root: 2, third: 3, color: [10, 14] },
  iii: { root: 4, third: 3, color: [10, 14] },
  IV: { root: 5, third: 4, color: [14, 11] },
  V: { root: 7, third: 4, color: [10, 14, 5] },
  vi: { root: 9, third: 3, color: [10, 14] },
  bVII: { root: 10, third: 4, color: [14] },
};

const NEXT: Record<ChordName, readonly (readonly [ChordName, number])[]> = {
  I: [['IV', 3], ['vi', 2], ['V', 1.5], ['iii', 1.1], ['ii', 1], ['bVII', 0.8]],
  ii: [['V', 3], ['IV', 1.5], ['vi', 1], ['iii', 0.7]],
  iii: [['vi', 2.6], ['IV', 2.2], ['ii', 1.2]],
  IV: [['I', 3], ['V', 2], ['ii', 1], ['vi', 1], ['iii', 0.8]],
  V: [['I', 3], ['vi', 2], ['IV', 1.2], ['iii', 0.8]],
  vi: [['IV', 3], ['ii', 1.5], ['V', 1.5], ['iii', 1.0], ['I', 1]],
  bVII: [['IV', 2], ['I', 3], ['vi', 0.9]],
};

const MOODY = new Set<ChordName>(['ii', 'iii', 'vi', 'bVII']);

const MELODY = [69, 71, 74, 76, 78, 81, 83, 86]; // D major pentatonic, A4..D6
const GLOCK = [86, 88, 90, 93, 95, 98];
const BAR_WEIGHT = [1, 0.35, 0.7, 0.4, 0.85, 0.35, 0.65, 0.45];

type Ev =
  | { k: 'arp'; m: number; vel: number }
  | { k: 'lead'; m: number; steps: number; first?: boolean }
  | { k: 'glock'; m: number }
  | { k: 'bass'; m: number; vel: number };

function weighted<T>(opts: readonly (readonly [T, number])[]): T {
  let sum = 0;
  for (const [, w] of opts) sum += w;
  let x = Math.random() * sum;
  for (const [o, w] of opts) if ((x -= w) <= 0) return o;
  return opts[opts.length - 1][0];
}

function nearestChordTone(i: number, pcs: ReadonlySet<number>): number {
  for (let d = 0; d < MELODY.length; d++) {
    for (const j of [i - d, i + d]) if (j >= 0 && j < MELODY.length && pcs.has((MELODY[j] - TONIC) % 12)) return j;
  }
  return i;
}

export class Music {
  private readonly ctx: BaseAudioContext;
  private readonly dry: GainNode;
  private readonly wet: GainNode;
  private readonly bus: Bus;
  private readonly voices = new Set<Voice>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private stopTimer: ReturnType<typeof setTimeout> | null = null;
  private dead = false;
  private night = 0;
  private storm = 0;
  private tension = 0;
  private stopping = false;

  /** Gently darken pads and soften sparkles as the island settles into night (0..1). */
  setNight(n: number) {
    this.night = Math.max(0, Math.min(1, n));
  }

  /** Respond subtly to storm weather and late-game/raider tension without breaking the island's calm. */
  setMood(night: number, storm: number, tension = this.tension) {
    this.night = Math.max(0, Math.min(1, night));
    this.storm = Math.max(0, Math.min(1, storm));
    this.tension = Math.max(0, Math.min(1, tension));
  }

  private next: number;
  private pos = 0;
  private len = 16;
  private stepDur = 0.45;
  private targetStepDur = 0.45;
  private chord: ChordName = 'I';
  private plan: Ev[][] = [];
  private density = 0.35;
  private timbre: 'marimba' | 'kalimba' | 'lute' = 'marimba';
  private ratio = 4;
  private pluckDecay = 1.3;
  private sectionLeft = 0;
  private lastMelody = false;
  private motif: number[] = [];
  private lastPad: number[] = [];
  private arpIdx = 3;
  private arpDir = 1;

  constructor(private readonly e: Engine, level = 0.3) {
    const ctx = (this.ctx = e.ctx);
    const now = ctx.currentTime;
    this.dry = ctx.createGain();
    this.wet = ctx.createGain();
    for (const [g, dest] of [[this.dry, e.music.dry], [this.wet, e.music.wet]] as const) {
      g.gain.setValueAtTime(0, now);
      g.gain.linearRampToValueAtTime(level, now + 4);
      g.connect(dest);
    }
    this.bus = { dry: this.dry, wet: this.wet };
    this.next = now + 0.3;
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.tick();
  }

  private tick() {
    if (this.dead || this.stopping || this.ctx.state !== 'running') return;
    const now = this.ctx.currentTime;
    if (this.next < now) this.next = now + 0.05;
    while (this.next < now + LOOKAHEAD) {
      if (this.pos === 0) this.beginChord(this.next);
      for (const ev of this.plan[this.pos]) this.play(ev, this.next + rnd(-0.006, 0.012));
      this.next += this.stepDur;
      if (++this.pos >= this.len) this.pos = 0;
    }
  }

  private newSection() {
    this.sectionLeft = 5 + Math.floor(Math.random() * 6);
    this.timbre = pick(['marimba', 'kalimba', 'lute'] as const);
    this.ratio = this.timbre === 'marimba' ? 4 : this.timbre === 'kalimba' ? rnd(5.2, 5.9) : 2;
    this.pluckDecay = this.timbre === 'lute' ? rnd(1.3, 1.9) : rnd(1.0, 1.65);
    const bpm = rnd(62, 72) - this.night * 6 + this.tension * 4;
    this.targetStepDur = 60 / bpm / 2;
    this.density = rnd(0.2, 0.5) * (1 - this.night * 0.25) * (1 + this.tension * 0.14);
  }

  /** Shift upper chord tones by octaves to minimise semitone leaps from the previous chord pad. */
  private voiceLead(root: number, tones: number[]): number[] {
    if (!this.lastPad.length) {
      this.lastPad = tones;
      return tones;
    }
    const avg = this.lastPad.reduce((a, b) => a + b, 0) / this.lastPad.length;
    const out = tones.map((n, idx) => {
      if (idx === 0) return root;
      let best = n;
      let bestD = Math.abs(n - avg);
      for (const shift of [-12, 12]) {
        const cand = n + shift;
        if (cand < root + 3 || cand > 78) continue;
        const d = Math.abs(cand - avg);
        if (d < bestD) {
          bestD = d;
          best = cand;
        }
      }
      return best;
    });
    this.lastPad = out;
    return out;
  }

  private beginChord(t: number) {
    if (this.plan.length) {
      const mood = Math.min(1, this.storm * 0.8 + this.tension * 0.6);
      const opts = mood > 0.2 ? NEXT[this.chord].map(([n, w]) => [n, MOODY.has(n) ? w * (1 + mood * 1.15) : w * (1 - mood * 0.25)] as const) : NEXT[this.chord];
      this.chord = weighted(opts);
    }
    if (--this.sectionLeft <= 0) this.newSection();
    // Ease tempo gently across chords rather than jumping abruptly at section boundaries.
    this.stepDur += (this.targetStepDur - this.stepDur) * 0.38;
    const c = CHORDS[this.chord];
    this.len = this.chord !== 'I' && Math.random() < 0.18 ? 8 : 16;
    this.density = Math.min(0.6, Math.max(0.12, this.density + rnd(-0.08, 0.08)));
    const breath = Math.random() < 0.12;

    let base = TONIC + c.root;
    if (base > 57) base -= 12;
    const color = Math.random() < 0.58 ? pick(c.color) : null;
    const rawPad = [base, base + 7, base + 12 + c.third];
    if (color !== null) rawPad.push(base + 12 + color);
    const padNotes = this.voiceLead(base, rawPad);
    this.pad(t, padNotes, this.len * this.stepDur);

    const plan: Ev[][] = Array.from({ length: this.len }, () => []);
    plan[0].push({ k: 'bass', m: base - 12, vel: 0.22 });
    if (this.len === 16 && Math.random() < 0.4 + this.tension * 0.2) plan[8].push({ k: 'bass', m: base - 5, vel: 0.12 });

    const tones = [0, 7, c.third, 12 + c.third, ...(color !== null ? [color] : [])];
    const pool = [
      ...new Set(
        [0, 12, 24]
          .flatMap((o) => tones.map((x) => TONIC + c.root + x + o))
          .filter((m) => m >= 62 && m <= 86),
      ),
    ].sort((a, b) => a - b);
    if (!breath) {
      for (let s = 0; s < this.len; s++) {
        const w = BAR_WEIGHT[s % 8];
        if (s !== 0 && Math.random() > this.density * w * 1.6) continue;
        if (Math.random() < 0.15) this.arpDir = -this.arpDir;
        this.arpIdx += this.arpDir * (Math.random() < 0.75 ? 1 : 2);
        if (this.arpIdx >= pool.length) {
          this.arpIdx = pool.length - 2;
          this.arpDir = -1;
        }
        if (this.arpIdx < 0) {
          this.arpIdx = 1;
          this.arpDir = 1;
        }
        this.arpIdx = Math.max(0, Math.min(pool.length - 1, this.arpIdx));
        plan[s].push({ k: 'arp', m: pool[this.arpIdx], vel: 0.12 * (0.65 + 0.35 * w) * rnd(0.8, 1.1) });
      }
    }

    if (this.len === 16 && Math.random() < (this.lastMelody ? 0.15 : 0.34)) {
      this.lastMelody = true;
      const chordPcs = new Set([c.root, c.root + 7, c.root + c.third].map((x) => x % 12));
      let s = pick([2, 4, 4, 6]);
      // 40% of phrases echo a gentle variation of the island's remembered motif for thematic continuity.
      const reuse = this.motif.length >= 3 && Math.random() < 0.4;
      const shift = reuse ? pick([-1, 0, 1]) : 0;
      const count = reuse ? this.motif.length : 3 + Math.floor(Math.random() * 3);
      let i = reuse ? Math.max(0, Math.min(MELODY.length - 1, this.motif[0] + shift)) : Math.floor(rnd(1, MELODY.length - 2));
      const built: number[] = [];
      for (let n = 0; n < count && s < this.len - 2; n++) {
        if (reuse && n > 0) i = Math.max(0, Math.min(MELODY.length - 1, this.motif[n] + shift));
        const last = n === count - 1 || s >= this.len - 6;
        if (last) i = nearestChordTone(i, chordPcs);
        built.push(i);
        const steps = last ? Math.min(6, this.len - s) : pick([2, 2, 3, 4]);
        plan[s].push({ k: 'lead', m: MELODY[i], steps, first: n === 0 });
        s += steps;
        if (last) break;
        if (!reuse) i = Math.max(0, Math.min(MELODY.length - 1, i + pick([-2, -1, -1, 1, 1, 2])));
      }
      if (!reuse && built.length >= 3) this.motif = built;
    } else this.lastMelody = false;

    const glockChance = 0.18 * (1 - this.night * 0.65) * (1 - this.storm * 0.7);
    if (Math.random() < glockChance) plan[Math.floor(rnd(2, this.len))].push({ k: 'glock', m: pick(GLOCK) });
    this.plan = plan;
  }

  private voice(pan: number, wet: number): Voice {
    const v = new Voice(this.e, this.bus, 1, pan, wet);
    this.voices.add(v);
    v.onDone = () => this.voices.delete(v);
    return v;
  }

  private play(ev: Ev, t: number) {
    if (ev.k === 'arp') {
      const v = this.voice(rnd(-0.38, 0.38), 0.35);
      const f = mtof(ev.m);
      const lp = this.timbre === 'lute' ? v.filter('lowpass', 2400 * (1 - this.night * 0.25), 0.6) : v.out;
      const g1 = v.gain(0, lp);
      v.osc(this.timbre === 'lute' ? 'triangle' : 'sine', f, t, t + this.pluckDecay + 0.1, g1);
      perc(g1.gain, t, ev.vel, 0.0025, this.pluckDecay);
      if (f * this.ratio < 12000) {
        const g2 = v.gain(0, lp);
        v.osc('sine', f * this.ratio, t, t + (this.timbre === 'lute' ? this.pluckDecay * 0.55 : 0.3), g2);
        perc(g2.gain, t, ev.vel * (this.timbre === 'lute' ? 0.22 : 0.26), 0.001, this.pluckDecay * (this.timbre === 'lute' ? 0.42 : 0.1));
      }
      const g3 = v.gain(0, lp);
      v.osc('triangle', f * (this.timbre === 'lute' ? 3 : 2), t, t + this.pluckDecay * 0.4 + 0.05, g3);
      perc(g3.gain, t, ev.vel * 0.09, 0.002, this.pluckDecay * 0.32);
      // Tiny felt-mallet / finger-pluck pink transient so plucks feel tactile and acoustic.
      const mg = v.gain(0, lp);
      v.noise(t, t + 0.025, v.filter('bandpass', Math.min(3400, f * 2.6), 1.4, mg), this.e.pink);
      perc(mg.gain, t, ev.vel * 0.32, 0.0008, 0.009);
      v.seal();
    } else if (ev.k === 'lead') {
      const v = this.voice(rnd(-0.18, 0.18), 0.45);
      const f = mtof(ev.m);
      const dur = ev.steps * this.stepDur;
      const end = t + dur + 0.55;
      const g = v.gain(0, v.filter('lowpass', 2350 * (1 - this.storm * 0.22), 0.6));
      const o1 = v.osc('triangle', f, t, end, g);
      const o2 = v.osc('sine', f * 2, t, end, v.gain(0.11, g));
      if (ev.first) {
        glide(o1.frequency, t, [[0, f * 0.975], [0.048, f]]);
        glide(o2.frequency, t, [[0, f * 1.95], [0.048, f * 2]]);
      }
      const vib = v.gain(0, null);
      vib.connect(o1.detune);
      vib.connect(o2.detune);
      v.osc('sine', rnd(4.8, 5.6), t, end, vib);
      ramp(vib.gain, t, [[0, 0], [Math.min(0.35, dur * 0.5), 0], [Math.min(0.9, dur), 10]]);
      ramp(g.gain, t, [[0, 0], [0.09, 0.07], [dur, 0.058]]);
      expDecay(g.gain, t + dur, 0.058, 0.44);
      const bg = v.gain(0);
      v.noise(t, end, v.filter('bandpass', f * 2, 2, bg), this.e.pink);
      ramp(bg.gain, t, [[0, 0], [0.05, 0.019], [0.25, 0.006], [dur, 0.004]]);
      expDecay(bg.gain, t + dur, 0.004, 0.34);
      v.seal();
    } else if (ev.k === 'glock') {
      const v = this.voice(rnd(-0.5, 0.5), 0.5);
      const f = mtof(ev.m);
      const nyq = this.ctx.sampleRate * 0.42;
      for (const [ratio, a, d] of [[1, 0.04, 1.6], [2.76, 0.012, 0.5], [5.4, 0.006, 0.2]] as const) {
        if (f * ratio >= nyq) continue;
        const g = v.gain(0);
        v.osc('sine', f * ratio, t, t + d + 0.05, g);
        perc(g.gain, t, a, 0.002, d);
      }
      v.seal();
    } else {
      const v = this.voice(0, 0.1);
      const f = mtof(ev.m);
      const g = v.gain(0, v.filter('lowpass', 420, 0.7));
      v.osc('sine', f, t, t + 3.1, g);
      v.osc('triangle', f, t, t + 3.1, v.gain(0.3, g));
      ramp(g.gain, t, [[0, 0], [0.05, ev.vel], [0.7, ev.vel * 0.7]]);
      expDecay(g.gain, t + 0.7, ev.vel * 0.7, 2.3);
      v.seal();
    }
  }

  private pad(t: number, notes: readonly number[], dur: number) {
    const v = this.voice(0, 0.5);
    const g = v.gain(0);
    const lp = v.filter('lowpass', 440, 0.5, g);
    // Shorter exponential release (~1.3 s) keeps neighbouring chords from blurring together on 8-step bars.
    const rel = 1.3;
    const end = t + dur + rel + 0.1;
    notes.forEach((m, idx) => {
      const spread = notes.length > 1 ? ((idx / (notes.length - 1)) * 2 - 1) * 0.25 : 0;
      const pan = v.pan(spread, lp);
      for (const det of [-6, 6]) {
        const o = v.osc(this.e.warm, mtof(m), t, end, pan);
        o.detune.value = det + rnd(-2, 2);
      }
    });
    const bright = rnd(720, 1020) * (1 - this.night * 0.3 - this.storm * 0.24);
    ramp(lp.frequency, t, [[0, 400], [dur * 0.5, Math.max(360, bright)], [dur + rel, 400]]);
    const amp = 0.038 / Math.sqrt(notes.length / 3);
    ramp(g.gain, t, [[0, 0], [1.4, amp], [dur, amp * 0.88]]);
    expDecay(g.gain, t + dur, amp * 0.88, rel);
    v.seal();
  }

  /** Smoothly fade out exponentially and destroy so game-over or title transitions never click or clash. */
  fadeOut(sec = 1.5, onDone?: () => void) {
    if (this.dead) return;
    this.stopping = true;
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
    this.stopTimer = setTimeout(() => {
      this.destroy();
      onDone?.();
    }, (sec + 0.08) * 1000);
  }

  destroy() {
    if (this.dead) return;
    this.dead = true;
    if (this.stopTimer) (clearTimeout(this.stopTimer), (this.stopTimer = null));
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const v of [...this.voices]) v.destroy();
    this.voices.clear();
    this.dry.disconnect();
    this.wet.disconnect();
  }
}
