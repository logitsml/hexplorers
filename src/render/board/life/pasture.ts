// Pastures: a timber paddock fence around each meadow (inset from the road lanes,
// chamfered at the building corners, with an open gate) and cute fluffy sheep and
// lambs that graze, wander, look around and hop for joy when the pasture produces.

import { follow } from '../../util/angle';
import * as THREE from 'three/webgpu';
import { CORNER_OFFSETS } from '../../../engine/board';
import { Rand } from '../../util/noise';
import { MeshBuilder, compose, displace, smoothSphere, softenNormals, v3 } from '../geom';
import { SURFACE } from '../surfaces';
import { propMaterial } from '../materials';
import type { TileInfo } from '../tiles';
import type { Decor, Reserved } from '../decor';
import { RIM, TILE_SCALE, TOKEN_CLEAR } from '../layout';
import { CORNER_CLEAR, LANE, sideDistance } from '../terrain';
import { riverClear } from '../riverCourse';
import { onPad } from '../wellSite';
import type { LifeContext, LifeModule } from './common';
import { release } from '../release';
import { instancedMesh } from '../instancing';
import { WIND } from '../../env/wind';

const C = (h: string) => new THREE.Color(h);
/** Sheep are modelled at life-like proportions and enlarged to read clearly (and look cuddly) on the board. */
// (Sized to the people, as every animal is: a little over a person's waist at the back, where a real
// sheep comes to the hip; the island draws its animals half again larger than life so they read from
// the table, but never larger than the people who keep them.)
const SHEEP_SCALE = 0.85;
/** How far a sheep's middle keeps from a bush, a tree or a rock: half its length, and a little. */
const SHEEP_CLEAR = 0.06;

// ---------------------------------------------------------------- geometry

function makeSheep(
  seed: number,
  opts: { lamb?: boolean; black?: boolean; bell?: boolean },
): { body: THREE.BufferGeometry; head: THREE.BufferGeometry; leg: THREE.BufferGeometry } {
  const r = new Rand(seed);
  const s = opts.lamb ? 0.74 : 1;
  // Palette lifted for vertexAlbedo()'s squaring so white fleece reads warm sunlit cream,
  // black sheep read soft heather-charcoal (never crushed black void), and faces read warm velvety brown.
  const wool = opts.black ? C('#847a75') : C('#f8f1e4');
  const woolMid = opts.black ? C('#726863') : C('#ede2ce');
  const woolShade = opts.black ? C('#5c534f') : C('#d2c3a9');
  const topknotWool = opts.black && opts.lamb ? C('#f4ebda') : wool;
  const face = opts.black ? C('#62554f') : C('#7a6960');
  const cheek = opts.black ? C('#6e5f59') : C('#88756b');
  const muzzleCol = opts.black ? C('#846e66') : C('#a6897d');
  const earPink = C('#f0b2a8');
  const eyeDark = C('#261b17');
  const catchlight = C('#fffdf7');
  const noseCol = C('#4c3d38');
  const hoofCol = C('#423936');

  const b = new MeshBuilder();
  b.surfaceId = SURFACE.wool;
  // Plump, stop-motion needle-felted fleece: 28 organically displaced detail=1 curls over a
  // soft core (~53% fewer triangles than smooth detail=2 spheres, yet far woollier and cuter).
  const puffs = 28;
  const ex = 0.043 * s, ey = 0.032 * s, ez = 0.037 * s;
  const cy = 0.054 * s;
  for (let i = 0; i < puffs; i++) {
    const u = (i + 0.5) / puffs;
    const th = Math.acos(1 - 2 * u);
    const ph = i * 2.399963;
    const x = Math.cos(ph) * Math.sin(th) * ex;
    const y = Math.cos(th) * ey;
    const z = Math.sin(ph) * Math.sin(th) * ez;
    if (y < -ey * 0.52) continue;
    const pr = (0.0175 + r.range(0, 0.005)) * s;
    const g = smoothSphere(pr, 1);
    const sx = 0.9 + r.range(0, 0.22);
    const sy = 0.85 + r.range(0, 0.22);
    const sz = 0.9 + r.range(0, 0.22);
    g.scale(sx, sy, sz);
    const pSeed = i * 19.3 + seed * 7.1;
    displace(g, (px, py, pz) => Math.sin(px * 460 + pSeed) * Math.cos(py * 420 - pSeed) * Math.sin(pz * 460 + pSeed * 0.5) * 0.0018 * s);
    b.addGeometry(g, compose(x, y + cy, z, r.range(-0.4, 0.4), r.range(0, 6.28), r.range(-0.4, 0.4)), (_x, yy, _z, o) => {
      const h = Math.min(1, Math.max(0, (yy - 0.026 * s) / (0.058 * s)));
      return h < 0.45 ? o.copy(woolShade).lerp(woolMid, h / 0.45) : o.copy(woolMid).lerp(wool, (h - 0.45) / 0.55);
    });
    g.dispose();
  }
  // Plush chest & neck wool ruff bridging seamlessly behind the head when dipping to graze.
  for (const [rx, ry, rz, rr] of [
    [0.036, 0.062, 0.0, 0.017],
    [0.032, 0.056, 0.014, 0.0145],
    [0.032, 0.056, -0.014, 0.0145],
  ] as const) {
    const ruff = smoothSphere(rr * s, 1);
    displace(ruff, (px, py, pz) => Math.sin(px * 520 + py * 480 + pz * 520) * 0.0014 * s);
    b.addGeometry(ruff, compose(rx * s, ry * s, rz * s), wool);
    ruff.dispose();
  }
  const core = smoothSphere(0.039 * s, 2);
  core.scale(1.12, 0.85, 0.94);
  b.addGeometry(core, compose(0, cy, 0), woolShade);
  core.dispose();
  // Cute stubby drooping tufted sheep tail.
  const tailBase = smoothSphere(0.0105 * s, 1);
  tailBase.scale(1.25, 0.85, 0.9);
  b.addGeometry(tailBase, compose(-0.047 * s, 0.059 * s, 0, 0, 0, -0.52), woolMid);
  tailBase.dispose();
  const tailTip = smoothSphere(0.0075 * s, 1);
  tailTip.scale(1.15, 0.85, 0.85);
  b.addGeometry(tailTip, compose(-0.055 * s, 0.051 * s, 0, 0, 0, -0.75), wool);
  tailTip.dispose();

  // Optional lead-ewe crimson felt collar and tiny brushed-brass grazing bell.
  const woolVerts = b.vertexCount;
  if (opts.bell) {
    b.surfaceId = SURFACE.velvet;
    const collar = new THREE.TorusGeometry(0.019 * s, 0.0036 * s, 6, 14);
    b.addGeometry(collar, compose(0.039 * s, 0.064 * s, 0, 0, Math.PI / 2, 0.35), C('#cc5d52'));
    collar.dispose();
    b.surfaceId = SURFACE.metal;
    const bell = new THREE.ConeGeometry(0.0062 * s, 0.0115 * s, 8);
    b.addGeometry(bell, compose(0.049 * s, 0.044 * s, 0, 0, 0, 0.18), C('#e8c675'));
    bell.dispose();
    const clapper = smoothSphere(0.0022 * s, 1);
    b.addGeometry(clapper, compose(0.050 * s, 0.038 * s, 0), C('#b59246'));
    clapper.dispose();
  }

  const body = b.build(false);
  // Shade the wool fleece as one soft plush mass (leaving collar & brass bell normals crisp).
  const bn = body.getAttribute('normal');
  const bp = body.getAttribute('position'), bc = body.getAttribute('color');
  const hx = ex + 0.02 * s, hy = ey + 0.02 * s, hz = ez + 0.02 * s;
  const savedNormals = opts.bell ? new Float32Array((bn.count - woolVerts) * 3) : null;
  if (savedNormals) {
    for (let i = woolVerts; i < bn.count; i++) {
      const o = (i - woolVerts) * 3;
      savedNormals[o] = bn.getX(i);
      savedNormals[o + 1] = bn.getY(i);
      savedNormals[o + 2] = bn.getZ(i);
    }
  }
  softenNormals(body, v3(0, cy, 0), 0.52);
  if (savedNormals) {
    for (let i = woolVerts; i < bn.count; i++) {
      const o = (i - woolVerts) * 3;
      bn.setXYZ(i, savedNormals[o], savedNormals[o + 1], savedNormals[o + 2]);
    }
  }
  for (let i = 0; i < woolVerts; i++) {
    const d = Math.hypot(bp.getX(i) / hx, (bp.getY(i) - cy) / hy, bp.getZ(i) / hz);
    const k = 0.84 + 0.16 * THREE.MathUtils.smoothstep(d, 0.72, 1.0);
    bc.setXYZ(i, bc.getX(i) * k, bc.getY(i) * k, bc.getZ(i) * k);
  }
  const finalBody = body;

  // Expressive adorable head, pivoted from neck origin forward along +x so it dips naturally
  // to graze: chubby velvet cheeks, rosy cupped ears, tousled wool topknot, wet nose & sparkling eyes.
  const h = new MeshBuilder();
  h.surfaceId = SURFACE.velvet;
  const skull = smoothSphere(0.0195 * s, 2);
  skull.scale(1.18, 1.02, 1.04);
  h.addGeometry(skull, compose(0.0185 * s, 0.0005 * s, 0), face);
  skull.dispose();
  // Soft plump cheeks give lambs and ewes a friendly rounded charm.
  for (const side of [-1, 1]) {
    const ch = smoothSphere(0.0105 * s, 1);
    ch.scale(1.05, 0.9, 0.85);
    h.addGeometry(ch, compose(0.025 * s, -0.0045 * s, side * 0.0115 * s), cheek);
    ch.dispose();
  }
  const muzzle = smoothSphere(0.0115 * s, 2);
  muzzle.scale(1.08, 0.86, 1.04);
  h.addGeometry(muzzle, compose(0.0355 * s, -0.005 * s, 0), muzzleCol);
  muzzle.dispose();

  // Tiny glossy wet nose tip.
  h.surfaceId = SURFACE.gloss;
  const nose = smoothSphere(0.0036 * s, 1);
  nose.scale(0.85, 0.72, 1.25);
  h.addGeometry(nose, compose(0.0462 * s, -0.0025 * s, 0), noseCol);
  nose.dispose();

  // Lush 4-puff tousled wool topknot crowning the forehead (extra fluffy on lambs!).
  h.surfaceId = SURFACE.wool;
  const knotScale = opts.lamb ? 1.15 : 1;
  const knots: [number, number, number, number][] = [
    [0.011, 0.0165, 0, 0.0125],
    [0.018, 0.0155, 0.0065, 0.0095],
    [0.018, 0.0155, -0.0065, 0.0095],
    [0.023, 0.0135, 0, 0.0085],
  ];
  for (let i = 0; i < knots.length; i++) {
    const [kx, ky, kz, kr] = knots[i];
    const k = smoothSphere(kr * s * knotScale, 1);
    displace(k, (px, py, pz) => Math.sin(px * 650 + i * 2.1) * Math.cos(pz * 650 - py * 550) * 0.0014 * s);
    h.addGeometry(k, compose(kx * s, ky * s, kz * s), i === 0 ? woolMid : topknotWool);
    k.dispose();
  }

  for (const side of [-1, 1]) {
    // Cupped velvet ears angled playfully out and slightly forward (perky on lambs, gently drooped on ewes).
    const earDroop = opts.lamb ? 0.16 : 0.36;
    h.surfaceId = SURFACE.velvet;
    const ear = smoothSphere(0.0102 * s, 1);
    ear.scale(0.74, 0.36, 1.75);
    h.addGeometry(ear, compose(0.0115 * s, 0.005 * s, side * 0.0275 * s, side * earDroop, -side * 0.16, 0), face);
    ear.dispose();
    const inner = smoothSphere(0.0066 * s, 1);
    inner.scale(0.62, 0.24, 1.48);
    h.addGeometry(inner, compose(0.0135 * s, 0.0062 * s, side * 0.0285 * s, side * earDroop, -side * 0.16, 0), earPink);
    inner.dispose();

    // Large, warm, forward-set glossy espresso eyes with twin baked cream catchlight beads so
    // every sheep looks irresistibly expressive and alive even in soft shade.
    h.surfaceId = SURFACE.gloss;
    const ex0 = 0.0285 * s;
    const ey0 = 0.0062 * s;
    const ez0 = side * 0.0156 * s;
    const eye = smoothSphere(0.0038 * s, 1);
    h.addGeometry(eye, compose(ex0, ey0, ez0), eyeDark);
    eye.dispose();
    // Primary upper-front catchlight bead.
    const glint1 = smoothSphere(0.0013 * s, 1);
    h.addGeometry(glint1, compose(ex0 + 0.0024 * s, ey0 + 0.0016 * s, ez0 + side * 0.0021 * s), catchlight);
    glint1.dispose();
    // Subtle secondary rim glint.
    const glint2 = smoothSphere(0.0007 * s, 1);
    h.addGeometry(glint2, compose(ex0 + 0.0015 * s, ey0 - 0.0013 * s, ez0 + side * 0.0029 * s), catchlight);
    glint2.dispose();
  }
  const head = h.build(false);

  // Cute legs hanging from the hip joint: plush woolly thigh cuff, velvety shin & dainty hoof.
  const l = new MeshBuilder();
  l.surfaceId = SURFACE.wool;
  const cuff = smoothSphere(0.0092 * s, 1);
  cuff.scale(1.0, 1.12, 1.0);
  l.addGeometry(cuff, compose(0, -0.003 * s, 0), woolShade);
  cuff.dispose();
  l.surfaceId = SURFACE.velvet;
  const shin = new THREE.CylinderGeometry(0.0052 * s, 0.0044 * s, 0.03 * s, 6);
  l.addGeometry(shin, compose(0, -0.019 * s, 0), face);
  shin.dispose();
  const hoof = new THREE.CylinderGeometry(0.0046 * s, 0.0056 * s, 0.0056 * s, 6);
  l.addGeometry(hoof, compose(0.0006 * s, -0.0338 * s, 0), hoofCol);
  hoof.dispose();
  return { body: finalBody, head, leg: l.build(false) };
}

const HIPS: [number, number][] = [
  [0.024, 0.016],
  [0.024, -0.016],
  [-0.024, 0.016],
  [-0.024, -0.016],
];

function makePost(): THREE.BufferGeometry {
  const b = new MeshBuilder();
  b.surfaceId = SURFACE.timber;
  const g = new THREE.CylinderGeometry(0.0075, 0.009, 0.07, 6);
  b.addGeometry(g, compose(0, 0.035, 0), (_x, y, _z, o) => o.set(y > 0.066 ? '#c4a072' : '#9c7852'));
  g.dispose();
  const cap = new THREE.ConeGeometry(0.0095, 0.008, 6);
  b.addGeometry(cap, compose(0, 0.074, 0), C('#ab855c'));
  cap.dispose();
  return b.build(false);
}

function makeRail(): THREE.BufferGeometry {
  const b = new MeshBuilder();
  b.surfaceId = SURFACE.timber;
  for (const y of [0.028, 0.054]) {
    const g = new THREE.BoxGeometry(1, 0.007, 0.006);
    b.addGeometry(g, compose(0.5, y, 0), C('#b08a60'));
    g.dispose();
  }
  return b.build(false);
}

function makeGate(): THREE.BufferGeometry {
  const b = new MeshBuilder();
  b.surfaceId = SURFACE.timber;
  // Three horizontal farm-gate rails.
  for (const y of [0.022, 0.041, 0.059]) {
    const g = new THREE.BoxGeometry(1, 0.0065, 0.006);
    b.addGeometry(g, compose(0.5, y, 0), C('#b48e64'));
    g.dispose();
  }
  // Vertical hinge stile and latch stile.
  for (const x of [0.04, 0.96]) {
    const stile = new THREE.BoxGeometry(0.055, 0.049, 0.0075);
    b.addGeometry(stile, compose(x, 0.041, 0), C('#9c7852'));
    stile.dispose();
  }
  // Diagonal Z-brace across the gate leaf.
  const brace = new THREE.BoxGeometry(0.88, 0.006, 0.005);
  b.addGeometry(brace, compose(0.5, 0.041, 0.003, 0, 0, 0.042), C('#a68058'));
  brace.dispose();
  // Forged-iron strap hinges & latch hook.
  b.surfaceId = SURFACE.metal;
  for (const y of [0.022, 0.059]) {
    const strap = new THREE.BoxGeometry(0.18, 0.0045, 0.0085);
    b.addGeometry(strap, compose(0.1, y, 0), C('#4c4846'));
    strap.dispose();
  }
  const latch = new THREE.BoxGeometry(0.06, 0.005, 0.009);
  b.addGeometry(latch, compose(0.95, 0.047, 0), C('#4c4846'));
  latch.dispose();
  return b.build(false);
}

function makeTrough(): THREE.BufferGeometry {
  const b = new MeshBuilder();
  b.surfaceId = SURFACE.timber;
  // Hollowed 4-plank wooden basin so water sits genuinely recessed inside the timber walls.
  const base = new THREE.BoxGeometry(0.082, 0.005, 0.032);
  b.addGeometry(base, compose(0, 0.0095, 0), C('#8d6946'));
  base.dispose();
  for (const s of [-1, 1]) {
    const side = new THREE.BoxGeometry(0.084, 0.019, 0.0045);
    b.addGeometry(side, compose(0, 0.019, s * 0.0145, s * 0.09, 0, 0), C('#a27c55'));
    side.dispose();
    const end = new THREE.BoxGeometry(0.0045, 0.019, 0.032);
    b.addGeometry(end, compose(s * 0.04, 0.019, 0), C('#94704c'));
    end.dispose();
  }
  // Crossed X-trestle timber supports.
  for (const x of [-0.029, 0.029]) {
    for (const s of [-1, 1]) {
      const leg = new THREE.BoxGeometry(0.0055, 0.015, 0.0055);
      b.addGeometry(leg, compose(x, 0.0055, s * 0.007, s * 0.38, 0, 0), C('#7c5b3b'));
      leg.dispose();
    }
  }
  // Forged-iron binding straps holding the trough planks tight.
  b.surfaceId = SURFACE.metal;
  for (const x of [-0.024, 0.024]) {
    const band = new THREE.BoxGeometry(0.0038, 0.0205, 0.0355);
    b.addGeometry(band, compose(x, 0.019, 0), C('#4c4846'));
    band.dispose();
  }
  // Still glossy water surface sitting cleanly below the hollowed rim.
  b.surfaceId = SURFACE.water;
  const water = new THREE.BoxGeometry(0.074, 0.002, 0.024);
  b.addGeometry(water, compose(0, 0.024, 0), C('#569ab0'));
  water.dispose();
  return b.build(false);
}

// ---------------------------------------------------------------- paddock

/** Closed fence loop (local coords) inset from the lanes with chamfered corners. */
function paddockLoop(t: TileInfo): { x: number; z: number }[] {
  const pts: { x: number; z: number }[] = [];
  const conn = t.shape.ctx.connected;
  const inset = (side: number) => (conn[side] ? LANE + 0.075 : RIM + 0.075);
  // Corner c sits between side c-1 and side c. Walk each side, staying clear of corners.
  for (let c = 0; c < 6; c++) {
    const side = c; // side c runs from corner c to corner c+1
    const [ax, az] = CORNER_OFFSETS[c];
    const [bx, bz] = CORNER_OFFSETS[(c + 1) % 6];
    const nx = (ax + bx) / 2, nz = (az + bz) / 2;
    const nl = Math.hypot(nx, nz);
    const ox = (nx / nl) * inset(side), oz = (nz / nl) * inset(side);
    const steps = 6;
    for (let i = 0; i <= steps; i++) {
      const u = 0.06 + (i / steps) * 0.88;
      let x = (ax + (bx - ax) * u) * TILE_SCALE - ox;
      let z = (az + (bz - az) * u) * TILE_SCALE - oz;
      // Push away from building corners.
      for (const [cx, cz] of CORNER_OFFSETS) {
        const d = Math.hypot(x - cx, z - cz);
        const need = CORNER_CLEAR + 0.1;
        if (d < need) {
          x = cx + ((x - cx) / d) * need;
          z = cz + ((z - cz) / d) * need;
        }
      }
      // Re-apply the lane inset after the corner push.
      const sd = sideDistance(x, z, side);
      if (sd < inset(side)) {
        x -= (nx / nl) * (inset(side) - sd);
        z -= (nz / nl) * (inset(side) - sd);
      }
      pts.push({ x, z });
    }
  }
  // Smooth the loop a little (Chaikin-like relaxation).
  for (let it = 0; it < 2; it++) {
    const n = pts.length;
    const out = pts.map((p, i) => {
      const a = pts[(i - 1 + n) % n], b = pts[(i + 1) % n];
      return { x: p.x * 0.5 + (a.x + b.x) * 0.25, z: p.z * 0.5 + (a.z + b.z) * 0.25 };
    });
    pts.splice(0, n, ...out);
  }
  return pts;
}

// ------------------------------------------------------------------ sheep

interface Sheep {
  tile: TileInfo;
  /** Variant (white/black, ewe/lamb) and this sheep's slot in that variant's instanced batches. */
  variant: number;
  slot: number;
  root: THREE.Group;
  body: THREE.Mesh;
  head: THREE.Mesh;
  legs: THREE.Mesh[];
  /** Walk-cycle phase (radians) and how far the sheep is lying down (0..1). */
  gait: number;
  lie: number;
  x: number;
  z: number;
  /** Terrain height under the sheep, resampled only when it moves. */
  ground: number;
  slopePitch: number;
  /** Radians still to turn on the spot (a grazing sheep that bumped into something). */
  turnLeft: number;
  heading: number;
  /** Current ground speed and turn rate: eased toward what the behaviour wants, so a sheep
   * leans into a walk, slows to a stop and swings round rather than snapping. */
  vel: number;
  yawRate: number;
  target: { x: number; z: number } | null;
  state: 'graze' | 'walk' | 'trot' | 'look' | 'rest';
  timer: number;
  speed: number;
  phase: number;
  hop: number;
  hopAmp: number;
  rnd: Rand;
  lamb: boolean;
  inside: (x: number, z: number) => boolean;
}

export class PastureLife implements LifeModule {
  private tiles: TileInfo[] = [];
  private loops = new Map<number, { x: number; z: number }[]>();
  private gates = new Map<number, number>();
  private sheep: Sheep[] = [];
  private disposables: { dispose(): void }[] = [];
  private posts: THREE.InstancedMesh[] = [];
  private batches: { body: THREE.InstancedMesh; head: THREE.InstancedMesh; legs: THREE.InstancedMesh }[] = [];

  /** `decor`: the island's scenery, whose bushes, trees and rocks in the paddock the sheep walk round. */
  constructor(
    private ctx: LifeContext,
    private decor: () => Decor | null = () => null,
  ) {}

  plan(tiles: TileInfo[]): Reserved {
    this.tiles = tiles.filter((t) => t.shape.terrain === 'pasture');
    const res: Reserved = [];
    for (const t of this.tiles) {
      const loop = paddockLoop(t);
      this.loops.set(t.hex.id, loop);
      const rnd = new Rand(t.shape.seed + 5);
      this.gates.set(t.hex.id, rnd.int(loop.length));
      for (let i = 0; i < loop.length; i += 2) res.push({ hex: t.hex.id, x: loop[i].x, z: loop[i].z, r: 0.035 });
    }
    return res;
  }

  build() {
    const { effects, group } = this.ctx;
    const postGeo = makePost();
    const railGeo = makeRail();
    const gateGeo = makeGate();
    const troughGeo = makeTrough();
    this.disposables.push(postGeo, railGeo, gateGeo, troughGeo);
    const variants = [
      makeSheep(1, { bell: true }),
      makeSheep(2, {}),
      makeSheep(3, { black: true }),
      makeSheep(4, { lamb: true }),
      makeSheep(5, { lamb: true, black: true }),
    ];
    variants.forEach((v) => this.disposables.push(v.body, v.head, v.leg));
    const woodOpts = { roughness: 0.85, surfaces: true };
    const postEntries: { m: THREE.Matrix4; tile: number; sy: number }[] = [];
    const railEntries: { m: THREE.Matrix4; tile: number }[] = [];
    for (const t of this.tiles) {
      const tid = t.hex.id;
      const loop = this.loops.get(tid)!;
      const gate = this.gates.get(tid)!;
      const n = loop.length;
      // (Where a river runs through the paddock, the fence stops at its banks; and short of an oil well's yard.)
      const river = t.shape.ctx.river;
      const wet = (x: number, z: number) => (!!river && !riverClear(river, x, z, 0)) || (!!t.shape.ctx.pad && onPad(t.shape.ctx.pad, x, z, 0.01));
      for (let i = 0; i < n; i++) {
        const p = loop[i];
        const q = loop[(i + 1) % n];
        const wx = t.hex.x + p.x, wz = t.hex.z + p.z;
        const y = t.shape.height(p.x, p.z) - 0.004;
        if (wet(p.x, p.z)) continue;
        const sy = 1 + ((i * 7) % 5) * 0.03;
        postEntries.push({
          m: new THREE.Matrix4().compose(new THREE.Vector3(wx, y, wz), new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), (i * 1.7) % 6.28), new THREE.Vector3(1, sy, 1)),
          tile: tid,
          sy,
        });
        if (i === gate) continue; // open gate gap
        if ([0.25, 0.5, 0.75, 1].some((u) => wet(p.x + (q.x - p.x) * u, p.z + (q.z - p.z) * u))) continue;
        const dx = q.x - p.x, dz = q.z - p.z;
        const len = Math.hypot(dx, dz);
        const yq = t.shape.height(q.x, q.z) - 0.004;
        const rot = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, -Math.atan2(dz, dx), Math.atan2(yq - y, len), 'YZX'));
        railEntries.push({
          m: new THREE.Matrix4().compose(new THREE.Vector3(wx, y, wz), rot, new THREE.Vector3(len, 1, 1)),
          tile: tid,
        });
      }
      // Open gate leaf swung inward.
      const gp = loop[gate], gq = loop[(gate + 1) % n];
      const gateMesh = this.ctx.props.tile(gateGeo, tid, woodOpts);
      const glen = Math.hypot(gq.x - gp.x, gq.z - gp.z) * 0.9;
      gateMesh.position.set(t.hex.x + gp.x, t.shape.height(gp.x, gp.z) - 0.004, t.hex.z + gp.z);
      gateMesh.rotation.y = -Math.atan2(gq.z - gp.z, gq.x - gp.x) - 1.1;
      gateMesh.scale.set(glen, 1, 1);
      gateMesh.castShadow = true;
      group.add(gateMesh);

      const rnd = new Rand(t.shape.seed * 3 + 17);
      // (The paddock's bushes, its oak and its rocks, and its trough: a sheep's middle keeps half its length off them.)
      const solids = this.decor()?.solids(tid, t.hex) ?? [];
      // Water trough somewhere inside.
      const inside = (x: number, z: number) => {
        const r = Math.hypot(x, z);
        if (r < TOKEN_CLEAR + 0.06) return false;
        // (Sheep keep out of a river: they graze along its banks.)
        if (river && !riverClear(river, x, z, 0.02)) return false;
        if (t.shape.ctx.pad && onPad(t.shape.ctx.pad, x, z, 0.03)) return false;
        for (const o of solids) if ((x - o.x) ** 2 + (z - o.z) ** 2 < (o.r + SHEEP_CLEAR) ** 2) return false;
        return pointInLoop(x, z, loop, 0.085);
      };
      for (let k = 0; k < 40; k++) {
        const x = rnd.range(-0.6, 0.6), z = rnd.range(-0.6, 0.6);
        if (!inside(x, z)) continue;
        const tr = this.ctx.props.tile(troughGeo, tid, woodOpts);
        tr.position.set(t.hex.x + x, t.shape.height(x, z) - 0.002, t.hex.z + z);
        tr.rotation.y = rnd.range(0, Math.PI);
        tr.castShadow = true;
        tr.receiveShadow = true;
        group.add(tr);
        solids.push({ x, z, r: 0.045 });
        break;
      }
      // A flock: 3–5 adults and 0–2 lambs, sometimes a black sheep.
      const adults = 3 + rnd.int(3);
      const lambs = rnd.int(3);
      for (let i = 0; i < adults + lambs; i++) {
        const lamb = i >= adults;
        const black = !lamb ? rnd.chance(0.15) : rnd.chance(0.2);
        const vi = lamb ? (black ? 4 : 3) : black ? 2 : rnd.int(2);
        const v = variants[vi];
        let x = 0, z = 0, placed = false;
        for (let k = 0; k < 60 && !placed; k++) {
          x = rnd.range(-0.6, 0.6);
          z = rnd.range(-0.6, 0.6);
          placed = inside(x, z);
        }
        // (No luck: a small spiral out from the middle, then the sheep is skipped rather than pivoting outside.)
        for (let k = 0; k < 48 && !placed; k++) {
          const ang = k * 2.4, rad = 0.05 + k * 0.012;
          x = Math.cos(ang) * rad;
          z = Math.sin(ang) * rad;
          placed = inside(x, z);
        }
        if (!placed) continue;
        // The sheep is posed as a small (never rendered) hierarchy; its world matrices feed
        // instanced batches, so the whole flock costs a handful of draws instead of six each.
        const root = new THREE.Group();
        root.scale.setScalar(SHEEP_SCALE);
        const body = new THREE.Mesh(v.body);
        const head = new THREE.Mesh(v.head);
        const s = lamb ? 0.74 : 1;
        head.position.set(0.042 * s, 0.07 * s, 0);
        root.add(body, head);
        const legs = HIPS.map(([hx, hz]) => {
          const leg = new THREE.Mesh(v.leg);
          leg.position.set(hx * s, 0.034 * s, hz * s);
          root.add(leg);
          return leg;
        });
        this.sheep.push({
          tile: t,
          variant: vi,
          slot: this.sheep.filter((o) => o.variant === vi).length,
          root,
          body,
          head,
          legs,
          gait: 0,
          lie: 0,
          x,
          z,
          heading: rnd.range(0, Math.PI * 2),
          vel: 0,
          yawRate: 0,
          target: null,
          state: 'graze',
          timer: rnd.range(1, 5),
          speed: lamb ? 0.075 : 0.055,
          phase: rnd.range(0, 10),
          hop: 0,
          hopAmp: 0.065,
          ground: NaN,
          slopePitch: NaN,
          turnLeft: 0,
          rnd,
          lamb,
          inside,
        });
      }
    }
    // One shared instanced cedar-wood fence draw per part across every pasture (0 per-tile materials).
    const fenceMat = propMaterial(effects, { roughness: 0.85, instanced: true, surfaces: true });
    this.disposables.push(fenceMat);
    if (postEntries.length) {
      const postMesh = instancedMesh(postGeo, fenceMat, postEntries.length);
      const cap = postMesh.instanceMatrix.count;
      const pTile = new Float32Array(cap), pScale = new Float32Array(cap).fill(1);
      postEntries.forEach((e, i) => {
        postMesh.setMatrixAt(i, e.m);
        pTile[i] = e.tile;
        pScale[i] = 1 / e.sy;
      });
      postGeo.setAttribute('aTile', new THREE.InstancedBufferAttribute(pTile, 1));
      postGeo.setAttribute('aRiseScale', new THREE.InstancedBufferAttribute(pScale, 1));
      postMesh.castShadow = postMesh.receiveShadow = true;
      postMesh.instanceMatrix.needsUpdate = true;
      postMesh.computeBoundingSphere();
      group.add(postMesh);
      this.posts.push(postMesh);
    }
    if (railEntries.length) {
      const railMesh = instancedMesh(railGeo, fenceMat, railEntries.length);
      const cap = railMesh.instanceMatrix.count;
      const rTile = new Float32Array(cap), rScale = new Float32Array(cap).fill(1);
      railEntries.forEach((e, i) => {
        railMesh.setMatrixAt(i, e.m);
        rTile[i] = e.tile;
      });
      railGeo.setAttribute('aTile', new THREE.InstancedBufferAttribute(rTile, 1));
      railGeo.setAttribute('aRiseScale', new THREE.InstancedBufferAttribute(rScale, 1));
      railMesh.castShadow = railMesh.receiveShadow = true;
      railMesh.instanceMatrix.needsUpdate = true;
      railMesh.computeBoundingSphere();
      group.add(railMesh);
      this.posts.push(railMesh);
    }
    // One shared pooled PBR material across body, head & legs (surfaces drive wool/velvet/gloss/brass).
    const sheepMat = propMaterial(effects, { roughness: 0.95, instanced: true, fuzz: true, surfaces: true });
    this.disposables.push(sheepMat);
    variants.forEach((v, vi) => {
      const flock = this.sheep.filter((sh) => sh.variant === vi);
      if (!flock.length) return;
      const make = (geo: THREE.BufferGeometry, count: number, shadow: boolean) => {
        const g = geo.clone();
        const tile = new Float32Array(count), rs = new Float32Array(count).fill(1 / SHEEP_SCALE);
        flock.forEach((sh, k) => {
          for (let j = 0; j < count / flock.length; j++) tile[k * (count / flock.length) + j] = sh.tile.hex.id;
        });
        g.setAttribute('aTile', new THREE.InstancedBufferAttribute(tile, 1));
        g.setAttribute('aRiseScale', new THREE.InstancedBufferAttribute(rs, 1));
        const im = instancedMesh(g, sheepMat, count);
        im.frustumCulled = false;
        im.castShadow = shadow;
        im.receiveShadow = true;
        this.ctx.group.add(im);
        this.disposables.push(g);
        return im;
      };
      this.batches[vi] = { body: make(v.body, flock.length, true), head: make(v.head, flock.length, true), legs: make(v.leg, flock.length * 4, true) };
    });
  }

  private placedOnce = false;
  update(dt: number, t: number) {
    if (dt === 0 && this.placedOnce) return;
    this.placedOnce = true;
    for (const s of this.sheep) {
      s.timer -= dt;
      if (s.timer <= 0) this.nextState(s);
      const k = s.lamb ? 0.74 : 1;
      // Movement: walking and trotting head for a target; grazing drifts slowly forward
      // with the nose in the grass, the way a grazing flock creeps across a field.
      let speed = 0;
      let yaw = 0;
      if ((s.state === 'walk' || s.state === 'trot') && s.target) {
        const dx = s.target.x - s.x, dz = s.target.z - s.z;
        const d = Math.hypot(dx, dz);
        if (d < 0.02) {
          s.state = 'graze';
          // (Going in for the night or out of the rain, it carries on soon: it may have further to go.)
          const gathering = this.ctx.effects.night.value > 0.55 || this.ctx.effects.rain.value > 0.4;
          s.timer = gathering ? s.rnd.range(0.4, 1.2) : s.rnd.range(3, 8);
          s.target = null;
        } else {
          const want = Math.atan2(dz, dx);
          const diff = Math.atan2(Math.sin(want - s.heading), Math.cos(want - s.heading));
          yaw = THREE.MathUtils.clamp(diff * 3, -1.6, 1.6);
          // Ease off on the approach so it walks up to the spot rather than braking on it.
          speed = s.speed * (s.state === 'trot' ? 2.4 : 1) * (0.25 + 0.75 * Math.max(0, Math.cos(diff))) * Math.min(1, 0.35 + d * 6);
        }
      } else if (s.state === 'graze') {
        speed = s.speed * 0.12 * (0.5 + 0.5 * Math.sin((t + s.phase) * 0.6));
        yaw = Math.sin((t + s.phase) * 0.23) * 0.25;
      } else if (s.state === 'look' && this.ctx.effects.rain.value > 0.4 && this.ctx.effects.night.value <= 0.55) {
        // Huddled in rain, sheep turn their woolly backs into the wind.
        const downwind = Math.atan2(WIND.y, WIND.x) + ((s.phase % 1) - 0.5) * 0.55;
        const diff = Math.atan2(Math.sin(downwind - s.heading), Math.cos(downwind - s.heading));
        yaw = THREE.MathUtils.clamp(diff * 1.4, -0.7, 0.7);
      }
      // Turning away from an obstacle: a gradual pivot on the spot, shuffling round.
      if (s.turnLeft !== 0) {
        yaw = Math.sign(s.turnLeft) * Math.min(1.3, 0.4 + Math.abs(s.turnLeft) * 2);
        speed = 0;
      }
      s.vel += (speed - s.vel) * follow(dt, speed > s.vel ? 2.5 : 4.5);
      s.yawRate += (yaw - s.yawRate) * follow(dt, 5);
      const dYaw = s.yawRate * dt;
      s.heading += dYaw;
      if (s.turnLeft !== 0) s.turnLeft = Math.sign(s.turnLeft) === Math.sign(s.turnLeft - dYaw) ? s.turnLeft - dYaw : 0;
      speed = s.vel;
      if (speed > 1e-4 && s.turnLeft === 0) {
        const step = speed * dt;
        const nx = s.x + Math.cos(s.heading) * step;
        const nz = s.z + Math.sin(s.heading) * step;
        if (s.inside(nx, nz) && !this.crowded(s, nx, nz)) {
          s.x = nx;
          s.z = nz;
        } else if (s.state === 'graze') {
          s.turnLeft = (s.rnd.chance(0.5) ? 1 : -1) * s.rnd.range(1.4, 2.2);
        } else {
          s.target = null;
          s.state = 'look';
          s.timer = s.rnd.range(0.8, 2);
          s.vel *= 0.5;
          speed = 0;
        }
      }
      // Gait: diagonal legs swing together; stride scales with speed, and a pivoting sheep
      // shuffles its feet instead of spinning on rigid legs.
      const stride = Math.min(1, Math.max(speed / (s.speed * 1.2), Math.abs(s.yawRate) * 0.35));
      s.gait += dt * (6 + speed * 90) * Math.min(1, stride * 8);
      const swing = Math.sin(s.gait) * 0.55 * stride;
      s.lie += ((s.state === 'rest' ? 1 : 0) - s.lie) * Math.min(1, dt * 2.5);
      // (Loops rather than forEach: this runs for every sheep every frame, and a callback is a closure each time.)
      for (let i = 0; i < s.legs.length; i++) {
        const leg = s.legs[i];
        const diag = i === 0 || i === 3 ? 1 : -1;
        leg.rotation.z = swing * diag;
        leg.scale.y = 1 - s.lie * 0.75;
      }
      const bob = stride * Math.abs(Math.sin(s.gait)) * 0.005;
      if (speed > 0 || Number.isNaN(s.ground)) s.ground = s.tile.shape.height(s.x, s.z);
      const ground = s.ground;
      // Occasional playful lamb hops in fair daytime weather (starting smoothly from sin(0) = 0).
      const scar = this.ctx.effects.scarValues[s.tile.hex.id] ?? 0;
      if (s.lamb && s.hop <= 0 && scar < 0.75 && s.state !== 'rest' && this.ctx.effects.night.value < 0.4 && this.ctx.effects.rain.value < 0.3 && s.rnd.next() < dt * 0.05) {
        s.hop = 1;
        s.hopAmp = 0.044;
      }
      const hopY = s.hop > 0 ? Math.sin((1 - s.hop) * Math.PI) * s.hopAmp : 0;
      if (s.hop > 0) s.hop = Math.max(0, s.hop - dt * 2.2);
      // Align sheep gently to terrain hillside pitch (cached while stationary so grazing sheep skip 2 height samples/frame).
      if (speed > 0 || Math.abs(dYaw) > 1e-3 || Number.isNaN(s.slopePitch)) {
        const hx = Math.cos(s.heading) * 0.035, hz = Math.sin(s.heading) * 0.035;
        s.slopePitch = Math.atan2(s.tile.shape.height(s.x + hx, s.z + hz) - s.tile.shape.height(s.x - hx, s.z - hz), 0.07);
      }
      s.root.position.set(s.tile.hex.x + s.x, ground - 0.003 + bob + hopY - s.lie * 0.022 * k * SHEEP_SCALE, s.tile.hex.z + s.z);
      s.root.rotation.set(Math.sin(s.gait) * 0.04 * stride, -s.heading, THREE.MathUtils.clamp(s.slopePitch, -0.35, 0.35), 'YXZ');
      // The flock wears tracks through the grass where it walks, and flattens it where it lies.
      if (scar < 0.75 && (speed > 0.005 || s.lie > 0.5)) this.ctx.effects.trail.stamp(s.tile.hex.x + s.x, s.tile.hex.z + s.z, 0.05 * k, dt * (s.lie > 0.5 ? 0.35 : speed * 3));
      // Head: nibble bursts alternating with brief chewing pauses when grazing; saccadic attentive
      // glances with an inquisitive head-tilt when looking or resting; steady nodding when walking.
      let pitch: number, lift: number, turn: number, tilt = 0;
      if (s.state === 'graze') {
        const chewCycle = Math.sin((t + s.phase) * 0.65);
        const nibbling = chewCycle > -0.25;
        pitch = nibbling ? -0.95 + Math.sin((t + s.phase) * 6.5) * 0.08 : -0.38 + Math.sin((t + s.phase) * 4.2) * 0.04;
        lift = (nibbling ? 0.064 : 0.069) * k;
        turn = Math.sin((t + s.phase) * 0.7) * 0.25;
      } else if (s.state === 'look' || s.state === 'rest') {
        pitch = 0.18 - s.lie * 0.1;
        lift = 0.074 * k;
        // Saccadic step-and-hold glances rather than metronomic sinusoidal head-swaying.
        const glanceStep = Math.floor((t + s.phase) * (s.state === 'rest' ? 0.25 : 0.65));
        const glanceHash = Math.sin(glanceStep * 12.9898 + s.phase * 7.1) * 43758.5453;
        const gFrac = (glanceHash - Math.floor(glanceHash)) * 2 - 1;
        turn = gFrac * (s.state === 'rest' ? 0.45 : 0.72);
        tilt = s.state === 'look' ? gFrac * 0.22 : gFrac * 0.06;
      } else {
        pitch = 0.06 + Math.sin(s.gait * 2) * 0.06;
        lift = 0.071 * k;
        turn = 0;
      }
      const ease = follow(dt, s.state === 'look' ? 11 : 7);
      s.head.rotation.z += (pitch - s.head.rotation.z) * ease;
      s.head.position.y += (lift - s.head.position.y) * ease;
      s.head.rotation.y += (turn - s.head.rotation.y) * ease;
      s.head.rotation.x += (tilt - s.head.rotation.x) * ease;
      // Gentle breathing + joyful squash-and-stretch during springy hops.
      const breath = 1 + Math.sin((t + s.phase) * (s.state === 'rest' ? 1.4 : 2.2)) * 0.015;
      const hopStretch = s.hop > 0 ? Math.sin((1 - s.hop) * Math.PI * 2) * 0.075 : 0;
      const bodyY = breath + hopStretch;
      const bodyXZ = 1 - hopStretch * 0.45;
      s.body.scale.set(bodyXZ, bodyY, bodyXZ);
      const b = this.batches[s.variant];
      if (b) {
        s.root.updateMatrixWorld(true);
        b.body.setMatrixAt(s.slot, s.body.matrixWorld);
        b.head.setMatrixAt(s.slot, s.head.matrixWorld);
        for (let k = 0; k < s.legs.length; k++) b.legs.setMatrixAt(s.slot * 4 + k, s.legs[k].matrixWorld);
      }
    }
    for (const b of this.batches) {
      if (!b) continue;
      b.body.instanceMatrix.needsUpdate = true;
      b.head.instanceMatrix.needsUpdate = true;
      b.legs.instanceMatrix.needsUpdate = true;
    }
  }

  private crowded(s: Sheep, x: number, z: number) {
    for (const o of this.sheep) {
      if (o === s || o.tile !== s.tile) continue;
      // Positive dot product means the other sheep is ahead of us (blocking our path, not behind).
      if ((o.x - x) ** 2 + (o.z - z) ** 2 < 0.09 ** 2 && (o.x - x) * Math.cos(s.heading) + (o.z - z) * Math.sin(s.heading) > 0) return true;
    }
    return false;
  }

  private nextState(s: Sheep) {
    const flock = this.sheep.filter((o) => o.tile === s.tile && o !== s);
    const cx = flock.reduce((a, o) => a + o.x, 0) / Math.max(1, flock.length);
    const cz = flock.reduce((a, o) => a + o.z, 0) / Math.max(1, flock.length);
    const far = Math.hypot(cx - s.x, cz - s.z) > 0.32;
    const r = s.rnd.next();
    // After dark the flock draws together and beds down for the night; in rain it huddles,
    // standing close together until it passes. Each sheep goes in to the middle (a lamb to
    // its mother) when it's next free, so the flock gathers over a few seconds, not in step.
    const { night, rain } = this.ctx.effects;
    const bedtime = night.value > 0.55, huddle = !bedtime && rain.value > 0.4;
    if (bedtime || huddle) {
      // (They gather on the flock's eldest ewe, wherever she stands: the flock's middle is as
      // often as not the number disc, where no sheep may stand.)
      const lead = this.sheep.find((o) => o.tile === s.tile && !o.lamb) ?? s;
      const near = Math.hypot(lead.x - s.x, lead.z - s.z);
      if (lead !== s && near > (bedtime ? 0.1 : 0.12)) {
        for (let k = 0; k < 24; k++) {
          const a = s.rnd.range(0, Math.PI * 2), r = s.rnd.range(0.05, 0.09);
          const x = lead.x + Math.cos(a) * r, z = lead.z + Math.sin(a) * r;
          if (!s.inside(x, z)) continue;
          // (A straight line that would cross the number disc goes round it: first to a point
          // part of the way round, then on from there when this sheep is next free.)
          s.target = roundTheDisc(s.x, s.z, x, z, s.inside) ?? { x, z };
          s.state = huddle && rain.value > 0.7 ? 'trot' : 'walk';
          s.timer = 10;
          return;
        }
      }
      s.state = bedtime ? 'rest' : 'look';
      s.timer = bedtime ? s.rnd.range(18, 34) : s.rnd.range(5, 10);
      return;
    }
    // Lambs keep close to the nearest adult; strays trot back to the flock.
    let anchor: { x: number; z: number } | null = null;
    if (s.lamb) {
      const mum = flock.filter((o) => !o.lamb).sort((a, b) => Math.hypot(a.x - s.x, a.z - s.z) - Math.hypot(b.x - s.x, b.z - s.z))[0];
      if (mum && Math.hypot(mum.x - s.x, mum.z - s.z) > 0.12) anchor = { x: mum.x, z: mum.z };
    } else if (far) anchor = { x: cx, z: cz };
    if (anchor || r < 0.42) {
      for (let k = 0; k < 24; k++) {
        const bx = anchor ? anchor.x : s.x + (cx - s.x) * 0.3;
        const bz = anchor ? anchor.z : s.z + (cz - s.z) * 0.3;
        const spread = anchor ? 0.1 : 0.4;
        const x = bx + s.rnd.range(-spread, spread);
        const z = bz + s.rnd.range(-spread, spread);
        if (s.inside(x, z)) {
          s.target = { x, z };
          s.state = anchor && (far || s.lamb) ? 'trot' : 'walk';
          s.timer = 10;
          return;
        }
      }
    }
    s.state = r < 0.78 ? 'graze' : r < 0.9 ? 'look' : 'rest';
    s.timer = s.state === 'rest' ? s.rnd.range(8, 16) : s.rnd.range(3, 8);
  }

  produce(hex: number) {
    const flock = this.sheep.filter((s) => s.tile.hex.id === hex);
    flock.forEach((s, i) => {
      this.ctx.animator.wait(i * 0.12).then(() => {
        s.hop = 1;
        s.hopAmp = 0.065;
        s.state = 'look';
        s.timer = 2;
        const p = s.root.position;
        for (let k = 0; k < 6; k++) {
          this.ctx.particles.soft.emit({
            x: p.x + (Math.random() - 0.5) * 0.05,
            y: p.y + 0.08,
            z: p.z + (Math.random() - 0.5) * 0.05,
            vx: (Math.random() - 0.5) * 0.15,
            vy: 0.25 + Math.random() * 0.2,
            vz: (Math.random() - 0.5) * 0.15,
            life: 1.2,
            size: 0.03 + Math.random() * 0.025,
            grow: 1.6,
            color: '#fffaf0',
            alpha: 0.9,
            drag: 2,
          });
        }
      });
    });
  }

  dispose() {
    // (Everything the island's life put on the board goes with it: see release.)
    release(this.ctx.group);
    this.disposables.forEach((d) => d.dispose());
    this.posts.forEach((p) => p.dispose());
    for (const b of this.batches) {
      if (!b) continue;
      b.body.dispose();
      b.head.dispose();
      b.legs.dispose();
    }
    this.batches = [];
    this.sheep = [];
  }
}

function pointInLoop(x: number, z: number, loop: { x: number; z: number }[], margin: number) {
  let inside = false;
  for (let i = 0, j = loop.length - 1; i < loop.length; j = i++) {
    const a = loop[i], b = loop[j];
    if (a.z > z !== b.z > z && x < ((b.x - a.x) * (z - a.z)) / (b.z - a.z) + a.x) inside = !inside;
  }
  if (!inside) return false;
  for (let i = 0; i < loop.length; i++) {
    const a = loop[i], b = loop[(i + 1) % loop.length];
    const dx = b.x - a.x, dz = b.z - a.z;
    const u = Math.max(0, Math.min(1, ((x - a.x) * dx + (z - a.z) * dz) / (dx * dx + dz * dz)));
    if (Math.hypot(x - (a.x + dx * u), z - (a.z + dz * u)) < margin) return false;
  }
  return true;
}


/**
 * Where a sheep heading from (x0, z0) to (x1, z1) should make for first, if the straight way runs
 * over the number disc in the field's middle: a point a third of the way round the disc on the
 * nearer side, at the sheep's own distance from it (or just outside the disc's clearing). Null when
 * the straight way is clear (or no such point is in the field).
 */
function roundTheDisc(x0: number, z0: number, x1: number, z1: number, inside: (x: number, z: number) => boolean): { x: number; z: number } | null {
  const R = TOKEN_CLEAR + 0.1;
  const dx = x1 - x0, dz = z1 - z0;
  const len2 = dx * dx + dz * dz || 1;
  const t = Math.max(0, Math.min(1, -(x0 * dx + z0 * dz) / len2));
  if (Math.hypot(x0 + dx * t, z0 + dz * t) >= R) return null;
  const a0 = Math.atan2(z0, x0), a1 = Math.atan2(z1, x1);
  let da = a1 - a0;
  while (da > Math.PI) da -= Math.PI * 2;
  while (da < -Math.PI) da += Math.PI * 2;
  const r = Math.max(R, Math.hypot(x0, z0));
  for (const step of [0.9, 0.6, 1.2]) {
    const a = a0 + Math.sign(da) * Math.min(Math.abs(da), step);
    const p = { x: Math.cos(a) * r, z: Math.sin(a) * r };
    if (inside(p.x, p.z)) return p;
  }
  return null;
}
