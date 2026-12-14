// One-shot sound recipes. Each receives a fresh Voice, a start time and a pitch multiplier `r`.
import { expDecay, glide, mtof, perc, pick, ramp, rnd, type Voice } from './core';

type Recipe = (v: Voice, t: number, r: number) => void;

type Partial3 = readonly [ratio: number, amp: number, decay: number];

const BELL: readonly Partial3[] = [
  [1, 1, 1],
  [2.0, 0.42, 0.55],
  [3.01, 0.18, 0.32],
  [4.18, 0.11, 0.2],
  [5.43, 0.05, 0.12],
];
const SOFT_BELL: readonly Partial3[] = [
  [0.5, 0.18, 1.4],
  [1, 1, 1],
  [2.0, 0.28, 0.5],
  [3.0, 0.1, 0.3],
  [4.07, 0.05, 0.18],
];
const COIN: readonly Partial3[] = [
  [1, 1, 1],
  [1.71, 0.65, 0.7],
  [2.53, 0.45, 0.5],
  [3.32, 0.3, 0.35],
];
const STEEL: readonly Partial3[] = [
  [1, 1, 1],
  [2.43, 0.55, 0.6],
  [3.91, 0.35, 0.4],
  [5.62, 0.22, 0.25],
];

// D major / pentatonic so in-game chimes sit inside the music's key.
const PENTA = [74, 76, 78, 81, 83, 86, 88, 90, 93, 95];

/** Sum of decaying sine partials. */
export function bell(v: Voice, t: number, f: number, amp: number, decay: number, dest: AudioNode = v.out, partials: readonly Partial3[] = BELL) {
  for (const [ratio, a, d] of partials) {
    const fr = f * ratio;
    if (fr > 15000) continue;
    const g = v.gain(0, dest);
    v.osc('sine', fr, t, t + decay * d + 0.06, g);
    perc(g.gain, t, amp * a, 0.002, decay * d);
  }
}

/** Short noise excitation ringing through resonant band-passes: the core of every wooden hit. */
function knock(v: Voice, t: number, amp: number, freqs: readonly number[], q: number, dest: AudioNode = v.out, len = 0.007, buf: AudioBuffer = v.e.pink) {
  const exc = v.gain(0, null);
  v.noise(t, t + len + 0.05, exc, buf);
  perc(exc.gain, t, amp * 1.12, 0.0008, len);
  for (const f of freqs) exc.connect(v.filter('bandpass', f, q, dest));
}

/** Sine body with a downward pitch drop (wooden/stone mass hitting the table). */
function thump(v: Voice, t: number, f0: number, f1: number, amp: number, decay: number, dest: AudioNode = v.out) {
  const g = v.gain(0, dest);
  const o = v.osc('sine', f0, t, t + decay + 0.05, g);
  glide(o.frequency, t, [[0, f0], [decay * 0.7, f1]]);
  perc(g.gain, t, amp, 0.003, decay);
}

/** Band-passed noise sweep through three frequencies with a rise and smooth exponential tail. */
function sweep(v: Voice, t: number, dur: number, f: readonly [number, number, number], q: number, amp: number, dest: AudioNode = v.out, buf?: AudioBuffer) {
  const g = v.gain(0, dest);
  const bp = v.filter('bandpass', f[0], q, g);
  v.noise(t, t + dur + 0.06, bp, buf);
  glide(bp.frequency, t, [[0, f[0]], [dur * 0.5, f[1]], [dur, f[2]]]);
  ramp(g.gain, t, [[0, 0], [dur * 0.42, amp]]);
  expDecay(g.gain, t + dur * 0.42, amp, dur * 0.58 + 0.02);
}

/** Filtered noise burst (perc envelope). */
function burst(v: Voice, t: number, type: BiquadFilterType, freq: number, q: number, amp: number, decay: number, dest: AudioNode = v.out, buf?: AudioBuffer) {
  const g = v.gain(0, dest);
  v.noise(t, t + decay + 0.06, v.filter(type, freq, q, g), buf);
  perc(g.gain, t, amp, 0.002, decay);
}

/** What a piece comes down on: the terrain under it (and whether the sea is right there). */
export type Ground = 'stone' | 'clay' | 'earth' | 'grass' | 'leaves' | 'sand';

/** How soft each ground is: it takes the edge off the piece's own knock (a lowpass, Hz). */
export const GROUND_DAMP: Record<Ground, number> = { stone: 20000, clay: 9000, earth: 7000, grass: 8000, leaves: 9000, sand: 6500 };

/**
 * The ground's part in a piece landing, on top of the piece's own sound (`weight`: a road 0.6, a
 * house 1, a city 1.4). Stone rings and pebbles skitter; clay gives a dull dense knock and a puff
 * of dust; tilled earth a soft thud and a crisp of straw; grass a thud and a swish; the forest
 * floor a twig snapping and leaves rustling; sand a muffled thud and a hiss of grains. By the sea,
 * a slap of water too.
 */
export function groundLayer(v: Voice, t: number, ground: Ground, weight: number, r: number, wet = false) {
  const w = weight * 0.58;
  switch (ground) {
    case 'stone':
      knock(v, t, 0.55 * w, [1750 * r, 2750 * r, 3800 * r], 14, v.gain(0.9), 0.004);
      knock(v, t + rnd(0.012, 0.02), 0.25 * w, [2200 * r, 3300 * r], 12, v.gain(0.75), 0.003);
      crackles(v, t + 0.04, 0.14 + 0.06 * w, 4 + Math.round(4 * w), 0.18 * w, v.filter('bandpass', 3000 * r, 1.4));
      break;
    case 'clay':
      knock(v, t, 0.6 * w, [310 * r, 620 * r, 940 * r], 5.5, v.gain(0.9), 0.009);
      burst(v, t + 0.01, 'lowpass', 1200 * r, 0.6, 0.35 * w, 0.16, v.out, v.e.pink);
      break;
    case 'earth':
      thump(v, t, 120 * r, 70 * r, 0.35 * w, 0.1);
      burst(v, t, 'lowpass', 700 * r, 0.6, 0.4 * w, 0.08, v.out, v.e.brown);
      crackles(v, t + 0.005, 0.12, 6 + Math.round(5 * w), 0.16 * w, v.filter('bandpass', 3200 * r, 1.0));
      break;
    case 'grass':
      thump(v, t, 130 * r, 80 * r, 0.3 * w, 0.08);
      sweep(v, t, 0.14, [2200 * r, 3200 * r, 1800 * r], 1.1, 0.24 * w, v.out, v.e.pink);
      break;
    case 'leaves':
      thump(v, t, 125 * r, 75 * r, 0.28 * w, 0.09);
      if (Math.random() < 0.7) knock(v, t + rnd(0.005, 0.02), 0.35 * w, [2200 * r, 3300 * r], 8, v.gain(0.8), 0.002);
      crackles(v, t + 0.02, 0.22 + 0.08 * w, 10 + Math.round(6 * w), 0.14 * w, v.filter('bandpass', 3800 * r, 0.9));
      break;
    case 'sand':
      thump(v, t, 105 * r, 62 * r, 0.32 * w, 0.12);
      sweep(v, t, 0.22, [3800 * r, 2800 * r, 1900 * r], 0.8, 0.2 * w, v.out, v.e.pink);
      break;
  }
  if (wet) {
    // A wave's slap on the rocks below, a breath after the landing.
    sweep(v, t + rnd(0.06, 0.12), 0.32, [1400 * r, 700 * r, 380 * r], 1.2, 0.22 * w, v.out, v.e.pink);
  }
}

/** Brass-like note: detuned saws through a blooming lowpass, lip-breath onset, stereo spread and held vibrato. */
function brass(v: Voice, t: number, f: number, dur: number, amp: number, bright = 2200, dest: AudioNode = v.out) {
  const out = dest === v.out && !v.placed ? v.pan(rnd(-0.3, 0.3), dest) : dest;
  const g = v.gain(0, out);
  const lp = v.filter('lowpass', f * 1.5, 1.1, g);
  const vibDepth = dur >= 0.35 ? v.gain(0, null) : null;
  if (vibDepth) {
    v.osc('sine', rnd(4.5, 5.1), t, t + dur + 0.45, vibDepth);
    ramp(vibDepth.gain, t, [[0, 0], [0.22, 0], [Math.max(0.32, dur * 0.8), f * 0.0085]]);
  }
  for (const det of [-7, 6]) {
    const o = v.osc('sawtooth', f, t, t + dur + 0.5, lp);
    o.detune.value = det;
    if (vibDepth) vibDepth.connect(o.frequency);
    glide(o.frequency, t, [[0, f * 0.975], [0.065, f]]);
  }
  // Brief lip-breath puff at note onset softens the raw sawtooth edge.
  burst(v, t, 'bandpass', Math.min(3200, f * 3.8), 1.4, amp * 0.35, 0.02, out, v.e.pink);
  glide(lp.frequency, t, [[0, f * 1.4], [0.09, Math.max(bright, f * 2)], [Math.max(dur, 0.12), Math.max(bright * 0.55, f * 1.6)], [dur + 0.45, f * 1.1]]);
  ramp(g.gain, t, [[0, 0], [0.045, amp], [Math.max(dur, 0.06), amp * 0.72]]);
  expDecay(g.gain, t + Math.max(dur, 0.06), amp * 0.72, 0.42);
}

/** Expressive songbird warble phrase with subtle syrinx FM trill and smooth exponential note tails. */
export function chirp(v: Voice, t: number, notes: number, amp: number, dest: AudioNode = v.out) {
  const base = rnd(2450, 3450);
  const plan: [number, number, number, number][] = [];
  let tn = t;
  for (let i = 0; i < notes; i++) {
    const d = rnd(0.045, 0.11);
    const up = Math.random() < 0.58;
    const f0 = base * rnd(0.86, 1.14) * (up ? 1 : 1.32);
    plan.push([tn, d, f0, f0 * (up ? rnd(1.26, 1.54) : rnd(0.68, 0.84))]);
    tn += d + rnd(0.032, 0.085);
  }
  const g = v.gain(0, dest);
  const o = v.osc('sine', base, t, tn + 0.05, g);
  // Subtle rapid FM syrinx trill turns a sterile sine sweep into a living coastal warbler.
  const trill = v.osc('sine', rnd(26, 38), t, tn + 0.05, v.gain(base * 0.022, o.frequency));
  void trill;
  for (const [ts, d, f0, f1] of plan) {
    const pk = amp * rnd(0.62, 1);
    o.frequency.setValueAtTime(f0, ts);
    o.frequency.exponentialRampToValueAtTime(f1, ts + d);
    g.gain.setValueAtTime(0, ts);
    g.gain.linearRampToValueAtTime(pk, ts + 0.008);
    expDecay(g.gain, ts + 0.008, pk, Math.max(0.028, d - 0.006));
  }
}

/** Crackle bursts on one pink-noise source (fire, rustling leaves, stone grit). */
function crackles(v: Voice, t: number, span: number, count: number, amp: number, dest: AudioNode, minLen = 0.001, maxLen = 0.004) {
  const g = v.gain(0, dest);
  v.noise(t, t + span + 0.05, g, v.e.pink);
  const times: number[] = [];
  for (let i = 0; i < count; i++) times.push(t + Math.random() * span);
  times.sort((a, b) => a - b);
  let last = -1;
  for (const tc of times) {
    if (tc < last + 0.002) continue;
    const len = rnd(minLen, maxLen);
    g.gain.setValueAtTime(0, tc);
    g.gain.linearRampToValueAtTime(amp * rnd(0.2, 1), tc + 0.0004);
    g.gain.exponentialRampToValueAtTime(0.0001, tc + len);
    g.gain.setValueAtTime(0, tc + len + 0.0002);
    last = tc + len + 0.0002;
  }
}

/** Two dice tumbling on wood (2D board): a quick hand shake, then per-die excitation trains. */
const dice: Recipe = (v, t, r) => {
  const body = v.filter('lowpass', 5600, 0.5);
  // Brief cupped-hand rattle before release so the roll feels tossed onto the table.
  knock(v, t, 0.34, [1180 * r, 2150 * r], 5.5, body, 0.006);
  knock(v, t + 0.048, 0.42, [1320 * r, 2380 * r], 5.5, body, 0.006);
  const base = t + 0.085;
  for (let d = 0; d < 2; d++) {
    const t0 = base + d * rnd(0.012, 0.045);
    const hits: [number, number, boolean][] = [];
    let tt = t0;
    let a = 1;
    hits.push([tt, a, false]);
    for (let b = 0; b < 2; b++) {
      tt += rnd(0.06, 0.1) * (b ? 0.75 : 1);
      a *= rnd(0.55, 0.72);
      hits.push([tt, a, d === 0 && b === 0 && Math.random() < 0.6]);
    }
    a = rnd(0.45, 0.6);
    while (tt < t0 + rnd(0.54, 0.62)) {
      tt += rnd(0.045, 0.085);
      a *= rnd(0.82, 0.95);
      hits.push([tt, a * rnd(0.7, 1.15), false]);
      if (Math.random() < 0.3) {
        tt += rnd(0.013, 0.022);
        hits.push([tt, a * 0.45, false]);
      }
    }
    let gap = rnd(0.045, 0.06);
    a = Math.min(a, 0.25);
    for (let k = 0; k < 4; k++) {
      tt += gap;
      gap *= 0.68;
      a *= 0.62;
      hits.push([tt, a, false]);
    }
    const end = tt + 0.12;
    const mix = v.pan(d ? rnd(0.12, 0.35) : rnd(-0.35, -0.12), body);
    const exc = v.gain(0, null);
    v.noise(t0, end, exc, v.e.pink);
    const bpLo = v.filter('bandpass', 320, 1.4, v.gain(0.95, mix));
    const bp1 = v.filter('bandpass', 1420, 4.2, v.gain(1.05, mix));
    const bp2 = v.filter('bandpass', 2750, 3.8, v.gain(0.85, mix));
    const wood = v.filter('lowpass', 1200, 0.7, v.gain(0.75, mix));
    for (const n of [bpLo, bp1, bp2, wood]) exc.connect(n);
    let prev = -1;
    for (const [ti, ai, clack] of hits) {
      if (ti < prev + 0.011) continue;
      const len = clack ? 0.006 : rnd(0.008, 0.014);
      // Smooth tiny retune constant prevents filter-state clicks while still varying each face hit.
      bp1.frequency.setTargetAtTime(rnd(1150, 1950) * r * (clack ? 1.4 : 1), ti, 0.002);
      bp2.frequency.setTargetAtTime(rnd(2350, 3350) * r * (clack ? 1.25 : 1), ti, 0.002);
      exc.gain.setValueAtTime(0, ti);
      exc.gain.linearRampToValueAtTime(Math.min(1, ai * 0.98), ti + 0.0008);
      exc.gain.exponentialRampToValueAtTime(0.0001, ti + len);
      exc.gain.setValueAtTime(0, ti + len + 0.0005);
      prev = ti + len + 0.0005;
    }
  }
  thump(v, base, 170 * r, 100 * r, 0.42, 0.1);
};

/** 3D dice hand-throw: two cupped ivory clacks and an airy wrist release before water entry. */
const diceThrow: Recipe = (v, t, r) => {
  const p = r * rnd(0.95, 1.05);
  const taps = Math.random() < 0.45 ? 3 : 2;
  let tk = t;
  for (let i = 0; i < taps; i++) {
    const pan = v.pan(rnd(-0.18, 0.18));
    const a = i === taps - 1 ? 0.96 : 0.72 + i * 0.12;
    thump(v, tk, 310 * p, 180 * p, 0.44 * a, 0.032, pan);
    knock(v, tk, 1.05 * a, [1080 * p, 1980 * p, 3020 * p], 5.5, v.gain(0.98, pan), 0.0065);
    tk += rnd(0.048, 0.068);
  }
  sweep(v, tk + 0.01, 0.17, [540 * p, 1480 * p, 820 * p], 1.1, 0.78, v.out, v.e.pink);
};

/** Mid-air 3D ivory die-to-die knock, velocity-scaled by the rigid-body impulse. */
const diceClick: Recipe = (v, t, r) => {
  const p = r * rnd(0.94, 1.06);
  thump(v, t, 370 * p, 210 * p, 0.46, 0.028);
  knock(v, t, 1.18, [1260 * p, 2280 * p, 3360 * p], 6.8, v.gain(0.98), 0.0055);
};

/**
 * 3D ocean die splashdown: hydrodynamic entry slap, Minnaert air-cavity upward ker-plunk,
 * warm spray crown and rising surface bubbles.
 */
const diceSplash: Recipe = (v, t, r) => {
  const p = r * rnd(0.95, 1.05);
  // 1. Entry slap + body displacement.
  thump(v, t, 190 * p, 72 * p, 0.62, 0.1);
  burst(v, t, 'lowpass', 1350 * p, 0.7, 0.78, 0.16, v.out, v.e.pink);
  // 2. Underwater Minnaert cavity collapse ("ker-plunk" upward pitch bend).
  const cg = v.gain(0);
  const co = v.osc('sine', 148 * p, t + 0.016, t + 0.13, cg);
  glide(co.frequency, t + 0.016, [[0, 148 * p], [0.042, 415 * p], [0.09, 310 * p]]);
  perc(cg.gain, t + 0.016, 0.46, 0.005, 0.082);
  // 3. Crown spray and rising bubble chirps.
  const sg = v.gain(0);
  const bp = v.filter('bandpass', 1800 * p, 0.85, sg);
  v.noise(t + 0.018, t + 0.36, bp, v.e.pink);
  glide(bp.frequency, t + 0.018, [[0, 1850 * p], [0.24, 620 * p]]);
  ramp(sg.gain, t + 0.018, [[0, 0], [0.018, 0.72]]);
  expDecay(sg.gain, t + 0.036, 0.72, 0.28);
  const n = 4 + Math.floor(Math.random() * 3);
  for (let i = 0; i < n; i++) {
    const td = t + rnd(0.055, 0.36);
    const f = rnd(540, 1180) * p;
    const dg = v.gain(0, v.pan(rnd(-0.38, 0.38)));
    const o = v.osc('sine', f, td, td + 0.065, dg);
    glide(o.frequency, td, [[0, f], [0.038, f * rnd(1.65, 2.1)]]);
    perc(dg.gain, td, rnd(0.15, 0.25), 0.002, 0.044);
  }
};

/** Soft papery tick for each card landing in a hand. */
const cardLand: Recipe = (v, t, r) => {
  const p = r * rnd(0.9, 1.12);
  thump(v, t, 280 * p, 160 * p, 0.34, 0.028);
  const g = v.gain(0);
  const g2 = v.gain(0);
  const src = v.noise(t, t + 0.07, v.filter('bandpass', 1550 * p, 1.0, g), v.e.pink);
  src.connect(v.filter('lowpass', 760 * p, 0.7, g2));
  perc(g.gain, t, 0.92, 0.0015, 0.032);
  perc(g2.gain, t + 0.002, 0.96, 0.002, 0.045);
};

/** Card slide/flip: warm papery brush ending in a light snap. */
const card: Recipe = (v, t, r) => {
  const p = r * rnd(0.96, 1.04);
  const gScale = rnd(0.92, 1.0);
  sweep(v, t, 0.2, [680 * p, 1700 * p, 2250 * p], 0.9, 0.98 * gScale, v.out, v.e.pink);
  thump(v, t + 0.16, 260 * p, 150 * p, 0.3 * gScale, 0.035);
  burst(v, t + 0.16, 'bandpass', 1950 * p, 1.2, 0.65 * gScale, 0.032, v.out, v.e.pink);
  burst(v, t + 0.16, 'lowpass', 760 * p, 0.7, 0.95 * gScale, 0.042, v.out, v.e.pink);
};

/** Development card played: soft papery lift then a warm four-note bell reveal. */
const devPlay: Recipe = (v, t, r) => {
  sweep(v, t, 0.15, [850 * r, 2100 * r, 2700 * r], 1.1, 0.82, v.out, v.e.pink);
  burst(v, t + 0.14, 'bandpass', 2200 * r, 1.4, 0.52, 0.024, v.out, v.e.pink);
  sweep(v, t + 0.1, 0.55, [1300 * r, 3100 * r, 2100 * r], 1.3, 0.24, v.out, v.e.pink);
  [81, 85, 88, 93].forEach((m, i) => bell(v, t + 0.17 + i * 0.07, mtof(m) * r, 0.16 - i * 0.022, 1.25, v.out, SOFT_BELL));
};

/** Wooden piece set down: body thunk, two-contact knock, tiny sparkle. */
const build: Recipe = (v, t, r) => {
  const p = r * rnd(0.96, 1.04);
  const gScale = rnd(0.92, 1.0);
  thump(v, t, 165 * p, 86 * p, 0.78 * gScale, 0.15);
  burst(v, t, 'lowpass', 540 * p, 0.8, 0.85 * gScale, 0.065, v.out, v.e.pink);
  knock(v, t, 0.86 * gScale, [620 * p, 1160 * p, 1980 * p], 7.5, v.gain(0.95), 0.009);
  knock(v, t + rnd(0.04, 0.055), 0.44 * gScale, [680 * p, 1260 * p, 2140 * p], 7.5, v.gain(0.92), 0.008);
  const sp = v.gain(0.95);
  [86, 90, 93].forEach((m, i) => bell(v, t + 0.08 + i * 0.045, mtof(m + (Math.random() < 0.3 ? 2 : 0)) * p, 0.072, 0.62, sp));
};

/** Road: warm wooden clack with a touch of tabletop body so it feels solid rather than thin. */
const road: Recipe = (v, t, r) => {
  const p = r * rnd(0.95, 1.05);
  const gScale = rnd(0.92, 1.0);
  thump(v, t, 210 * p, 128 * p, 0.72 * gScale, 0.095);
  burst(v, t, 'lowpass', 680 * p, 0.8, 0.78 * gScale, 0.05, v.out, v.e.pink);
  knock(v, t, 0.9 * gScale, [820 * p, 1520 * p, 2480 * p], 6.5, v.gain(0.95), 0.009);
  knock(v, t + rnd(0.026, 0.038), 0.45 * gScale, [880 * p, 1620 * p, 2650 * p], 6.5, v.gain(0.9), 0.008);
};

/** City: heavy stone thunk with grit, then a rising D-major chime. */
const city: Recipe = (v, t, r) => {
  const p = r * rnd(0.97, 1.03);
  thump(v, t, 115 * p, 52 * p, 0.68, 0.28);
  burst(v, t, 'lowpass', 380 * p, 0.8, 0.82, 0.2, v.out, v.e.brown);
  burst(v, t, 'bandpass', 1800 * p, 1, 0.28, 0.07, v.out, v.e.pink);
  knock(v, t, 0.78, [390 * p, 780 * p, 1460 * p], 8, v.gain(0.95));
  crackles(v, t + 0.03, 0.18, 7, 0.22, v.filter('bandpass', 2400 * p, 1.2));
  [74, 78, 81, 86].forEach((m, i) => bell(v, t + 0.14 + i * 0.075, mtof(m) * p, 0.14 - i * 0.014, 1.35));
  bell(v, t + 0.5, mtof(93) * p, 0.035, 1.5, v.out, SOFT_BELL);
};

/** Robber: understated dark cloak rush with a low beating drone. */
const robber: Recipe = (v, t, r) => {
  const g = v.gain(0);
  const lp = v.filter('lowpass', 170, 1.8, g);
  v.noise(t, t + 1.35, lp, v.e.pink);
  glide(lp.frequency, t, [[0, 150 * r], [0.45, 760 * r], [1.25, 180 * r]]);
  ramp(g.gain, t, [[0, 0], [0.45, 0.52]]);
  expDecay(g.gain, t + 0.45, 0.52, 0.85);
  const dg = v.gain(0);
  const dlp = v.filter('lowpass', 380, 0.7, dg);
  for (const [f, type] of [[49, 'sine'], [52, 'sine'], [98, 'triangle'], [104, 'triangle']] as const) {
    const o = v.osc(type, f * r, t, t + 1.4, dlp);
    glide(o.frequency, t, [[0, f * r], [1.35, f * 0.9 * r]]);
  }
  ramp(dg.gain, t, [[0, 0], [0.3, 0.26], [0.85, 0.2]]);
  expDecay(dg.gain, t + 0.85, 0.2, 0.5);
  if (!v.placed && !v.gentle) ramp(v.panner.pan, t, [[0, -0.4], [1.25, 0.4]]);
};

/** Robber's sly "heh-heh-heh" on a dual-formant reedy low voice with breathy chuckle onsets. */
const robberLaugh: Recipe = (v, t, r) => {
  const reed = (tn: number, f: number, dur: number, amp: number, dest: AudioNode = v.out, breath = false) => {
    const g = v.gain(0, dest);
    const fmt = v.filter('bandpass', 460 * r, 1.6, g);
    const fmt2 = v.filter('bandpass', 1120 * r, 2.2, v.gain(0.45, g));
    const lp = v.filter('lowpass', 1350 * r, 0.7, g);
    for (const det of [-7, 7]) {
      const o = v.osc('sawtooth', f, tn, tn + dur + 0.22, fmt);
      o.connect(fmt2);
      o.connect(lp);
      o.detune.value = det;
      glide(o.frequency, tn, [[0, f * 1.05], [0.04, f], [dur, f * 0.93]]);
    }
    if (breath) burst(v, tn, 'bandpass', 1150 * r, 1.3, amp * 0.65, 0.035, dest, v.e.pink);
    ramp(g.gain, tn, [[0, 0], [0.022, amp], [dur * 0.6, amp * 0.58]]);
    expDecay(g.gain, tn + dur * 0.6, amp * 0.58, dur * 0.4 + 0.13);
  };
  [123.5, 116.5, 110].forEach((f, i) => reed(t + i * 0.17, f * r, 0.11, 0.34 - i * 0.03, v.out, true));
  const tl = t + 0.55;
  const trem = v.gain(1);
  v.osc('sine', 5.5, tl, tl + 0.88, v.gain(0.28, trem.gain));
  reed(tl, 82.4 * r, 0.55, 0.38, trem);
  reed(tl + 0.02, 116.5 * r, 0.5, 0.14, trem);
  thump(v, tl, 72 * r, 44 * r, 0.36, 0.55);
  burst(v, tl, 'lowpass', 160, 0.7, 0.48, 0.65, v.out, v.e.brown);
};

/** Steal: soft sly double-pluck with crisp lute attack, slight pitch bend and muted cloth brush. */
const steal: Recipe = (v, t, r) => {
  const p = r * rnd(0.96, 1.04);
  sweep(v, t, 0.16, [850 * p, 2000 * p, 1020 * p], 1.3, 0.58, v.out, v.e.pink);
  if (!v.placed && !v.gentle) ramp(v.panner.pan, t, [[0, -0.45], [0.2, 0.45]]);
  for (const [dt, m] of [[0.02, 62], [0.12, 57]] as const) {
    const f = mtof(m) * p;
    const g = v.gain(0);
    const o = v.osc('triangle', f, t + dt, t + dt + 0.14, v.filter('lowpass', 1420, 0.7, g));
    glide(o.frequency, t + dt, [[0, f * 1.03], [0.035, f], [0.11, f * 0.97]]);
    perc(g.gain, t + dt, 0.56, 0.0025, 0.095);
    knock(v, t + dt, 0.38, [920 * p, 1780 * p], 5.5, v.gain(0.85), 0.004);
  }
};

/** Coins: warm counter settle thud followed by scattered metallic clinks in stereo. */
const trade: Recipe = (v, t, r) => {
  thump(v, t, 152 * r, 92 * r, 0.28, 0.055);
  const n = 4 + Math.floor(Math.random() * 2);
  let tc = t + 0.014;
  for (let i = 0; i < n; i++) {
    const p = v.pan(rnd(-0.4, 0.4));
    const f = rnd(1480, 2180) * r;
    const amp = (i === 0 ? 0.19 : rnd(0.09, 0.16)) * (1 - i * 0.08);
    bell(v, tc, f, amp, rnd(0.18, 0.3), p, COIN);
    burst(v, tc, 'bandpass', 3200, 1.5, amp * 0.85, 0.008, p, v.e.pink);
    tc += rnd(0.04, 0.095);
  }
};

/** Offer: inviting shopkeeper brass handbell double-tap (distinct from yourTurn's rising fourth). */
const offer: Recipe = (v, t, r) => {
  bell(v, t, mtof(83) * r, 0.16, 0.24, v.out, SOFT_BELL);
  bell(v, t + 0.095, mtof(83) * r, 0.22, 1.35, v.out, SOFT_BELL);
  bell(v, t + 0.1, mtof(90) * r, 0.055, 0.9, v.out, SOFT_BELL);
};

/** Award: pickup note into a blooming brass D-major chord with a warm cymbal swell and sparkle. */
const award: Recipe = (v, t, r) => {
  brass(v, t, 440 * r, 0.09, 0.14, 1750);
  const tc = t + 0.13;
  for (const m of [62, 66, 69, 74]) brass(v, tc, mtof(m) * r, 0.72, 0.115, 2200);
  const cym = v.gain(0);
  v.noise(tc, tc + 1.25, v.filter('bandpass', 4600, 0.85, cym), v.e.pink);
  ramp(cym.gain, tc, [[0, 0], [0.08, 0.085]]);
  expDecay(cym.gain, tc + 0.08, 0.085, 1.1);
  bell(v, tc + 0.05, mtof(86) * r, 0.068, 1.15, v.out, SOFT_BELL);
  bell(v, tc + 0.12, mtof(90) * r, 0.055, 1.15, v.out, SOFT_BELL);
};

/** Victory: "ta-ta-ta-taaa" brass call through I-IV-V-I with timpani, warm cymbal and a bell cascade. */
const victory: Recipe = (v, t, r) => {
  const tim = (tt: number, amp: number) => {
    thump(v, tt, 82 * r, 70 * r, amp, 0.55);
    burst(v, tt, 'lowpass', 300, 0.8, amp * 0.75, 0.25, v.out, v.e.brown);
  };
  for (let i = 0; i < 3; i++) brass(v, t + i * 0.15, 440 * r, 0.08, 0.12, 1850);
  const chord = (tt: number, ms: readonly number[], dur: number, amp: number, bright: number) => {
    for (const m of ms) brass(v, tt, mtof(m) * r, dur, amp, bright);
  };
  chord(t + 0.45, [62, 66, 69, 74], 0.45, 0.082, 2200);
  tim(t + 0.45, 0.55);
  chord(t + 1.0, [55, 59, 62, 71], 0.25, 0.078, 2000);
  chord(t + 1.3, [57, 64, 69, 73], 0.3, 0.078, 2200);
  tim(t + 1.3, 0.32);
  const tf = t + 1.7;
  for (let i = 0; i < 6; i++) tim(tf - 0.3 + i * 0.05, 0.11 + i * 0.025);
  tim(tf, 0.65);
  chord(tf, [50, 62, 66, 69, 74, 78], 1.0, 0.072, 2600);
  const cym = v.gain(0);
  v.noise(tf, tf + 1.55, v.filter('bandpass', 4600, 0.85, cym), v.e.pink);
  ramp(cym.gain, tf, [[0, 0], [0.06, 0.095]]);
  expDecay(cym.gain, tf + 0.06, 0.095, 1.4);
  [86, 90, 93, 98].forEach((m, i) => bell(v, tf + 0.1 + i * 0.07, mtof(m) * r, 0.055, 1.25, v.out, SOFT_BELL));
};

/** Defeat: warm, dignified descending cadence when another player wins the island. */
const defeat: Recipe = (v, t, r) => {
  const chord = (tt: number, ms: readonly number[], dur: number, amp: number, bright: number) => {
    for (const m of ms) brass(v, tt, mtof(m) * r, dur, amp, bright);
  };
  chord(t, [57, 62, 65, 69], 0.42, 0.075, 1500);
  chord(t + 0.48, [55, 60, 64, 67], 0.42, 0.07, 1350);
  chord(t + 0.96, [50, 57, 62, 65], 0.95, 0.078, 1200);
  thump(v, t + 0.96, 73 * r, 58 * r, 0.42, 0.65);
  [77, 74, 69].forEach((m, i) => bell(v, t + 0.12 + i * 0.45, mtof(m) * r, 0.065, 1.35, v.out, SOFT_BELL));
};

/** Your turn: gentle rising fourth on soft bells. */
const yourTurn: Recipe = (v, t, r) => {
  bell(v, t, mtof(81) * r, 0.2, 1.2, v.out, SOFT_BELL);
  bell(v, t + 0.16, mtof(86) * r, 0.22, 1.5, v.out, SOFT_BELL);
};

/** Error: muffled two-note descending "uh-uh" with a soft thud. */
const error: Recipe = (v, t, r) => {
  const lp = v.filter('lowpass', 700 * r, 0.8);
  for (const [dt, f] of [[0, 233], [0.13, 185]] as const) {
    const g = v.gain(0, lp);
    v.osc('triangle', f * r, t + dt, t + dt + 0.22, g);
    v.osc('sine', f * r * 0.5, t + dt, t + dt + 0.22, g);
    ramp(g.gain, t + dt, [[0, 0], [0.01, 0.55], [0.065, 0.38]]);
    expDecay(g.gain, t + dt + 0.065, 0.38, 0.1);
  }
  thump(v, t, 120 * r, 75 * r, 0.38, 0.08);
};

/** UI click: warm crisp wooden tick with subtle natural variation. */
const click: Recipe = (v, t, r) => {
  const p = r * rnd(0.96, 1.04);
  const gScale = rnd(0.92, 1.0);
  thump(v, t, 390 * p, 220 * p, 0.44 * gScale, 0.025);
  knock(v, t, 0.96 * gScale, [1400 * p, 2450 * p], 3.5, v.gain(0.96), 0.007);
  const g = v.gain(0);
  v.osc('sine', 1280 * p, t, t + 0.03, g);
  perc(g.gain, t, 0.16 * gScale, 0.001, 0.018);
};

/** UI hover / keyboard-step: soft filtered wood tap (replaces pure high sine). */
const hover: Recipe = (v, t, r) => {
  const p = r * rnd(0.96, 1.04);
  thump(v, t, 340 * p, 220 * p, 0.28, 0.022);
  burst(v, t, 'bandpass', 1250 * p, 1.5, 0.78, 0.022, v.out, v.e.pink);
  burst(v, t, 'lowpass', 680 * p, 0.8, 0.62, 0.026, v.out, v.e.pink);
};

/** Grounded soft wooden piece step / lift (replaces generic whooshes). */
const step: Recipe = (v, t, r) => {
  const p = r * rnd(0.95, 1.05);
  const gScale = rnd(0.92, 1.0);
  thump(v, t, 235 * p, 140 * p, 0.66 * gScale, 0.085);
  knock(v, t, 0.82 * gScale, [660 * p, 1240 * p], 4.8, v.gain(0.95), 0.008);
  burst(v, t + 0.008, 'lowpass', 760 * p, 0.7, 0.65 * gScale, 0.068, v.out, v.e.pink);
};

/** Warden piece: distinct crisp wooden shield knock with a faint iron ring. */
const warden: Recipe = (v, t, r) => {
  const p = r * rnd(0.96, 1.04);
  const gScale = rnd(0.92, 1.0);
  thump(v, t, 185 * p, 102 * p, 0.76 * gScale, 0.12);
  knock(v, t, 0.88 * gScale, [800 * p, 1440 * p, 2320 * p], 6.5, v.gain(0.95), 0.008);
  bell(v, t + 0.005, 1780 * p, 0.095 * gScale, 0.28, v.out, STEEL);
};

/** Soft wet plop for the Soggy Boot or gentle water drops. */
const plop: Recipe = (v, t, r) => {
  const p = r * rnd(0.94, 1.06);
  const g = v.gain(0);
  const o = v.osc('sine', 280 * p, t, t + 0.14, g);
  glide(o.frequency, t, [[0, 260 * p], [0.06, 680 * p], [0.11, 520 * p]]);
  perc(g.gain, t, 0.65, 0.004, 0.095);
  burst(v, t + 0.01, 'lowpass', 950 * p, 0.9, 0.52, 0.12, v.out, v.e.pink);
};

/** Warm gentle fifth-interval chime for online hail, upgrades, counters and calm clock nudges. */
const bellCue: Recipe = (v, t, r) => {
  bell(v, t, mtof(78) * r, 0.2, 0.9, v.out, SOFT_BELL);
  bell(v, t + 0.1, mtof(85) * r, 0.17, 1.15, v.out, SOFT_BELL);
};

/** Generic production: warm ascending pentatonic glints over a soft pink breath. */
const produce: Recipe = (v, t, r) => {
  const start = Math.floor(rnd(0, 3));
  for (let i = 0; i < 5; i++) bell(v, t + i * rnd(0.045, 0.06), mtof(PENTA[start + i]) * r, 0.135 - i * 0.015, 0.9, v.out, SOFT_BELL);
  const g = v.gain(0);
  v.noise(t, t + 0.85, v.filter('bandpass', 2400, 0.85, g), v.e.pink);
  ramp(g.gain, t, [[0, 0], [0.18, 0.085]]);
  expDecay(g.gain, t + 0.18, 0.085, 0.62);
};

/** Forest: crisp axe wood-chop, stick-slip timber creak, soft mossy fall, leaf rustle and warbler. */
const produceForest: Recipe = (v, t, r) => {
  // 1–2 crisp warm axe chops biting into green wood.
  const chops = Math.random() < 0.55 ? 2 : 1;
  let tc = t;
  for (let i = 0; i < chops; i++) {
    thump(v, tc, 210 * r, 118 * r, 0.45 - i * 0.08, 0.055);
    knock(v, tc, 0.72 - i * 0.12, [460 * r, 920 * r, 1540 * r], 6.5, v.gain(0.9), 0.007);
    tc += rnd(0.11, 0.15);
  }
  const tCreak = tc - 0.02;
  const cg = v.gain(0);
  const saw = v.osc('sawtooth', 28, tCreak, tCreak + 0.62, null);
  saw.connect(v.filter('bandpass', 690 * r, 10, cg));
  saw.connect(v.filter('bandpass', 1280 * r, 9, v.gain(0.72, cg)));
  ramp(saw.frequency, tCreak, [[0, 25], [0.14, 36], [0.28, 32], [0.46, 44], [0.58, 38]]);
  ramp(cg.gain, tCreak, [[0, 0], [0.07, 0.82], [0.42, 0.64]]);
  expDecay(cg.gain, tCreak + 0.42, 0.64, 0.18);
  // Soft mossy fall thud + rustling canopy + coastal warbler.
  thump(v, tCreak + 0.36, 98 * r, 50 * r, 0.32, 0.14);
  crackles(v, tCreak + 0.14, 0.58, 18, 0.46, v.filter('bandpass', 2850, 0.9), 0.003, 0.011);
  chirp(v, tCreak + 0.36, 3, 0.12, v.pan(rnd(-0.4, 0.4)));
};

/** Fields: warm breeze, swaying dry wheat rustle, gentle windmill sail passes and golden D-major glow. */
const produceFields: Recipe = (v, t, r) => {
  const p = v.pan(0);
  sweep(v, t, 1.08, [400 * r, 1140 * r, 500 * r], 1.1, 0.76, p, v.e.pink);
  if (!v.gentle) ramp(p.pan, t, [[0, -0.34], [1.08, 0.34]]);
  // Two soft rhythmic windmill sail air-passes and dry wheat rustle.
  sweep(v, t + 0.16, 0.24, [300 * r, 620 * r, 340 * r], 1.4, 0.32, v.out, v.e.pink);
  sweep(v, t + 0.56, 0.24, [310 * r, 640 * r, 350 * r], 1.4, 0.26, v.out, v.e.pink);
  crackles(v, t + 0.12, 0.75, 14, 0.24, v.filter('bandpass', 3100, 1.0), 0.002, 0.007);
  // Warm D-major harvest chord bloom (D5 / F#5 / A5) with smooth exponential fade.
  const glow = v.gain(0, v.filter('lowpass', 2200, 0.7));
  for (const [m, det] of [[74, -3], [78, 2], [81, 4]] as const) {
    const o = v.osc('triangle', mtof(m) * r, t, t + 1.38, glow);
    o.detune.value = det;
  }
  ramp(glow.gain, t, [[0, 0], [0.38, 0.032]]);
  expDecay(glow.gain, t + 0.38, 0.032, 0.92);
  for (let i = 0; i < 5; i++) bell(v, t + rnd(0.2, 0.82), mtof(pick(PENTA.slice(3, 8))) * r, rnd(0.022, 0.038), 0.6, v.out, SOFT_BELL);
};

/**
 * One expressive vocal-tract sheep bleat ("m-b-ææ"): dual glottal-tilted saws plus breathy
 * aspiration through moving F1/F2/F3 vowel formants and a closed-mouth nasal resonance, with a
 * bilabial consonant onset, expressive scoop-up/sigh-down pitch contour, and delayed organic tremor.
 */
function sheepCall(v: Voice, t: number, r: number, lamb: boolean, amp: number, dest: AudioNode, dark = false) {
  const f0 = (lamb ? rnd(285, 355) : rnd(168, 218)) * r;
  const dur = lamb ? rnd(0.32, 0.44) : rnd(0.46, 0.62);
  const fScale = lamb ? 1.26 : 1.0;
  const masterLp = v.filter('lowpass', dark ? 2350 : lamb ? 3550 : 3050, 0.7, dest);
  const trem = v.gain(1, masterLp);
  const g = v.gain(0, trem);

  // Parallel vocal-tract formants: closed-mouth nasal hum (Fn) + moving "æ" vowel (F1, F2, F3).
  const fn = v.filter('bandpass', 310 * fScale, 4.5, v.gain(0.42, g));
  const f1 = v.filter('bandpass', 320 * fScale, 5.2, v.gain(1.0, g));
  const f2 = v.filter('bandpass', 1150 * fScale, 6.2, v.gain(0.66, g));
  const f3 = v.filter('bandpass', 2350 * fScale, 7.2, v.gain(0.24, g));

  // Dual lightly detuned saws tilted through a glottal lowpass so harmonics fall off like vocal folds.
  const glottal = v.filter('lowpass', Math.min(2600, f0 * 5.2), 0.65, null);
  glottal.connect(fn);
  glottal.connect(f1);
  glottal.connect(f2);
  glottal.connect(f3);

  const lfoRate = lamb ? rnd(14.0, 16.5) : rnd(11.5, 13.5);
  const lfo = v.osc('sine', lfoRate, t, t + dur + 0.16, null);
  // Subtle natural slowdown of bleat tremor as the breath spends itself.
  glide(lfo.frequency, t, [[0, lfoRate], [dur, lfoRate * 0.88]]);
  const pitchVib = v.gain(0, null);
  const ampVib = v.gain(0, trem.gain);
  lfo.connect(pitchVib);
  lfo.connect(ampVib);
  // Organic delayed onset of bleat quiver (clean consonant attack, then quiver blooms in).
  ramp(pitchVib.gain, t, [[0, 0], [0.04, 0], [0.14, f0 * 0.034], [dur, f0 * 0.028]]);
  ramp(ampVib.gain, t, [[0, 0], [0.04, 0], [0.14, 0.26], [dur, 0.2]]);

  for (const det of [-3, 3.5]) {
    const o = v.osc('sawtooth', f0 * 0.88, t, t + dur + 0.16, glottal);
    o.detune.value = det;
    pitchVib.connect(o.frequency);
    glide(o.frequency, t, [
      [0, f0 * 0.88],
      [0.035, f0 * 0.94],
      [0.11, f0 * 1.04],
      [dur * 0.62, f0 * 0.98],
      [dur, f0 * 0.84],
    ]);
  }

  // Breathy pink-noise aspiration riding inside the vocal tract for warmth and realism.
  const asp = v.gain(0.11, null);
  v.noise(t, t + dur + 0.12, v.filter('bandpass', 1550 * fScale, 0.9, asp), v.e.pink);
  asp.connect(f1);
  asp.connect(f2);

  // Bilabial/nasal consonant articulation ("m-b-ææ"): 32 ms closed nasal hum, then lips snap open.
  const openAt = 0.032;
  glide(f1.frequency, t, [[0, 320 * fScale], [openAt, 340 * fScale], [openAt + 0.042, 780 * fScale], [dur * 0.72, 680 * fScale], [dur, 560 * fScale]]);
  glide(f2.frequency, t, [[0, 1150 * fScale], [openAt, 1180 * fScale], [openAt + 0.045, 1820 * fScale], [dur * 0.72, 1650 * fScale], [dur, 1480 * fScale]]);
  glide(f3.frequency, t, [[0, 2350 * fScale], [openAt + 0.05, 2800 * fScale], [dur, 2480 * fScale]]);
  // Soft bilabial lip-open plosive right at the "b" release.
  burst(v, t + openAt, 'bandpass', 650 * fScale, 1.4, amp * 0.24, 0.014, masterLp, v.e.pink);

  // Envelope: soft nasal rise, open vowel body, smooth exponential breath release.
  ramp(g.gain, t, [[0, 0], [openAt * 0.8, amp * 0.34], [openAt + 0.03, amp], [dur * 0.74, amp * 0.76]]);
  expDecay(g.gain, t + dur * 0.74, amp * 0.76, dur * 0.28 + 0.08);
}

/** Pasture: expressive coastal sheep bleat (ewe or lamb) with occasional distant flock answer. */
const producePasture: Recipe = (v, t, r) => {
  const isLamb = Math.random() < 0.35;
  sheepCall(v, t, r, isLamb, 0.78, v.out, false);
  // 30% chance an opposite flockmate answers softly from nearby across the meadow.
  if (!v.gentle && Math.random() < 0.3) {
    const answerPan = v.pan((Math.random() < 0.5 ? -1 : 1) * rnd(0.22, 0.38));
    sheepCall(v, t + rnd(0.26, 0.38), r * rnd(0.95, 1.05), !isLamb, 0.32, answerPan, true);
  }
};

/** Hills: dry terracotta brick clacks over a warm kiln draft with crackles. */
const produceHills: Recipe = (v, t, r) => {
  const g = v.gain(0);
  const lp = v.filter('lowpass', 280, 0.85, g);
  v.noise(t, t + 1.15, lp, v.e.brown);
  glide(lp.frequency, t, [[0, 240 * r], [0.28, 1120 * r], [1.05, 360 * r]]);
  ramp(g.gain, t, [[0, 0], [0.26, 0.68]]);
  expDecay(g.gain, t + 0.26, 0.68, 0.84);
  sweep(v, t, 0.96, [580 * r, 980 * r, 620 * r], 0.7, 0.34, v.out, v.e.pink);
  // 2–3 dry terracotta brick clacks for tactile craft character alongside the kiln warmth.
  const clacks = Math.random() < 0.5 ? 3 : 2;
  let tk = t + 0.08;
  for (let i = 0; i < clacks; i++) {
    knock(v, tk, 0.46 - i * 0.06, [740 * r, 1460 * r, 2320 * r], 8, v.gain(0.88, v.pan(rnd(-0.22, 0.22))), 0.006);
    tk += rnd(0.16, 0.24);
  }
  const cr = v.gain(0.8, null);
  cr.connect(v.filter('bandpass', 2150, 0.85));
  cr.connect(v.filter('bandpass', 1080, 2.5, v.gain(0.75)));
  crackles(v, t + 0.08, 0.9, 20, 0.68, cr);
};

/** Mountains: humanised pickaxe clinks with rock-chip bite, falling pebbles and quiet mine-cart trundle. */
const produceMountains: Recipe = (v, t, r) => {
  const rg = v.gain(0);
  v.noise(t, t + 1.25, v.filter('lowpass', 155, 0.8, rg), v.e.brown);
  ramp(rg.gain, t, [[0, 0], [0.18, 0.78]]);
  expDecay(rg.gain, t + 0.18, 0.78, 1.02);
  thump(v, t, 56 * r, 42 * r, 0.26, 0.75);
  burst(v, t, 'lowpass', 300, 0.7, 0.46, 0.55, v.out, v.e.brown);
  let tp = t + rnd(0.03, 0.06);
  for (let i = 0; i < 3; i++) {
    const amp = 0.11 - i * 0.022;
    const pan = v.pan(rnd(-0.24, 0.24));
    bell(v, tp, rnd(1720, 2080) * r, amp, 0.22, pan, STEEL);
    knock(v, tp, amp * 3.2, [1280 * r, 2450 * r], 6, v.gain(0.85, pan), 0.005);
    burst(v, tp, 'bandpass', 3100, 1.2, amp * 1.3, 0.01, pan, v.e.pink);
    tp += rnd(0.25, 0.34);
  }
  for (let i = 0; i < 5; i++) knock(v, t + rnd(0.15, 0.95), rnd(0.15, 0.28), [rnd(1850, 3100) * r], 7.5, v.gain(0.85, v.pan(rnd(-0.5, 0.5))));
};

/** Bounty field: shallow panning-sluice water rush, gravel swish and three warm gold chimes. */
const produceBounty: Recipe = (v, t, r) => {
  sweep(v, t, 0.56, [740 * r, 1720 * r, 860 * r], 0.95, 0.62, v.out, v.e.pink);
  crackles(v, t + 0.05, 0.44, 14, 0.34, v.filter('bandpass', 2400 * r, 1.1), 0.002, 0.007);
  [86, 90, 93].forEach((m, i) => {
    const pan = v.pan((i - 1) * 0.28);
    bell(v, t + 0.12 + i * rnd(0.065, 0.085), mtof(m) * r, 0.15 - i * 0.02, 0.72, pan, COIN);
    bell(v, t + 0.12 + i * 0.075, mtof(m - 12) * r, 0.08, 0.9, pan, SOFT_BELL);
  });
};

/** Oil well: slow timber beam creak, viscous rising oil glugs and a hollow barrel settle thump. */
const produceOil: Recipe = (v, t, r) => {
  const p = r * rnd(0.96, 1.04);
  creakAt(v, t, 0.38, [8, 13, 10], [280 * p, 560 * p], 0.78);
  for (let i = 0; i < 3; i++) {
    const tg = t + 0.14 + i * rnd(0.11, 0.15);
    const f = rnd(108, 138) * p;
    const g = v.gain(0, v.filter('lowpass', 540 * p, 0.9));
    const o = v.osc('sine', f, tg, tg + 0.14, g);
    glide(o.frequency, tg, [[0, f], [0.055, f * rnd(1.8, 2.05)], [0.11, f * 1.45]]);
    perc(g.gain, tg, 0.44 - i * 0.05, 0.006, 0.095);
  }
  thump(v, t + 0.48, 112 * p, 64 * p, 0.56, 0.16);
  knock(v, t + 0.48, 0.52, [340 * p, 680 * p], 5.5, v.gain(0.88), 0.009);
};

/** Distant whale spout: valve pop, misty exhale column and occasional faint sub-surface whale sigh. */
const whaleBlow: Recipe = (v, t, r) => {
  const p = r * rnd(0.94, 1.06);
  thump(v, t, 168 * p, 102 * p, 0.36, 0.065);
  const g = v.gain(0);
  const bp = v.filter('bandpass', 420 * p, 0.85, g);
  v.noise(t + 0.025, t + 1.08, bp, v.e.pink);
  glide(bp.frequency, t + 0.025, [[0, 420 * p], [0.22, 980 * p], [0.95, 500 * p]]);
  ramp(g.gain, t + 0.025, [[0, 0], [0.14, 0.66]]);
  expDecay(g.gain, t + 0.165, 0.66, 0.82);
  const bg = v.gain(0);
  v.noise(t + 0.025, t + 1.0, v.filter('lowpass', 760 * p, 0.7, bg), v.e.brown);
  ramp(bg.gain, t + 0.025, [[0, 0], [0.16, 0.48]]);
  expDecay(bg.gain, t + 0.185, 0.48, 0.75);
  if (Math.random() < 0.35) {
    const sg = v.gain(0, v.filter('lowpass', 250, 0.7));
    const o1 = v.osc('sine', 92 * p, t + 0.2, t + 1.65, sg);
    const o2 = v.osc('sine', 184 * p, t + 0.2, t + 1.65, v.gain(0.28, sg));
    glide(o1.frequency, t + 0.2, [[0, 92 * p], [1.35, 71 * p]]);
    glide(o2.frequency, t + 0.2, [[0, 184 * p], [1.35, 142 * p]]);
    ramp(sg.gain, t + 0.2, [[0, 0], [0.35, 0.16]]);
    expDecay(sg.gain, t + 0.55, 0.16, 1.0);
  }
};

/** Distant whale tail-fluke slap: heavy low bay thump and broad lazy surface splash. */
const whaleSlap: Recipe = (v, t, r) => {
  const p = r * rnd(0.94, 1.06);
  thump(v, t, 84 * p, 35 * p, 0.72, 0.26);
  const g = v.gain(0);
  const lp = v.filter('lowpass', 920 * p, 0.7, g);
  v.noise(t, t + 0.92, lp, v.e.pink);
  glide(lp.frequency, t, [[0, 960 * p], [0.75, 320 * p]]);
  ramp(g.gain, t, [[0, 0], [0.025, 0.64]]);
  expDecay(g.gain, t + 0.025, 0.64, 0.8);
  burst(v, t, 'lowpass', 360 * p, 0.7, 0.68, 0.42, v.out, v.e.brown);
};

/** Splash: water break, soft spray, then a few bubbly droplets. */
const splash: Recipe = (v, t, r) => {
  const p = r * rnd(0.95, 1.05);
  const g = v.gain(0);
  const bp = v.filter('bandpass', 1500, 0.8, g);
  v.noise(t, t + 0.34, bp, v.e.pink);
  glide(bp.frequency, t, [[0, 1650 * p], [0.24, 480 * p]]);
  perc(g.gain, t, 0.92, 0.006, 0.24);
  burst(v, t, 'lowpass', 1400 * p, 0.7, 0.88, 0.22, v.out, v.e.pink);
  const n = 4 + Math.floor(Math.random() * 3);
  for (let i = 0; i < n; i++) {
    const td = t + rnd(0.05, 0.36);
    const f = rnd(650, 1380) * p;
    const dg = v.gain(0, v.pan(rnd(-0.4, 0.4)));
    const o = v.osc('sine', f, td, td + 0.06, dg);
    glide(o.frequency, td, [[0, f], [0.035, f * rnd(1.7, 2.2)]]);
    perc(dg.gain, td, rnd(0.16, 0.26), 0.002, 0.042);
  }
};

/**
 * Thunder. A near strike first tears the air, then the low roll swells unevenly and dies away.
 * Balanced below victory so storm weather feels dramatic without overpowering game fanfares.
 */
const thunder: Recipe = (v, t, r) => {
  const near = Math.max(0, Math.min(1, (r - 0.75) / 0.45));
  const pan = v.pan(rnd(-0.5, 0.5));
  if (near > 0.4) {
    let tc = t;
    for (let i = 0; i < 4; i++) {
      burst(v, tc, 'bandpass', rnd(1100, 2200), 0.8, 0.42 * near * rnd(0.6, 1), rnd(0.05, 0.15), pan, v.e.pink);
      tc += rnd(0.012, 0.045);
    }
    burst(v, t, 'lowpass', 2100, 0.7, 0.62 * near, 0.38, pan, v.e.pink);
    thump(v, t + 0.02, 82, 34, 0.72 * near, 1.3, pan);
    // Faint steam hiss when a near bolt hits the sea.
    if (near > 0.6) sweep(v, t + 0.08, 0.65, [2200, 1650, 980], 1.1, 0.16 * (near - 0.5), pan, v.e.pink);
  }
  const dur = 3.2 + (1 - near) * 2.2 + rnd(0, 1.2);
  const onset = near > 0.4 ? 0.06 : rnd(0.2, 0.5);
  const g = v.gain(0, pan);
  v.noise(t, t + dur + 0.35, v.filter('lowpass', (160 + 380 * near) * r, 0.8, g), v.e.brown);
  const low = v.gain(0, pan);
  v.noise(t, t + dur + 0.35, v.filter('lowpass', 70 + 55 * near, 1.2, low), v.e.pink);
  const pts: [number, number][] = [
    [0, 0],
    [onset, 0.72],
  ];
  let tt = onset, a = 0.72;
  while (tt < dur - 0.9) {
    tt += rnd(0.22, 0.62);
    a *= rnd(0.62, 0.92);
    pts.push([tt - 0.12, a * rnd(0.38, 0.6)], [tt, a]);
  }
  ramp(g.gain, t, pts);
  expDecay(g.gain, t + tt, a, dur - tt);
  ramp(low.gain, t, [
    [0, 0],
    [onset + 0.1, 0.62],
    [dur * 0.55, 0.34],
  ]);
  expDecay(low.gain, t + dur * 0.55, 0.34, dur * 0.45 + 0.15);
};

/** Whoosh: gentle warm air brush (kept subtle wherever air motion is still used). */
const whoosh: Recipe = (v, t, r) => {
  sweep(v, t, 0.3, [340 * r, 1450 * r, 560 * r], 1.1, 0.88, v.out, v.e.pink);
  sweep(v, t + 0.02, 0.26, [900 * r, 2600 * r, 1250 * r], 1.6, 0.34, v.out, v.e.pink);
  if (!v.placed && !v.gentle) ramp(v.panner.pan, t, [[0, -0.35], [0.3, 0.35]]);
};

// ------------------------------------------------------------------ the expansions' voices

/** A bar of struck metal (an anvil, a blade): bar-mode partials, the high ones dying first. */
const ANVIL: readonly Partial3[] = [
  [1, 1, 1],
  [2.76, 0.5, 0.45],
  [5.4, 0.28, 0.22],
  [8.93, 0.12, 0.12],
];
/** A hung tube (a wind chime): its strike tone and two bright inharmonic overtones. */
const TUBE: readonly Partial3[] = [
  [1, 1, 1],
  [2.76, 0.32, 0.4],
  [5.4, 0.1, 0.2],
];

/** One drum stroke: the skin's pitched body falling, its slap, and the shell's air. */
function drum(v: Voice, t: number, f: number, amp: number, decay = 0.4, dest: AudioNode = v.out) {
  thump(v, t, f * 1.6, f, amp * 0.85, decay, dest);
  knock(v, t, amp * 0.65, [f * 2.3, f * 3.8], 4.5, v.gain(0.85, dest), 0.006);
  burst(v, t, 'lowpass', f * 4, 0.7, amp * 0.55, decay * 0.5, dest, v.e.brown);
}

/** Stick-slip friction (a rope on a cleat, an axle, a hull's timbers): a slow buzz through narrow wooden resonances. */
function creakAt(v: Voice, t: number, dur: number, rates: readonly number[], freqs: readonly number[], amp: number, dest: AudioNode = v.out) {
  const g = v.gain(0, dest);
  const saw = v.osc('sawtooth', rates[0], t, t + dur + 0.06, null);
  freqs.forEach((f, i) => saw.connect(v.filter('bandpass', f, 12 - i * 3, v.gain(1 / (1 + i * 0.6), g))));
  ramp(saw.frequency, t, rates.map((r, i) => [(dur * i) / Math.max(1, rates.length - 1), r] as const));
  ramp(g.gain, t, [[0, 0], [dur * 0.15, amp], [dur * 0.68, amp * 0.78]]);
  expDecay(g.gain, t + dur * 0.68, amp * 0.78, dur * 0.32 + 0.03);
}

/** Water drawing up and falling back on a shore: a lowpassed swell that opens as it rises. */
function lap(v: Voice, t: number, dur: number, amp: number, top = 1100, dest: AudioNode = v.out) {
  const g = v.gain(0, dest);
  const lp = v.filter('lowpass', 300, 0.7, g);
  v.noise(t, t + dur + 0.06, lp, v.e.pink);
  glide(lp.frequency, t, [[0, 260], [dur * 0.4, top], [dur, 340]]);
  ramp(g.gain, t, [[0, 0], [dur * 0.35, amp]]);
  expDecay(g.gain, t + dur * 0.35, amp, dur * 0.65 + 0.02);
}

/**
 * The raider fleet's war horn, far off over the water: a short blast, then a long one a fourth
 * above that sags as the breath runs out. Dark (a horn of bone and brass, not a trumpet), with
 * breath at its onset and a slow vibrato. `r` lifts it as the fleet closes in.
 */
const horn: Recipe = (v, t, r) => {
  const blast = (t0: number, f: number, dur: number, amp: number) => {
    const g = v.gain(0);
    const lp = v.filter('lowpass', f * 2, 0.9, g);
    const vib = v.osc('sine', 4.6, t0, t0 + dur + 0.35, null);
    const depth = v.gain(0, null);
    vib.connect(depth);
    ramp(depth.gain, t0, [[0, 0], [dur * 0.5, 0], [dur, f * 0.012]]);
    for (const [type, det, a] of [['sawtooth', -6, 0.55], ['sawtooth', 7, 0.45], ['triangle', 0, 1]] as const) {
      const o = v.osc(type, f, t0, t0 + dur + 0.35, v.gain(a, lp));
      o.detune.value = det;
      depth.connect(o.frequency);
      glide(o.frequency, t0, [[0, f * 0.93], [0.13, f], [dur * 0.85, f * 0.995], [dur + 0.3, f * 0.92]]);
    }
    glide(lp.frequency, t0, [[0, f * 1.4], [0.2, f * 4.2], [dur * 0.8, f * 3.4], [dur + 0.3, f * 1.3]]);
    ramp(g.gain, t0, [[0, 0], [0.16, amp], [dur * 0.75, amp * 0.85]]);
    expDecay(g.gain, t0 + dur * 0.75, amp * 0.85, dur * 0.25 + 0.32);
    const bg = v.gain(0);
    v.noise(t0, t0 + dur + 0.32, v.filter('bandpass', f * 7, 1.4, bg), v.e.pink);
    ramp(bg.gain, t0, [[0, 0], [0.05, amp * 0.9], [0.25, amp * 0.25]]);
    expDecay(bg.gain, t0 + 0.25, amp * 0.25, dur + 0.04);
  };
  blast(t, 110 * r, 0.3, 0.16);
  blast(t + 0.46, 146.83 * r, 1.0, 0.19);
};

/**
 * A foghorn far off in the bank over the face-down hexes: one long low diaphone note that drops a
 * step at its end (the "bee-oh" of a lightship), dark and breathy, with the mist's reverb on it.
 * Far quieter and lower than the raiders' horn, and with no vibrato: it's weather, not a threat.
 */
const foghorn: Recipe = (v, t, r) => {
  const f = 73.4 * r;
  const g = v.gain(0);
  const lp = v.filter('lowpass', f * 3, 0.7, g);
  for (const [type, det, a] of [['sawtooth', -4, 0.4], ['square', 5, 0.25], ['triangle', 0, 1]] as const) {
    const o = v.osc(type, f, t, t + 2.9, v.gain(a, lp));
    o.detune.value = det;
    glide(o.frequency, t, [[0, f * 0.97], [0.25, f], [1.7, f], [1.95, f * 0.84], [2.8, f * 0.82]]);
  }
  glide(lp.frequency, t, [[0, f * 1.5], [0.35, f * 4.2], [1.7, f * 3.8], [2.0, f * 2.5], [2.8, f * 1.4]]);
  ramp(g.gain, t, [[0, 0], [0.3, 0.28], [1.7, 0.24], [1.95, 0.2]]);
  expDecay(g.gain, t + 1.95, 0.2, 0.85);
  // (Air through the reed at the onset.)
  const bg = v.gain(0);
  v.noise(t, t + 1, v.filter('bandpass', f * 6, 1.2, bg), v.e.pink);
  ramp(bg.gain, t, [[0, 0], [0.08, 0.16], [0.5, 0.04], [1, 0]]);
};

/** The raiders come ashore: war drums, a beat, a beat, then a gathering roll into one great stroke. */
const warDrum: Recipe = (v, t, r) => {
  const hits: [number, number][] = [[0, 0.48], [0.36, 0.44], [0.62, 0.28], [0.74, 0.34], [0.86, 0.4], [0.97, 0.45]];
  for (const [dt, a] of hits) drum(v, t + dt, rnd(58, 64) * r, a, 0.32, v.pan(rnd(-0.25, 0.25)));
  drum(v, t + 1.12, 52 * r, 0.78, 0.72);
  // (A low growl of the crowd behind the drums.)
  const g = v.gain(0);
  v.noise(t + 0.5, t + 2.05, v.filter('bandpass', 260 * r, 1.6, g), v.e.brown);
  ramp(g.gain, t + 0.5, [[0, 0], [0.62, 0.42]]);
  expDecay(g.gain, t + 1.12, 0.42, 0.85);
};

/**
 * A bright call on a herald's trumpet: three quick notes climbing the D chord to a held high A,
 * with a third under it, a snare's brush and a glint. Higher and more melodic than the award's
 * chord (which blooms) and far shorter than the victory fanfare.
 */
const fanfare: Recipe = (v, t, r) => {
  // Tongued: each note speaks at once and is stopped short, so the climb is heard note by note
  // (the shared brass voice blooms and lingers, which is the award's character).
  const trumpet = (tn: number, m: number, dur: number, amp: number, rel: number) => {
    const f = mtof(m) * r;
    const g = v.gain(0);
    const lp = v.filter('lowpass', f * 2, 1, g);
    for (const det of [-5, 5]) {
      const o = v.osc('sawtooth', f, tn, tn + dur + rel + 0.05, lp);
      o.detune.value = det;
      glide(o.frequency, tn, [[0, f * 0.98], [0.03, f]]);
    }
    // (A square under the saws gives the trumpet its bite.)
    v.osc('square', f, tn, tn + dur + rel + 0.05, v.gain(0.26, lp));
    glide(lp.frequency, tn, [[0, f * 1.5], [0.04, Math.max(3200, f * 2.8)], [Math.max(0.05, dur), Math.max(2400, f * 2.2)], [dur + rel, f * 1.2]]);
    ramp(g.gain, tn, [[0, 0], [0.018, amp], [dur, amp * 0.8]]);
    expDecay(g.gain, tn + dur, amp * 0.8, rel);
  };
  [74, 78, 81].forEach((m, i) => trumpet(t + i * 0.12, m, 0.06, 0.135, 0.05));
  const th = t + 0.36;
  trumpet(th, 86, 0.55, 0.15, 0.35);
  trumpet(th + 0.01, 81, 0.53, 0.075, 0.35);
  const sn = v.gain(0);
  v.noise(th - 0.08, th + 0.55, v.filter('bandpass', 3400, 0.9, sn), v.e.pink);
  ramp(sn.gain, th - 0.08, [[0, 0], [0.08, 0.09]]);
  expDecay(sn.gain, th, 0.09, 0.45);
  bell(v, th + 0.18, mtof(93) * r, 0.052, 1.0, v.out, SOFT_BELL);
};

/** A hull slides off the slipway: wooden slide brush, deep hull thud, sea taking it, spray and bubbles. */
const launch: Recipe = (v, t, r) => {
  const p = r * rnd(0.96, 1.04);
  const gScale = rnd(0.92, 1.0);
  sweep(v, t, 0.14, [380 * p, 920 * p, 520 * p], 1.2, 0.36 * gScale, v.out, v.e.pink);
  const ts = t + 0.06;
  thump(v, ts, 95 * p, 48 * p, 0.62 * gScale, 0.28);
  knock(v, ts, 0.72 * gScale, [260 * p, 520 * p, 830 * p], 6.5, v.gain(0.95), 0.01);
  lap(v, ts + 0.08, 0.85, 0.65 * gScale, 1200 * p);
  sweep(v, ts + 0.1, 0.45, [2600 * p, 1600 * p, 800 * p], 0.9, 0.25 * gScale, v.out, v.e.pink);
  for (let i = 0; i < 4; i++) {
    const td = ts + rnd(0.3, 0.75);
    const f = rnd(500, 1050) * p;
    const g = v.gain(0, v.pan(rnd(-0.35, 0.35)));
    const o = v.osc('sine', f, td, td + 0.06, g);
    glide(o.frequency, td, [[0, f], [0.04, f * 2]]);
    perc(g.gain, td, rnd(0.03, 0.065), 0.002, 0.04);
  }
};

/** Under sail: rope working on a cleat and the timbers answering, over a slap of water at the bow. */
const creak: Recipe = (v, t, r) => {
  const p = r * rnd(0.95, 1.05);
  const gScale = rnd(0.92, 1.0);
  creakAt(v, t, 0.42, [9, 16, 12, 21], [540 * p, 980 * p], 0.98 * gScale);
  creakAt(v, t + 0.38, 0.34, [14, 22, 17], [430 * p, 760 * p, 1450 * p], 0.85 * gScale);
  lap(v, t + 0.05, 0.75, 0.6 * gScale, 950);
};

/** An Invasion battle: two drum strokes, blades meeting twice, and a last low stroke. */
const battle: Recipe = (v, t, r) => {
  drum(v, t, 70 * r, 0.55, 0.3);
  drum(v, t + 0.17, 66 * r, 0.46, 0.3);
  for (const [dt, f, a] of [[0.34, rnd(2100, 2400), 0.08], [0.52, rnd(2500, 2900), 0.065]] as const) {
    const p = v.pan(rnd(-0.3, 0.3));
    bell(v, t + dt, f * r, a, 0.3, p, ANVIL);
    burst(v, t + dt, 'bandpass', 3400, 1.2, a * 1.5, 0.03, p, v.e.pink);
    burst(v, t + dt, 'bandpass', 1800 * r, 1.2, a * 1.6, 0.06, p, v.e.pink);
  }
  drum(v, t + 0.72, 56 * r, 0.65, 0.48);
};

/** Pollution: a sour warm sizzle over a dark low tritone (tamed from harsh white-noise hiss). */
const hiss: Recipe = (v, t, r) => {
  const g = v.gain(0);
  const bp = v.filter('bandpass', 2400 * r, 0.85, g);
  v.noise(t, t + 1.4, bp, v.e.pink);
  glide(bp.frequency, t, [[0, 1600 * r], [0.3, 2800 * r], [1.3, 1900 * r]]);
  ramp(g.gain, t, [[0, 0], [0.12, 0.38], [0.55, 0.28]]);
  expDecay(g.gain, t + 0.55, 0.28, 0.8);
  crackles(v, t + 0.05, 1.0, 18, 0.44, v.filter('bandpass', 2700 * r, 1.1));
  const dg = v.gain(0, v.filter('lowpass', 460, 0.7));
  for (const f of [73.4, 103.8]) v.osc('triangle', f * r, t, t + 1.6, dg);
  ramp(dg.gain, t, [[0, 0], [0.35, 0.14], [0.95, 0.1]]);
  expDecay(dg.gain, t + 0.95, 0.1, 0.6);
};

/** A flood: the sea draws back and comes in, rising and opening as it climbs, breaks, and drains away. */
const surge: Recipe = (v, t, r) => {
  const g = v.gain(0);
  const lp = v.filter('lowpass', 180, 0.8, g);
  v.noise(t, t + 2.3, lp, v.e.brown);
  glide(lp.frequency, t, [[0, 140 * r], [1.1, 1350 * r], [1.4, 850 * r], [2.2, 260 * r]]);
  ramp(g.gain, t, [[0, 0], [1.05, 0.86], [1.3, 0.7]]);
  expDecay(g.gain, t + 1.3, 0.7, 0.9);
  sweep(v, t + 0.3, 1.0, [500 * r, 1500 * r, 2100 * r], 0.8, 0.28, v.out, v.e.pink);
  // The wave breaks...
  burst(v, t + 1.12, 'lowpass', 2100 * r, 0.6, 0.48, 0.45, v.out, v.e.pink);
  thump(v, t + 1.12, 70 * r, 38 * r, 0.4, 0.48);
  // ...and drains off the land.
  sweep(v, t + 1.3, 0.9, [3000 * r, 2100 * r, 1300 * r], 0.8, 0.18, v.out, v.e.pink);
};

/** A foundry fired up: a warm bellows breath, then two hammer strokes over the iron's ring. */
const anvil: Recipe = (v, t, r) => {
  const p = r * rnd(0.97, 1.03);
  sweep(v, t, 0.22, [380 * p, 940 * p, 460 * p], 0.9, 0.32, v.out, v.e.pink);
  const th = t + 0.09;
  for (const [dt, a] of [[0, 0.21], [0.27, 0.11]] as const) {
    const f = rnd(1060, 1140) * p;
    bell(v, th + dt, f, a, 0.85, v.out, ANVIL);
    burst(v, th + dt, 'bandpass', 3400, 1.3, a * 1.1, 0.01, v.out, v.e.pink);
    thump(v, th + dt, 210 * p, 145 * p, a * 1.9, 0.07);
  }
  bell(v, th, 2.05 * 1100 * p, 0.032, 1.3, v.out, SOFT_BELL);
};

/** A wagon train: wheels on a rough track (rumble, the spokes knocking, an axle's creak) and an ox's low. */
const wagon: Recipe = (v, t, r) => {
  const rg = v.gain(0);
  v.noise(t, t + 1.15, v.filter('lowpass', 220, 0.8, rg), v.e.brown);
  ramp(rg.gain, t, [[0, 0], [0.15, 0.72], [0.82, 0.55]]);
  expDecay(rg.gain, t + 0.82, 0.55, 0.3);
  let tk = t + 0.03;
  for (let i = 0; i < 8; i++) {
    knock(v, tk, rnd(0.32, 0.55), [rnd(380, 460) * r, rnd(820, 980) * r], 7, v.gain(0.9, v.pan(rnd(-0.2, 0.2))), 0.006);
    tk += rnd(0.1, 0.14);
  }
  creakAt(v, t + 0.25, 0.3, [18, 26, 20], [650 * r, 1150 * r], 0.75);
  // The ox: a low hum through slowly opening vowel formants, falling at the end.
  const to = t + 0.55;
  const f0 = rnd(92, 100) * r;
  const og = v.gain(0, v.filter('lowpass', 1500, 0.7));
  const src = v.osc('sawtooth', f0, to, to + 0.98, null);
  src.connect(v.filter('bandpass', 320, 4, og));
  src.connect(v.filter('bandpass', 720, 5, v.gain(0.5, og)));
  glide(src.frequency, to, [[0, f0 * 0.92], [0.12, f0], [0.6, f0 * 1.02], [0.9, f0 * 0.82]]);
  ramp(og.gain, to, [[0, 0], [0.15, 0.5], [0.6, 0.45]]);
  expDecay(og.gain, to + 0.6, 0.45, 0.32);
};

/** A dressed stone set in place (a bridge's keystone, a wall's course): a heavy dull thunk, grit, a ring of the stone. */
const stone: Recipe = (v, t, r) => {
  const p = r * rnd(0.96, 1.04);
  const gScale = rnd(0.92, 1.0);
  thump(v, t, 105 * p, 46 * p, 0.68 * gScale, 0.22);
  burst(v, t, 'lowpass', 420 * p, 0.8, 0.78 * gScale, 0.14, v.out, v.e.brown);
  knock(v, t, 0.82 * gScale, [520 * p, 1120 * p, 1980 * p], 7, v.gain(0.95), 0.008);
  knock(v, t + rnd(0.05, 0.07), 0.3 * gScale, [560 * p, 1190 * p], 7, v.gain(0.85), 0.006);
  crackles(v, t + 0.02, 0.2, 8, 0.2 * gScale, v.filter('bandpass', 2600 * p, 1.2));
};

/** Stone giving way (a city sacked, a road cracked by a quake): a heavy fall, then rubble skittering down. */
const crumble: Recipe = (v, t, r) => {
  thump(v, t, 90 * r, 36 * r, 0.62, 0.44);
  burst(v, t, 'lowpass', 380 * r, 0.7, 0.82, 0.4, v.out, v.e.brown);
  for (let i = 0; i < 9; i++) {
    const tk = t + 0.05 + Math.pow(Math.random(), 0.7) * 0.75;
    knock(v, tk, rnd(0.2, 0.45) * (1 - (tk - t) * 0.7), [rnd(700, 1450) * r, rnd(1700, 2700) * r], 6.5, v.gain(0.9, v.pan(rnd(-0.5, 0.5))), 0.004);
  }
  burst(v, t + 0.1, 'bandpass', 1300 * r, 0.8, 0.26, 0.55, v.out, v.e.pink);
};

/** A fish drawn: the reel's warm ratchet winding in, then a plop as it comes out of the water. */
const reel: Recipe = (v, t, r) => {
  const p = r * rnd(0.97, 1.03);
  let tk = t;
  for (let i = 0; i < 10; i++) {
    knock(v, tk, 0.56 - i * 0.022, [1900 * p, 2950 * p], 5.5, v.gain(0.9), 0.004);
    tk += 0.028 + i * 0.002;
  }
  // The plop: a drop's ringing cavity, rising, over a small splash.
  const tp = tk + 0.05;
  const g = v.gain(0);
  const o = v.osc('sine', 380 * p, tp, tp + 0.13, g);
  glide(o.frequency, tp, [[0, 380 * p], [0.055, 1180 * p]]);
  perc(g.gain, tp, 0.68, 0.003, 0.08);
  burst(v, tp, 'bandpass', 1400 * p, 0.85, 0.72, 0.14, v.out, v.e.pink);
  sweep(v, tp + 0.02, 0.24, [1950 * p, 1150 * p, 640 * p], 0.9, 0.45, v.out, v.e.pink);
};

/** Fog lifting: a breath of air through hung chimes, warm non-repeating D-pentatonic notes. */
const chime: Recipe = (v, t, r) => {
  const g = v.gain(0);
  const bp = v.filter('bandpass', 2400, 0.85, g);
  v.noise(t, t + 1.5, bp, v.e.pink);
  glide(bp.frequency, t, [[0, 1500], [0.65, 3600], [1.4, 2200]]);
  ramp(g.gain, t, [[0, 0], [0.45, 0.075]]);
  expDecay(g.gain, t + 0.45, 0.075, 1.0);
  // Keep in D5..F#6 without back-to-back repeats so the wind chime stays silvery, never shrill.
  const notes = [74, 76, 78, 81, 83, 86, 88, 90];
  let tn = t + 0.12;
  let lastNote = -1;
  for (let i = 0; i < 6; i++) {
    let m = pick(notes);
    if (m === lastNote) m = notes[(notes.indexOf(m) + 1) % notes.length];
    lastNote = m;
    bell(v, tn, mtof(m) * r * rnd(0.997, 1.003), rnd(0.105, 0.155) * (1 - i * 0.08), rnd(1.2, 1.65), v.pan(rnd(-0.45, 0.45)), TUBE);
    tn += rnd(0.1, 0.22);
  }
};

export const RECIPES = {
  dice,
  diceThrow,
  diceClick,
  diceSplash,
  cardLand,
  card,
  devPlay,
  build,
  road,
  city,
  robber,
  robberLaugh,
  steal,
  trade,
  offer,
  award,
  victory,
  defeat,
  yourTurn,
  error,
  click,
  hover,
  step,
  warden,
  plop,
  bell: bellCue,
  produce,
  produceForest,
  produceFields,
  producePasture,
  produceHills,
  produceMountains,
  produceBounty,
  produceOil,
  whaleBlow,
  whaleSlap,
  splash,
  whoosh,
  thunder,
  horn,
  warDrum,
  fanfare,
  launch,
  creak,
  battle,
  hiss,
  surge,
  anvil,
  wagon,
  stone,
  crumble,
  reel,
  chime,
  foghorn,
} satisfies Record<string, Recipe>;
