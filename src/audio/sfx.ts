/*
 * Procedural audio for the island: pure Web Audio synthesis, no files, no packages.
 *
 * Graph: voices -> per-bus dry gain -> master -> compressor -> out, plus a per-bus wet gain into one
 * shared convolver whose impulse response is generated noise (12 ms pre-delay, early taps, tail that
 * darkens as it decays). Bus gains follow setVolume() with a squared (perceptual) curve. Noise buffers
 * (white / pink / brown, seam-crossfaded for looping) are generated once.
 *
 * Every play() builds a fresh Voice that tracks its nodes and disconnects them all when its last source
 * ends. Per-sound caps steal the oldest voice; a global cap bounds the total; a minimum gap per sound
 * either drops or slightly delays rapid repeats (cardLand ripples instead of stacking).
 *
 * Sounds (r = rate, a pitch multiplier):
 *  dice          two dice, each a noise excitation train (impact, two bounces, ~10 tumbling face hits,
 *                four rocking settles) through re-tuned resonant band-passes + low table body, panned apart
 *  cardLand      ~25 ms band-passed noise tick plus a lowpassed tap, random pitch -10/+12 %
 *  card          band-passed noise swish rising 0.9->4.2 kHz, ending in a papery snap
 *  devPlay       card swish, then an airy rise and a soft four-note bell reveal (A5 C#6 E6 A6)
 *  build         sine body thunk (160->88 Hz) + lowpassed impact + modal wooden knock with a second
 *                settling contact, then three tiny high bell glints
 *  road          lighter, higher modal clack with a short second contact and small body
 *  city          heavy stone thunk (115->52 Hz, brown-noise mass, grit crackle) then a rising D-major
 *                bell arpeggio with a faint high halo
 *  robber        pink noise through a resonant lowpass sweeping 160->1050->190 Hz over a beating
 *                49/52 Hz drone (plus octave triangles), panning left to right, long reverb
 *  robberLaugh   three staccato descending reedy "heh" notes (detuned saws, 480 Hz formant), then a held
 *                low E with a tritone shadow, tremolo, timpani-like thump and rumble
 *  steal         fast high noise swish panning across + two sly staccato triangle plucks
 *  trade         4-6 coin clinks (inharmonic sine partials 1 / 1.71 / 2.53 / 3.32 + a 6 kHz tick)
 *                scattered in time and stereo
 *  offer         soft hotel-bell ding at A5 with a sub-octave hum and a faint fifth
 *  award         brass pickup into a blooming D-major chord (detuned saws, opening lowpass, pitch
 *                scoop), cymbal swell, bell sparkle
 *  victory       ~3 s brass fanfare: ta-ta-ta pickup, D / G / A / big D chords, timpani roll and hits,
 *                cymbal swell, ascending bell cascade
 *  yourTurn      rising fourth (A5 -> D6) on soft bells
 *  error         muffled descending two-note triangle "uh-uh" with a soft low thud
 *  click         tiny modal tick (2.4 / 4.1 kHz) plus a faint sine blip
 *  hover         barely-there 2.5 kHz sine blip
 *  produce       five ascending pentatonic bell glints over an airy high noise swell
 *  produceForest stick-slip creak (low sawtooth exciting resonant band-passes), leaf-rustle crackles,
 *                a short bird chirp
 *  produceFields pink-noise wind gust sweeping across, a warm D/A glow, scattered high pentatonic glints
 *  producePasture lamb "baa": sawtooth through moving vowel formants (F1 380->820 Hz) with bleat vibrato
 *                and tremolo
 *  produceHills  kiln fire: brown-noise roar with opening lowpass, pink-noise flame, crackles and pops
 *  produceMountains three pickaxe clinks (steel partials + transient + stone grit), falling pebbles,
 *                brown-noise rumble and a low sine
 *  splash        downward-sweeping noise splash, spray hiss, a few upward-chirping bubble droplets
 *  whoosh        two band-passed noise sweeps (body + air) moving across the stereo field
 *  thunder       a near strike's crack and thump, then a roll of uneven brown/pink noise swells (r: far 0.75
 *                to overhead 1.2)
 *
 * The expansions' own voices (each measured against the above with scripts/capture/sounds.mjs):
 *  horn          far-off war horn, a short blast then a long one a fourth up that sags (saws + triangle,
 *                breath, late vibrato); r rises as the raider fleet closes in
 *  warDrum       war drums: two strokes, a gathering roll and one great stroke, a low crowd growl
 *  fanfare       herald's trumpet, tongued D-F#-A climb to a held high D over an A, snare brush, glint
 *  launch        hull off the slipway: deep wooden thud, a lap of water, spray and bubbles
 *  creak         rope on a cleat and timbers (slow stick-slip through wooden band-passes) over a lap
 *  battle        two drum strokes, blades clashing twice (bar partials + steel transients), a last stroke
 *  hiss          pollution: a sizzle under 7 kHz with crackles over a faint low tritone
 *  surge         flood: brown noise rising and opening, the wave breaking, a hiss draining away
 *  anvil         two hammer strokes on an anvil (bar partials, hammer tick, mass), the iron ringing
 *  wagon         wheels on a rough track (rumble, spoke knocks, axle creak) and an ox's low through formants
 *  stone         a dressed stone set: heavy dull thunk, a stone knock, grit
 *  crumble       stone giving way: a heavy fall, rubble skittering down, dust
 *  reel          a reel's ratchet winding in, then a drop's rising plop and a little splash
 *  chime         a breath of air through hung tubes, soft high D-pentatonic notes
 *  foghorn       a far foghorn in the fog bank: one long low diaphone note (D2) dropping a step at its end,
 *                dark and breathy, with a wide reverb
 *
 * Ambience: two panned pink-noise swell layers (lowpass body + band-passed foam wash after each crest,
 * random 5.5-10 s periods), a quiet brown-noise surf bed, wandering band-passed wind with rare gusts,
 * distant raspy gull cries and songbird chirp phrases at random intervals. Music: D-major Markov chord
 * walk (I ii IV V vi + mixolydian bVII) at 62-72 BPM with warm detuned pads, soft bass, marimba/kalimba
 * arpeggios of drifting density, occasional delayed-vibrato flute phrases and glockenspiel glints.
 * Both run on a lookahead scheduler (one interval timer each) and fade in/out.
 */
import { Ambience } from './ambience';
import { clamp, createEngine, Voice, type Engine } from './core';
import { Music } from './music';
import { GROUND_DAMP, RECIPES, groundLayer, type Ground } from './sounds';

export type SfxName =
  | 'dice' | 'diceThrow' | 'diceClick' | 'diceSplash' | 'cardLand' | 'card' | 'devPlay' | 'build' | 'road' | 'city' | 'robber' | 'robberLaugh'
  | 'steal' | 'trade' | 'offer' | 'award' | 'victory' | 'defeat' | 'yourTurn' | 'error' | 'click' | 'hover'
  | 'step' | 'warden' | 'plop' | 'bell'
  | 'produce' | 'produceForest' | 'produceFields' | 'producePasture' | 'produceHills' | 'produceMountains' | 'produceBounty' | 'produceOil'
  | 'whaleBlow' | 'whaleSlap'
  | 'splash' | 'whoosh' | 'thunder'
  // The expansions' own voices.
  | 'horn' | 'warDrum' | 'fanfare' | 'launch' | 'creak' | 'battle' | 'hiss' | 'surge' | 'anvil' | 'wagon'
  | 'stone' | 'crumble' | 'reel' | 'chime' | 'foghorn';

interface Spec {
  level: number;
  wet: number;
  /** Max simultaneous voices of this sound (oldest is stolen). */
  cap: number;
  /** Minimum spacing between starts, seconds. */
  gap: number;
  /** Rapid repeats are delayed by up to this much instead of dropped. */
  queue?: number;
  /** Voice-stealing protection: 0 micro/UI, 1 normal, 2 milestone (never stolen by micro bursts). */
  prio?: 0 | 1 | 2;
  /** Duck music briefly under prominent cues (gain multiplier, hold s, release s). */
  duck?: readonly [music: number, hold: number, release: number, amb?: number];
  /** True for startling loud cues softened under Reduce Motion. */
  sharp?: boolean;
}

const SPEC: Record<SfxName, Spec> = {
  // Normalized levels <= 1.0 across four consistent loudness tiers (UI/Micro, Gentle, Tactile, Major).
  dice: { level: 0.96, wet: 0.12, cap: 2, gap: 0.12 },
  diceThrow: { level: 0.95, wet: 0.12, cap: 2, gap: 0.12 },
  diceClick: { level: 0.92, wet: 0.16, cap: 4, gap: 0.035, prio: 0 },
  diceSplash: { level: 0.76, wet: 0.3, cap: 4, gap: 0.045, prio: 0 },
  cardLand: { level: 0.92, wet: 0.06, cap: 6, gap: 0.03, queue: 0.2, prio: 0 },
  card: { level: 0.96, wet: 0.1, cap: 3, gap: 0.05, queue: 0.12 },
  devPlay: { level: 0.88, wet: 0.3, cap: 2, gap: 0.1 },
  build: { level: 0.8, wet: 0.15, cap: 3, gap: 0.05 },
  road: { level: 0.92, wet: 0.12, cap: 3, gap: 0.05 },
  city: { level: 0.82, wet: 0.25, cap: 2, gap: 0.1 },
  robber: { level: 0.42, wet: 0.38, cap: 1, gap: 0.3 },
  robberLaugh: { level: 0.4, wet: 0.32, cap: 1, gap: 0.3, duck: [0.48, 0.85, 0.9], sharp: true },
  steal: { level: 0.85, wet: 0.2, cap: 2, gap: 0.1 },
  trade: { level: 0.95, wet: 0.25, cap: 2, gap: 0.08 },
  offer: { level: 0.86, wet: 0.35, cap: 2, gap: 0.1 },
  award: { level: 0.96, wet: 0.35, cap: 1, gap: 0.3, prio: 2, duck: [0.35, 1.1, 1.2] },
  victory: { level: 0.74, wet: 0.35, cap: 1, gap: 1, prio: 2, duck: [0.15, 2.8, 1.6, 0.5] },
  defeat: { level: 0.88, wet: 0.38, cap: 1, gap: 1, prio: 2, duck: [0.18, 2.2, 1.6, 0.55] },
  yourTurn: { level: 0.78, wet: 0.35, cap: 1, gap: 0.3, prio: 2 },
  error: { level: 0.36, wet: 0.1, cap: 2, gap: 0.08, prio: 0 },
  click: { level: 0.85, wet: 0.05, cap: 3, gap: 0.03, prio: 0 },
  hover: { level: 0.78, wet: 0.05, cap: 2, gap: 0.05, prio: 0 },
  step: { level: 0.88, wet: 0.1, cap: 3, gap: 0.05, prio: 0 },
  warden: { level: 0.88, wet: 0.16, cap: 3, gap: 0.06 },
  plop: { level: 0.88, wet: 0.22, cap: 2, gap: 0.08 },
  bell: { level: 0.82, wet: 0.32, cap: 2, gap: 0.12 },
  produce: { level: 0.92, wet: 0.32, cap: 2, gap: 0.08 },
  produceForest: { level: 0.95, wet: 0.25, cap: 2, gap: 0.08 },
  produceFields: { level: 0.86, wet: 0.3, cap: 2, gap: 0.08 },
  producePasture: { level: 0.48, wet: 0.24, cap: 2, gap: 0.08 },
  produceHills: { level: 0.62, wet: 0.2, cap: 2, gap: 0.08 },
  produceMountains: { level: 0.56, wet: 0.25, cap: 2, gap: 0.08 },
  produceBounty: { level: 0.72, wet: 0.28, cap: 2, gap: 0.08 },
  produceOil: { level: 0.78, wet: 0.22, cap: 2, gap: 0.1 },
  whaleBlow: { level: 0.8, wet: 0.44, cap: 1, gap: 4.0, prio: 0 },
  whaleSlap: { level: 0.68, wet: 0.42, cap: 1, gap: 4.0, prio: 0 },
  splash: { level: 0.94, wet: 0.28, cap: 3, gap: 0.05, prio: 0 },
  whoosh: { level: 0.72, wet: 0.15, cap: 3, gap: 0.05, prio: 0 },
  thunder: { level: 0.82, wet: 0.42, cap: 2, gap: 0.3, prio: 2, duck: [0.55, 1.4, 1.4], sharp: true },
  horn: { level: 0.88, wet: 0.48, cap: 1, gap: 0.4, prio: 2, duck: [0.42, 1.2, 1.1] },
  warDrum: { level: 0.7, wet: 0.32, cap: 1, gap: 0.4, prio: 2, duck: [0.35, 1.3, 1.2], sharp: true },
  fanfare: { level: 0.96, wet: 0.35, cap: 1, gap: 0.3, prio: 2, duck: [0.35, 1.0, 1.1] },
  launch: { level: 0.74, wet: 0.25, cap: 2, gap: 0.08 },
  creak: { level: 0.95, wet: 0.2, cap: 2, gap: 0.08 },
  battle: { level: 0.88, wet: 0.28, cap: 2, gap: 0.15, prio: 2, duck: [0.45, 0.9, 1.0] },
  hiss: { level: 0.9, wet: 0.28, cap: 1, gap: 0.3, duck: [0.5, 1.1, 1.0], sharp: true },
  surge: { level: 0.78, wet: 0.32, cap: 1, gap: 0.4, prio: 2, duck: [0.4, 1.5, 1.2] },
  anvil: { level: 0.92, wet: 0.28, cap: 2, gap: 0.1 },
  wagon: { level: 0.54, wet: 0.2, cap: 2, gap: 0.1 },
  stone: { level: 0.76, wet: 0.15, cap: 3, gap: 0.05 },
  crumble: { level: 0.64, wet: 0.25, cap: 2, gap: 0.08, sharp: true },
  reel: { level: 0.94, wet: 0.2, cap: 2, gap: 0.08 },
  chime: { level: 0.95, wet: 0.38, cap: 2, gap: 0.2 },
  foghorn: { level: 0.45, wet: 0.58, cap: 1, gap: 6 },
};

/** Every sound's name, in the palette's order (for auditioning them all). */
export const SFX_NAMES = Object.keys(SPEC) as SfxName[];

/** Configured mix level for a sound in the palette (exposed for level-cap regression tests). */
export const specLevel = (name: SfxName): number => SPEC[name].level;

/**
 * One sound rendered offline, as play() would sound it from the middle of the screen through the
 * same mastering (no device needed): what scripts/capture/sounds.mjs writes out as WAV and measures, so a
 * new voice's loudness and length can be checked against the palette's. It starts a quarter of a
 * second in.
 */
export async function renderSound(name: SfxName, o: { rate?: number; seconds?: number; sampleRate?: number } = {}): Promise<AudioBuffer> {
  const sr = o.sampleRate ?? 48000;
  const ctx = new OfflineAudioContext(2, Math.ceil(((o.seconds ?? 4) + 0.25) * sr), sr);
  const e = createEngine(ctx);
  const spec = SPEC[name];
  const v = new Voice(e, e.sfx, spec.level, 0, spec.wet);
  // (A quarter second in: the mastering's compressor clamps the first moments of a fresh context.)
  RECIPES[name](v, 0.25, o.rate ?? 1);
  v.seal();
  return ctx.startRendering();
}

const MAX_VOICES = 28;
/** How heavily each piece comes down, for its ground layer. */
const GROUND_WEIGHT: Partial<Record<SfxName, number>> = { road: 0.6, build: 1, city: 1.4, stone: 1.1, anvil: 1.2, warden: 0.75, wagon: 0.85 };
/** And at most this many sources sounding at once (a fanfare alone is about ninety). */
const MAX_SOURCES = 220;

let engine: Engine | null = null;
let failed = false;
let resumePending = false;
/** When the pending resume was asked for: one that never settles mustn't count as running. */
let resumeAt = 0;
/** Why the context is held suspended on purpose (the tab hidden, everything muted). */
const holds = new Set<string>();
if (typeof document !== 'undefined' && document.hidden) holds.add('hidden');
let suspendTimer: ReturnType<typeof setTimeout> | null = null;
let ambience: Ambience | null = null;
let music: Music | null = null;
let wantAmbience = false;
let wantAmbienceLand = false;
let wantMusic = false;
let tension = 0;
/** Fast-play throttling tier: 0 normal, 1 brisk (hurry / 3–5×), 2 fast (catchUp / 8×–16× / ff). */
let fastTier: 0 | 1 | 2 = 0;
let isGentle: () => boolean = () => false;
const vols = { sfx: 1, amb: 1, music: 1 };
const active = new Map<SfxName, Voice[]>();
const all: Voice[] = [];
const voiceMeta = new WeakMap<Voice, { name: SfxName; prio: number }>();
const lastStart = new Map<SfxName, number>();

const TERRAIN_VOICES = new Set<SfxName>(['produceForest', 'produceFields', 'producePasture', 'produceHills', 'produceMountains', 'produceBounty', 'produceOil']);
const FAST_SKIP = new Set<SfxName>(['cardLand', 'produce', 'produceForest', 'produceFields', 'producePasture', 'produceHills', 'produceMountains', 'produceBounty', 'produceOil', 'diceThrow', 'diceClick', 'diceSplash', 'whaleBlow', 'whaleSlap', 'splash', 'hover', 'whoosh', 'click', 'step', 'plop', 'reel', 'creak']);

type AudioContextCtor = typeof AudioContext;

function ensure(): Engine | null {
  if (engine || failed) return engine;
  try {
    const w = typeof window !== 'undefined' ? (window as unknown as { AudioContext?: AudioContextCtor; webkitAudioContext?: AudioContextCtor }) : undefined;
    const Ctor = w?.AudioContext ?? w?.webkitAudioContext;
    if (!Ctor) {
      failed = true;
      return null;
    }
    const ctx = new Ctor({ latencyHint: 'interactive' });
    engine = createEngine(ctx);
    // Recover cleanly across iOS 'interrupted' / 'suspended' / 'running' audio-session transitions.
    ctx.addEventListener?.('statechange', () => {
      if (ctx.state === 'running') {
        resumePending = false;
        syncBeds();
      } else if ((ctx.state as string) === 'interrupted') {
        resumePending = false;
      }
    });
    applyVolumes(true);
    if (holds.size) {
      engine.master.gain.value = 0;
      ctx.suspend().catch(() => {});
    }
  } catch {
    failed = true;
    engine = null;
  }
  return engine;
}

function applyVolumes(instant = false) {
  if (!engine) return;
  const t = engine.ctx.currentTime;
  for (const [bus, v] of [[engine.sfx, vols.sfx], [engine.amb, vols.amb], [engine.music, vols.music]] as const) {
    const g = v * v;
    for (const node of [bus.dry, bus.wet]) {
      if (instant) node.gain.value = g;
      else node.gain.setTargetAtTime(g, t, 0.04);
    }
  }
}

function duckBus(bus: { dry: GainNode; wet: GainNode }, factor: number, holdSec: number, releaseSec: number) {
  const e = engine;
  if (!e) return;
  const now = e.ctx.currentTime;
  for (const node of [bus.dry, bus.wet]) {
    const g = node.gain as AudioParam & { cancelAndHoldAtTime?: (t: number) => void };
    if (typeof g.cancelAndHoldAtTime === 'function') g.cancelAndHoldAtTime(now);
    else {
      g.cancelScheduledValues(now);
      g.setValueAtTime(g.value, now);
    }
    g.linearRampToValueAtTime(Math.min(g.value, factor), now + 0.06);
    g.setValueAtTime(Math.min(g.value, factor), now + 0.06 + holdSec);
    g.linearRampToValueAtTime(1, now + 0.06 + holdSec + releaseSec);
  }
}

function running(e: Engine): boolean {
  return e.ctx.state === 'running' || (resumePending && performance.now() - resumeAt < 1200);
}

/** Hold the context suspended for a reason, fading master smoothly first so mute/hide never pops. */
function hold(reason: string, on: boolean) {
  if (on === holds.has(reason)) return;
  if (on) holds.add(reason);
  else holds.delete(reason);
  const e = engine;
  if (!e) return;
  const ctx = e.ctx as AudioContext;
  if (suspendTimer !== null) {
    clearTimeout(suspendTimer);
    suspendTimer = null;
  }
  const now = ctx.currentTime;
  const m = e.master.gain as AudioParam & { cancelAndHoldAtTime?: (t: number) => void };
  if (holds.size) {
    if (typeof m.cancelAndHoldAtTime === 'function') m.cancelAndHoldAtTime(now);
    else {
      m.cancelScheduledValues(now);
      m.setValueAtTime(m.value, now);
    }
    m.linearRampToValueAtTime(0, now + 0.065);
    suspendTimer = setTimeout(() => {
      suspendTimer = null;
      if (holds.size && engine === e) ctx.suspend().catch(() => {});
    }, 85);
  } else {
    const fadeIn = () => {
      if (holds.size || engine !== e) return;
      const t = ctx.currentTime;
      m.cancelScheduledValues(t);
      m.setValueAtTime(m.value, t);
      m.linearRampToValueAtTime(0.9, t + 0.06);
      syncBeds();
    };
    if (ctx.state !== 'running') ctx.resume().then(fadeIn, () => {});
    else fadeIn();
  }
}

function syncBeds() {
  const e = engine;
  if (!e || !running(e)) return;
  if (wantAmbience && !ambience) {
    ambience = new Ambience(e, 0.42, wantAmbienceLand);
    if (scene) ambience.setScene(scene);
  } else if (ambience) {
    ambience.setLand(wantAmbienceLand);
  }
  if (wantMusic && !music) {
    music = new Music(e);
    if (scene) music.setMood(scene.night, scene.storm, tension);
  }
}

function evict(v: Voice) {
  const idx = all.indexOf(v);
  if (idx >= 0) all.splice(idx, 1);
  const meta = voiceMeta.get(v);
  if (meta) {
    const list = active.get(meta.name);
    if (list) {
      const i = list.indexOf(v);
      if (i >= 0) list.splice(i, 1);
    }
  }
  v.kill();
}

/** Pick the oldest lowest-priority voice so micro bursts (cardLand/splash) never steal a fanfare. */
function stealFromAll(incomingPrio: number): Voice | null {
  let victim: Voice | null = null;
  let bestPrio = incomingPrio + 1;
  for (const v of all) {
    const p = voiceMeta.get(v)?.prio ?? 1;
    if (p < bestPrio) {
      bestPrio = p;
      victim = v;
      if (p === 0) break;
    }
  }
  return victim;
}

function prune(list: Voice[], now: number) {
  for (let i = list.length - 1; i >= 0; i--) if (list[i].done || list[i].end < now - 0.05) list.splice(i, 1);
}

const num = (x: number | undefined, d: number) => (typeof x === 'number' && Number.isFinite(x) ? x : d);

/** A place on the island (world units) a sound comes from. */
interface SoundAt {
  x: number;
  y?: number;
  z: number;
}

/** Where a place sits for the listener: left-right on screen (-1..1) and how far off. */
type Locate = (at: SoundAt) => { pan: number; distance: number };
let locate: Locate | null = null;

/** What the ambience follows: the listener's height over the sea, night, wind and storm (0..1). */
export interface SoundScene {
  height: number;
  night: number;
  wind: number;
  storm: number;
}
let scene: SoundScene | null = null;

/**
 * A sound from a place: panned to where it is on screen, and further off quieter, duller and
 * with more of the surroundings in it (at the usual view's distance, as recorded).
 */
function placed(at: SoundAt, wet: number) {
  const l = locate!(at);
  const d = Math.max(0, l.distance);
  return {
    pan: clamp(l.pan, -1, 1) * 0.8,
    gain: Math.pow(14 / Math.max(14, d), 0.7) * Math.min(1.15, Math.pow(14 / Math.max(6, d), 0.15)),
    air: clamp(20000 * Math.exp(-Math.max(0, d - 12) / 40), 2600, 20000),
    wet: wet * (0.8 + 0.6 * clamp((d - 10) / 30, 0, 1)),
  };
}

export const sfx = {
  /**
   * Build the engine ahead of the first gesture: opening the audio device blocks for a few
   * hundred milliseconds, better spent while loading than on the first tap (often Begin). The
   * context stays suspended until unlock().
   */
  prepare(): void {
    ensure();
  },

  /** Must be called from a user gesture before sounds play (browser autoplay policy); safe to call repeatedly. */
  unlock(): void {
    const e = ensure();
    if (!e || holds.size) return;
    const ctx = e.ctx as AudioContext;
    // (Asked again on every gesture until it runs: a resume can be refused, or interrupted later
    // by the system, and asking twice does no harm.)
    if (ctx.state !== 'running') {
      resumePending = true;
      resumeAt = performance.now();
      try {
        const s = ctx.createBufferSource();
        s.buffer = ctx.createBuffer(1, 1, ctx.sampleRate);
        s.connect(ctx.destination);
        s.onended = () => s.disconnect();
        s.start();
      } catch {
        // iOS unlock nicety only
      }
      ctx.resume().then(
        () => {
          resumePending = false;
          syncBeds();
        },
        () => {
          resumePending = false;
        },
      );
    }
    syncBeds();
  },

  /** How to place sounds on the island (set by the world, from its camera). */
  setLocate(fn: Locate | null): void {
    locate = fn;
  },

  /** The listener's surroundings, for the ambience and music (set by the world a few times a second). */
  setScene(s: SoundScene): void {
    scene = s;
    ambience?.setScene(s);
    music?.setMood(s.night, s.storm, tension);
  },

  /** Subtle endgame/threat musical tension (0..1), gently shifting chord colors and cadence. */
  setTension(level: number): void {
    tension = clamp(num(level, 0), 0, 1);
    if (scene) music?.setMood(scene.night, scene.storm, tension);
  },

  /** Tell the audio scheduler how fast play is moving so hurried/8×/16×/catchUp play stays calm. */
  setFastMode(speed: number, rush = false): void {
    fastTier = rush || speed >= 6 ? 2 : speed >= 2.5 ? 1 : 0;
  },

  /** Wire Reduce Motion without pulling DOM globals into src/audio/. */
  setGentle(fn: () => boolean): void {
    isGentle = fn;
  },

  /**
   * `at`: where on the island it comes from. `ground`: what a piece lands on (with `wet` for a
   * corner by the sea), which colours the landing and softens the piece's knock on soft ground.
   * `bus`: route diegetic ambient wildlife cues (such as a distant whale) through the ambience bus.
   */
  play(name: SfxName, opts?: { volume?: number; pan?: number; rate?: number; at?: SoundAt; ground?: Ground; wet?: boolean; bus?: 'sfx' | 'amb' }): void {
    const e = engine;
    const spec = SPEC[name];
    if (!e || !spec || !running(e)) return;
    try {
      const prio = spec.prio ?? 1;
      const gentle = isGentle();
      // Fast-play thinning: drop repetitive micro/terrain chatter under hurry, catch-up, and 8×/16× replays.
      if (fastTier === 2 && FAST_SKIP.has(name)) return;
      if (fastTier === 1 && TERRAIN_VOICES.has(name)) return;

      const now = e.ctx.currentTime;
      // 14 ms lead gives mobile devices headroom to build large fanfare graphs before attack ramps start.
      let t = now + 0.014;
      let gap = spec.gap;
      let queue = spec.queue ?? 0;
      if (fastTier === 2 && prio < 2) {
        gap = Math.max(gap, 0.25);
        queue = 0;
      } else if ((fastTier === 1 || gentle) && name === 'cardLand') {
        gap = Math.max(gap, 0.085);
        queue = 0;
      }
      const last = lastStart.get(name);
      if (last !== undefined && t - last < gap) {
        const delay = last + gap - t;
        if (!queue || delay > queue) return;
        t = last + gap;
      }
      lastStart.set(name, t);

      let list = active.get(name);
      if (!list) active.set(name, (list = []));
      prune(list, now);
      prune(all, now);
      while (list.length >= spec.cap) evict(list[0]);
      while (all.length >= MAX_VOICES) {
        const victim = stealFromAll(prio);
        if (!victim) break;
        evict(victim);
      }
      let sources = 0;
      for (const x of all) sources += x.sources;

      let volume = clamp(num(opts?.volume, 1), 0, 2) * spec.level;
      if (fastTier === 2 && prio < 2) volume *= 0.55;
      else if (fastTier === 1 && prio < 2) volume *= 0.74;
      if (gentle && spec.sharp) volume *= 0.6;
      const rate = clamp(num(opts?.rate, 1), 0.25, 4);
      let pan = clamp(num(opts?.pan, 0), -1, 1), wet = spec.wet, air = 0;
      const hasAt = !!(opts?.at && locate);
      if (hasAt) {
        const p = placed(opts!.at!, spec.wet);
        volume *= p.gain;
        pan = p.pan;
        wet = p.wet;
        air = p.air;
      }
      if (opts?.ground) air = Math.min(air || 20000, GROUND_DAMP[opts.ground]);
      const bus = opts?.bus === 'amb' ? e.amb : e.sfx;
      const v = new Voice(e, bus, volume, pan, wet, air);
      v.placed = hasAt;
      v.gentle = gentle;
      RECIPES[name](v, t, rate);
      if (opts?.ground) groundLayer(v, t, opts.ground, GROUND_WEIGHT[name] ?? 1, rate, opts.wet);
      v.seal();
      if (!v.done) {
        // Evict oldest lowest-priority voices until this voice fits the source budget.
        while (all.length && sources + v.sources > MAX_SOURCES) {
          const old = stealFromAll(prio);
          if (!old) break;
          sources -= old.sources;
          evict(old);
        }
        voiceMeta.set(v, { name, prio });
        list.push(v);
        all.push(v);
        if (spec.duck && fastTier < 2) {
          const [mGain, holdSec, relSec, aGain] = spec.duck;
          duckBus(e.musicDuck, mGain, holdSec, relSec);
          if (aGain !== undefined) duckBus(e.ambDuck, aGain, holdSec, relSec);
        }
      }
    } catch {
      // never let audio break the game
    }
  },

  /** 0..1 each; mapped through a squared curve so sliders feel even. */
  setVolume(sfxVol: number, ambienceVol: number, musicVol: number): void {
    vols.sfx = clamp(num(sfxVol, vols.sfx), 0, 1);
    vols.amb = clamp(num(ambienceVol, vols.amb), 0, 1);
    vols.music = clamp(num(musicVol, vols.music), 0, 1);
    applyVolumes();
    // Silent all round (muted): the beds and their schedulers needn't run at all.
    hold('muted', vols.sfx + vols.amb + vols.music === 0);
  },

  /** The tab hidden (or shown again): nothing plays to an empty room. */
  setHidden(hidden: boolean): void {
    hold('hidden', hidden);
  },

  /** Whether sound is actually playing now (gestures keep asking for it until it is). */
  isRunning(): boolean {
    return !!engine && engine.ctx.state === 'running';
  },

  startAmbience(land = true): void {
    wantAmbience = true;
    wantAmbienceLand = land;
    syncBeds();
  },

  /** Switch island wildlife on/off while keeping ocean waves and wind running (e.g. Title vs island). */
  setAmbienceLand(land: boolean): void {
    wantAmbienceLand = land;
    ambience?.setLand(land);
  },

  /** Rain on the ambience bed (0..1). */
  setRain(level: number): void {
    ambience?.setRain(level);
  },

  startMusic(): void {
    wantMusic = true;
    syncBeds();
  },

  /** Smoothly fade out gameplay music (e.g. returning to Title or ending a game). */
  stopMusic(fadeSec = 1.5): void {
    wantMusic = false;
    const m = music;
    music = null;
    m?.fadeOut(fadeSec);
  },

  dispose(): void {
    if (suspendTimer !== null) {
      clearTimeout(suspendTimer);
      suspendTimer = null;
    }
    wantAmbience = wantAmbienceLand = wantMusic = false;
    fastTier = 0;
    ambience?.destroy();
    music?.destroy();
    ambience = music = null;
    for (const v of all) v.destroy();
    all.length = 0;
    active.clear();
    lastStart.clear();
    if (engine) {
      const ctx = engine.ctx as AudioContext;
      engine.dispose();
      ctx.close().catch(() => {});
    }
    engine = null;
    failed = false;
    resumePending = false;
  },
};
