// Ambient wildlife: seagulls (flap / glide / bank), fish schools in the shallows
// that occasionally leap out with a splash and ripple rings, and butterflies
// fluttering over meadows and fields.

import * as THREE from 'three/webgpu';
import { keepNormals } from '../util/mrt';
import { Fn, attribute, positionLocal, positionGeometry, positionWorld, sin, abs, atan, dot, float, max, normalize, vec2, vec3, vec4, time, mix, smoothstep, uniform } from 'three/tsl';
import type { Board } from '../../engine';
import { lookOf } from '../board/looks';
import { easeAngle, follow } from '../util/angle';
import { DETAIL_LAYER, SEA_LEVEL, type SdfField } from '../board/layout';
import { MeshBuilder, compose, smoothSphere } from '../board/geom';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { ParticleSystem } from '../fx/particles';
import { instancedMesh } from '../board/instancing';
import { WIND, windStrength } from './wind';
import { globalSunDir } from '../board/materials';
import { RIPPLE_SLOTS, seaRipples, seaRipplesOn } from './ocean';
import { withUnderwaterCaustics } from './surf';

const C = (h: string) => new THREE.Color(h);
const X_AXIS = new THREE.Vector3(1, 0, 0);
const Y_AXIS = new THREE.Vector3(0, 1, 0);
const Z_AXIS = new THREE.Vector3(0, 0, 1);

const cr = (a: number, b: number, c: number, d: number, u: number, u2: number, u3: number) =>
  0.5 * (2 * b + (-a + c) * u + (2 * a - 5 * b + 4 * c - d) * u2 + (-a + 3 * b - 3 * c + d) * u3);
const dcr = (a: number, b: number, c: number, d: number, u: number, u2: number) =>
  0.5 * (-a + c + 2 * (2 * a - 5 * b + 4 * c - d) * u + 3 * (-a + 3 * b - 3 * c + d) * u2);

// ------------------------------------------------------------------ gulls

function makeGull(): THREE.BufferGeometry {
  const b = new MeshBuilder();
  const white = C('#f7f5f0');
  const grey = C('#b3bac4');
  const blackTip = C('#26272c');
  const body = smoothSphere(0.013, 2);
  body.scale(2.6, 0.88, 0.94);
  b.addGeometry(body, compose(0, 0, 0), (_x, y, _z, o) => o.copy(y > 0.004 ? grey.clone().lerp(white, 0.5) : white));
  body.dispose();
  const head = smoothSphere(0.0092, 2);
  b.addGeometry(head, compose(0.03, 0.006, 0), white);
  head.dispose();
  const beak = new THREE.ConeGeometry(0.0028, 0.013, 5);
  b.addGeometry(beak, compose(0.0435, 0.004, 0, 0, 0, -Math.PI / 2), (x, _y, _z, o) => o.set(x > 0.045 ? '#d8452a' : '#f2b53c'));
  beak.dispose();
  for (const s of [-1, 1]) {
    const eye = smoothSphere(0.0016, 0);
    b.addGeometry(eye, compose(0.0335, 0.0082, s * 0.0076), C('#141416'));
    eye.dispose();
  }
  // Fanned white tail feathers instead of a pointy cone.
  const t0 = b.vertex(-0.025, 0.002, 0.005, white), t1 = b.vertex(-0.048, 0.002, 0.014, white);
  const t2 = b.vertex(-0.05, 0.002, 0, white), t3 = b.vertex(-0.048, 0.002, -0.014, white);
  const t4 = b.vertex(-0.025, 0.002, -0.005, white);
  b.tri(t0, t1, t2);
  b.tri(t0, t2, t4);
  b.tri(t4, t2, t3);
  // Cambered swept airfoil wings with dark outer primary tips and bright white mirror spots.
  for (const side of [-1, 1]) {
    const segs = 5;
    const rows: number[][] = [];
    for (let i = 0; i <= segs; i++) {
      const t = i / segs;
      const z = side * (0.008 + t * 0.078);
      const chord = 0.031 * (1 - t * 0.68);
      const sweep = t < 0.4 ? t * 0.008 : 0.0032 - (t - 0.4) * (t - 0.4) * 0.068;
      const camber = Math.sin(t * Math.PI) * 0.003;
      const leCol = t > 0.78 ? blackTip : grey.clone().lerp(white, 0.25 - t * 0.2);
      const teCol = t > 0.84 ? white : t > 0.72 ? blackTip : grey.clone().lerp(white, 0.42);
      rows.push([
        b.vertex(0.012 + sweep, 0.004 + camber, z, leCol),
        b.vertex(0.012 + sweep - chord * 0.45, 0.0058 + camber, z, leCol),
        b.vertex(0.012 + sweep - chord, 0.0032 + camber, z, teCol),
      ]);
    }
    for (let i = 0; i < segs; i++) {
      const [a0, a1, a2] = rows[i];
      const [b0, b1, b2] = rows[i + 1];
      if (side > 0) {
        b.quad(a0, b0, b1, a1);
        b.quad(a1, b1, b2, a2);
      } else {
        b.quad(a0, a1, b1, b0);
        b.quad(a1, a2, b2, b1);
      }
    }
  }
  return b.build(true);
}

interface Gull {
  cx: number;
  cz: number;
  r: number;
  ecc: number;
  h: number;
  yOff: number;
  speed: number;
  angle: number;
  phase: number;
  glide: number;
  /** Wingbeat phase and strength (eased, so a gull settles into a glide instead of freezing). */
  beat: number;
  amp: number;
  /** Previous world position for velocity-aligned pitch & turn banking. */
  px: number;
  py: number;
  pz: number;
  yaw: number;
  pitch: number;
  bank: number;
}

// ------------------------------------------------------------------- fish

interface FishLook {
  back: string;
  flank: string;
  belly: string;
  fin: string;
  /** Dark vertical bars across the back (mackerel / perch style). */
  bars: number;
}

/**
 * A fusiform fish: elliptical cross-sections along a streamlined profile with a narrow
 * tail stalk, countershaded colouring (dark back, metallic flank, pale belly), a forked
 * tail, dorsal, anal and pectoral fins, and eyes. About 0.06 long, nose towards +x.
 */
function makeFish(look: FishLook): THREE.BufferGeometry {
  const pos: number[] = [];
  const col: number[] = [];
  const idx: number[] = [];
  const back = C(look.back), flank = C(look.flank), belly = C(look.belly), fin = C(look.fin);
  const L = 0.06, H = 0.0105, W = 0.0062;
  const RINGS = 14, SEG = 12;
  const c = new THREE.Color();
  for (let i = 0; i <= RINGS; i++) {
    const u = i / RINGS; // 0 tail stalk .. 1 nose
    const x = -L * 0.38 + u * L * 0.86;
    const env = Math.pow(Math.sin(Math.PI * Math.pow(Math.min(0.999, u * 0.97 + 0.015), 0.62)), 0.85);
    const h = H * Math.max(0.13, env), w = W * Math.max(0.16, env);
    for (let j = 0; j < SEG; j++) {
      const a = (j / SEG) * Math.PI * 2;
      const cy = Math.cos(a), cz = Math.sin(a);
      // Slightly flatter belly, rounder back.
      const y = cy * h * (cy > 0 ? 1 : 0.88);
      pos.push(x, y, cz * w);
      const top = THREE.MathUtils.smoothstep(cy, -0.1, 0.55);
      c.copy(belly).lerp(flank, THREE.MathUtils.smoothstep(cy, -0.75, -0.05)).lerp(back, top);
      if (look.bars && cy > 0.15 && Math.sin(u * Math.PI * look.bars * 2 + cy * 1.5) > 0.55) c.lerp(back, 0.0).multiplyScalar(0.62);
      // Thin pale lateral line.
      if (Math.abs(cy - 0.08) < 0.07 && u > 0.12 && u < 0.85) c.lerp(belly, 0.35);
      // Darker snout and gill cover line.
      if (u > 0.9) c.multiplyScalar(0.85);
      if (Math.abs(u - 0.76) < 0.018) c.multiplyScalar(0.8);
      col.push(c.r, c.g, c.b);
    }
  }
  for (let i = 0; i < RINGS; i++) {
    for (let j = 0; j < SEG; j++) {
      const a0 = i * SEG + j, a1 = i * SEG + ((j + 1) % SEG);
      const b0 = a0 + SEG, b1 = a1 + SEG;
      idx.push(a0, b0, a1, a1, b0, b1);
    }
  }
  const cap = (ring: number, tipX: number, inward: boolean) => {
    const tip = pos.length / 3;
    pos.push(tipX, 0, 0);
    const k = ring * SEG;
    col.push(col[k * 3], col[k * 3 + 1], col[k * 3 + 2]);
    for (let j = 0; j < SEG; j++) {
      const a = k + j, b2 = k + ((j + 1) % SEG);
      if (inward) idx.push(a, b2, tip);
      else idx.push(b2, a, tip);
    }
  };
  cap(RINGS, L * 0.5, true);
  cap(0, -L * 0.385, false);

  const tri = (pts: number[][], cc: THREE.Color, shade = 1) => {
    const base = pos.length / 3;
    for (const p of pts) {
      pos.push(p[0], p[1], p[2]);
      col.push(cc.r * shade, cc.g * shade, cc.b * shade);
    }
    for (let k = 1; k < pts.length - 1; k++) idx.push(base, base + k, base + k + 1);
  };
  const tx = -L * 0.38;
  // Forked tail.
  tri([[tx + 0.002, 0.0006, 0], [tx - 0.017, 0.0115, 0], [tx - 0.011, 0.0012, 0], [tx - 0.006, 0, 0]], fin, 0.9);
  tri([[tx + 0.002, -0.0006, 0], [tx - 0.006, 0, 0], [tx - 0.011, -0.0012, 0], [tx - 0.017, -0.0105, 0]], fin, 0.9);
  // Dorsal and anal fins.
  tri([[0.006, H * 0.9, 0], [-0.004, H * 1.75, 0], [-0.011, H * 0.62, 0]], back, 0.85);
  tri([[-0.012, H * 0.4, 0], [-0.016, H * 0.95, 0], [-0.02, H * 0.25, 0]], back, 0.85);
  tri([[-0.006, -H * 0.8, 0], [-0.012, -H * 1.35, 0], [-0.016, -H * 0.5, 0]], fin, 0.95);
  // Pectoral fins, angled back along the flanks.
  for (const sz of [1, -1]) {
    tri([[0.013, -H * 0.25, W * 0.85 * sz], [0.002, -H * 0.55, W * 1.9 * sz], [0.006, -H * 0.05, W * 1.05 * sz]], fin, 1);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  // Eyes: dark discs with a pale ring, set into the head.
  const merged = [g];
  for (const sz of [1, -1]) {
    const eye = new THREE.SphereGeometry(0.0021, 8, 6);
    eye.scale(1, 1, 0.45);
    eye.translate(L * 0.37, H * 0.28, W * 0.62 * sz);
    const n = eye.getAttribute('position').count;
    const ec = new Float32Array(n * 3);
    const ep = eye.getAttribute('position');
    for (let i = 0; i < n; i++) {
      const d = Math.hypot(ep.getX(i) - L * 0.37, ep.getY(i) - H * 0.28);
      const e = d < 0.0012 ? 0.03 : 0.85;
      ec.set([e, e * 0.95, e * 0.8], i * 3);
    }
    eye.setAttribute('color', new THREE.BufferAttribute(ec, 3));
    eye.deleteAttribute('uv');
    merged.push(eye);
  }
  const out = mergeGeometries(merged.map((m) => (m.index ? m.toNonIndexed() : m)));
  merged.forEach((m) => m.dispose());
  out.computeBoundingSphere();
  return out;
}

interface Fish {
  school: number;
  ox: number;
  oz: number;
  oy: number;
  phase: number;
  jump: number;
  jumpPeak: number;
  /** Horizontal travel accumulated during a leap, blended smoothly back so the fish never snaps backward on entry. */
  leapX: number;
  leapZ: number;
  /** Smoothed heading & pitch (radians), so turns and breaches ease organically. */
  yaw: number;
  pitch: number;
  prevY: number;
  breached: boolean;
}

interface School {
  /** Parameter along the shoreline loop. */
  t: number;
  speed: number;
  phase: number;
  loop: { x: number; z: number }[];
  dir: number;
}

// --------------------------------------------------------------- ripples

interface Ripple {
  x: number;
  z: number;
  age: number;
  life: number;
  size: number;
  /** Whale tail-fluke impact: leaves a calm glassy flukeprint inside the expanding sea ring. */
  fluke?: boolean;
}

/** Light at the wildlife, shared by its materials (only one island's wildlife exists at a time). */
const DAYLIGHT = uniform(1);

/**
 * The wildlife's materials, built once for the session: fresh ones for every game left the
 * renderer a little more to keep each time.
 */
let shared: { gull: THREE.Material; fish: THREE.Material; ring: THREE.Material; butterfly: THREE.Material } | null = null;
function materials() {
  if (shared) return shared;
  const gullMat = new THREE.MeshStandardNodeMaterial({ vertexColors: true, roughness: 0.7, side: THREE.DoubleSide });
  const flapAttr = attribute<'vec2'>('aFlap', 'vec2');
  const flapN = flapAttr.x;
  const ampN = flapAttr.y;
  // Wings hinge at the shoulder with a realistic gull M-arch when gliding and an asymmetric
  // power downstroke / quick recovery upstroke with outer-tip whip when flapping.
  // (Y-only displacement preserves Three.js instanced transforms.)
  gullMat.positionNode = Fn(() => {
    const p = positionLocal;
    const span = abs(positionGeometry.z);
    const wing = smoothstep(0.006, 0.012, span);
    const outer = smoothstep(0.035, 0.083, span);
    // Natural gull M-arch in glide: inner arm rises slightly, outer wrist droops gently.
    const arch = span.mul(0.16).sub(outer.mul(0.012)).mul(ampN.oneMinus());
    // Asymmetric stroke (stronger downstroke, crisper upstroke) + outer primary lag.
    const stroke = sin(flapN).sub(sin(flapN.mul(2)).mul(0.22));
    const tipLag = sin(flapN.sub(0.85)).mul(0.42).mul(outer);
    const angle = stroke.mul(0.72).mul(ampN).add(tipLag.mul(ampN));
    const y = p.y.add(span.mul(sin(angle)).add(arch).mul(wing)).sub(stroke.mul(0.005).mul(ampN));
    return vec3(p.x, y, p.z);
  })();
  // All four fish species share one material (per-fish phase and frequency packed into aSwim vec2).
  const fish = new THREE.MeshStandardNodeMaterial({ vertexColors: true, roughness: 0.42, metalness: 0.08, side: THREE.DoubleSide });
  // Darker the deeper they swim, so fish under the surface don't glow, plus shimmering sunlit
  // caustics underwater and a wet silver metallic flash whenever a fish leaps into the air.
  fish.colorNode = vec4(vec3(mix(float(1), float(0.45), smoothstep(-0.05, -0.2, positionWorld.y.sub(SEA_LEVEL)))), 1);
  const fishAbove = smoothstep(SEA_LEVEL - 0.01, SEA_LEVEL + 0.025, positionWorld.y);
  fish.roughnessNode = mix(float(0.42), float(0.12), fishAbove);
  fish.metalnessNode = mix(float(0.08), float(0.45), fishAbove);
  withUnderwaterCaustics(fish, globalSunDir, 2.2);
  fish.positionNode = Fn(() => {
    const p = positionLocal.toVar();
    const along = positionGeometry.x;
    const sw = attribute<'vec2'>('aSwim', 'vec2');
    // Travelling body wave: barely moves the head, swings the tail at each fish's own beat frequency.
    const amp = smoothstep(0.02, -0.04, along).pow(1.4).mul(0.0075);
    const wag = sin(time.mul(sw.y).add(along.mul(95)).add(sw.x));
    p.z.addAssign(wag.mul(amp));
    return p;
  })();
  // Lit dual-crest capillary ripples with subtle sun-side glint and cool moonlit night dimming.
  const ringMat = new THREE.MeshBasicNodeMaterial({ transparent: true, depthWrite: false });
  ringMat.colorNode = Fn(() => {
    const radial = normalize(positionGeometry.xz.add(vec2(1e-5, 0)));
    const sunCatch = max(dot(radial, normalize(globalSunDir.xz.add(vec2(1e-5, 0)))), 0);
    const dayCol = mix(vec3(0.78, 0.9, 0.96), vec3(1.0, 0.99, 0.95), sunCatch.mul(0.65));
    const nightCol = vec3(0.24, 0.34, 0.48);
    return vec4(mix(nightCol, dayCol, DAYLIGHT), 1);
  })();
  ringMat.opacityNode = Fn(() => {
    const p = positionGeometry.xz;
    const r = p.length();
    // Primary leading crest + softer trailing secondary capillary ring inside it.
    const outer = smoothstep(0.82, 0.91, r).mul(smoothstep(1.0, 0.92, r));
    const inner = smoothstep(0.60, 0.68, r).mul(smoothstep(0.76, 0.69, r)).mul(0.5);
    const a = atan(p.y, p.x);
    const broken = sin(a.mul(5).add(sin(a.mul(3)).mul(2))).mul(0.28).add(0.72);
    return attribute<'float'>('rAlpha', 'float').mul(outer.add(inner)).mul(broken).mul(DAYLIGHT.mul(0.75).add(0.25));
  })();
  keepNormals(ringMat);
  const bMat = new THREE.MeshBasicNodeMaterial({ side: THREE.DoubleSide, transparent: true });
  bMat.positionNode = Fn(() => {
    const p = positionLocal.toVar();
    const bp = attribute<'vec2'>('bPhase', 'vec2');
    // Fast flutter in flight (bp.y ~ 1), slow gentle wing-fanning while perched on a flower (bp.y ~ 0.15).
    const flapA = sin(time.mul(mix(float(4.5), float(26), bp.y)).add(bp.x)).mul(mix(float(0.35), float(0.95), bp.y));
    p.y.addAssign(abs(positionGeometry.x).mul(flapA));
    return p;
  })();
  bMat.colorNode = vec4(attribute<'vec3'>('bColor', 'vec3'), 1);
  bMat.opacityNode = mix(float(0), float(1), DAYLIGHT);
  // Tiny wings: one draw for both sides (their back-to-front order can't be seen).
  bMat.forceSinglePass = true;
  keepNormals(bMat);
  shared = { gull: gullMat, fish, ring: ringMat, butterfly: bMat };
  return shared;
}

export class Wildlife {
  group = new THREE.Group();
  private gulls: Gull[] = [];
  private gullMesh: THREE.InstancedMesh;
  private flap: THREE.InstancedBufferAttribute;
  private fishMeshes: THREE.InstancedMesh[] = [];
  private fish: Fish[][] = [];
  private schools: School[] = [];
  private ripples: Ripple[] = [];
  private rippleMesh: THREE.InstancedMesh;
  private rippleAlpha: THREE.InstancedBufferAttribute;
  private butterflies: { x: number; y: number; z: number; vx: number; vz: number; phase: number; hx: number; hz: number; hex: number; yaw?: number; perch: number; nextPerch: number; tx: number; tz: number; vis: number }[] = [];
  private bPhaseAttr: THREE.InstancedBufferAttribute;
  /** Current rise offset of a tile (negative while the island rises), so meadow life follows it. */
  riseOf: (hex: number) => number = () => 0;
  /** Current weather rain 0..1 (set from World so butterflies shelter and gulls ride storms). */
  rain = 0;
  private butterflyMesh: THREE.InstancedMesh;
  private disposables: { dispose(): void }[] = [];
  private m = new THREE.Matrix4();
  private q = new THREE.Quaternion();
  private q2 = new THREE.Quaternion();
  private e = new THREE.Euler();
  private s = new THREE.Vector3(1, 1, 1);
  private p = new THREE.Vector3();
  /** Light at the wildlife (1 by day, 0 at night). */
  daylight = DAYLIGHT;

  /**
   * `island` is the land's middle and reach (World.frameIsland): the gulls circle it and the fish
   * swim its coast, wherever the board lies (a player's own map need not centre on the origin).
   */
  constructor(
    board: Board,
    private sdf: SdfField,
    private splash: ParticleSystem,
    private island: { x: number; z: number; radius: number },
    count = { gulls: 10, schools: 11, butterflies: 16 },
  ) {
    // Gulls.
    const gullGeo = makeGull();
    // (Not marked dynamic, nor are the rings' alphas: three would send them again at every draw, in
    // every pass, where they change once a frame.)
    this.flap = new THREE.InstancedBufferAttribute(new Float32Array(count.gulls * 2), 2);
    gullGeo.setAttribute('aFlap', this.flap);
    const mats = materials();
    this.gullMesh = instancedMesh(gullGeo, mats.gull, count.gulls);
    this.gullMesh.castShadow = true;
    this.gullMesh.frustumCulled = false;
    this.disposables.push(gullGeo);
    for (let i = 0; i < count.gulls; i++) {
      const coast = i < count.gulls * 0.6;
      const r = coast ? 4.5 + Math.random() * 2.2 : 7 + Math.random() * 6;
      const ecc = 0.72 + Math.random() * 0.28;
      const cx = island.x + (Math.random() - 0.5) * (coast ? 3 : 8);
      const cz = island.z + (Math.random() - 0.5) * (coast ? 3 : 8);
      const angle = Math.random() * Math.PI * 2;
      const h = 1.6 + Math.random() * 1.6;
      const speed = (0.55 + Math.random() * 0.25) * (Math.random() < 0.5 ? 1 : -1);
      this.gulls.push({
        cx,
        cz,
        r,
        ecc,
        h,
        yOff: 0,
        speed,
        angle,
        phase: Math.random() * 10,
        // Start most gulls soaring effortlessly (3.5..7.5 s glide, short 1.2..2.2 s flap bursts).
        glide: 1.5 + Math.random() * 5.5,
        beat: Math.random() * 6,
        amp: 0.2,
        px: cx + Math.cos(angle) * r,
        py: h,
        pz: cz + Math.sin(angle) * r * ecc,
        yaw: angle + (speed > 0 ? Math.PI / 2 : -Math.PI / 2),
        pitch: 0,
        bank: 0,
      });
    }
    this.group.add(this.gullMesh);

    // Fish schools travelling along loops in the shallows.
    const palettes: FishLook[] = [
      // Mackerel: blue-green barred back, silver flanks.
      { back: '#1f4e5a', flank: '#9fb7bd', belly: '#eef1ee', fin: '#5e7c80', bars: 5 },
      // Sea bream: silver with a warm gold sheen.
      { back: '#6c6a52', flank: '#cfc6a1', belly: '#f3efe2', fin: '#b9a46a', bars: 0 },
      // Snapper: coral back fading to rose and cream.
      { back: '#b2432f', flank: '#e48a6e', belly: '#f7e2d4', fin: '#d1694f', bars: 0 },
      // Perch-like: olive with dark bars and orange fins.
      { back: '#4c5a2c', flank: '#a4a865', belly: '#efe9cf', fin: '#d77a2c', bars: 3 },
    ];
    const perSchool = 7;
    const fishPerMesh = count.schools * perSchool;
    palettes.forEach((look, pi) => {
      const geo = makeFish(look);
      const swArr = new Float32Array(fishPerMesh * 2);
      for (let i = 0; i < fishPerMesh; i++) {
        swArr[i * 2] = Math.random() * 6.28 + pi * 1.7;
        swArr[i * 2 + 1] = 8.5 + Math.random() * 5.0;
      }
      const swim = new THREE.InstancedBufferAttribute(swArr, 2);
      geo.setAttribute('aSwim', swim);
      const mesh = instancedMesh(geo, mats.fish, fishPerMesh);
      mesh.count = 0;
      mesh.frustumCulled = false;
      // Underwater fish need neither shadow-map draws nor planar mirror draws (saves 8 draws/frame).
      mesh.castShadow = false;
      mesh.layers.set(DETAIL_LAYER);
      this.fishMeshes.push(mesh);
      this.fish.push([]);
      this.group.add(mesh);
      this.disposables.push(geo);
    });
    for (let si = 0; si < count.schools; si++) {
      const offset = 0.3 + Math.random() * 0.9;
      this.schools.push({ t: Math.random(), speed: 0.006 + Math.random() * 0.006, phase: Math.random() * 10, loop: this.shoreLoop(offset), dir: Math.random() < 0.5 ? 1 : -1 });
      const pal = si % palettes.length;
      for (let k = 0; k < perSchool; k++) {
        this.fish[pal].push({ school: si, ox: (Math.random() - 0.5) * 0.35, oz: (Math.random() - 0.5) * 0.25, oy: -0.12 - Math.random() * 0.08, phase: Math.random() * 10, jump: -1, jumpPeak: 0.1, leapX: 0, leapZ: 0, yaw: NaN, pitch: 0, prevY: SEA_LEVEL - 0.15, breached: false });
      }
    }
    this.fishMeshes.forEach((m, i) => (m.count = this.fish[i].length));

    // Ripple rings on the water (expanded radius 0.58..1 so dual concentric crests fit cleanly).
    const ringGeo = new THREE.RingGeometry(0.58, 1, 48);
    ringGeo.rotateX(-Math.PI / 2);
    this.rippleAlpha = new THREE.InstancedBufferAttribute(new Float32Array(48), 1);
    ringGeo.setAttribute('rAlpha', this.rippleAlpha);
    this.rippleMesh = instancedMesh(ringGeo, mats.ring, 48);
    this.rippleMesh.count = 0;
    this.rippleMesh.frustumCulled = false;
    this.rippleMesh.renderOrder = 12;
    this.rippleMesh.layers.set(DETAIL_LAYER);
    this.group.add(this.rippleMesh);
    this.disposables.push(ringGeo);

  // Butterflies over pastures and fields: distinct forewing + hindwing scalloped silhouette.
  const bGeo = new THREE.PlaneGeometry(0.018, 0.014, 4, 4);
  const bpPos = bGeo.getAttribute('position');
  for (let i = 0; i < bpPos.count; i++) {
    let x = bpPos.getX(i), y = bpPos.getY(i);
    const ax = Math.abs(x) / 0.009;
    const ny = y / 0.007;
    // Pinched thorax waist, broader swept forewings (y > 0) and rounder smaller hindwings (y < 0).
    if (ax < 0.15) y *= 0.45;
    else if (Math.abs(ny) < 0.25 && ax > 0.5) x *= 0.68;
    else if (ny > 0.35) {
      x *= 1.06;
      y += ax * 0.0014;
    } else if (ny < -0.35) {
      x *= 0.78;
    }
    bpPos.setXYZ(i, x, y, 0);
  }
    const bPhaseData = new Float32Array(count.butterflies * 2);
    for (let i = 0; i < count.butterflies; i++) {
      bPhaseData[i * 2] = Math.random() * 10;
      bPhaseData[i * 2 + 1] = 1;
    }
    this.bPhaseAttr = new THREE.InstancedBufferAttribute(bPhaseData, 2);
    const bColor = new THREE.InstancedBufferAttribute(new Float32Array(count.butterflies * 3), 3);
    const cols = ['#ffffff', '#ffe066', '#9ec5ff', '#ffb0d0', '#ffa94d'];
    for (let i = 0; i < count.butterflies; i++) {
      const c = C(cols[i % cols.length]);
      bColor.setXYZ(i, c.r, c.g, c.b);
    }
    bGeo.setAttribute('bPhase', this.bPhaseAttr);
    bGeo.setAttribute('bColor', bColor);
    this.butterflyMesh = instancedMesh(bGeo, mats.butterfly, count.butterflies);
    this.butterflyMesh.frustumCulled = false;
    this.group.add(this.butterflyMesh);
    this.disposables.push(bGeo);
    const meadows = board.hexes.filter((h) => lookOf(h.terrain) === 'pasture' || lookOf(h.terrain) === 'fields');
    for (let i = 0; i < count.butterflies && meadows.length; i++) {
      const h = meadows[i % meadows.length];
      this.butterflies.push({
        x: h.x + (Math.random() - 0.5) * 0.4,
        y: 0.15,
        z: h.z + (Math.random() - 0.5) * 0.4,
        vx: 0,
        vz: 0,
        phase: Math.random() * 10,
        hx: h.x,
        hz: h.z,
        hex: h.id,
        perch: 0,
        nextPerch: 2 + Math.random() * 5,
        tx: h.x + (Math.random() - 0.5) * 0.5,
        tz: h.z + (Math.random() - 0.5) * 0.5,
        vis: 1,
      });
    }
    // Maps with no pasture or fields hexes draw 0 butterflies instead of stacking 16 at (0,0,0).
    this.butterflyMesh.count = this.butterflies.length;
  }

  /** A closed loop around the island at a given distance from the shore (out from its middle). */
  private shoreLoop(offset: number) {
    const pts: { x: number; z: number }[] = [];
    const { x: cx, z: cz } = this.island;
    for (let i = 0; i < 96; i++) {
      const a = (i / 96) * Math.PI * 2;
      let lo = 0, hi = this.island.radius + 7;
      for (let k = 0; k < 24; k++) {
        const mid = (lo + hi) / 2;
        if (this.sdf.sample(cx + Math.cos(a) * mid, cz + Math.sin(a) * mid) < offset) lo = mid;
        else hi = mid;
      }
      pts.push({ x: cx + Math.cos(a) * lo, z: cz + Math.sin(a) * lo });
    }
    return pts;
  }

  private lp = { x: 0, z: 0, dx: 0, dz: 0 };

  /**
   * Point and direction along a closed loop at parameter t, on a Catmull-Rom curve through the
   * loop's points (no corners, so swimmers never snap round); the result is reused by the next call.
   */
  private loopPoint(loop: { x: number; z: number }[], t: number) {
    const n = loop.length;
    const f = (((t % 1) + 1) % 1) * n;
    const i = Math.floor(f);
    const u = f - i;
    const p0 = loop[(i + n - 1) % n], p1 = loop[i], p2 = loop[(i + 1) % n], p3 = loop[(i + 2) % n];
    const u2 = u * u, u3 = u2 * u;
    const o = this.lp;
    o.x = cr(p0.x, p1.x, p2.x, p3.x, u, u2, u3);
    o.z = cr(p0.z, p1.z, p2.z, p3.z, u, u2, u3);
    o.dx = dcr(p0.x, p1.x, p2.x, p3.x, u, u2);
    o.dz = dcr(p0.z, p1.z, p2.z, p3.z, u, u2);
    return o;
  }

  addRipple(x: number, z: number, size = 0.25, life = 1.6, fluke = false) {
    if (this.ripples.length > 46) {
      // Evict the ring nearest invisible (highest age/life) instead of deleting a freshly visible one.
      let oldest = 0, best = -1;
      for (let i = 0; i < this.ripples.length; i++) {
        const u = this.ripples[i].age / this.ripples[i].life;
        if (u > best) (best = u), (oldest = i);
      }
      this.ripples.splice(oldest, 1);
    }
    this.ripples.push({ x, z, age: 0, life, size, fluke });
  }

  /**
   * The ripples spreading and fading. (Also while the island rests under the sea and the rest of
   * the wildlife holds still: the rings the sinking tiles threw up, or a whale's out at sea, would
   * otherwise stay printed on the water.)
   */
  updateRipples(dt: number) {
    const { m, q, s, p } = this;
    // Ripples: smooth decelerating expansion (u^0.72) matching real capillary waves. Major rings
    // (whale breaches/flukeprints, dice drops, lightning strikes) route directly into the ocean
    // surface shader (`seaRipples`) so they ride and bend real 3D swells instead of clipping flat
    // discs through waves; minor fish and swell rings use the lightweight instanced capillary mesh.
    let n = 0;
    const alpha = this.rippleAlpha.array as Float32Array;
    const seaArr = seaRipples.array as THREE.Vector4[];
    let live = 0;
    for (const r of this.ripples) if ((r.age += dt) < r.life) this.ripples[live++] = r;
    this.ripples.length = live;
    // Select up to RIPPLE_SLOTS strongest major ripples (size >= 0.35) for the ocean surface.
    const majorIdx: number[] = [];
    const majorScore: number[] = [];
    for (let i = 0; i < live; i++) {
      const r = this.ripples[i];
      if (r.size < 0.35) continue;
      const u = r.age / r.life;
      const env = THREE.MathUtils.smoothstep(u, 0, 0.08) * (r.fluke ? 1 - u : (1 - u) * (1 - u));
      const score = env * (r.fluke ? r.size * 1.4 : r.size);
      if (score <= 0.002) continue;
      let pos = majorIdx.length;
      while (pos > 0 && score > majorScore[pos - 1]) pos--;
      if (pos < RIPPLE_SLOTS) {
        majorIdx.splice(pos, 0, i);
        majorScore.splice(pos, 0, score);
        if (majorIdx.length > RIPPLE_SLOTS) {
          majorIdx.length = RIPPLE_SLOTS;
          majorScore.length = RIPPLE_SLOTS;
        }
      }
    }
    for (let slot = 0; slot < RIPPLE_SLOTS; slot++) {
      if (slot < majorIdx.length) {
        const r = this.ripples[majorIdx[slot]];
        const u = r.age / r.life;
        const size = r.size * (0.28 + Math.pow(u, 0.72) * 1.48);
        const env = THREE.MathUtils.smoothstep(u, 0, 0.08) * (r.fluke ? 1 - u : (1 - u) * (1 - u));
        seaArr[slot].set(r.x, r.z, size, (r.fluke ? -1 : 1) * env);
      } else {
        seaArr[slot].set(0, 0, -1, 0);
      }
    }
    seaRipplesOn.value = majorIdx.length > 0 ? 1 : 0;
    for (let i = 0; i < live; i++) {
      if (majorIdx.includes(i)) continue;
      const r = this.ripples[i];
      const u = r.age / r.life;
      const size = r.size * (0.28 + Math.pow(u, 0.72) * 1.48);
      p.set(r.x, SEA_LEVEL + 0.012, r.z);
      q.identity();
      s.set(size, 1, size);
      m.compose(p, q, s);
      this.rippleMesh.setMatrixAt(n, m);
      alpha[n] = THREE.MathUtils.smoothstep(u, 0, 0.1) * (1 - u) * (1 - u) * 0.32;
      n++;
    }
    if (n > 0) {
      this.rippleMesh.instanceMatrix.needsUpdate = true;
      this.rippleAlpha.needsUpdate = true;
    }
    this.rippleMesh.count = n;
    this.rippleMesh.visible = n > 0;
  }

  update(dt: number, t: number) {
    const { m, q, e, s, p } = this;
    // Gulls: mostly effortless soaring glides (3.5..7.5 s) punctuated by short flap bursts (1.2..2.2 s),
    // drifting gently on elliptical thermals and crabbing subtly into the wind.
    if (dt === 0) return;
    const flapArr = this.flap.array as Float32Array;
    const windNow = windStrength.value;
    const duskQuiet = THREE.MathUtils.clamp(this.daylight.value, 0.25, 1);
    for (let i = 0; i < this.gulls.length; i++) {
      const g = this.gulls[i];
      // Slow drift of the thermal orbit centre so gulls don't trace frozen rails.
      const driftX = Math.sin(t * 0.09 + g.phase) * 0.8 + WIND.x * Math.sin(t * 0.13 + g.phase) * 0.45 * windNow;
      const driftZ = Math.cos(t * 0.08 + g.phase * 1.3) * 0.8 + WIND.y * Math.sin(t * 0.13 + g.phase) * 0.45 * windNow;
      const orbitSpeed = (g.speed / g.r) * (1.45 + 0.18 * (windNow - 1)) * (0.75 + 0.25 * duskQuiet);
      g.angle += orbitSpeed * dt;
      g.glide -= dt;
      const flapping = g.glide < 0;
      if (g.glide < -(1.2 + (g.phase % 1) * 1.0)) g.glide = 3.5 + Math.random() * 4.2;
      g.amp += ((flapping ? 1 : 0) - g.amp) * follow(dt, flapping ? 4.5 : 2.8);
      g.beat += dt * 10.5 * (0.18 + 0.82 * g.amp);
      // Couple altitude to wingbeats: gulls climb gently while flapping and settle slowly on glides.
      g.yOff = THREE.MathUtils.clamp(g.yOff + (flapping ? 0.14 : -0.045) * dt, -0.32, 0.35);
      const x = g.cx + driftX + Math.cos(g.angle) * g.r;
      const z = g.cz + driftZ + Math.sin(g.angle) * g.r * g.ecc;
      const stormDip = Math.max(0, windNow - 1.6) * 0.25;
      const y = g.h + g.yOff - stormDip + Math.sin(t * 0.38 + g.phase) * 0.18;
      const vx = dt > 1e-4 ? (x - g.px) / dt : -Math.sin(g.angle) * g.speed;
      const vy = dt > 1e-4 ? (y - g.py) / dt : 0;
      const vz = dt > 1e-4 ? (z - g.pz) / dt : Math.cos(g.angle) * g.speed;
      g.px = x;
      g.py = y;
      g.pz = z;
      const horiz = Math.hypot(vx, vz) || 1;
      const wantYaw = Math.atan2(vz, vx);
      const yawDelta = Math.atan2(Math.sin(wantYaw - g.yaw), Math.cos(wantYaw - g.yaw));
      g.yaw = easeAngle(g.yaw, wantYaw, follow(dt, 6));
      const wantPitch = THREE.MathUtils.clamp(Math.atan2(vy, horiz), -0.35, 0.35);
      g.pitch += (wantPitch - g.pitch) * follow(dt, 4);
      const wantBank = THREE.MathUtils.clamp((g.speed > 0 ? -1 : 1) * (0.24 + Math.min(0.28, Math.abs(yawDelta) * 5)) + Math.sin(t * 0.9 + g.phase) * 0.05, -0.58, 0.58);
      g.bank += (wantBank - g.bank) * follow(dt, 3.5);
      q.setFromAxisAngle(Y_AXIS, -g.yaw);
      this.q2.setFromAxisAngle(Z_AXIS, g.pitch);
      q.multiply(this.q2);
      this.q2.setFromAxisAngle(X_AXIS, g.bank);
      q.multiply(this.q2);
      p.set(x, y, z);
      // Gulls gently tuck away at deep midnight instead of circling bright white in pitch darkness.
      const gullVis = THREE.MathUtils.smoothstep(this.daylight.value, 0.04, 0.22);
      s.setScalar(Math.max(0.0001, 0.83 * gullVis));
      m.compose(p, q, s);
      this.gullMesh.setMatrixAt(i, m);
      flapArr[i * 2] = g.beat;
      flapArr[i * 2 + 1] = g.amp;
    }
    this.gullMesh.instanceMatrix.needsUpdate = true;
    this.flap.needsUpdate = true;

    // Fish schools: organic speed surges, realistic low silver breaches with no backward snap on entry.
    for (const sc of this.schools) {
      const surge = 1 + 0.25 * Math.sin(t * 0.45 + sc.phase);
      sc.t += sc.speed * surge * sc.dir * dt;
    }
    for (let mi = 0; mi < this.fish.length; mi++) {
      const list = this.fish[mi];
      const mesh = this.fishMeshes[mi];
      for (let i = 0; i < list.length; i++) {
        const f = list[i];
        const sc = this.schools[f.school];
        const lp = this.loopPoint(sc.loop, sc.t + f.ox * 0.02);
        const want = Math.atan2(lp.dz * sc.dir, lp.dx * sc.dir);
        f.yaw = Number.isNaN(f.yaw) ? want : easeAngle(f.yaw, want, follow(dt, 4));
        const tx = Math.cos(f.yaw), tz = Math.sin(f.yaw);
        const nx = -tz, nz = tx;
        const wob = Math.sin(t * 1.3 + f.phase) * 0.045;
        // Ease any accumulated leap lead smoothly back into the school instead of snapping backward.
        if (f.jump < 0 && (Math.abs(f.leapX) > 1e-4 || Math.abs(f.leapZ) > 1e-4)) {
          const decay = Math.exp(-1.8 * dt);
          f.leapX *= decay;
          f.leapZ *= decay;
        }
        let x = lp.x + nx * (f.oz + wob) + tx * f.ox + f.leapX;
        let z = lp.z + nz * (f.oz + wob) + tz * f.ox + f.leapZ;
        let y = SEA_LEVEL + f.oy + Math.sin(t * 2 + f.phase) * 0.01;
        let targetPitch = 0;
        let roll = 0;
        // Occasional natural low breach out of the water (0.07..0.13 above sea level).
        if (f.jump < 0 && Math.random() < dt * 0.012) {
          f.jump = 0;
          f.jumpPeak = 0.075 + Math.random() * 0.055;
          f.breached = false;
        }
        if (f.jump >= 0) {
          const stepJ = dt * 1.75;
          f.jump += stepJ;
          const u = Math.min(1, f.jump);
          const arc = Math.sin(u * Math.PI);
          y = SEA_LEVEL + f.oy + arc * (f.jumpPeak - f.oy);
          const fwdStep = 0.22 * stepJ;
          f.leapX += tx * fwdStep;
          f.leapZ += tz * fwdStep;
          x += tx * fwdStep;
          z += tz * fwdStep;
          // Emit breach & re-entry splashes on actual SEA_LEVEL crossings instead of deep underwater.
          if (!f.breached && f.prevY < SEA_LEVEL && y >= SEA_LEVEL) {
            f.breached = true;
            this.addRipple(x, z, 0.13, 1.15);
            this.splashAt(x, z, 7);
          } else if (f.breached && f.prevY >= SEA_LEVEL && y < SEA_LEVEL) {
            f.breached = false;
            this.addRipple(x, z, 0.18, 1.45);
            this.splashAt(x, z, 11);
          }
          // Smoothly blended tangent climb/dive pitch + silver-flank roll at apex.
          const edgeBlend = THREE.MathUtils.smoothstep(u, 0, 0.15) * (1 - THREE.MathUtils.smoothstep(u, 0.85, 1));
          targetPitch = Math.atan2(Math.cos(u * Math.PI) * Math.PI * (f.jumpPeak - f.oy), 0.22) * edgeBlend;
          roll = arc * 0.45 * (f.phase % 2 > 1 ? 1 : -1);
          if (f.jump >= 1) f.jump = -1;
        }
        f.prevY = y;
        f.pitch += (targetPitch - f.pitch) * follow(dt, 14);
        const heading = Math.atan2(tz, tx);
        q.setFromAxisAngle(Y_AXIS, -heading);
        this.q2.setFromAxisAngle(Z_AXIS, f.pitch);
        q.multiply(this.q2);
        if (roll !== 0) {
          this.q2.setFromAxisAngle(X_AXIS, roll);
          q.multiply(this.q2);
        }
        p.set(x, y, z);
        s.set(0.9, 0.9, 0.9);
        m.compose(p, q, s);
        mesh.setMatrixAt(i, m);
      }
      mesh.instanceMatrix.needsUpdate = true;
    }
    // Ambient ripples from swells near the shore.
    if (Math.random() < dt * 0.8) {
      const sc = this.schools[Math.floor(Math.random() * this.schools.length)];
      const lp = this.loopPoint(sc.loop, Math.random());
      this.addRipple(lp.x, lp.z, 0.05 + Math.random() * 0.05, 1.2);
    }

    this.updateRipples(dt);

    // Butterflies: erratic meadow flight with flower-perching pauses, frame-rate-independent drag,
    // and rain/dusk sheltering.
    const bArr = this.bPhaseAttr.array as Float32Array;
    const bDrag = Math.exp(-1.2 * dt);
    const rainOpen = 1 - THREE.MathUtils.smoothstep(this.rain, 0.14, 0.32);
    this.butterflies.forEach((b, i) => {
      const k = t * 0.75 + b.phase;
      const rise = this.riseOf(b.hex);
      const wantVis = rise < -0.05 ? 0 : rainOpen;
      b.vis += (wantVis - b.vis) * follow(dt, 3.5);
      if (b.perch > 0 || wantVis < 0.5) {
        b.perch = Math.max(0, b.perch - dt);
        b.vx *= Math.exp(-6 * dt);
        b.vz *= Math.exp(-6 * dt);
        b.y += (0.045 + rise - b.y) * follow(dt, 4);
        bArr[i * 2 + 1] += (0.12 - bArr[i * 2 + 1]) * follow(dt, 6);
        if (b.perch <= 0 && wantVis >= 0.5) {
          b.nextPerch = 3.5 + Math.random() * 5.5;
          b.tx = b.hx + (Math.random() - 0.5) * 0.75;
          b.tz = b.hz + (Math.random() - 0.5) * 0.75;
        }
      } else {
        b.nextPerch -= dt;
        const dx = b.tx - b.x, dz = b.tz - b.z;
        b.vx += (Math.sin(k * 1.9) * 0.38 + dx * 0.85) * dt;
        b.vz += (Math.cos(k * 1.6) * 0.38 + dz * 0.85) * dt;
        b.vx *= bDrag;
        b.vz *= bDrag;
        b.x += b.vx * dt;
        b.z += b.vz * dt;
        const targetY = 0.14 + Math.sin(k * 3.4) * 0.045 + rise;
        b.y += (targetY - b.y) * follow(dt, 5);
        bArr[i * 2 + 1] += (1 - bArr[i * 2 + 1]) * follow(dt, 8);
        if (b.nextPerch <= 0 && Math.hypot(dx, dz) < 0.14) b.perch = 1.6 + Math.random() * 2.6;
        else if (Math.hypot(dx, dz) < 0.08) {
          b.tx = b.hx + (Math.random() - 0.5) * 0.75;
          b.tz = b.hz + (Math.random() - 0.5) * 0.75;
        }
      }
      if (Math.hypot(b.vx, b.vz) > 0.005) b.yaw = easeAngle(b.yaw ?? Math.atan2(-b.vz, b.vx), Math.atan2(-b.vz, b.vx), follow(dt, 6));
      e.set(0, b.yaw ?? 0, 0);
      q.setFromEuler(e);
      p.set(b.x, b.y, b.z);
      // Descend and shrink smoothly when sheltering from rain or while the meadow rises.
      s.setScalar(Math.max(0.0001, b.vis));
      m.compose(p, q, s);
      this.butterflyMesh.setMatrixAt(i, m);
    });
    this.butterflyMesh.instanceMatrix.needsUpdate = true;
    this.bPhaseAttr.needsUpdate = true;
  }

  private splashAt(x: number, z: number, n: number) {
    for (let i = 0; i < n; i++) {
      const a = Math.random() * Math.PI * 2;
      this.splash.emit({
        x,
        y: SEA_LEVEL + 0.01,
        z,
        vx: Math.cos(a) * 0.15,
        vy: 0.35 + Math.random() * 0.3,
        vz: Math.sin(a) * 0.15,
        life: 0.6 + Math.random() * 0.3,
        size: 0.025,
        grow: 1.2,
        color: '#f4fbff',
        alpha: 0.85,
        gravity: 1.6,
      });
    }
  }

  dispose() {
    const seaArr = seaRipples.array as THREE.Vector4[];
    for (let slot = 0; slot < RIPPLE_SLOTS; slot++) seaArr[slot].set(0, 0, -1, 0);
    seaRipplesOn.value = 0;
    this.disposables.forEach((d) => d.dispose());
    this.gullMesh.dispose();
    this.fishMeshes.forEach((m) => m.dispose());
    this.rippleMesh.dispose();
    this.butterflyMesh.dispose();
    this.group.clear();
  }
}
