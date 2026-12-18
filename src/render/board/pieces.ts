// Player pieces (roads, settlements, cities) and the robber, built procedurally
// with baked vertex colours per player so each piece type is a single draw.

import * as THREE from 'three/webgpu';
import type { Node } from 'three/webgpu';
import { Fn, attribute, vec2, vec3, vec4, uniform, sin, time, positionLocal, positionGeometry, positionWorld, normalGeometry, normalWorld, cameraPosition, dot, max, min, pow, normalize, mx_noise_float, smoothstep, mix, float, floor, fract, step, abs, vertexColor, mat3, varying, dFdx, dFdy } from 'three/tsl';
import { batchMatrix } from '../core/batchMatrix';
import { detailFade, globalSunDir, globalSunTint, vertexAlbedo, weatherWet } from './materials';
import { WINDOW_LIGHT, lampColor, lampLevelNode } from '../fx/lamps';
import { SURFACE, hash2, surfaceMetal, surfaceNormal, surfacePBR, worldScale } from './surfaces';
import { pbrTextures, perturbModelNormal, sampleGrad2D, sampleTriplanarLocal, unpackTangentDN } from './pbrTextures';
import { cloudShadeHere } from '../env/clouds';
import type { PlayerColor } from '../../engine';
import { MeshBuilder, compose } from './geom';
import { Noise } from '../util/noise';
import { windStrength, windTravel } from '../env/wind';

type Palette = { base: string; light: string; dark: string; trim: string; ui: string };

/**
 * Player colours. base, light (walls), dark (roofs) and trim are vertex colours, which the
 * piece material squares (see vertexAlbedo), so they are stored as square roots of the colours
 * they render as: walls red #b6322b, amber #e89629, blue #305eb7, ivory #ece4d2, with roofs a
 * step darker. `ui` is the same colour as the HUD shows it, a little brighter, as the lit walls
 * read on the board. The orange player is an amber, so it never reads as a second red.
 *
 * The first four are tuned by hand; the other presets, and a colour a player picks for
 * themselves ('#rrggbb'), are worked out from their HUD colour by `derivePalette`.
 */
const PALETTES: Record<string, Palette> = {
  red: { base: '#c86861', light: '#d8756e', dark: '#b75a57', trim: '#f2e6d8', ui: '#d64534' },
  blue: { base: '#6b8ec8', light: '#739cd8', dark: '#6180b6', trim: '#efe8dc', ui: '#3f74d6' },
  white: { base: '#e9e3d6', light: '#f5f1e7', dark: '#c1b7ac', trim: '#6a5a48', ui: '#f2ede2' },
  orange: { base: '#e4b45a', light: '#f3c46c', dark: '#d4a346', trim: '#f4e8d6', ui: '#f2a12f' },
};

/** The presets offered on the title screen, in order, with the HUD colour of the derived ones. */
export const PRESET_COLORS: { id: PlayerColor; name: string; ui?: string }[] = [
  { id: 'red', name: 'Red' },
  { id: 'blue', name: 'Blue' },
  { id: 'white', name: 'Ivory' },
  { id: 'orange', name: 'Amber' },
  { id: 'purple', name: 'Violet', ui: '#8b55d6' },
  { id: 'teal', name: 'Teal', ui: '#16a093' },
  { id: 'rose', name: 'Rose', ui: '#e2639c' },
  { id: 'charcoal', name: 'Charcoal', ui: '#4a4c55' },
];

const _hsl = { h: 0, s: 0, l: 0 };

/** HUD lightness (sRGB) of a colour. */
function lightness(hex: string) {
  return new THREE.Color(hex).getHSL(_hsl, THREE.SRGBColorSpace).l;
}

/**
 * A palette from a HUD colour, following the hand-tuned four: walls render about 0.85 of its
 * lightness, roads 0.74 and roofs 0.62. Pale colours keep their walls nearly as pale and take
 * a greyer roof (darkening a pale colour in HSL would turn it yellow), and trim is cream on a
 * dark colour, brown on a pale one.
 */
function derivePalette(ui: string): Palette {
  const pale = THREE.MathUtils.smoothstep(lightness(ui), 0.72, 0.92);
  const step = (f: number, paleF: number, paleSat = 1) => {
    const c = new THREE.Color(ui);
    c.getHSL(_hsl, THREE.SRGBColorSpace);
    c.setHSL(_hsl.h, _hsl.s * THREE.MathUtils.lerp(1, paleSat, pale), _hsl.l * THREE.MathUtils.lerp(f, paleF, pale), THREE.SRGBColorSpace);
    // Stored as the square root of the colour it renders as (see above).
    c.setRGB(Math.sqrt(c.r), Math.sqrt(c.g), Math.sqrt(c.b));
    return `#${c.getHexString()}`;
  };
  return { base: step(0.74, 0.86), light: step(0.85, 0.97), dark: step(0.62, 0.56, 0.35), trim: pale > 0.5 ? '#6a5a48' : '#f2e6d8', ui };
}

for (const p of PRESET_COLORS) if (p.ui) PALETTES[p.id] = derivePalette(p.ui);

let GREY: Palette | null = null;
/** The players' own colours derived so far, oldest first (see PLAYER_PALETTE). */
const owned: string[] = [];

/** Any player colour's palette: a preset's, or one derived (once) from a '#rrggbb' of their own. */
export const PLAYER_PALETTE: Record<PlayerColor, Palette> = new Proxy(PALETTES, {
  get: (t, k) => {
    if (typeof k !== 'string') return Reflect.get(t, k);
    if (t[k]) return t[k];
    // Only a colour of a player's own is kept; anything else gets a grey, not a new entry. (At
    // most a few dozen of them: the set-up page's colour picker asks for every colour it passes.)
    if (/^#[0-9a-f]{6}$/i.test(k)) {
      if (owned.length >= 32) delete t[owned.shift()!];
      owned.push(k);
      return (t[k] = derivePalette(k));
    }
    return (GREY ??= derivePalette('#888888'));
  },
});

/** Pale colours (ivory, or a pale one of a player's own) take lighter timber beams in 3D. */
export const isPaleColor = (color: PlayerColor) => lightness(PLAYER_PALETTE[color].ui) > 0.75;

/**
 * WCAG 2.1 relative luminance check for HUD lettering on player badges (avatars, initials, crests):
 * above 0.179, dark ink (#2b2118) holds higher contrast than pure white (fixing amber, orange, sky,
 * and bright custom colours that have HSL lightness near 0.5 but high green/yellow luminance).
 */
export function isLightHudColor(color: PlayerColor): boolean {
  const hex = PLAYER_PALETTE[color].ui;
  const ch = (i: number) => {
    const s = parseInt(hex.slice(i, i + 2), 16) / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * ch(1) + 0.7152 * ch(3) + 0.0722 * ch(5) > 0.179;
}

/** Two player colours too alike to tell apart on the board. */
export function colorsClash(a: PlayerColor, b: PlayerColor) {
  const x = new THREE.Color(PLAYER_PALETTE[a].ui), y = new THREE.Color(PLAYER_PALETTE[b].ui);
  x.getHSL(_hsl, THREE.SRGBColorSpace);
  const [h, s, l] = [_hsl.h, _hsl.s, _hsl.l];
  y.getHSL(_hsl, THREE.SRGBColorSpace);
  const dh = Math.min(Math.abs(h - _hsl.h), 1 - Math.abs(h - _hsl.h));
  if ((l > 0.85 && _hsl.l > 0.85) || (l < 0.22 && _hsl.l < 0.22)) return true;
  // Greys compare by lightness alone.
  if (Math.min(s, _hsl.s) < 0.18) return Math.abs(l - _hsl.l) < 0.18;
  return dh < 0.06 && Math.abs(l - _hsl.l) < 0.25;
}

const C = (h: string) => new THREE.Color(h);

type FloatUniform = ReturnType<typeof uniform<'float'>>;

/**
 * "Bright pieces" (Settings): 0..1 how far the players' pieces and the robber light
 * themselves, so they stay clear in shade, under cloud and at night. Eased by BoardView.
 */
export const piecesBright = uniform(0);

/**
 * Self-light for a bright piece: enough to read at night, little by day (when the sun already
 * lights it) so pale pieces don't blow out and strong colours (a blue road's cobbles) keep their
 * depth (it's on by default).
 */
// (Pale pieces need less of it: a white seat's road lit as much as a blue one would glare after dark.)
const brightLight = (albedo: Node<'vec3'>, night: FloatUniform) =>
  albedo.mul(piecesBright).mul(night.mul(0.6).add(0.15)).mul(float(1).sub(albedo.dot(vec3(0.2126, 0.7152, 0.0722)).mul(0.5)));

/** How dark it is, 0..1, for the pieces and what lights itself as a bright piece beside them (set by BoardView). */
export const piecesNight = uniform(0);

/**
 * The same self-light for the board's other things a player reads at a glance (the number discs;
 * the harbour badges, which are unlit, dim less instead): `albedo` as a linear colour.
 */
export const brightLift = (albedo: Node<'vec3'>) => brightLight(albedo, piecesNight);

/** Shared material for pieces: painted-wood look, warm window glow at dusk. */
/**
 * The pieces' material. With `batch` it is that batched mesh's own (see standInBatch.ts): what it
 * does in a piece's own space (cloth in the breeze, the size of its surface patterns) it does in
 * each instance's, by the instance's transform (see core/batchMatrix.ts).
 */
export function pieceMaterial(night: FloatUniform, opts: { bright?: boolean } = {}, batch?: THREE.BatchedMesh | Node<'mat4'>): THREE.MeshStandardNodeMaterial {
  const m = new THREE.MeshStandardNodeMaterial({ roughness: 0.58, metalness: 0 });
  const glow = attribute<'float'>('glow', 'float');
  const sway = attribute<'float'>('sway', 'float');
  const surfId = attribute<'float'>('surface', 'float');
  const own = batch ? ('isBatchedMesh' in batch ? batchMatrix(batch) : batch) : null;
  const size = own ? worldScale.mul(varying(mat3(own).mul(vec3(1, 0, 0)).length())) : worldScale;
  // Roof shingles, ashlar stone, brick, plaster, timber, metal, kerb joints, planking and sailcloth PBR in each piece's own space.
  const pbr = surfacePBR(surfId, positionGeometry, normalGeometry, size);
  const upWet = weatherWet.mul(smoothstep(0.32, 0.84, normalWorld.y));
  const albedo = vertexAlbedo().mul(pbr.z).mul(upWet.mul(0.14).oneMinus());
  m.colorNode = vec4(albedo, 1);
  m.normalNode = surfaceNormal(pbr, normalGeometry, size, 0.52);
  // Glossy glass windows by day (0.10), per-surface roof/stone/brick/plaster/timber/metal/water, slicker in rain.
  const isGlass = smoothstep(0.45, 0.75, glow);
  const baseRough = mix(pbr.w, float(0.1), isGlass);
  m.roughnessNode = mix(baseRough, min(baseRough, float(0.18)), upWet.mul(isGlass.oneMinus()));
  m.metalnessNode = surfaceMetal(surfId).mul(isGlass.oneMinus());
  // Cloth, banners and sails move in the breeze (world-pos desynced so neighbouring flags wave independently).
  m.positionNode = Fn(() => {
    const p = positionLocal.toVar();
    const worldSeed = dot(floor(positionWorld.xz.mul(3)), vec2(17.3, 29.7));
    const ph = positionGeometry.x.mul(31).add(positionGeometry.z.mul(17)).add(worldSeed);
    const w = windTravel.mul(1.55);
    const reach = windStrength.mul(0.45).add(0.55);
    const wave = sin(w.mul(1.7).add(ph)).mul(0.6).add(sin(w.mul(4.3).add(ph.mul(1.9))).mul(0.25));
    const drift = vec3(wave.mul(sway).mul(0.0065).mul(reach), 0, sin(w.mul(2.3).add(ph.mul(0.7))).mul(sway).mul(0.0045).mul(reach));
    p.addAssign(own ? mat3(own).mul(drift) : drift);
    return p;
  })();
  m.emissiveNode = Fn(() => {
    // Desynced warm hearth candle flicker per building (using quantised world xz so windows never pulse in lockstep).
    const hSeed = dot(floor(positionWorld.xz.mul(8)), vec2(12.7, 31.1)).add(positionGeometry.x.mul(19));
    const flicker = sin(time.mul(3.1).add(hSeed)).mul(0.045).add(sin(time.mul(7.3).add(hSeed.mul(1.7))).mul(0.03)).add(0.95);
    const lamp = lampColor(...WINDOW_LIGHT);
    const level = lampLevelNode(night);
    const lit = vec3(lamp.r, lamp.g, lamp.b).mul(glow.max(0)).mul(level).mul(flicker).add(albedo.mul(glow.negate().max(0)).mul(level));
    // Backlit sunlit translucency through canvas sails and swaying banners (SURFACE.canvas = 7 only, not higher ids).
    const isCloth = step(SURFACE.canvas - 0.5, surfId).mul(step(surfId, SURFACE.canvas + 0.5)).max(smoothstep(0.08, 0.35, sway));
    const view = normalize(cameraPosition.sub(positionWorld));
    const sDir = normalize(globalSunDir);
    const back = pow(max(dot(view, sDir.negate().add(normalWorld.mul(0.35)).normalize()), 0), 2.8);
    const clothGlow = albedo.mul(globalSunTint).mul(back.mul(0.38).add(0.06)).mul(isCloth).mul(cloudShadeHere);
    const base = lit.add(clothGlow);
    return opts.bright === false ? base : base.add(brightLight(albedo, night));
  })();
  return m;
}

function withGlow(g: THREE.BufferGeometry, glowFn: (i: number) => number, swayFn: (i: number) => number = () => 0) {
  const n = g.getAttribute('position').count;
  const a = new Float32Array(n);
  const w = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    a[i] = glowFn(i);
    w[i] = swayFn(i);
  }
  g.setAttribute('glow', new THREE.BufferAttribute(a, 1));
  g.setAttribute('sway', new THREE.BufferAttribute(w, 1));
  if (!g.getAttribute('surface')) g.setAttribute('surface', new THREE.BufferAttribute(new Float32Array(n), 1));
  return g;
}

/** Marks vertex ranges of a MeshBuilder as glowing or swaying while a piece is assembled. */
class Marks {
  glow: [number, number][] = [];
  sway: { from: number; to: number; top: number; drop: number; amount: number }[] = [];
  constructor(private b: MeshBuilder) {}
  /** Everything added inside fn glows at night (windows, lanterns). */
  lit(fn: () => void) {
    const s = this.b.vertexCount;
    fn();
    this.glow.push([s, this.b.vertexCount]);
  }
  /** Everything added inside fn sways, more the further it hangs below `top`. */
  swaying(top: number, drop: number, amount: number, fn: () => void) {
    const s = this.b.vertexCount;
    fn();
    this.sway.push({ from: s, to: this.b.vertexCount, top, drop, amount });
  }
  apply(g: THREE.BufferGeometry) {
    const pos = g.getAttribute('position');
    return withGlow(
      g,
      (i) => (this.glow.some(([a, b]) => i >= a && i < b) ? 1 : 0),
      (i) => {
        const r = this.sway.find((m) => i >= m.from && i < m.to);
        if (!r) return 0;
        return r.amount * Math.min(1, Math.max(0, (r.top - pos.getY(i)) / r.drop));
      },
    );
  }
}

/** Small props shared by the buildings. */
function flowerBox(add: Add, x: number, y: number, z: number, w: number, rnd: () => number) {
  add(box(w, 0.008, 0.01, 0.002), compose(x, y, z), C('#7c5636'));
  const cols = ['#e64c3c', '#f5c73e', '#f8f2e6', '#dc6eaa'];
  for (let i = 0; i < 5; i++) {
    const g = new THREE.IcosahedronGeometry(0.0046, 0);
    add(g, compose(x - w / 2 + 0.004 + (i / 4) * (w - 0.008), y + 0.007, z + (rnd() - 0.5) * 0.004), C(cols[Math.floor(rnd() * cols.length)]));
  }
}

function lantern(add: Add, x: number, y: number, z: number) {
  add(box(0.008, 0.011, 0.008, 0.002), compose(x, y, z), C('#ffd27a'));
  add(new THREE.ConeGeometry(0.0078, 0.0048, 4), compose(x, y + 0.0078, z, 0, Math.PI / 4, 0), C('#38322f'));
}

type Add = (g: THREE.BufferGeometry, m: THREE.Matrix4, c: THREE.Color | ((x: number, y: number, z: number, o: THREE.Color) => void)) => void;

export function seeded(seed: number) {
  let s = seed;
  return () => {
    s = (s * 16807) % 2147483647;
    return (s - 1) / 2147483646;
  };
}

/** Gabled roof prism along z: width w (x), depth d (z), rise h. */
export function gable(w: number, d: number, h: number, overhang = 0.012, thickness = 0.008): THREE.BufferGeometry {
  const shape = new THREE.Shape();
  const hw = w / 2 + overhang;
  shape.moveTo(-hw, 0);
  shape.lineTo(0, h);
  shape.lineTo(hw, 0);
  shape.lineTo(hw - thickness * 1.6, 0);
  shape.lineTo(0, h - thickness * 1.9);
  shape.lineTo(-hw + thickness * 1.6, 0);
  shape.closePath();
  const g = new THREE.ExtrudeGeometry(shape, { depth: d + overhang * 2, bevelEnabled: true, bevelThickness: 0.002, bevelSize: 0.002, bevelSegments: 1 });
  g.translate(0, 0, -(d + overhang * 2) / 2);
  return g;
}

/** Triangular gable-end wall filling under the roof. */
export function gableWall(w: number, d: number, h: number): THREE.BufferGeometry {
  const shape = new THREE.Shape();
  shape.moveTo(-w / 2, 0);
  shape.lineTo(0, h);
  shape.lineTo(w / 2, 0);
  shape.closePath();
  const g = new THREE.ExtrudeGeometry(shape, { depth: d, bevelEnabled: false });
  g.translate(0, 0, -d / 2);
  return g;
}

/** The unit box that rounded boxes are bent from: 3 segs/axis keeps smooth bevels at 108 tris vs 300. */
const BOX_SEGMENTS = 3;
let unitBox: THREE.BoxGeometry | null = null;

/**
 * A box with rounded edges: three's RoundedBoxGeometry, bent the same way from an indexed box.
 * (Its own unindexes the box first: 900 vertices to shade for each, where this keeps 216.)
 */
export function box(w: number, h: number, d: number, r = 0.004): THREE.BufferGeometry {
  const radius = Math.min(r, Math.min(w, h, d) / 2.2);
  unitBox ??= new THREE.BoxGeometry(1, 1, 1, BOX_SEGMENTS, BOX_SEGMENTS, BOX_SEGMENTS);
  const src = unitBox.getAttribute('position').array;
  const pos = new Float32Array(src.length);
  const nrm = new Float32Array(src.length);
  const half = [w / 2 - radius, h / 2 - radius, d / 2 - radius];
  const n = [0, 0, 0];
  for (let i = 0; i < src.length; i += 3) {
    for (let k = 0; k < 3; k++) n[k] = src[i + k] - Math.sign(src[i + k]) * (0.5 / BOX_SEGMENTS);
    const len = Math.hypot(n[0], n[1], n[2]);
    for (let k = 0; k < 3; k++) {
      nrm[i + k] = n[k] / len;
      pos[i + k] = half[k] * Math.sign(src[i + k]) + nrm[i + k] * radius;
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
  // (Shared: these only ever feed a MeshBuilder, never the GPU.)
  g.setIndex(unitBox.getIndex());
  return g;
}

// ---------------------------------------------------------------------------
// Settlement: a timber-framed cottage on a stone footing.
// ---------------------------------------------------------------------------

/**
 * Each seat's mark (circle, triangle, square, diamond, star, cross), so up to six players can be
 * told apart by more than colour: on a wooden plaque in each building's front gable, and beside
 * them in the HUD (see ui/SeatMark.tsx).
 */
export const SEAT_MARKS = ['circle', 'triangle', 'square', 'diamond', 'star', 'cross'] as const;

function markShape(seat: number): THREE.Shape {
  const s = new THREE.Shape();
  switch (SEAT_MARKS[seat % SEAT_MARKS.length]) {
    case 'circle':
      s.absarc(0, 0, 0.42, 0, Math.PI * 2, false);
      break;
    case 'triangle':
      s.moveTo(0, 0.46).lineTo(0.44, -0.34).lineTo(-0.44, -0.34).closePath();
      break;
    case 'square':
      s.moveTo(-0.36, -0.36).lineTo(0.36, -0.36).lineTo(0.36, 0.36).lineTo(-0.36, 0.36).closePath();
      break;
    case 'diamond':
      s.moveTo(0, 0.48).lineTo(0.46, 0).lineTo(0, -0.48).lineTo(-0.46, 0).closePath();
      break;
    case 'star':
      for (let i = 0; i < 10; i++) {
        const a = Math.PI / 2 - (i * Math.PI) / 5;
        const r = i % 2 === 0 ? 0.48 : 0.21;
        if (i === 0) s.moveTo(Math.cos(a) * r, Math.sin(a) * r);
        else s.lineTo(Math.cos(a) * r, Math.sin(a) * r);
      }
      s.closePath();
      break;
    case 'cross': {
      const a = 0.42, b = 0.15;
      s.moveTo(-b, a).lineTo(b, a).lineTo(b, b).lineTo(a, b).lineTo(a, -b).lineTo(b, -b)
        .lineTo(b, -a).lineTo(-b, -a).lineTo(-b, -b).lineTo(-a, -b).lineTo(-a, b).lineTo(-b, b).closePath();
      break;
    }
  }
  return s;
}

/** Marks are cream on dark timber for every colour: the shape, not the hue, is what tells seats apart. */
const MARK_INK = new THREE.Color('#f4ead6');

/** A round plaque of dark timber at (x, y, z) facing +z, with the seat's mark on it in `ink`. */
function seatPlaque(add: (g: THREE.BufferGeometry, m: THREE.Matrix4, c: THREE.Color) => void, seat: number, x: number, y: number, z: number, size: number, plank: THREE.Color, ink: THREE.Color, dir: 1 | -1 = 1) {
  add(new THREE.CylinderGeometry(size * 0.62, size * 0.62, 0.003, 18), compose(x, y, z, Math.PI / 2, 0, 0), plank);
  // Raised a little off the plaque's face, so the two never fight for the same depth.
  const g = new THREE.ExtrudeGeometry(markShape(seat), { depth: 1, bevelEnabled: false, curveSegments: 16 });
  g.scale(size, size, 0.0009);
  add(g, compose(x, y, z + dir * 0.0015, 0, dir < 0 ? Math.PI : 0, 0), ink);
}

export function makeSettlement(color: PlayerColor, seat = -1): THREE.BufferGeometry {
  const pal = PLAYER_PALETTE[color];
  const b = new MeshBuilder();
  const stone = C('#938f88');
  const stoneDark = C('#77726b');
  const brick = C('#a8593c');
  const iron = C('#45413e');
  const beam = isPaleColor(color) ? C('#745c46') : C('#543a27');
  const wall = C(pal.light);
  const roof = C(pal.dark);
  const W = 0.12, D = 0.1, H = 0.062;
  const add = (g: THREE.BufferGeometry, m: THREE.Matrix4, c: THREE.Color | ((x: number, y: number, z: number, o: THREE.Color) => void)) => {
    b.addGeometry(g, m, c);
    g.dispose();
  };
  // Footing of coursed ashlar stone with dressed corner quoins.
  b.surfaceId = SURFACE.stone;
  add(box(W + 0.014, 0.016, D + 0.014, 0.004), compose(0, 0.008, 0), stone);
  // Hand-troweled limewash stucco walls and gable ends.
  b.surfaceId = SURFACE.plaster;
  add(box(W, H, D, 0.003), compose(0, 0.016 + H / 2, 0), wall);
  add(gableWall(W, D - 0.002, 0.05), compose(0, 0.016 + H, 0), wall);
  // Timber frame on all four walls: corner posts, sill & eaves beams, front cross-brace & rafter tails.
  b.surfaceId = SURFACE.timber;
  for (const sx of [-1, 1])
    for (const sz of [-1, 1]) add(box(0.009, H, 0.009, 0.002), compose(sx * (W / 2 - 0.002), 0.016 + H / 2, sz * (D / 2 - 0.002)), beam);
  for (const sz of [-1, 1]) {
    add(box(W + 0.004, 0.008, 0.008, 0.002), compose(0, 0.016 + H - 0.004, sz * (D / 2)), beam);
    add(box(W + 0.004, 0.006, 0.007, 0.0015), compose(0, 0.019, sz * (D / 2)), beam);
  }
  for (const sx of [-1, 1]) {
    add(box(0.007, 0.007, D + 0.004, 0.0015), compose(sx * (W / 2), 0.016 + H - 0.004, 0), beam);
    // Exposed timber rafter tails peeking out beneath both eaves.
    for (let i = -2; i <= 2; i++) add(new THREE.BoxGeometry(0.012, 0.004, 0.004), compose(sx * (W / 2 + 0.008), 0.016 + H - 0.003, i * 0.022), beam);
  }
  add(new THREE.BoxGeometry(0.006, H * 0.95, 0.006), compose(-W * 0.22, 0.016 + H / 2, D / 2 + 0.001, 0, 0, 0.62), beam);
  // Shingled gable roof with capped ridge beam.
  b.surfaceId = SURFACE.roof;
  add(gable(W, D, 0.055), compose(0, 0.016 + H - 0.002, 0), roof);
  add(box(0.013, 0.01, D + 0.032, 0.003), compose(0, 0.016 + H + 0.052, 0), roof.clone().offsetHSL(0, 0, -0.06));
  // Running-bond brick chimney stack with corbelled stone crown & twin clay chimney pots.
  b.surfaceId = SURFACE.brick;
  const chX = W * 0.26, chZ = -D * 0.2;
  add(box(0.018, 0.045, 0.018, 0.0025), compose(chX, 0.016 + H + 0.035, chZ), brick);
  b.surfaceId = SURFACE.stone;
  add(box(0.023, 0.006, 0.023, 0.002), compose(chX, 0.016 + H + 0.059, chZ), stoneDark);
  b.surfaceId = SURFACE.brick;
  for (const dz of [-0.0042, 0.0042]) add(new THREE.CylinderGeometry(0.003, 0.0036, 0.009, 8), compose(chX, 0.016 + H + 0.066, chZ + dz), C('#b86848'));
  const mk = new Marks(b);
  const rnd = seeded(7);
  const front = D / 2 + 0.002;
  b.surfaceId = SURFACE.timber;
  if (seat >= 0) {
    // Both gables carry the seat's emblem so a house reads clearly from every orbit angle.
    seatPlaque(add, seat, 0, 0.016 + H + 0.017, front - 0.001, 0.024, C('#3a2717'), MARK_INK, 1);
    seatPlaque(add, seat, 0, 0.016 + H + 0.017, -(front - 0.001), 0.024, C('#3a2717'), MARK_INK, -1);
  }
  // Plank oak door with iron hinges, gabled porch canopy on timber corbels & stone threshold step.
  b.surfaceId = SURFACE.timber;
  add(box(0.024, 0.038, 0.006, 0.002), compose(W * 0.18, 0.016 + 0.019, front), C('#4d321d'));
  add(new THREE.BoxGeometry(0.003, 0.034, 0.007), compose(W * 0.18, 0.016 + 0.019, front + 0.001), C('#352112'));
  for (const s2 of [-1, 1]) add(new THREE.BoxGeometry(0.0035, 0.013, 0.0035), compose(W * 0.18 + s2 * 0.014, 0.016 + 0.037, front + 0.004, 0.65, 0, 0), beam);
  b.surfaceId = SURFACE.metal;
  for (const hy of [0.026, 0.044]) add(new THREE.BoxGeometry(0.011, 0.0022, 0.0018), compose(W * 0.18 - 0.005, hy, front + 0.0032), iron);
  b.surfaceId = SURFACE.roof;
  add(gable(0.034, 0.016, 0.012, 0.003, 0.004), compose(W * 0.18, 0.016 + 0.041, front + 0.006, 0, Math.PI / 2, 0), roof);
  b.surfaceId = SURFACE.stone;
  add(box(0.034, 0.0065, 0.016, 0.002), compose(W * 0.18, 0.0032, front + 0.009), stone.clone().offsetHSL(0, 0, 0.06));
  // Front window: glowing glass, timber mullions, stone sill, painted shutters & flower box.
  const wy = 0.016 + H * 0.58;
  b.surfaceId = SURFACE.plain;
  mk.lit(() => add(box(0.02, 0.018, 0.005, 0.0015), compose(-W * 0.18, wy, front), C('#ffcf7a')));
  b.surfaceId = SURFACE.timber;
  add(new THREE.BoxGeometry(0.0022, 0.019, 0.006), compose(-W * 0.18, wy, front + 0.001), beam);
  add(new THREE.BoxGeometry(0.021, 0.0022, 0.006), compose(-W * 0.18, wy, front + 0.001), beam);
  for (const s2 of [-1, 1]) add(new THREE.BoxGeometry(0.009, 0.02, 0.003), compose(-W * 0.18 + s2 * 0.016, wy, front + 0.002), C(pal.dark).offsetHSL(0, -0.1, -0.05));
  b.surfaceId = SURFACE.stone;
  add(new THREE.BoxGeometry(0.026, 0.0035, 0.008), compose(-W * 0.18, wy - 0.01, front + 0.002), stone);
  b.surfaceId = SURFACE.plain;
  mk.swaying(wy - 0.008, 0.01, 0.25, () => flowerBox(add, -W * 0.18, wy - 0.014, front + 0.0065, 0.024, rnd));
  // Side windows with timber mullions & stone sills.
  mk.lit(() => {
    add(box(0.005, 0.018, 0.02, 0.0015), compose(W / 2 + 0.002, wy, 0), C('#ffcf7a'));
    add(box(0.005, 0.018, 0.02, 0.0015), compose(-W / 2 - 0.002, wy, 0), C('#ffcf7a'));
  });
  for (const sx of [-1, 1]) {
    b.surfaceId = SURFACE.timber;
    add(new THREE.BoxGeometry(0.006, 0.019, 0.0022), compose(sx * (W / 2 + 0.0025), wy, 0), beam);
    add(new THREE.BoxGeometry(0.006, 0.0022, 0.021), compose(sx * (W / 2 + 0.0025), wy, 0), beam);
    b.surfaceId = SURFACE.stone;
    add(new THREE.BoxGeometry(0.008, 0.0035, 0.025), compose(sx * (W / 2 + 0.003), wy - 0.01, 0), stone);
  }
  // Lantern by the door, lit at dusk (forged iron bracket & cap).
  b.surfaceId = SURFACE.metal;
  add(new THREE.BoxGeometry(0.0025, 0.012, 0.0025), compose(W * 0.18 + 0.02, 0.016 + 0.046, front + 0.004), iron);
  b.surfaceId = SURFACE.plain;
  mk.lit(() => lantern(add, W * 0.18 + 0.02, 0.016 + 0.036, front + 0.006));
  // Stacked timber firewood under the eave & an iron-hooped oak water barrel.
  b.surfaceId = SURFACE.timber;
  for (let i = 0; i < 6; i++) {
    const log = new THREE.CylinderGeometry(0.0045, 0.0045, 0.034, 6);
    add(log, compose(-W / 2 - 0.01, 0.006 + Math.floor(i / 3) * 0.0085, -0.02 + (i % 3) * 0.0095 + Math.floor(i / 3) * 0.0045, Math.PI / 2, 0, 0), C(i % 2 ? '#835b3a' : '#986e46'));
  }
  add(new THREE.CylinderGeometry(0.009, 0.0086, 0.02, 10), compose(W / 2 + 0.012, 0.01, D / 2 - 0.012), C('#855e3c'));
  b.surfaceId = SURFACE.metal;
  for (const hy of [0.0045, 0.0155]) add(new THREE.TorusGeometry(0.0091, 0.001, 4, 10).rotateX(Math.PI / 2), compose(W / 2 + 0.012, hy, D / 2 - 0.012), iron);
  // Kitchen garden behind a white timber picket fence, with cabbages, two plump pumpkins & swaying linen laundry.
  const gz = -D / 2 - 0.035;
  b.surfaceId = SURFACE.timber;
  for (let i = 0; i < 7; i++) add(new THREE.BoxGeometry(0.003, 0.016, 0.003), compose(-0.05 + i * 0.017, 0.008, gz - 0.025), C('#ebe0c8'));
  add(new THREE.BoxGeometry(0.105, 0.0025, 0.0025), compose(0.001, 0.012, gz - 0.025), C('#ebe0c8'));
  add(new THREE.BoxGeometry(0.092, 0.004, 0.028), compose(0, 0.002, gz - 0.012), C('#6d5034'));
  b.surfaceId = SURFACE.plain;
  for (let r = 0; r < 2; r++)
    for (let i = 0; i < 5; i++) {
      const pumpkin = r === 1 && (i === 1 || i === 4);
      const g = new THREE.IcosahedronGeometry(pumpkin ? 0.0062 : 0.0055, 0);
      if (pumpkin) g.scale(1.1, 0.82, 1.1);
      add(g, compose(-0.04 + i * 0.02, 0.006, gz - 0.006 - r * 0.012), C(pumpkin ? '#e28832' : r ? '#5f8f3a' : '#7aa346'));
    }
  b.surfaceId = SURFACE.timber;
  for (const x of [-0.05, 0.05]) add(new THREE.BoxGeometry(0.0025, 0.05, 0.0025), compose(x, 0.025, gz + 0.012), beam);
  b.surfaceId = SURFACE.canvas;
  add(new THREE.BoxGeometry(0.1, 0.0008, 0.0008), compose(0, 0.048, gz + 0.012), C('#d8cbb0'));
  const cloths = ['#f2ece0', pal.base, '#a9c2d6', '#e8d27a'];
  mk.swaying(0.048, 0.022, 1, () => {
    cloths.forEach((c, i) => {
      const w = 0.012 + (i % 2) * 0.006;
      add(new THREE.BoxGeometry(w, 0.018 + (i % 3) * 0.003, 0.0012), compose(-0.034 + i * 0.022, 0.047 - 0.01, gz + 0.012), C(c));
    });
  });
  const g = b.build(false);
  return mk.apply(g);
}

// ---------------------------------------------------------------------------
// City: a hall with a round tower, conical roof and a flag; plus an annex.
// ---------------------------------------------------------------------------

/**
 * The builders' scaffold that goes up round a settlement becoming a city (see BoardView's
 * animateUpgrade): timber poles at the corners and between them, two lifts of boards, and
 * braces across two faces, about a city's footprint. In the pieces' own scale, origin on the ground.
 */
export function makeScaffold(): THREE.BufferGeometry {
  const b = new MeshBuilder();
  const timber = C('#8a6a44'), board = C('#b08a5a'), rope = C('#c9b48a');
  const X = 0.088, Z = 0.074, H = 0.13;
  const poles: [number, number][] = [[-X, -Z], [X, -Z], [-X, Z], [X, Z], [0, -Z], [0, Z], [-X, 0], [X, 0]];
  b.surfaceId = SURFACE.timber;
  for (const [x, z] of poles) {
    const pole = new THREE.CylinderGeometry(0.0022, 0.0026, H, 5);
    b.addGeometry(pole, compose(x, H / 2, z), timber);
    pole.dispose();
  }
  for (const y of [0.05, 0.095]) {
    // Ledgers round the outside and a run of boards along the two long faces.
    for (const s of [-1, 1]) {
      const ledger = new THREE.BoxGeometry(X * 2 + 0.006, 0.003, 0.003);
      b.addGeometry(ledger, compose(0, y, s * Z), timber);
      ledger.dispose();
      const end = new THREE.BoxGeometry(0.003, 0.003, Z * 2 + 0.006);
      b.addGeometry(end, compose(s * X, y, 0), timber);
      end.dispose();
      const deck = new THREE.BoxGeometry(X * 2, 0.0016, 0.012);
      b.addGeometry(deck, compose(0, y + 0.0023, s * (Z + 0.006)), board);
      deck.dispose();
    }
  }
  // Braces corner to corner across the long faces, and a builder's ladder leaning against the front lift.
  for (const s of [-1, 1]) {
    const len = Math.hypot(X * 2, 0.09);
    const brace = new THREE.BoxGeometry(len, 0.0022, 0.0022);
    b.addGeometry(brace, compose(0, 0.05 + 0.045, s * (Z + 0.0025), 0, 0, Math.atan2(0.09, X * 2) * s), timber);
    brace.dispose();
  }
  for (const lx of [0.025, 0.045]) {
    const rail = new THREE.BoxGeometry(0.0022, 0.105, 0.0022);
    b.addGeometry(rail, compose(lx, 0.051, Z + 0.018, -0.18, 0, 0), board);
    rail.dispose();
  }
  for (let r = 0; r < 6; r++) {
    const u = (r + 0.6) / 6;
    const rung = new THREE.BoxGeometry(0.022, 0.0018, 0.0018);
    b.addGeometry(rung, compose(0.035, u * 0.094, Z + 0.027 - u * 0.018), board);
    rung.dispose();
  }
  b.surfaceId = SURFACE.canvas;
  for (const [x, z] of poles) {
    const tie = new THREE.CylinderGeometry(0.0032, 0.0032, 0.004, 5);
    b.addGeometry(tie, compose(x, H - 0.006, z), rope);
    tie.dispose();
  }
  return withGlow(b.build(false), () => 0);
}

export function makeCity(color: PlayerColor, seat = -1): THREE.BufferGeometry {
  const pal = PLAYER_PALETTE[color];
  const b = new MeshBuilder();
  const stone = C('#9c978f');
  const stoneDark = C('#7c7770');
  const brick = C('#a8593c');
  const iron = C('#45413e');
  const brass = C('#deb764');
  const wall = C(pal.light);
  const roof = C(pal.dark);
  const beam = isPaleColor(color) ? C('#745c46') : C('#543a27');
  const add = (g: THREE.BufferGeometry, m: THREE.Matrix4, c: THREE.Color | ((x: number, y: number, z: number, o: THREE.Color) => void)) => {
    b.addGeometry(g, m, c);
    g.dispose();
  };
  const masonry = (fn: () => void) => {
    b.surfaceId = SURFACE.stone;
    fn();
    b.surfaceId = SURFACE.plain;
  };
  const tiled = (fn: () => void) => {
    b.surfaceId = SURFACE.roof;
    fn();
    b.surfaceId = SURFACE.plain;
  };
  const stoneMid = stone.clone().lerp(stoneDark, 0.2);
  // Ashlar stone plinth & main threshold step.
  masonry(() => {
    add(box(0.21, 0.018, 0.16, 0.005), compose(0, 0.009, 0), stoneMid);
    add(box(0.044, 0.007, 0.016, 0.002), compose(-0.015, 0.0035, 0.01 + 0.055 + 0.012), stone);
  });
  // Main hall (limewash stucco walls, tiled gable roof with ridge cap, full 4-wall timber frame).
  const HW = 0.15, HD = 0.11, HH = 0.08;
  b.surfaceId = SURFACE.plaster;
  add(box(HW, HH, HD, 0.003), compose(-0.015, 0.018 + HH / 2, 0.01), wall);
  add(gableWall(HW, HD - 0.002, 0.06), compose(-0.015, 0.018 + HH, 0.01), wall);
  tiled(() => {
    add(gable(HW, HD, 0.065), compose(-0.015, 0.018 + HH - 0.002, 0.01), roof);
    add(box(0.013, 0.01, HD + 0.032, 0.003), compose(-0.015, 0.018 + HH + 0.062, 0.01), roof.clone().offsetHSL(0, 0, -0.06));
  });
  b.surfaceId = SURFACE.timber;
  for (const sx of [-1, 1])
    for (const sz of [-1, 1]) add(box(0.009, HH, 0.009, 0.002), compose(-0.015 + sx * (HW / 2 - 0.002), 0.018 + HH / 2, 0.01 + sz * (HD / 2 - 0.002)), beam);
  for (const sz of [-1, 1]) {
    add(box(HW + 0.004, 0.008, 0.008, 0.002), compose(-0.015, 0.018 + HH - 0.004, 0.01 + sz * (HD / 2)), beam);
    add(box(HW + 0.004, 0.006, 0.007, 0.0015), compose(-0.015, 0.021, 0.01 + sz * (HD / 2)), beam);
  }
  // Coursed stone tower with corbelled crenellated parapet & bell-cast flared shingled spire.
  const tx = 0.055, tz = -0.035, TR = 0.034, TH = 0.17;
  masonry(() => {
    add(new THREE.CylinderGeometry(TR, TR * 1.09, TH, 18, 6), compose(tx, 0.018 + TH / 2, tz), stoneMid);
    add(new THREE.CylinderGeometry(TR * 1.19, TR * 1.15, 0.013, 18, 1), compose(tx, 0.018 + TH, tz), stoneDark);
    for (let i = 0; i < 10; i++) {
      const a = (i / 10) * Math.PI * 2;
      add(box(0.009, 0.011, 0.007, 0.0015), compose(tx + Math.cos(a) * TR * 1.13, 0.018 + TH + 0.0105, tz + Math.sin(a) * TR * 1.13, 0, -a, 0), stoneDark);
      add(new THREE.BoxGeometry(0.006, 0.009, 0.006), compose(tx + Math.cos(a) * TR * 1.06, 0.018 + TH - 0.009, tz + Math.sin(a) * TR * 1.06, 0, -a, 0), stone);
    }
  });
  const cone = new THREE.ConeGeometry(TR * 1.32, 0.088, 18, 4);
  const cp = cone.getAttribute('position');
  for (let i = 0; i < cp.count; i++) {
    const x = cp.getX(i), y = cp.getY(i), z = cp.getZ(i);
    const u = (y + 0.044) / 0.088;
    const flare = 1 + (1 - u) * (1 - u) * 0.14;
    cp.setXYZ(i, x * flare, y, z * flare);
  }
  cone.computeVertexNormals();
  tiled(() => add(cone, compose(tx, 0.018 + TH + 0.049, tz), roof));
  // Brushed-brass finial ball + timber flag pole.
  b.surfaceId = SURFACE.metal;
  add(new THREE.SphereGeometry(0.005, 8, 6), compose(tx, 0.018 + TH + 0.094, tz), brass);
  b.surfaceId = SURFACE.timber;
  add(new THREE.CylinderGeometry(0.0018, 0.0018, 0.06, 5), compose(tx, 0.018 + TH + 0.11, tz), C('#4a3423'));
  // Annex cottage with timber corner framing & shingled gable.
  b.surfaceId = SURFACE.plaster;
  add(box(0.06, 0.05, 0.06, 0.003), compose(-0.07, 0.018 + 0.025, -0.045), wall);
  b.surfaceId = SURFACE.timber;
  for (const sx of [-1, 1])
    for (const sz of [-1, 1]) add(new THREE.BoxGeometry(0.006, 0.05, 0.006), compose(-0.07 + sx * 0.029, 0.018 + 0.025, -0.045 + sz * 0.029), beam);
  tiled(() => add(gable(0.06, 0.06, 0.035, 0.008), compose(-0.07, 0.018 + 0.049, -0.045, 0, Math.PI / 2, 0), roof));
  // Running-bond brick hall chimney with stone cap & twin pots.
  b.surfaceId = SURFACE.brick;
  add(box(0.016, 0.04, 0.016, 0.0025), compose(-0.06, 0.018 + HH + 0.04, 0.0), brick);
  masonry(() => add(box(0.021, 0.0055, 0.021, 0.0015), compose(-0.06, 0.018 + HH + 0.061, 0.0), stoneDark));
  b.surfaceId = SURFACE.brick;
  for (const dz of [-0.0036, 0.0036]) add(new THREE.CylinderGeometry(0.0026, 0.0032, 0.008, 7), compose(-0.06, 0.018 + HH + 0.067, dz), C('#b86848'));
  const mk = new Marks(b);
  const rnd = seeded(11);
  const front = 0.01 + HD / 2 + 0.002;
  b.surfaceId = SURFACE.timber;
  if (seat >= 0) seatPlaque(add, seat, -0.015, 0.018 + HH + 0.021, front - 0.001, 0.028, C('#3a2717'), MARK_INK);
  // Arched double oak door with iron hinges, canopy & flanking forged-iron lanterns.
  b.surfaceId = SURFACE.timber;
  add(box(0.03, 0.045, 0.006, 0.002), compose(-0.015, 0.018 + 0.0225, front), C('#4d321d'));
  add(new THREE.CylinderGeometry(0.015, 0.015, 0.006, 12, 1, false, 0, Math.PI), compose(-0.015, 0.018 + 0.045, front, Math.PI / 2, 0, Math.PI / 2), C('#4d321d'));
  add(new THREE.BoxGeometry(0.0022, 0.044, 0.0068), compose(-0.015, 0.018 + 0.0225, front + 0.0008), C('#322012'));
  b.surfaceId = SURFACE.metal;
  for (const s2 of [-1, 1]) for (const hy of [0.03, 0.05]) add(new THREE.BoxGeometry(0.009, 0.002, 0.0018), compose(-0.015 + s2 * 0.009, hy, front + 0.0032), iron);
  tiled(() => add(gable(0.04, 0.016, 0.014, 0.003, 0.004), compose(-0.015, 0.018 + 0.064, front + 0.007, 0, Math.PI / 2, 0), roof));
  for (const s2 of [-1, 1]) {
    b.surfaceId = SURFACE.metal;
    add(new THREE.BoxGeometry(0.0025, 0.012, 0.0025), compose(-0.015 + s2 * 0.026, 0.018 + 0.05, front + 0.004), iron);
    b.surfaceId = SURFACE.plain;
    mk.lit(() => lantern(add, -0.015 + s2 * 0.026, 0.018 + 0.04, front + 0.006));
  }
  // Hall windows with timber mullions, shutters, stone sills & flower boxes; tower slits & annex window.
  for (const wx of [-0.05, 0.02]) {
    b.surfaceId = SURFACE.plain;
    mk.lit(() => add(box(0.018, 0.022, 0.005, 0.0015), compose(wx, 0.018 + HH * 0.6, front), C('#ffcf7a')));
    b.surfaceId = SURFACE.timber;
    add(new THREE.BoxGeometry(0.0022, 0.023, 0.006), compose(wx, 0.018 + HH * 0.6, front + 0.001), beam);
    add(new THREE.BoxGeometry(0.019, 0.0022, 0.006), compose(wx, 0.018 + HH * 0.6, front + 0.001), beam);
    for (const s2 of [-1, 1]) add(new THREE.BoxGeometry(0.008, 0.023, 0.003), compose(wx + s2 * 0.0145, 0.018 + HH * 0.6, front + 0.002), C(pal.dark).offsetHSL(0, -0.1, -0.05));
    b.surfaceId = SURFACE.stone;
    add(new THREE.BoxGeometry(0.024, 0.0035, 0.008), compose(wx, 0.018 + HH * 0.6 - 0.012, front + 0.002), stone);
    b.surfaceId = SURFACE.plain;
    mk.swaying(0.018 + HH * 0.6 - 0.012, 0.01, 0.25, () => flowerBox(add, wx, 0.018 + HH * 0.6 - 0.016, front + 0.0065, 0.022, rnd));
  }
  b.surfaceId = SURFACE.plain;
  mk.lit(() => {
    for (const h of [0.45, 0.72]) add(box(0.006, 0.02, 0.005, 0.0015), compose(tx, 0.018 + TH * h, tz + TR + 0.001), C('#ffcf7a'));
    add(box(0.005, 0.016, 0.014, 0.0015), compose(-0.07 - 0.031, 0.018 + 0.027, -0.045), C('#ffcf7a'));
  });
  // Woven canvas swallowtail banner hanging down the stone tower face.
  b.surfaceId = SURFACE.canvas;
  mk.swaying(0.018 + TH * 0.88, 0.07, 0.6, () => {
    const bGeo = new THREE.BoxGeometry(0.018, 0.062, 0.0015, 2, 6, 1);
    const bp = bGeo.getAttribute('position');
    for (let i = 0; i < bp.count; i++) {
      // Swallowtail notch at the bottom centre of the banner.
      if (bp.getY(i) < -0.025 && Math.abs(bp.getX(i)) < 0.004) bp.setY(i, bp.getY(i) + 0.012);
    }
    bGeo.computeVertexNormals();
    add(bGeo, compose(tx + TR * 0.72, 0.018 + TH * 0.68, tz + TR * 0.72, 0, -Math.PI / 4, 0), (_x, y, _z, o) => o.set(Math.abs(y - (0.018 + TH * 0.68)) < 0.006 ? pal.trim : pal.base));
  });
  // Market stall: timber posts, woven striped sagged canvas awning, plank counter & produce.
  const mx = 0.075, mz = 0.07;
  b.surfaceId = SURFACE.timber;
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) add(new THREE.BoxGeometry(0.0032, 0.04, 0.0032), compose(mx + sx * 0.022, 0.02, mz + sz * 0.014), beam);
  b.surfaceId = SURFACE.canvas;
  mk.swaying(0.042, 0.012, 0.3, () => {
    for (let i = 0; i < 6; i++) {
      const strip = new THREE.BoxGeometry(0.0085, 0.002, 0.036, 1, 1, 4);
      const sp = strip.getAttribute('position');
      for (let k = 0; k < sp.count; k++) {
        const u = (sp.getZ(k) + 0.018) / 0.036;
        sp.setY(k, sp.getY(k) - Math.sin(u * Math.PI) * 0.0024);
      }
      strip.computeVertexNormals();
      add(strip, compose(mx - 0.021 + i * 0.0084, 0.043 - (i % 2) * 0.0005, mz, 0.18, 0, 0), C(i % 2 ? pal.trim : pal.base));
    }
  });
  b.surfaceId = SURFACE.timber;
  add(box(0.046, 0.014, 0.024, 0.002), compose(mx, 0.007, mz), C('#946e48'));
  b.surfaceId = SURFACE.plain;
  const produce = ['#d64c3a', '#f2b83a', '#7aa346', '#d68a3e'];
  for (let i = 0; i < 8; i++) {
    const g = new THREE.IcosahedronGeometry(0.0042, 0);
    add(g, compose(mx - 0.018 + (i % 4) * 0.012, 0.017, mz - 0.006 + Math.floor(i / 4) * 0.012), C(produce[i % 4]));
  }
  // Stone well with glossy still water, timber windlass roller, crank & little hanging bucket.
  const wx2 = -0.085, wz2 = 0.065;
  masonry(() => {
    add(new THREE.CylinderGeometry(0.014, 0.0155, 0.016, 12, 1, true), compose(wx2, 0.008, wz2), stoneMid);
    add(new THREE.TorusGeometry(0.0142, 0.0024, 5, 12).rotateX(Math.PI / 2), compose(wx2, 0.016, wz2), stone);
  });
  b.surfaceId = SURFACE.water;
  add(new THREE.CircleGeometry(0.0125, 12), compose(wx2, 0.012, wz2, -Math.PI / 2, 0, 0), C('#2c4452'));
  b.surfaceId = SURFACE.timber;
  for (const s2 of [-1, 1]) add(new THREE.BoxGeometry(0.0028, 0.03, 0.0028), compose(wx2 + s2 * 0.013, 0.031, wz2), beam);
  add(new THREE.CylinderGeometry(0.0024, 0.0024, 0.026, 6).rotateZ(Math.PI / 2), compose(wx2, 0.033, wz2), C('#a37b4d'));
  add(new THREE.CylinderGeometry(0.0038, 0.0032, 0.007, 7), compose(wx2 + 0.003, 0.022, wz2), C('#7c5737'));
  b.surfaceId = SURFACE.metal;
  add(new THREE.BoxGeometry(0.005, 0.0018, 0.0018), compose(wx2 + 0.0165, 0.033, wz2), iron);
  tiled(() => add(gable(0.032, 0.02, 0.012, 0.003, 0.003), compose(wx2, 0.045, wz2), roof));
  const g = b.build(false);
  return mk.apply(g);
}

/**
 * Flag cloth for cities (separate mesh so it can wave), in the player's colour as a vertex
 * colour like the pieces' own, so one material (flagMaterial) serves every flag.
 */
export function makeFlag(color: PlayerColor): THREE.BufferGeometry {
  const g = new THREE.PlaneGeometry(0.05, 0.03, 10, 3);
  g.translate(0.025, 0, 0);
  g.deleteAttribute('uv');
  const c = new THREE.Color(PLAYER_PALETTE[color].base);
  const n = g.getAttribute('position').count;
  const col = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) col.set([c.r, c.g, c.b], i * 3);
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  return g;
}

/**
 * A pennant for the Longest Route: a slim pole and a swallow-tailed streamer in the player's
 * colour, flying along +x from the pole's top (drawn with flagMaterial, so the cloth ripples
 * from the pole out and the pole itself stands still).
 */
export function makePennant(color: PlayerColor): THREE.BufferGeometry {
  const pal = PLAYER_PALETTE[color];
  const b = new MeshBuilder();
  const pole = new THREE.CylinderGeometry(0.0011, 0.0014, 0.052, 5);
  b.addGeometry(pole, compose(0, 0.026, 0), C('#4a3322'));
  pole.dispose();
  const knob = new THREE.SphereGeometry(0.0018, 6, 4);
  b.addGeometry(knob, compose(0, 0.053, 0), C(pal.trim));
  knob.dispose();
  // The streamer: a strip of quads tapering to a notched tail, both faces drawn.
  const cloth = C(pal.base), hem = C(pal.trim);
  const L = 0.032, top = 0.0505, H = 0.012, N = 8;
  const rows: number[][] = [];
  for (let i = 0; i <= N; i++) {
    const u = i / N;
    const x = u * L;
    const h = H * (1 - 0.55 * u);
    const notch = i === N ? h * 0.45 : 0;
    const c = i === 0 ? hem : cloth;
    rows.push([b.vertex(x, top, 0, c, 0, 0, 1), b.vertex(x - notch, top - h / 2, 0, c, 0, 0, 1), b.vertex(x, top - h, 0, c, 0, 0, 1)]);
  }
  for (let i = 0; i < N; i++) {
    b.quad(rows[i][0], rows[i][1], rows[i + 1][1], rows[i + 1][0]);
    b.quad(rows[i][1], rows[i][2], rows[i + 1][2], rows[i + 1][1]);
  }
  return b.build(false);
}

/**
 * The flags' material: cloth rippling in the wind, its colour squared like the pieces' (so it
 * matches its city's banners), and lit like them at night and with "Bright pieces".
 */
export function flagMaterial(night: FloatUniform): THREE.MeshStandardNodeMaterial {
  const m = new THREE.MeshStandardNodeMaterial({ roughness: 0.84, side: THREE.DoubleSide });
  // A flag flies downwind (BoardView turns each to the wind, see windward) and ripples along its
  // length with per-flag world-position phase desync so neighbouring towers never flutter in lockstep.
  m.positionNode = Fn(() => {
    const p = positionLocal.toVar();
    const u = positionGeometry.x.div(0.05);
    const seed = dot(floor(positionWorld.xz.mul(2)), vec2(13.7, 29.1));
    const w = windTravel.mul(6.4).add(seed);
    const reach = windStrength.mul(0.5).add(0.5);
    p.z.addAssign(sin(w.sub(u.mul(6))).mul(0.006).mul(u).mul(reach));
    const droop = u.mul(u).mul(0.004).mul(float(1.6).sub(windStrength).max(0));
    p.y.addAssign(sin(w.mul(0.72).sub(u.mul(4))).mul(0.002).mul(u).sub(droop));
    return p;
  })();
  const clothTex = pbrTextures().wovenCloth;
  const cloth = Fn(() => {
    const dpx = dFdx(positionGeometry).toVar();
    const dpy = dFdy(positionGeometry).toVar();
    const sc = 22.0;
    const s = sampleGrad2D(clothTex, positionGeometry.xy.mul(sc), dpx.xy.mul(sc), dpy.xy.mul(sc));
    return vec4(s.nx, s.ny, s.ao, s.rough);
  })();
  m.normalNode = perturbModelNormal(vec3(cloth.x, cloth.y, 0).mul(0.45), worldScale, 0.52);
  const albedo = vertexAlbedo().mul(mix(float(0.86), float(1.04), cloth.z)).mul(weatherWet.mul(0.18).oneMinus());
  m.colorNode = vec4(albedo, 1);
  m.roughnessNode = mix(cloth.w.clamp(0.82, 0.96), float(0.45), weatherWet);
  m.emissiveNode = Fn(() => {
    // Warm sunlit translucency filtering through woven city pennants when backlit.
    const view = normalize(cameraPosition.sub(positionWorld));
    const sDir = normalize(globalSunDir);
    const back = pow(max(dot(view, sDir.negate().add(normalWorld.mul(0.3)).normalize()), 0), 2.5);
    const sss = albedo.mul(globalSunTint).mul(back.mul(0.42).add(0.05)).mul(cloudShadeHere);
    return brightLight(albedo, night).add(sss);
  })();
  return m;
}

export const FLAG_OFFSET = new THREE.Vector3(0.055, 0.018 + 0.17 + 0.128, -0.035);

// ---------------------------------------------------------------------------
// Road: a little paved road. A raised bed with kerbs in the player's colour, a cobbled
// surface tinted toward it (so the owner still reads from above) and a bollard at each corner.
// The bed is a plain slab: its cobbles are painted (and lit as raised stones) by roadMaterial,
// so a road is about 1,300 triangles, not the 23,000 of modelled stones.
// ---------------------------------------------------------------------------

export const ROAD_LENGTH = 0.66;
const ROAD_WIDTH = 0.1;
/** The cobbled strip between the kerbs, and the stones laid in it. */
const COBBLE_INNER = ROAD_WIDTH - 0.034;
const COBBLE_LANES = 3;
const COBBLE_LENGTH = 0.026;
/** Height of the cobbled surface (the stones' tops). */
const COBBLE_TOP = 0.026;

export function makeRoad(color: PlayerColor): THREE.BufferGeometry {
  const pal = PLAYER_PALETTE[color];
  const b = new MeshBuilder();
  const L = ROAD_LENGTH, W = ROAD_WIDTH;
  // The bed: its top is the cobbles' colour (the shader lays the stones), its sides the joints'.
  const bed = box(L - 0.006, COBBLE_TOP, W - 0.004, 0.006);
  b.addGeometry(bed, compose(0, COBBLE_TOP / 2, 0), (_x, y, _z, o) => o.set(y > COBBLE_TOP - 0.002 ? pal.base : pal.dark));
  bed.dispose();
  // Kerbs along both edges, jointed every ninth of the road (in the shader).
  b.surfaceId = SURFACE.kerb;
  for (const s of [-1, 1]) {
    const kerb = box(L, 0.03, 0.017, 0.006);
    b.addGeometry(kerb, compose(0, 0.015, s * (W / 2 - 0.0085)), (_x, y, _z, o) => o.set(pal.base).offsetHSL(0, 0, y > 0.028 ? 0.05 : 0));
    kerb.dispose();
  }
  // Turned stone corner bollards with neck collar and domed trim finial.
  const bollardPts = [
    new THREE.Vector2(0.0074, 0),
    new THREE.Vector2(0.0068, 0.004),
    new THREE.Vector2(0.0062, 0.024),
    new THREE.Vector2(0.0052, 0.027),
    new THREE.Vector2(0.0065, 0.03),
    new THREE.Vector2(0.0058, 0.033),
    new THREE.Vector2(0.0034, 0.037),
    new THREE.Vector2(0, 0.0385),
  ];
  const bollard = new THREE.LatheGeometry(bollardPts, 10);
  b.surfaceId = SURFACE.stone;
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      b.addGeometry(bollard, compose(sx * (L / 2 - 0.011), 0.03, sz * (W / 2 - 0.0055)), (_x, y, _z, o) => o.set(y > 0.059 ? pal.trim : pal.base));
    }
  }
  bollard.dispose();
  const out = b.build(false);
  if (!out.getAttribute('surface')) out.setAttribute('surface', new THREE.BufferAttribute(new Float32Array(out.getAttribute('position').count), 1));
  return out;
}

/** Weathered grey stone, '#a39b8c' (as a vertex colour: linear, before the material squares it). */
const WEATHERED = vec3(0.366, 0.33, 0.262);

/**
 * Roads (instanced, one draw per seat): painted wood like the other pieces, with the cobbles
 * laid in the shader on the bed's top. Staggered courses of stones a little apart, each its own
 * shade of the player's colour (lighter, darker, a touch of weathered stone), domed so the sun
 * catches their crowns and the joints between them sit in shade; at a distance they blend to
 * their average, as the pixels outgrow them.
 */
export function roadMaterial(night: FloatUniform): THREE.MeshStandardNodeMaterial {
  const m = new THREE.MeshStandardNodeMaterial({ roughness: 0.62, metalness: 0 });
  const p = positionGeometry;
  const surface = attribute<'float'>('surface', 'float');
  // The seat's lighter and darker stones (its palette's walls and roofs), set per draw: each
  // seat's roads are one instanced mesh carrying them (see cobbleColors).
  const light = uniform(new THREE.Vector3(1, 1, 1)).onObjectUpdate(({ object }) => (object?.userData.cobble as CobbleColors | undefined)?.light);
  const dark = uniform(new THREE.Vector3(1, 1, 1)).onObjectUpdate(({ object }) => (object?.userData.cobble as CobbleColors | undefined)?.dark);
  // The cobbled strip: the bed's top face, between the kerbs.
  const strip = step(COBBLE_TOP - 0.0015, p.y).mul(step(abs(p.z), COBBLE_INNER / 2)).mul(step(surface, 0.5)).mul(step(0.5, normalGeometry.y));
  const cw = COBBLE_INNER / COBBLE_LANES;
  const laneF = p.z.add(COBBLE_INNER / 2).div(cw);
  const lane = floor(laneF);
  const fz = fract(laneF);
  // Every other lane's courses are offset by half a stone; each stone a slightly different length.
  const u = p.x.add(ROAD_LENGTH / 2 - 0.008).sub(lane.mod(2).mul(COBBLE_LENGTH / 2)).div(COBBLE_LENGTH);
  const course = floor(u);
  const fx = fract(u);
  const h1 = hash2(course, lane.add(3.7));
  const h2 = hash2(course.add(11.3), lane);
  // Each stone a little short of its cell, its corners rounded.
  const gx = h2.mul(0.04).add(0.05);
  const ex = smoothstep(0, gx, fx).mul(smoothstep(1, float(1).sub(gx), fx));
  const ez = smoothstep(0, 0.07, fz).mul(smoothstep(1, 0.93, fz));
  const stone = ex.mul(ez);
  const fade = detailFade(1 / cw).mul(strip);
  const kerbPbr = surfacePBR(surface, positionGeometry, normalGeometry, worldScale);
  // Subtle cobbled crown camber, kerb-edge gutter AO and satin worn cart-wheel tracks.
  const rockTex = pbrTextures().stratifiedRock;
  const cobbleGrain = Fn(() => {
    const dpx = dFdx(positionGeometry).toVar();
    const dpy = dFdy(positionGeometry).toVar();
    const sc = 14.0;
    const s = sampleGrad2D(rockTex, positionGeometry.xz.mul(sc), dpx.xz.mul(sc), dpy.xz.mul(sc));
    return vec4(s.nx, s.ny, s.ao, s.rough);
  })();
  const gutterAO = smoothstep(COBBLE_INNER * 0.34, COBBLE_INNER * 0.5, abs(p.z)).mul(0.16).mul(strip);
  const wheelTrack = smoothstep(0.009, 0.0, abs(abs(p.z).sub(0.015))).mul(strip);
  m.colorNode = Fn(() => {
    const vc = vertexColor().rgb;
    // The stones: a quarter lighter, a quarter darker, the rest the road's own
    // colour, each weathered a little toward grey stone; the joints between them in shade.
    const own = h1.lessThan(0.25).select(light, h1.lessThan(0.5).select(dark, vc));
    const weathered = mix(own, WEATHERED, h2.mul(0.1).add(0.12));
    const grainShade = mix(float(0.86), float(1.08), cobbleGrain.z);
    const joint = dark.mul(0.74);
    const laid = mix(joint, weathered.mul(grainShade), stone);
    // Afar, the stones' average.
    const average = mix(mix(vc, mix(light, dark, 0.5), 0.5), WEATHERED, 0.17).mul(0.92);
    const c = mix(mix(vc, average, strip), laid, fade);
    // (Vertex colours are stored as square roots of what they render as: see vertexAlbedo.)
    return vec4(c.mul(c).mul(kerbPbr.z).mul(gutterAO.oneMinus()).mul(weatherWet.mul(0.16).oneMinus()), 1);
  })();
  // Analytical 1-pixel domed cobble bevels + stone micro-normal + slight crown camber, blended with kerb PBR.
  const domeX = smoothstep(0.32, 0.0, fx).sub(smoothstep(0.68, 1.0, fx)).mul(stone);
  const domeZ = smoothstep(0.36, 0.0, fz).sub(smoothstep(0.64, 1.0, fz)).mul(stone);
  const camberZ = p.z.div(COBBLE_INNER * 0.5).mul(0.18).mul(strip);
  const cobbleDN = vec3(
    domeX.mul(0.85).add(cobbleGrain.x.mul(0.32).mul(stone)).mul(fade),
    0,
    domeZ.mul(0.85).add(cobbleGrain.y.mul(0.32).mul(stone)).mul(fade).add(camberZ),
  );
  const kerbDN = unpackTangentDN(kerbPbr, normalGeometry).mul(strip.oneMinus());
  m.normalNode = perturbModelNormal(cobbleDN.add(kerbDN), worldScale, 0.55);
  // Rainwater pools glassily inside the recessed mortar joints between wet cobbles (0.07) while crowns glisten (0.18).
  const stoneRough = mix(cobbleGrain.w.clamp(0.54, 0.78), float(0.42), wheelTrack.mul(0.55));
  const dryRough = mix(kerbPbr.w, mix(float(0.84), stoneRough, stone), fade);
  const wetJoint = weatherWet.mul(stone.oneMinus()).mul(fade);
  m.roughnessNode = mix(mix(dryRough, float(0.18), weatherWet), float(0.07), wetJoint);
  // The longest route (its holder's route that wins the award) shimmers faintly gold, a slow glint
  // running along it, so the award's road can be told on the board (`aGlow` per instance, 0..1).
  const glow = attribute<'float'>('aGlow', 'float');
  m.emissiveNode = Fn(() => {
    const vc = vertexColor().rgb;
    const glint = sin(positionWorld.x.add(positionWorld.z).mul(2.2).sub(time.mul(1.6))).mul(0.5).add(0.5);
    return brightLight(vc.mul(vc), night).add(vec3(1.0, 0.72, 0.28).mul(glow.mul(glint.mul(0.1).add(0.06))));
  })();
  // A road joined to the next of its seat's at a corner with no building (see boardView's
  // joinRoads) runs on to the corner and is cut on the mitre there, so the two meet kerb to kerb;
  // its bollards at that end sink into the kerb. Per instance, `aMitre` is each end's cut on either
  // side, as x shifted per unit of z (+x end at z > 0 and z < 0, then the -x end; 0: a square end),
  // and `aAxis` the instance's x axis in the mesh's space and its height scale. (Instancing has
  // already placed positionLocal, so the cut is added along the instance's own axes.)
  const mitre = attribute<'vec4'>('aMitre', 'vec4');
  const axis = attribute<'vec4'>('aAxis', 'vec4');
  m.positionNode = Fn(() => {
    const g = positionGeometry;
    const plus = g.x.greaterThan(0);
    const right = g.z.greaterThan(0);
    const k = plus.select(right.select(mitre.x, mitre.y), right.select(mitre.z, mitre.w));
    const joined = plus.select(abs(mitre.x).add(abs(mitre.y)), abs(mitre.z).add(abs(mitre.w))).greaterThan(0);
    const end = step(ROAD_LENGTH / 2 - 0.02, abs(g.x));
    const shift = g.z.mul(k).mul(end);
    const sink = joined.and(end.greaterThan(0.5)).and(g.y.greaterThan(0.031)).select(float(0.02).sub(g.y), float(0));
    return positionLocal.add(axis.xyz.mul(shift)).add(vec3(0, axis.w.mul(sink), 0));
  })();
  return m;
}

interface CobbleColors {
  light: THREE.Vector3;
  dark: THREE.Vector3;
}

/** The lighter and darker stones of a seat's roads (as vertex colours): set on its road mesh's userData.cobble. */
export function cobbleColors(color: PlayerColor): CobbleColors {
  const pal = PLAYER_PALETTE[color];
  const v = (h: string) => {
    const c = C(h);
    return new THREE.Vector3(c.r, c.g, c.b);
  };
  return { light: v(pal.light), dark: v(pal.dark) };
}

// ---------------------------------------------------------------------------
// Robber: a minimal, sculpted hooded figure (painted cast-metal miniature).
// ---------------------------------------------------------------------------

export function makeRobber(): THREE.BufferGeometry {
  const noise = new Noise(77);
  const pts: THREE.Vector2[] = [];
  const profile: [number, number][] = [
    [0.0, 0.0], [0.082, 0.0], [0.084, 0.008], [0.078, 0.016], [0.072, 0.022],
    [0.073, 0.055], [0.064, 0.105], [0.055, 0.155], [0.051, 0.192],
    [0.056, 0.215], [0.062, 0.232], [0.052, 0.249], [0.03, 0.258], [0.0, 0.26],
  ];
  for (const [r, y] of profile) pts.push(new THREE.Vector2(r, y));
  const body = new THREE.LatheGeometry(pts, 48);
  const p = body.getAttribute('position');
  // Cloak folds that deepen towards the hem above the bevelled cast-pewter plinth; broad shoulder mantle.
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i), y = p.getY(i), z = p.getZ(i);
    const a = Math.atan2(z, x);
    const r = Math.hypot(x, z);
    if (r < 1e-5 || y < 0.021) continue;
    const hem = Math.max(0, 1 - (y - 0.02) / 0.19);
    const folds = Math.sin(a * 7 + Math.sin(a * 3) * 0.8) * 0.075 * hem + noise.noise2(a * 3, y * 18) * 0.025 * hem;
    const shoulder = y > 0.195 && y < 0.252 ? 1 + 0.14 * Math.abs(Math.cos(a)) : 1;
    const k = (1 + folds) * shoulder;
    p.setXYZ(i, x * k, y, z * k);
  }
  body.computeVertexNormals();
  const b = new MeshBuilder();
  // Lifted pewter tones (vertexAlbedo squares vertex colour, so darker hexes collapse to pure black
  // and lose the sculpted cloak folds and patina sheen).
  const cloak = C('#5d616b');
  const deep = C('#353943');
  const bronze = C('#847259');
  b.addGeometry(body, new THREE.Matrix4(), (x, y, z, o) => {
    const a = Math.atan2(z, x);
    const crease = Math.sin(a * 7 + Math.sin(a * 3) * 0.8);
    if (y < 0.02) o.copy(deep).lerp(bronze, y > 0.012 ? 0.35 : 0.12);
    else o.copy(cloak).lerp(deep, Math.max(0, -crease) * 0.45 * Math.max(0, 1 - y / 0.2));
  });
  body.dispose();
  // Knotted waist rope cord cinching the heavy cloak.
  const cord = new THREE.TorusGeometry(0.056, 0.0055, 7, 24);
  b.addGeometry(cord, compose(0, 0.145, 0, Math.PI / 2, 0, 0.12), C('#746450'));
  cord.dispose();
  // Bulging burlap loot sack slung over the robber's back shoulder.
  const sack = new THREE.SphereGeometry(0.036, 14, 10);
  const sp = sack.getAttribute('position');
  for (let i = 0; i < sp.count; i++) {
    const sx = sp.getX(i), sy = sp.getY(i), sz = sp.getZ(i);
    const bulge = 1 + Math.sin(sx * 90 + sy * 70) * 0.08 + (sy < 0 ? 0.15 : -0.1);
    sp.setXYZ(i, sx * 0.92 * bulge, sy * 1.28, sz * 0.84 * bulge);
  }
  sack.computeVertexNormals();
  b.addGeometry(sack, compose(-0.028, 0.185, -0.048, -0.32, 0.25, 0.35), C('#7d6c56'));
  sack.dispose();
  // Hood: a sphere pulled into a peak, with a dark recessed opening facing +z and subtle glinting eyes.
  const hood = new THREE.SphereGeometry(0.046, 32, 24);
  const hp = hood.getAttribute('position');
  for (let i = 0; i < hp.count; i++) {
    let x = hp.getX(i), y = hp.getY(i), z = hp.getZ(i);
    if (y > 0) {
      const t = y / 0.046;
      z -= t * t * 0.022; // peak sweeps back
      y += t * t * 0.013;
    }
    if (z > 0.015) {
      const open = Math.max(0, 1 - Math.hypot(x / 0.03, (y + 0.004) / 0.032));
      z -= open * 0.032;
    }
    hp.setXYZ(i, x, y, z);
  }
  hood.computeVertexNormals();
  b.addGeometry(hood, compose(0, 0.285, 0.004), (x, y, z, o) => {
    const inOpening = z > -0.01 && Math.hypot(x / 0.03, (y - 0.285 + 0.004) / 0.032) < 0.85 && z < 0.03;
    o.copy(inOpening ? C('#0b0c0e') : cloak);
  });
  hood.dispose();
  // Mischievous subtle amber glint eyes peeking from deep inside the hood shadow.
  for (const s of [-1, 1]) {
    const eye = new THREE.SphereGeometry(0.0042, 6, 4);
    b.addGeometry(eye, compose(s * 0.011, 0.284, 0.02), C('#c8b074'));
    eye.dispose();
  }
  const g = b.build(false);
  return withGlow(g, () => 0);
}

export function robberMaterial(night: FloatUniform): THREE.MeshStandardNodeMaterial {
  const m = new THREE.MeshStandardNodeMaterial({ roughness: 0.42, metalness: 0.48 });
  // Cast-pewter patina: mipmapped micro-cast grain, rubbed glossy upper folds & wet rain sheen.
  const p = positionGeometry;
  const patina = mx_noise_float(p.mul(24)).mul(0.5).add(0.5);
  const rubbed = smoothstep(0.45, 0.9, normalGeometry.y).mul(smoothstep(0.35, 0.75, mx_noise_float(p.mul(11).add(4.2)).mul(0.5).add(0.5)));
  const upWet = weatherWet.mul(smoothstep(0.25, 0.85, normalWorld.y));
  const castTex = pbrTextures().ashlarStone;
  const castDN = Fn(() => {
    const dpx = dFdx(p).toVar();
    const dpy = dFdy(p).toVar();
    const s = sampleTriplanarLocal(castTex, p, normalGeometry, 11.0, dpx, dpy);
    return s.dN.mul(0.32).mul(rubbed.mul(0.55).oneMinus());
  })();
  m.normalNode = perturbModelNormal(castDN, worldScale, 0.48);
  const albedo = vertexAlbedo().mul(patina.mul(0.12).add(0.94)).mul(rubbed.mul(0.35).add(1)).mul(upWet.mul(0.14).oneMinus());
  m.colorNode = vec4(albedo, 1);
  const dryRough = mix(float(0.52), float(0.26), patina).mul(rubbed.mul(-0.32).add(1));
  m.roughnessNode = mix(dryRough, float(0.15), upWet);
  // Subtle cool moonlit rim on the hooded silhouette at night + bright-pieces lift.
  m.emissiveNode = Fn(() => {
    const view = normalize(cameraPosition.sub(positionWorld));
    const rim = pow(float(1).sub(max(dot(normalWorld, view), 0)), 3.2).mul(night).mul(0.14);
    return brightLight(albedo.add(0.05), night).add(vec3(0.45, 0.58, 0.82).mul(rim));
  })();
  return m;
}
