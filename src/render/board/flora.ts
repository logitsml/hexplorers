// Procedural vegetation and natural props. Geometry is built once per variant
// and instanced across the board. All sizes are in board units (hex radius = 1);
// geometry origins sit on the ground so instances can be dropped onto terrain.

import * as THREE from 'three/webgpu';
import { Noise, Rand } from '../util/noise';
import { MeshBuilder, compose, displace, smoothSphere, softenNormals, v3 } from './geom';
import { SURFACE } from './surfaces';

const col = (h: string) => new THREE.Color(h);
const tmpC = new THREE.Color();

/** Append a double-sided notched 3-lobed leaf sprig card at `(cx, cy, cz)` pointing outward along `dir`. */
function addLeafSprig(
  b: MeshBuilder,
  cx: number,
  cy: number,
  cz: number,
  dx: number,
  dy: number,
  dz: number,
  len: number,
  wid: number,
  tilt: number,
  baseCol: THREE.Color,
  tipCol: THREE.Color,
) {
  const dl = Math.hypot(dx, dy, dz) || 1;
  const fx = dx / dl, fy = dy / dl, fz = dz / dl;
  // Side vector perpendicular to forward and roughly horizontal, tilted by `tilt`.
  let sx = -fz, sy = 0, sz = fx;
  const sl = Math.hypot(sx, sz);
  if (sl < 1e-4) {
    sx = 1;
    sz = 0;
  } else {
    sx /= sl;
    sz /= sl;
  }
  // Up vector orthogonal to forward and side.
  const ux = sy * fz - sz * fy;
  const uy = sz * fx - sx * fz;
  const uz = sx * fy - sy * fx;
  const ct = Math.cos(tilt), st = Math.sin(tilt);
  const rx = sx * ct + ux * st, ry = sy * ct + uy * st, rz = sz * ct + uz * st;
  const nx = ux * ct - sx * st, ny = uy * ct - sy * st, nz = uz * ct - sz * st;

  const p0 = b.vertex(cx, cy, cz, baseCol, nx, ny, nz);
  const p1 = b.vertex(cx + fx * len * 0.42 + rx * wid, cy + fy * len * 0.42 + ry * wid + ny * wid * 0.14, cz + fz * len * 0.42 + rz * wid, baseCol.clone().lerp(tipCol, 0.55), nx, ny, nz);
  const p2 = b.vertex(cx + fx * len * 0.42 - rx * wid, cy + fy * len * 0.42 - ry * wid + ny * wid * 0.14, cz + fz * len * 0.42 - rz * wid, baseCol.clone().lerp(tipCol, 0.55), nx, ny, nz);
  const p3 = b.vertex(cx + fx * len * 0.78 + rx * wid * 0.55, cy + fy * len * 0.78 + ry * wid * 0.55, cz + fz * len * 0.78 + rz * wid * 0.55, tipCol, nx, ny, nz);
  const p4 = b.vertex(cx + fx * len * 0.78 - rx * wid * 0.55, cy + fy * len * 0.78 - ry * wid * 0.55, cz + fz * len * 0.78 - rz * wid * 0.55, tipCol, nx, ny, nz);
  const p5 = b.vertex(cx + fx * len, cy + fy * len - len * 0.1, cz + fz * len, tipCol, nx, ny, nz);
  b.tri(p0, p1, p2);
  b.quad(p1, p3, p4, p2);
  b.tri(p3, p5, p4);
  b.tri(p0, p2, p1);
  b.quad(p2, p4, p3, p1);
  b.tri(p3, p4, p5);
}

// ---------------------------------------------------------------------------
// Conifer: buttress-flared trunk + layered discrete overlapping needle bough sprays.
// ---------------------------------------------------------------------------

export function makePine(seed: number, noise: Noise): THREE.BufferGeometry {
  const r = new Rand(seed);
  const b = new MeshBuilder();
  const height = r.range(0.42, 0.52);
  const trunkR = 0.019;
  const bark = col('#624027');
  const barkDark = col('#402818');

  // Buttress-flared tapered trunk with slight natural lean.
  const segs = 8;
  const rings = 6;
  const leanX = r.range(-0.018, 0.018);
  const leanZ = r.range(-0.014, 0.014);
  for (let j = 0; j <= rings; j++) {
    const t = j / rings;
    const y = t * height * 0.8;
    const flare = Math.max(0, 1 - t * 4.2);
    const baseRad = trunkR * (1 - t * 0.74);
    for (let i = 0; i < segs; i++) {
      const a = (i / segs) * Math.PI * 2;
      const rootRidge = 1 + flare * flare * (0.28 + 0.24 * Math.cos(a * 4 + seed));
      const rad = baseRad * rootRidge;
      b.vertex(
        Math.cos(a) * rad + leanX * t,
        y,
        Math.sin(a) * rad + leanZ * t,
        tmpC.copy(barkDark).lerp(bark, (i % 2) * 0.45 + t * 0.35),
        Math.cos(a),
        0,
        Math.sin(a),
      );
    }
  }
  for (let j = 0; j < rings; j++)
    for (let i = 0; i < segs; i++) {
      const a = j * segs + i, a1 = j * segs + ((i + 1) % segs);
      const c = (j + 1) * segs + i, c1 = (j + 1) * segs + ((i + 1) % segs);
      b.quad(a, c, c1, a1);
    }

  // Discrete overlapping radial bough sprays: sunlit serrated needle fans letting light filter
  // between tiers instead of continuous umbrella cones.
  const tiers = 7 + r.int(2);
  const base = height * 0.16;
  const deep = col('#225525');
  const midG = col('#3a7d33');
  const tip = col('#8cc043');
  const tipWarm = col('#b4d252');
  const underCol = col('#1b421f');
  const segsB = 5;
  for (let k = 0; k < tiers; k++) {
    const t = k / (tiers - 1);
    const y0 = base + t * (height - base) * 0.85;
    const boughs = Math.max(4, Math.round(7 - t * 2.6)) + (k % 2);
    const outerR = (1 - t * 0.84) * 0.165 + 0.028;
    const phase = k * 2.39996 + r.range(-0.25, 0.25);
    const tx = leanX * (y0 / (height * 0.8));
    const tz = leanZ * (y0 / (height * 0.8));
    for (let bi = 0; bi < boughs; bi++) {
      const a = phase + (bi / boughs) * Math.PI * 2 + r.range(-0.18, 0.18);
      const len = outerR * r.range(0.84, 1.18);
      const halfW = len * (0.42 + (1 - t) * 0.14);
      const droop = len * (0.52 - t * 0.14);
      const lift = len * (0.26 + t * 0.12);
      const dx = Math.cos(a), dz = Math.sin(a);
      const px = -dz, pz = dx;
      const roll = r.range(-0.16, 0.16);
      const rowC: number[] = [];
      const rowL: number[] = [];
      const rowR: number[] = [];
      const rowU: number[] = [];
      for (let s = 0; s <= segsB; s++) {
        const u = s / segsB;
        const dist = len * u;
        const nJit = noise.noise2(a * 3 + u * 4 + k, seed) * 0.008 * u;
        // Serrated needle sub-branch outline: wider at alternate steps, tapering cleanly to tip.
        const serrate = s === 0 ? 0.24 : s === segsB ? 0.02 : (s % 2 === 1 ? 1.08 : 0.74) * Math.sin(u * Math.PI * 0.92 + 0.12);
        const w = halfW * serrate;
        const archY = y0 + lift * (1 - u) - droop * u * u + nJit;
        const cx = tx + dx * dist, cz = tz + dz * dist;
        const edgeDip = w * 0.34;
        tmpC.copy(deep).lerp(midG, Math.min(1, u * 1.15)).lerp(u > 0.72 ? tipWarm : tip, Math.max(0, u - 0.45) * 1.45 * (0.65 + t * 0.45));
        const spineC = tmpC.clone().multiplyScalar(0.92 + 0.08 * u);
        rowC.push(b.vertex(cx, archY + w * 0.12, cz, spineC));
        rowL.push(b.vertex(cx + px * w, archY - edgeDip + roll * w, cz + pz * w, tmpC));
        rowR.push(b.vertex(cx - px * w, archY - edgeDip - roll * w, cz - pz * w, tmpC));
        rowU.push(b.vertex(cx, archY - w * 0.18 - 0.004 * (1 - u), cz, underCol));
      }
      for (let s = 0; s < segsB; s++) {
        // Upper cambered bough needle surface.
        b.quad(rowC[s], rowL[s], rowL[s + 1], rowC[s + 1]);
        b.quad(rowC[s], rowC[s + 1], rowR[s + 1], rowR[s]);
        // Shaded underside volume so trees look solid from low camera angles.
        b.quad(rowL[s], rowU[s], rowU[s + 1], rowL[s + 1]);
        b.quad(rowU[s], rowR[s], rowR[s + 1], rowU[s + 1]);
      }
    }
  }

  // Compact feathered pine crown tip blending naturally out of the top bough whorl.
  const topY = height * 1.01;
  const cxTop = leanX * 0.95, czTop = leanZ * 0.95;
  const spire = new THREE.ConeGeometry(0.015, 0.055, 6);
  b.addGeometry(spire, compose(cxTop, topY - 0.028, czTop), (_x, y, _z, o) => o.copy(midG).lerp(tip, Math.max(0, (y - (topY - 0.055)) / 0.055) * 0.7));
  spire.dispose();
  for (let w = 0; w < 2; w++) {
    const wy = topY - 0.05 + w * 0.02;
    const wl = 0.028 - w * 0.008;
    const count = 5 - w;
    for (let i = 0; i < count; i++) {
      const a = (i / count) * Math.PI * 2 + w * 1.1;
      addLeafSprig(b, cxTop, wy, czTop, Math.cos(a), 0.35 + w * 0.25, Math.sin(a), wl, wl * 0.42, 0.15, deep.clone().lerp(midG, 0.6), tip);
    }
  }

  const g = b.build(true);
  // Each pine lights as a unified soft volumetric conifer with layered bough depth.
  softenNormals(g, (_x, y) => v3(leanX * 0.5, Math.min(y, height * 0.9) - 0.08, leanZ * 0.5), 0.65);
  return g;
}

// ---------------------------------------------------------------------------
// Broadleaf: gnarled root-flared trunk, forked boughs, pillows & protruding leaf sprigs.
// ---------------------------------------------------------------------------

export function makeBroadleaf(seed: number, noise: Noise, opts: { birch?: boolean } = {}): THREE.BufferGeometry {
  const r = new Rand(seed);
  const b = new MeshBuilder();
  const h = r.range(0.3, 0.38);
  const bark = opts.birch ? col('#eae4d5') : col('#6e4d32');
  const barkDark = opts.birch ? col('#4a4440') : col('#49321f');
  const leanZ = r.range(-0.07, 0.07);

  // Buttress-flared slightly gnarled trunk.
  const trunk = new THREE.CylinderGeometry(0.012, 0.026, h * 0.62, 8, 4, true);
  const tp = trunk.getAttribute('position');
  for (let i = 0; i < tp.count; i++) {
    const x = tp.getX(i), y = tp.getY(i), z = tp.getZ(i);
    const t = (y + h * 0.31) / (h * 0.62);
    const flare = Math.max(0, 1 - t * 3.8);
    const a = Math.atan2(z, x);
    const k = 1 + flare * flare * (0.22 + 0.2 * Math.cos(a * 4 + seed)) + noise.noise3(x * 70, y * 24 + seed, z * 70) * 0.08;
    tp.setXYZ(i, x * k, y, z * k);
  }
  trunk.computeVertexNormals();
  b.addGeometry(trunk, compose(0, h * 0.31, 0, 0, 0, leanZ), (x, y, z, out) => {
    out.copy(bark);
    if (opts.birch && noise.noise2(y * 60, Math.atan2(z, x) * 2) > 0.44) out.copy(barkDark);
    else out.lerp(barkDark, 0.2 + Math.max(0, 1 - y * 8) * 0.18);
  });
  trunk.dispose();

  // Three primary forked boughs growing outward and upward from the trunk crown into the canopy
  // (negative rz leans +y toward +x, which ry = -a maps radially outward along (cos a, sin a)).
  for (let i = 0; i < 3; i++) {
    const a = (i / 3) * Math.PI * 2 + r.range(-0.35, 0.35);
    const br = new THREE.CylinderGeometry(0.006, 0.0105, 0.1, 5, 1, true);
    b.addGeometry(br, compose(Math.cos(a) * 0.028, h * 0.6, Math.sin(a) * 0.028, 0, -a, -0.68), bark);
    br.dispose();
    const forkA = a + (i % 2 ? 0.55 : -0.55);
    const sub = new THREE.CylinderGeometry(0.0038, 0.006, 0.068, 5, 1, true);
    b.addGeometry(sub, compose(Math.cos(a) * 0.056 + Math.cos(forkA) * 0.015, h * 0.72, Math.sin(a) * 0.056 + Math.sin(forkA) * 0.015, 0, -forkA, -0.5), barkDark);
    sub.dispose();
  }

  // Lush inner canopy pillows (detail=1 organic forms) + outer notched leaf sprigs breaking the
  // silhouette into natural dappled foliage (less blobby AND ~55% fewer triangles than detail=2!).
  const leafA = opts.birch ? col('#a6cc4c') : col('#5a9e2c');
  const leafB = opts.birch ? col('#e1ea76') : col('#a6d44c');
  const leafDeep = col('#2f6420');
  const clumps = 10 + r.int(4);
  const center = v3(0, h * 0.82, 0);
  const shadeLeaf = (x: number, y: number, z: number, out: THREE.Color) => {
    const top = THREE.MathUtils.clamp((y - center.y + 0.1) / 0.22, 0, 1);
    const outward = THREE.MathUtils.clamp(Math.hypot(x, z) / 0.17, 0, 1);
    out.copy(leafDeep).lerp(leafA, 0.32 + outward * 0.42).lerp(leafB, top * 0.68 * (0.62 + 0.38 * noise.noise2(x * 40, z * 40)));
  };
  for (let i = 0; i < clumps; i++) {
    const u = r.range(0, Math.PI * 2);
    const v = r.range(-0.32, 0.96);
    const rr = r.range(0.056, 0.098);
    const cx = Math.cos(u) * Math.sqrt(1 - v * v) * 0.092;
    const cz = Math.sin(u) * Math.sqrt(1 - v * v) * 0.092;
    const cy = center.y + v * 0.068;
    const sph = smoothSphere(rr, 1);
    sph.scale(1.12, 0.82, 1.05);
    displace(sph, (x, y, z) => noise.noise3(x * 34 + i, y * 34 + seed, z * 34) * rr * 0.32);
    b.addGeometry(sph, compose(cx, cy, cz, r.range(-0.4, 0.4), r.range(0, 6.28), r.range(-0.4, 0.4)), shadeLeaf);
    sph.dispose();
  }
  // 32 protruding notched outer leaf-sprig cards so the crown rim reads as real leaves, not spheres.
  const sprigs = 32;
  for (let i = 0; i < sprigs; i++) {
    const u = (i + 0.5) / sprigs;
    const th = Math.acos(1 - 1.65 * u);
    const ph = i * 2.39996 + seed;
    const dx = Math.cos(ph) * Math.sin(th);
    const dy = Math.cos(th) * 0.72 + 0.12;
    const dz = Math.sin(ph) * Math.sin(th);
    const rad = r.range(0.09, 0.14);
    const sx = dx * rad, sy = center.y + dy * rad * 0.78, sz = dz * rad;
    const baseC = new THREE.Color();
    const tipC = new THREE.Color();
    shadeLeaf(sx, sy, sz, baseC);
    tipC.copy(baseC).lerp(leafB, 0.36);
    addLeafSprig(b, sx, sy, sz, dx, dy, dz, r.range(0.044, 0.064), r.range(0.02, 0.029), r.range(-0.6, 0.6), baseC, tipC);
  }
  const g = b.build(false);
  softenNormals(g, (_x, y) => (y > h * 0.55 ? center : v3(0, y, 0)), 0.72);
  return g;
}

// ---------------------------------------------------------------------------
// Undergrowth
// ---------------------------------------------------------------------------

export function makeBush(seed: number, noise: Noise, flowering = false): THREE.BufferGeometry {
  const r = new Rand(seed);
  const b = new MeshBuilder();
  const leaf = col('#3b7624');
  const light = col('#89bc49');
  const bloomCol = col(r.pick(['#f5a7c5', '#fff2ba', '#cba9f4']));
  const heartCol = col('#ffd54a');
  const n = 5 + r.int(2);
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2 + r.range(-0.35, 0.35);
    const rr = r.range(0.032, 0.05);
    const sph = smoothSphere(rr, 1);
    sph.scale(1.12, 0.85, 1.04);
    displace(sph, (x, y, z) => noise.noise3(x * 55 + i, y * 55, z * 55 + seed) * rr * 0.32);
    b.addGeometry(sph, compose(Math.cos(a) * 0.032, rr * 0.72 + r.range(0, 0.018), Math.sin(a) * 0.032), (_x, y, _z, out) => {
      out.copy(leaf).lerp(light, THREE.MathUtils.clamp(y / 0.088, 0, 1));
    });
    sph.dispose();
  }
  // Protruding leafy sprigs round the outer bush rim.
  for (let i = 0; i < 12; i++) {
    const a = (i / 12) * Math.PI * 2 + r.range(-0.2, 0.2);
    const y = r.range(0.024, 0.068);
    const rad = r.range(0.04, 0.064);
    addLeafSprig(b, Math.cos(a) * rad, y, Math.sin(a) * rad, Math.cos(a), r.range(0.15, 0.6), Math.sin(a), r.range(0.024, 0.034), 0.011, r.range(-0.5, 0.5), leaf, light);
  }
  // Real 3D 5-petal cupped blossoms on flowering shrubs.
  if (flowering) {
    for (let f = 0; f < 8; f++) {
      const a = (f / 8) * Math.PI * 2 + r.range(-0.25, 0.25);
      const rad = r.range(0.018, 0.062);
      const fx = Math.cos(a) * rad, fz = Math.sin(a) * rad;
      const fy = r.range(0.048, 0.085) - rad * 0.25;
      const heart = b.vertex(fx, fy + 0.0022, fz, heartCol);
      const pr = r.range(0.007, 0.01);
      const ring: number[] = [];
      for (let k = 0; k < 10; k++) {
        const pa = (k / 10) * Math.PI * 2 + f;
        const rr = k % 2 === 0 ? pr : pr * 0.42;
        const cup = k % 2 === 0 ? 0.0032 : 0.0008;
        ring.push(b.vertex(fx + Math.cos(pa) * rr, fy + cup, fz + Math.sin(pa) * rr, bloomCol));
      }
      for (let k = 0; k < 10; k++) {
        b.tri(heart, ring[(k + 1) % 10], ring[k]);
        b.tri(heart, ring[k], ring[(k + 1) % 10]);
      }
    }
  }
  const g = b.build(false);
  softenNormals(g, v3(0, 0.02, 0), 0.68);
  return g;
}

/** A tuft of curved grass blades. */
export function makeGrassTuft(seed: number, opts: { blades?: number; height?: number; dry?: boolean; lush?: boolean } = {}): THREE.BufferGeometry {
  const r = new Rand(seed);
  const b = new MeshBuilder();
  const blades = opts.blades ?? 7;
  const H = opts.height ?? 0.06;
  const root = opts.dry ? col('#7d7a3a') : col('#3f7a22');
  const tipC = opts.dry ? col('#d8c77a') : opts.lush ? col('#b4e05a') : col('#9ccc4c');
  for (let k = 0; k < blades; k++) {
    const a = r.range(0, Math.PI * 2);
    const lean = r.range(0.15, 0.6);
    const h = H * r.range(0.6, 1.15);
    const w = 0.0055 * r.range(0.7, 1.2);
    const ox = r.range(-0.012, 0.012), oz = r.range(-0.012, 0.012);
    const dx = Math.cos(a), dz = Math.sin(a);
    const px = -dz, pz = dx;
    const segs = 4;
    const left: number[] = [];
    const right: number[] = [];
    for (let s = 0; s <= segs; s++) {
      const t = s / segs;
      const bend = lean * t * t * h;
      const y = h * t;
      const ww = w * (1 - t * 0.92);
      tmpC.copy(root).lerp(tipC, t);
      const cx = ox + dx * bend, cz = oz + dz * bend;
      left.push(b.vertex(cx + px * ww, y, cz + pz * ww, tmpC, dx * 0.3, 1, dz * 0.3));
      right.push(b.vertex(cx - px * ww, y, cz - pz * ww, tmpC, dx * 0.3, 1, dz * 0.3));
    }
    for (let s = 0; s < segs; s++) {
      b.quad(left[s], right[s], right[s + 1], left[s + 1]);
      b.quad(right[s], left[s], left[s + 1], right[s + 1]);
    }
  }
  return b.build(false);
}

/** Fern: radial fronds made of tapered, arching strips with leaflet notches. */
export function makeFern(seed: number): THREE.BufferGeometry {
  const r = new Rand(seed);
  const b = new MeshBuilder();
  const fronds = 6 + r.int(4);
  const dark = col('#2f6420');
  const light = col('#7db23c');
  for (let f = 0; f < fronds; f++) {
    const a = (f / fronds) * Math.PI * 2 + r.range(-0.2, 0.2);
    const len = r.range(0.07, 0.1);
    const dx = Math.cos(a), dz = Math.sin(a);
    const px = -dz, pz = dx;
    const segs = 7;
    const rowsL: number[] = [];
    const rowsC: number[] = [];
    const rowsR: number[] = [];
    for (let s = 0; s <= segs; s++) {
      const t = s / segs;
      const d = len * t;
      const y = Math.sin(t * Math.PI * 0.85) * len * 0.45;
      const notch = s % 2 === 0 ? 1 : 0.55;
      const w = 0.016 * Math.sin(t * Math.PI) * notch + 0.001;
      tmpC.copy(dark).lerp(light, t);
      rowsC.push(b.vertex(dx * d, y + 0.004, dz * d, tmpC));
      rowsL.push(b.vertex(dx * d + px * w, y - w * 0.5, dz * d + pz * w, tmpC));
      rowsR.push(b.vertex(dx * d - px * w, y - w * 0.5, dz * d - pz * w, tmpC));
    }
    for (let s = 0; s < segs; s++) {
      b.quad(rowsC[s], rowsL[s], rowsL[s + 1], rowsC[s + 1]);
      b.quad(rowsC[s], rowsC[s + 1], rowsR[s + 1], rowsR[s]);
      b.quad(rowsL[s], rowsC[s], rowsC[s + 1], rowsL[s + 1]);
      b.quad(rowsR[s + 1], rowsC[s + 1], rowsC[s], rowsR[s]);
    }
  }
  const g = b.build(true);
  softenNormals(g, v3(0, -0.02, 0), 0.5);
  return g;
}

/** A clump of meadow wildflowers: curved green stems, basal leaves and 3D cupped white petals (tinted per instance via petalMask). */
export function makeFlowerClump(seed: number): THREE.BufferGeometry {
  const r = new Rand(seed);
  const b = new MeshBuilder();
  const stem = col('#458225');
  const stemTip = col('#5d9a34');
  const petal = col('#ffffff');
  const heart = col('#ffda4e');
  const n = 4 + r.int(3);
  for (let i = 0; i < n; i++) {
    const x = r.range(-0.026, 0.026), z = r.range(-0.026, 0.026);
    const h = r.range(0.026, 0.052);
    const lx = r.range(-0.007, 0.007), lz = r.range(-0.007, 0.007);
    // Gracefully curved 3-segment green stem.
    const L: number[] = [], R: number[] = [];
    for (let s = 0; s <= 3; s++) {
      const t = s / 3;
      const sx = x + lx * t * t, sz = z + lz * t * t;
      const w = 0.0014 * (1 - t * 0.3);
      tmpC.copy(stem).lerp(stemTip, t);
      L.push(b.vertex(sx - w, h * t, sz, tmpC));
      R.push(b.vertex(sx + w, h * t, sz, tmpC));
    }
    for (let s = 0; s < 3; s++) {
      b.quad(L[s], R[s], R[s + 1], L[s + 1]);
      b.quad(R[s], L[s], L[s + 1], R[s + 1]);
    }
    // Small curved basal leaf off the stem.
    const la = r.range(0, Math.PI * 2);
    const l0 = b.vertex(x, h * 0.25, z, stem);
    const l1 = b.vertex(x + Math.cos(la) * 0.011, h * 0.4, z + Math.sin(la) * 0.011, stemTip);
    const l2 = b.vertex(x + Math.cos(la + 0.5) * 0.004, h * 0.34, z + Math.sin(la + 0.5) * 0.004, stem);
    b.tri(l0, l1, l2);
    b.tri(l0, l2, l1);
    // 3D cupped 5-petal blossom tilting gently along its stem bend.
    const bx = x + lx, bz = z + lz;
    const c = b.vertex(bx, h + 0.0024, bz, heart);
    const ring: number[] = [];
    const pr = r.range(0.0075, 0.0115);
    const tiltX = lx * 28, tiltZ = lz * 28;
    for (let k = 0; k < 10; k++) {
      const a = (k / 10) * Math.PI * 2 + i;
      const rr = k % 2 === 0 ? pr : pr * 0.42;
      const ox = Math.cos(a) * rr, oz = Math.sin(a) * rr;
      const cup = k % 2 === 0 ? 0.0038 : 0.0012;
      ring.push(b.vertex(bx + ox, h + cup - ox * tiltX - oz * tiltZ, bz + oz, petal));
    }
    for (let k = 0; k < 10; k++) {
      b.tri(c, ring[(k + 1) % 10], ring[k]);
      b.tri(c, ring[k], ring[(k + 1) % 10]);
    }
  }
  return b.build(false);
}

/** Ripe wheat stalk clump: arched stems, leaves and heavy nodding bearded ears. */
export function makeWheatClump(seed: number): THREE.BufferGeometry {
  const r = new Rand(seed);
  const b = new MeshBuilder();
  const stemC = col('#bc9036');
  const stemLow = col('#7d8a32');
  const ear = col('#e2b24f');
  const earTip = col('#f5d680');
  const n = 4 + r.int(3);
  for (let i = 0; i < n; i++) {
    const x = r.range(-0.018, 0.018), z = r.range(-0.018, 0.018);
    const h = r.range(0.1, 0.13);
    const leanA = r.range(0, Math.PI * 2);
    const leanMag = r.range(0.012, 0.022);
    const lx = Math.cos(leanA) * leanMag, lz = Math.sin(leanA) * leanMag;
    const px = -Math.sin(leanA), pz = Math.cos(leanA);
    const segs = 3;
    const L: number[] = [], R: number[] = [];
    for (let s = 0; s <= segs; s++) {
      const t = s / segs;
      tmpC.copy(stemLow).lerp(stemC, t);
      const sx = x + lx * t * t, sz = z + lz * t * t;
      L.push(b.vertex(sx - px * 0.0014, h * t, sz - pz * 0.0014, tmpC));
      R.push(b.vertex(sx + px * 0.0014, h * t, sz + pz * 0.0014, tmpC));
    }
    for (let s = 0; s < segs; s++) {
      b.quad(L[s], R[s], R[s + 1], L[s + 1]);
      b.quad(R[s], L[s], L[s + 1], R[s + 1]);
    }
    // Gracefully bowed nodding ear heavy with ripe golden grain.
    const ex = x + lx, ey = h, ez = z + lz;
    const kernels = 7;
    let tipX = ex, tipY = ey + 0.036, tipZ = ez;
    for (let k = 0; k < kernels; k++) {
      const t = k / kernels;
      const bow = t * t * 0.014;
      const kx = ex + Math.cos(leanA) * bow;
      const ky = ey + t * 0.038 - t * t * 0.006;
      const kz = ez + Math.sin(leanA) * bow;
      tipX = kx;
      tipY = ky + 0.006;
      tipZ = kz;
      const kw = 0.0056 * (1 - t * 0.52);
      for (const side of [-1, 1]) {
        const cx = kx + px * side * kw * 0.6;
        const cz = kz + pz * side * kw * 0.6;
        tmpC.copy(ear).lerp(earTip, t);
        const a0 = b.vertex(cx - Math.cos(leanA) * kw * 0.5, ky, cz - Math.sin(leanA) * kw * 0.5, tmpC, px * side, 0.3, pz * side);
        const a1 = b.vertex(cx + px * side * kw * 0.78, ky + 0.004, cz + pz * side * kw * 0.78, tmpC, px * side, 0.3, pz * side);
        const a2 = b.vertex(cx + Math.cos(leanA) * kw * 0.5, ky + 0.009, cz + Math.sin(leanA) * kw * 0.5, tmpC, px * side, 0.3, pz * side);
        const a3 = b.vertex(cx - px * side * kw * 0.4, ky + 0.004, cz - pz * side * kw * 0.4, tmpC, -px * side, 0.3, -pz * side);
        b.quad(a0, a1, a2, a3);
        b.quad(a3, a2, a1, a0);
      }
    }
    // Awns (beard) following the nodding curve.
    const aw0 = b.vertex(tipX - px * 0.0006, tipY, tipZ - pz * 0.0006, earTip);
    const aw1 = b.vertex(tipX + px * 0.0006, tipY, tipZ + pz * 0.0006, earTip);
    const aw2 = b.vertex(tipX + Math.cos(leanA) * 0.012, tipY + 0.022, tipZ + Math.sin(leanA) * 0.012, earTip);
    b.tri(aw0, aw1, aw2);
    b.tri(aw1, aw0, aw2);
    // Two slender arching blade leaves per stalk.
    for (let lf = 0; lf < 2; lf++) {
      const la = leanA + (lf === 0 ? 1.8 : -2.1) + r.range(-0.3, 0.3);
      const yBase = h * (0.28 + lf * 0.2);
      const l0 = b.vertex(x + lx * 0.2, yBase, z + lz * 0.2, stemLow);
      const l1 = b.vertex(x + Math.cos(la) * 0.032, yBase + 0.014, z + Math.sin(la) * 0.032, stemC);
      const l2 = b.vertex(x + Math.cos(la + 0.25) * 0.01, yBase + 0.01, z + Math.sin(la + 0.25) * 0.01, stemLow);
      b.tri(l0, l1, l2);
      b.tri(l0, l2, l1);
    }
  }
  return b.build(false);
}

// ---------------------------------------------------------------------------
// Rocks: planar-cleaved fractured granite/sandstone crags (detail 3 = 1,280 tris vs old 5,120).
// ---------------------------------------------------------------------------

export function makeRock(
  seed: number,
  noise: Noise,
  opts: { flat?: number; color?: string; jagged?: number; detail?: number } = {},
): THREE.BufferGeometry {
  const r = new Rand(seed);
  // Detail 3 (1,280 tris) for hero/shore crags and detail 2 (320 tris) for scree/pebbles:
  // saves 75–94% triangles vs smoothSphere(1, 4) while producing crisp cleaved rock faces.
  const g = smoothSphere(1, opts.detail ?? 3);
  const sx = r.range(0.84, 1.32), sy = r.range(0.56, 0.88) * (opts.flat ?? 1), sz = r.range(0.82, 1.24);
  g.scale(sx, sy, sz);

  // 6 tilted fracture cleavage planes shear blobby spheres into natural split stone facets.
  const jag = opts.jagged ?? 1;
  const planes: [number, number, number, number][] = [];
  for (let k = 0; k < 6; k++) {
    const a = (k / 6) * Math.PI * 2 + r.range(-0.35, 0.35);
    const tilt = r.range(0.25, 0.92);
    const nx = Math.cos(a) * Math.sin(tilt);
    const ny = Math.cos(tilt);
    const nz = Math.sin(a) * Math.sin(tilt);
    planes.push([nx, ny, nz, r.range(0.52, 0.82) * Math.min(sx, sz)]);
  }
  const p = g.getAttribute('position');
  for (let i = 0; i < p.count; i++) {
    let x = p.getX(i), y = p.getY(i), z = p.getZ(i);
    // Soft-clip against each fracture plane so natural angular ridges emerge without tearing.
    for (const [nx, ny, nz, d] of planes) {
      const over = x * nx + y * ny + z * nz - d;
      if (over > 0) {
        const cut = over * (0.42 + 0.16 * Math.min(1.5, jag));
        x -= nx * cut;
        y -= ny * cut;
        z -= nz * cut;
      }
    }
    const f = noise.fbm2(x * 1.9 + seed, z * 1.9 + y * 1.4, 3) * 0.16 * jag + noise.noise3(x * 5.2, y * 5.2 + seed, z * 5.2) * 0.045 * jag;
    const len = Math.hypot(x, y, z) || 1;
    x += (x / len) * f;
    y += (y / len) * f;
    z += (z / len) * f;
    // Flatten the bottom so the crag beds solidly into the terrain.
    if (y < -0.14) y = -0.14 + (y + 0.14) * 0.18;
    p.setXYZ(i, x, y + 0.12, z);
  }
  g.computeVertexNormals();
  const base = col(opts.color ?? '#8d8a8f');
  const dark = col('#524f57');
  const ridge = base.clone().offsetHSL(0, -0.02, 0.08);
  const nAttr = g.getAttribute('normal');
  const colors: number[] = [];
  for (let i = 0; i < p.count; i++) {
    const px = p.getX(i), py = p.getY(i), pz = p.getZ(i);
    const n = noise.noise3(px * 3.2 + seed, py * 3.2, pz * 3.2) * 0.5 + 0.5;
    const up = Math.max(0, nAttr.getY(i));
    tmpC.copy(dark).lerp(base, 0.42 + n * 0.45).lerp(ridge, up * 0.24);
    colors.push(tmpC.r, tmpC.g, tmpC.b);
  }
  g.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  g.computeBoundingSphere();
  return g;
}

// ---------------------------------------------------------------------------
// Small props
// ---------------------------------------------------------------------------

export function makeMushrooms(seed: number): THREE.BufferGeometry {
  const r = new Rand(seed);
  const b = new MeshBuilder();
  const n = 2 + r.int(3);
  for (let i = 0; i < n; i++) {
    const x = r.range(-0.022, 0.022), z = r.range(-0.022, 0.022);
    const h = r.range(0.013, 0.024);
    const leanX = r.range(-0.14, 0.14), leanZ = r.range(-0.14, 0.14);
    const capR = r.range(0.0075, 0.0105);
    const stem = new THREE.CylinderGeometry(0.0022, 0.0036, h, 6, 1);
    b.addGeometry(stem, compose(x, h / 2, z, leanX, 0, leanZ), col('#f2ead8'));
    stem.dispose();
    const topX = x - Math.sin(leanZ) * h * 0.45;
    const topZ = z + Math.sin(leanX) * h * 0.45;
    // Pale fluted gill disc under the cap.
    const gills = new THREE.CircleGeometry(capR * 0.94, 10);
    b.addGeometry(gills, compose(topX, h - 0.0012, topZ, Math.PI / 2 + leanX, 0, leanZ), col('#e4d5ba'));
    gills.dispose();
    const cap = new THREE.SphereGeometry(capR, 10, 6, 0, Math.PI * 2, 0, Math.PI / 2);
    b.addGeometry(cap, compose(topX, h - 0.0012, topZ, leanX, 0, leanZ, 1, 0.68, 1), col('#cc3822'));
    cap.dispose();
    // 3D cream cap warts for storybook woodland charm.
    for (let w = 0; w < 5; w++) {
      const wa = (w / 5) * Math.PI * 2 + i * 1.4;
      const el = w === 0 ? 0.25 : 0.72;
      const wr = capR * Math.sin(el);
      const wy = Math.cos(el) * capR * 0.68;
      const wart = smoothSphere(capR * 0.16, 0);
      b.addGeometry(wart, compose(topX + Math.cos(wa) * wr, h - 0.0005 + wy, topZ + Math.sin(wa) * wr, 0, 0, 0, 1, 0.55, 1), col('#fff7ea'));
      wart.dispose();
    }
  }
  return b.build(false);
}

export function makeLogPile(seed: number): THREE.BufferGeometry {
  const r = new Rand(seed);
  const b = new MeshBuilder();
  b.surfaceId = SURFACE.timber;
  const bark = col('#7c5737');
  const barkDark = col('#5d3f26');
  const end = col('#e8c080');
  const heart = col('#c69252');
  const rowsCount = [3, 2, 1];
  rowsCount.forEach((count, row) => {
    for (let i = 0; i < count; i++) {
      const rad = 0.013;
      const len = 0.092 + r.range(-0.01, 0.01);
      const log = new THREE.CylinderGeometry(rad, rad * 1.03, len, 10, 1, false);
      const x = (i - (count - 1) / 2) * rad * 2.05;
      const y = rad + row * rad * 1.75;
      const oz = r.range(-0.006, 0.006);
      b.addGeometry(log, compose(x, y, oz, Math.PI / 2, 0, 0), (cx, cy, cz, out) => {
        if (Math.abs(cz - oz) > len / 2 - 0.0006) {
          const rd = Math.hypot(cx - x, cy - y) / rad;
          const ring = Math.sin(rd * 16) * 0.5 + 0.5;
          out.copy(heart).lerp(end, 0.45 + ring * 0.55);
        } else {
          out.copy(barkDark).lerp(bark, 0.5 + 0.5 * Math.sin(Math.atan2(cy - y, cx - x) * 5 + i));
        }
      });
      log.dispose();
    }
  });
  return b.build(false);
}

export function makeStump(seed: number): THREE.BufferGeometry {
  const r = new Rand(seed);
  const b = new MeshBuilder();
  b.surfaceId = SURFACE.timber;
  const h = r.range(0.026, 0.036);
  const st = new THREE.CylinderGeometry(0.022, 0.033, h, 12, 2);
  const sp = st.getAttribute('position');
  for (let i = 0; i < sp.count; i++) {
    const x = sp.getX(i), y = sp.getY(i), z = sp.getZ(i);
    if (y < h * 0.1) {
      const a = Math.atan2(z, x);
      const flare = 1 + (0.14 + 0.12 * Math.cos(a * 5 + seed)) * (1 - (y + h / 2) / h);
      sp.setXYZ(i, x * flare, y, z * flare);
    }
  }
  st.computeVertexNormals();
  const heart = col('#c69150'), sap = col('#e8c284'), bark = col('#6c4b2e');
  b.addGeometry(st, compose(0, h / 2, 0), (x, y, z, out) => {
    if (y > h - 0.0008) {
      const rd = Math.hypot(x, z) / 0.022;
      const ring = Math.sin(rd * 18) * 0.5 + 0.5;
      out.copy(heart).lerp(sap, 0.4 + ring * 0.6);
    } else {
      out.copy(bark);
    }
  });
  st.dispose();
  return b.build(false);
}

/** Ribbed cactus limb: a cylinder with rounded top, fluted into vertical ribs (2× segs per rib). */
function cactusLimb(b: MeshBuilder, r: number, h: number, m: THREE.Matrix4, base: THREE.Color, ribs = 10) {
  const g = new THREE.CylinderGeometry(r, r * 1.05, h, ribs * 2, Math.max(6, Math.round(h / 0.01)), true);
  g.translate(0, h / 2, 0);
  const cap = new THREE.SphereGeometry(r, ribs * 2, 5, 0, Math.PI * 2, 0, Math.PI / 2);
  cap.translate(0, h, 0);
  for (const geo of [g, cap]) {
    const p = geo.getAttribute('position');
    for (let i = 0; i < p.count; i++) {
      const x = p.getX(i), z = p.getZ(i);
      const a = Math.atan2(z, x);
      const k = 1 + 0.18 * Math.pow(Math.abs(Math.cos(a * ribs * 0.5)), 0.6) - 0.09;
      p.setX(i, x * k);
      p.setZ(i, z * k);
    }
    geo.computeVertexNormals();
    const c = new THREE.Color();
    b.addGeometry(geo, m, (x, y, z, out) => {
      out.copy(base);
      const a = Math.atan2(z - m.elements[14], x - m.elements[12]);
      const crest = Math.cos(a * ribs);
      out.multiplyScalar(0.8 + crest * 0.2);
      out.lerp(c.set('#8aa866'), Math.max(0, Math.sin(a * 23 + y * 40)) * 0.12);
      if (y - m.elements[13] < 0.015) out.lerp(c.set('#9a8a5c'), 0.35);
    });
    geo.dispose();
  }
  // Areoles along each rib crest, each with a small fan of pale spines pointing outward.
  const spine = new THREE.ConeGeometry(0.0007, 0.0072, 3, 1, true);
  spine.translate(0, 0.0036, 0);
  const pos = new THREE.Vector3(), q = new THREE.Quaternion(), e = new THREE.Euler(), one = new THREE.Vector3(1, 1, 1);
  const pale = new THREE.Color('#efe3bf');
  for (let k = 0; k < ribs; k++) {
    const a = (k / ribs) * Math.PI * 2;
    const rr = r * 1.1;
    for (let y = 0.014; y < h - 0.004; y += 0.016) {
      for (let n = 0; n < 2; n++) {
        pos.set(Math.cos(a) * rr, y + (k % 2) * 0.008, Math.sin(a) * rr);
        e.set((n - 0.5) * 0.55, -a, -Math.PI / 2 + (n - 0.5) * 0.4, 'YXZ');
        q.setFromEuler(e);
        const local = new THREE.Matrix4().compose(pos, q, one);
        b.addGeometry(spine, m.clone().multiply(local), pale);
      }
    }
  }
  spine.dispose();
}

/** Add a continuous 6-ring curved fluted saguaro elbow turning smoothly outward then straight up. */
function cactusElbow(b: MeshBuilder, ox: number, oy: number, oz: number, ang: number, reach: number, r: number, base: THREE.Color, ribs = 8) {
  const ca = Math.cos(ang), sa = Math.sin(ang);
  const rings = 6;
  const segs = ribs * 2;
  const grid: number[][] = [];
  for (let j = 0; j <= rings; j++) {
    const t = j / rings;
    const th = t * (Math.PI / 2);
    // Curve sweeps outward by `reach` and rises by `reach * 0.72` into vertical alignment.
    const cx = ox + ca * Math.sin(th) * reach;
    const cy = oy + (1 - Math.cos(th)) * reach * 0.72;
    const cz = oz + sa * Math.sin(th) * reach;
    // Tangent along curve: (ca * cos(th), sin(th) * 0.72, sa * cos(th))
    let tx = ca * Math.cos(th), ty = Math.sin(th) * 0.72, tz = sa * Math.cos(th);
    const tl = Math.hypot(tx, ty, tz) || 1;
    tx /= tl;
    ty /= tl;
    tz /= tl;
    // Frame normal in vertical plane and binormal horizontally across.
    const bx = -sa, bz = ca;
    const nx = -ty * ca, ny = tx * ca + tz * sa, nz = -ty * sa;
    const row: number[] = [];
    for (let i = 0; i < segs; i++) {
      const a = (i / segs) * Math.PI * 2;
      const rib = 1 + 0.16 * Math.cos(a * ribs) * 0.5;
      const rad = r * rib;
      const cA = Math.cos(a), sA = Math.sin(a);
      const px = cx + (nx * cA + bx * sA) * rad;
      const py = cy + ny * cA * rad;
      const pz = cz + (nz * cA + bz * sA) * rad;
      tmpC.copy(base).multiplyScalar(0.8 + 0.18 * Math.cos(a * ribs));
      row.push(b.vertex(px, py, pz, tmpC, nx * cA + bx * sA, ny * cA, nz * cA + bz * sA));
    }
    grid.push(row);
  }
  for (let j = 0; j < rings; j++)
    for (let i = 0; i < segs; i++) {
      const i1 = (i + 1) % segs;
      b.quad(grid[j][i], grid[j + 1][i], grid[j + 1][i1], grid[j][i1]);
    }
}

/** Add a tiny 3D cupped desert cactus flower blossom. */
function cactusBloom(b: MeshBuilder, x: number, y: number, z: number, radius: number, petalCol: THREE.Color) {
  const heart = b.vertex(x, y + radius * 0.22, z, col('#ffd54a'));
  const ring: number[] = [];
  for (let k = 0; k < 10; k++) {
    const a = (k / 10) * Math.PI * 2;
    const rr = k % 2 === 0 ? radius : radius * 0.48;
    ring.push(b.vertex(x + Math.cos(a) * rr, y + (k % 2 === 0 ? radius * 0.45 : radius * 0.15), z + Math.sin(a) * rr, petalCol));
  }
  for (let k = 0; k < 10; k++) {
    b.tri(heart, ring[(k + 1) % 10], ring[k]);
    b.tri(heart, ring[k], ring[(k + 1) % 10]);
  }
}

/** Desert cacti: 0 = saguaro with curved ribbed arms, 1 = barrel cactus with flower crown, 2 = prickly pear. */
export function makeCactus(seed: number, kind: 0 | 1 | 2): THREE.BufferGeometry {
  const r = new Rand(seed);
  const b = new MeshBuilder();
  const green = new THREE.Color('#6b9a4e');
  if (kind === 0) {
    const h = r.range(0.17, 0.22);
    cactusLimb(b, 0.017, h, compose(0, 0, 0), green, 10);
    const arms = 2 + (r.chance(0.35) ? 1 : 0);
    for (let i = 0; i < arms; i++) {
      const a = i === 0 ? 0 : i === 1 ? Math.PI : Math.PI / 2;
      const ay = h * (i === 0 ? r.range(0.36, 0.46) : r.range(0.48, 0.6));
      const reach = 0.036;
      const ca = Math.cos(a), sa = Math.sin(a);
      cactusElbow(b, ca * 0.01, ay, sa * 0.01, a, reach, 0.0115, green, 8);
      cactusLimb(b, 0.0115, h * r.range(0.28, 0.42), compose(ca * (0.01 + reach), ay + reach * 0.72, sa * (0.01 + reach)), green, 8);
    }
    if (r.chance(0.55)) cactusBloom(b, 0, h + 0.016, 0, 0.008, col('#faf3e3'));
  } else if (kind === 1) {
    const g = new THREE.SphereGeometry(0.03, 24, 12);
    g.scale(1, 0.85, 1);
    g.translate(0, 0.022, 0);
    const p = g.getAttribute('position');
    for (let i = 0; i < p.count; i++) {
      const x = p.getX(i), z = p.getZ(i);
      const k = 1 + 0.1 * Math.cos(Math.atan2(z, x) * 14);
      p.setX(i, x * k);
      p.setZ(i, z * k);
    }
    g.computeVertexNormals();
    b.addGeometry(g, compose(0, 0, 0), (x, _y, z, out) => {
      out.set('#7a9e4c').multiplyScalar(0.8 + 0.2 * Math.cos(Math.atan2(z, x) * 14));
    });
    g.dispose();
    const spine = new THREE.ConeGeometry(0.0008, 0.0075, 3, 1, true);
    spine.translate(0, 0.00375, 0);
    const out = new THREE.Vector3(), up = new THREE.Vector3(0, 1, 0), q = new THREE.Quaternion();
    for (let k = 0; k < 14; k++) {
      const a = (k / 14) * Math.PI * 2;
      for (let th = 0.38; th < 1.85; th += 0.34) {
        out.set(Math.sin(th) * Math.cos(a), Math.cos(th) * 0.85, Math.sin(th) * Math.sin(a)).normalize();
        q.setFromUnitVectors(up, out);
        const pos = new THREE.Vector3(Math.sin(th) * Math.cos(a) * 0.033, 0.022 + Math.cos(th) * 0.028, Math.sin(th) * Math.sin(a) * 0.033);
        b.addGeometry(spine, new THREE.Matrix4().compose(pos, q, new THREE.Vector3(1, 1, 1)), new THREE.Color('#e9cf8f'));
      }
    }
    spine.dispose();
    const crownCol = col(r.chance(0.5) ? '#f4c73e' : '#ec7050');
    for (let i = 0; i < 6; i++) {
      const a = (i / 6) * Math.PI * 2;
      cactusBloom(b, Math.cos(a) * 0.0095, 0.048, Math.sin(a) * 0.0095, 0.0068, crownCol);
    }
  } else {
    // Prickly pear: flat oval pads stacked at angles, with red fruits.
    const pads: [number, number, number, number][] = [[0, 0.03, 0, 0]];
    for (let i = 0; i < 4; i++) {
      const parent = pads[r.int(pads.length)];
      const a = r.range(-0.9, 0.9);
      pads.push([parent[0] + Math.sin(a) * 0.03, parent[1] + 0.035, parent[2] + r.range(-0.006, 0.006), a]);
    }
    for (const [x, y, z, a] of pads) {
      const pad = smoothSphere(0.022, 1);
      pad.scale(0.85, 1, 0.28);
      b.addGeometry(pad, compose(x, y, z, 0, r.range(-0.5, 0.5), a), (px, py, _pz, out) => {
        out.set('#6a9a48');
        if (Math.sin(px * 700 + py * 900) > 0.92) out.set('#efe2b8');
      });
      pad.dispose();
      if (r.chance(0.5)) {
        const fruit = smoothSphere(0.005, 1);
        b.addGeometry(fruit, compose(x + Math.sin(a) * 0.02, y + Math.cos(a) * 0.022, z, 0, 0, 0, 0.8, 1.2, 0.8), new THREE.Color('#b8304a'));
        fruit.dispose();
      }
    }
  }
  return b.build(false);
}

// ---------------------------------------------------------------------------
// The expansions' looks: oasis palms, swamp & lake water plants, dead snags and willow.
// ---------------------------------------------------------------------------

/** A strip of quads, both faces, through a list of centre points with a half-width at each. */
function ribbon(b: MeshBuilder, pts: THREE.Vector3[], side: THREE.Vector3[], colors: THREE.Color[], droop = 0) {
  const L: number[] = [], R: number[] = [], L2: number[] = [], R2: number[] = [];
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i], s = side[i];
    const dy = -droop * s.length();
    L.push(b.vertex(p.x + s.x, p.y + s.y + dy, p.z + s.z, colors[i]));
    R.push(b.vertex(p.x - s.x, p.y - s.y + dy, p.z - s.z, colors[i]));
    L2.push(b.vertex(p.x + s.x, p.y + s.y + dy, p.z + s.z, colors[i], 0, -1, 0));
    R2.push(b.vertex(p.x - s.x, p.y - s.y + dy, p.z - s.z, colors[i], 0, -1, 0));
  }
  for (let i = 0; i + 1 < pts.length; i++) {
    b.quad(L[i], R[i], R[i + 1], L[i + 1]);
    b.quad(R2[i], L2[i], L2[i + 1], R2[i + 1]);
  }
}

/** A date palm: a ringed trunk curving up out of the sand, a crown of arching fronds, and dates under it. */
export function makePalm(seed: number, noise: Noise): THREE.BufferGeometry {
  const r = new Rand(seed);
  const b = new MeshBuilder();
  const h = r.range(0.36, 0.46);
  const lean = r.range(0.04, 0.09);
  const bark = col('#8c6c4a'), barkDark = col('#5a4330');
  const at = (t: number) => new THREE.Vector3(lean * t * t, h * t, 0);
  const segs = 7, rings = 14;
  for (let j = 0; j <= rings; j++) {
    const t = j / rings;
    const c = at(t);
    const rad = 0.014 * (1 - t * 0.35) * (1 + (j % 2) * 0.12);
    for (let i = 0; i < segs; i++) {
      const a = (i / segs) * Math.PI * 2;
      b.vertex(c.x + Math.cos(a) * rad, c.y, c.z + Math.sin(a) * rad, tmpC.copy(barkDark).lerp(bark, (j % 2) * 0.6 + 0.2), Math.cos(a), 0, Math.sin(a));
    }
  }
  for (let j = 0; j < rings; j++)
    for (let i = 0; i < segs; i++) {
      const a = j * segs + i, a1 = j * segs + ((i + 1) % segs);
      const c = (j + 1) * segs + i, c1 = (j + 1) * segs + ((i + 1) % segs);
      b.quad(a, a1, c1, c);
    }
  const crown = at(1);
  const fronds = 9 + r.int(3);
  const base = col('#3f7428'), mid = col('#5f9a34'), tip = col('#a7c95a');
  const dryBase = col('#7a6236'), dryTip = col('#b39a5e');
  const rachisCol = col('#6f8a3a');
  const UPV = new THREE.Vector3(0, 1, 0);
  for (let k = 0; k < fronds + 2; k++) {
    const dead = k >= fronds;
    const yaw = dead ? r.range(0, Math.PI * 2) : (k / fronds) * Math.PI * 2 + r.range(-0.2, 0.2);
    const len = dead ? r.range(0.11, 0.14) : r.range(0.18, 0.23);
    const up = dead ? -1.05 : k % 3 === 0 ? r.range(0.7, 0.95) : r.range(0.25, 0.55);
    const dir = new THREE.Vector3(Math.cos(yaw), 0, Math.sin(yaw));
    const across = new THREE.Vector3(-dir.z, 0, dir.x);
    const n = 12;
    const spine: THREE.Vector3[] = [];
    for (let i = 0; i <= n; i++) {
      const t = i / n;
      const droopT = dead ? 0.15 * t * t : 0.9 * t * t;
      spine.push(crown.clone().addScaledVector(dir, len * t * Math.cos(up * (1 - t))).add(new THREE.Vector3(0, len * (Math.sin(up) * t - droopT), 0)));
    }
    const pointAt = (u: number) => {
      const f = Math.min(n - 1e-6, Math.max(0, u * n));
      const i = Math.floor(f);
      return spine[i].clone().lerp(spine[i + 1], f - i);
    };
    const rc = dead ? dryBase : rachisCol;
    ribbon(b, spine, spine.map((_, i) => across.clone().multiplyScalar(0.0022 * (1 - (i / n) * 0.7))), spine.map(() => rc));
    const count = dead ? 8 : 13;
    for (let j = 1; j < count * 2; j++) {
      const sd = j % 2 ? 1 : -1;
      const u = 0.08 + (j / (count * 2)) * 0.9;
      const o = pointAt(u);
      const tangent = pointAt(Math.min(1, u + 0.02)).sub(pointAt(Math.max(0, u - 0.02))).normalize();
      const out = new THREE.Vector3().crossVectors(tangent, UPV).normalize().multiplyScalar(-sd);
      if (!isFinite(out.x)) out.copy(across).multiplyScalar(sd);
      const sweep = 0.55 + u * 0.35;
      const d = out.multiplyScalar(Math.cos(sweep)).addScaledVector(tangent, Math.sin(sweep)).add(new THREE.Vector3(0, dead ? -0.6 : -0.32 - u * 0.25, 0)).normalize();
      const ll = (dead ? 0.04 : 0.062) * Math.pow(Math.sin(Math.PI * Math.min(1, u * 1.25 + 0.05)), 0.55) * r.range(0.85, 1.1);
      const w = 0.0062 * (dead ? 0.7 : 1);
      const c0 = new THREE.Color().copy(dead ? dryBase : base).lerp(dead ? dryTip : mid, Math.min(1, u * 1.8));
      const c1 = new THREE.Color().copy(dead ? dryTip : mid).lerp(dead ? dryTip : tip, Math.max(0, u * 1.4 - 0.3));
      const pts = [o, o.clone().addScaledVector(d, ll * 0.5).add(new THREE.Vector3(0, -ll * 0.08, 0)), o.clone().addScaledVector(d, ll).add(new THREE.Vector3(0, -ll * 0.22, 0))];
      ribbon(b, pts, [tangent.clone().multiplyScalar(w * 0.5), tangent.clone().multiplyScalar(w * 0.42), tangent.clone().multiplyScalar(0.0004)], [c0, c0.clone().lerp(c1, 0.5), c1]);
    }
  }
  for (let k = 0; k < 3; k++) {
    const a = r.range(0, Math.PI * 2);
    const bunch = smoothSphere(0.012, 1);
    bunch.scale(1, 1.4, 1);
    displace(bunch, (x, y, z) => noise.noise3(x * 300, y * 300 + seed, z * 300) * 0.002);
    b.addGeometry(bunch, compose(crown.x + Math.cos(a) * 0.016, crown.y - 0.018, crown.z + Math.sin(a) * 0.016), col(k % 2 ? '#a05a26' : '#7e4220'));
    bunch.dispose();
  }
  return b.build(false);
}

/** Bulrushes: a clump of stems, some carrying their brown heads, and long arching blades. */
export function makeReeds(seed: number): THREE.BufferGeometry {
  const r = new Rand(seed);
  const b = new MeshBuilder();
  const low = col('#4d6a2a'), high = col('#a7b45c'), head = col('#5e3a20');
  const stems = 7 + r.int(4);
  for (let i = 0; i < stems; i++) {
    const x = r.range(-0.014, 0.014), z = r.range(-0.014, 0.014);
    const h = r.range(0.08, 0.135);
    const lx = r.range(-0.01, 0.01), lz = r.range(-0.01, 0.01);
    const pts: THREE.Vector3[] = [], side: THREE.Vector3[] = [], cols: THREE.Color[] = [];
    const a = r.range(0, Math.PI);
    for (let s = 0; s <= 4; s++) {
      const t = s / 4;
      pts.push(new THREE.Vector3(x + lx * t * t, h * t, z + lz * t * t));
      side.push(new THREE.Vector3(Math.cos(a), 0, Math.sin(a)).multiplyScalar(0.0013 * (1 - t * 0.5)));
      cols.push(new THREE.Color().copy(low).lerp(high, t));
    }
    ribbon(b, pts, side, cols);
    if (i % 3 === 0) {
      const cat = new THREE.CylinderGeometry(0.0032, 0.0032, 0.022, 6);
      b.addGeometry(cat, compose(x + lx * 0.8, h * 0.84, z + lz * 0.8), head);
      cat.dispose();
    }
  }
  for (let i = 0; i < 5; i++) {
    const a = r.range(0, Math.PI * 2);
    const dir = new THREE.Vector3(Math.cos(a), 0, Math.sin(a));
    const across = new THREE.Vector3(-dir.z, 0, dir.x);
    const h = r.range(0.07, 0.1), out = r.range(0.02, 0.04);
    const pts: THREE.Vector3[] = [], side: THREE.Vector3[] = [], cols: THREE.Color[] = [];
    for (let s = 0; s <= 5; s++) {
      const t = s / 5;
      pts.push(new THREE.Vector3(dir.x * out * t * t, (h * Math.sin(t * 1.4)) / Math.sin(1.4), dir.z * out * t * t));
      side.push(across.clone().multiplyScalar(0.003 * (1 - t * 0.85)));
      cols.push(new THREE.Color().copy(low).lerp(high, t * 0.8));
    }
    ribbon(b, pts, side, cols);
  }
  return b.build(false);
}

/** Lily pads floating in a cluster with rolled rims and a 2-tier lotus blossom. */
export function makeLilyPads(seed: number): THREE.BufferGeometry {
  const r = new Rand(seed);
  const b = new MeshBuilder();
  const n = 3 + r.int(3);
  for (let k = 0; k < n; k++) {
    const cx = r.range(-0.03, 0.03), cz = r.range(-0.03, 0.03);
    const rad = r.range(0.0095, 0.0165);
    const notch = r.range(0, Math.PI * 2);
    const c = new THREE.Color().copy(col('#4a7a2c')).lerp(col('#88b04a'), r.next());
    const rimC = c.clone().multiplyScalar(0.84);
    const centre = b.vertex(cx, 0.001, cz, c);
    const mid: number[] = [];
    const rim: number[] = [];
    for (let i = 0; i <= 12; i++) {
      const a = notch + 0.35 + (i / 12) * (Math.PI * 2 - 0.7);
      mid.push(b.vertex(cx + Math.cos(a) * rad * 0.82, 0.0007, cz + Math.sin(a) * rad * 0.82, c));
      // Rolled outer edge catches crisp specular rim light on still lake water.
      rim.push(b.vertex(cx + Math.cos(a) * rad, 0.0022, cz + Math.sin(a) * rad, rimC));
    }
    for (let i = 0; i < 12; i++) {
      b.tri(centre, mid[i + 1], mid[i]);
      b.quad(mid[i], mid[i + 1], rim[i + 1], rim[i]);
    }
    if (k === 0 && r.chance(0.75)) {
      const pink = r.chance(0.55);
      const outerC = col(pink ? '#f2a8be' : '#f4eee0');
      const innerC = col(pink ? '#fad2df' : '#fffcf4');
      for (let p = 0; p < 6; p++) {
        const petal = new THREE.ConeGeometry(0.0028, 0.0085, 4);
        const a = (p / 6) * Math.PI * 2;
        b.addGeometry(petal, compose(cx + Math.cos(a) * 0.0028, 0.0038, cz + Math.sin(a) * 0.0028, Math.sin(a) * 0.65, 0, -Math.cos(a) * 0.65), outerC);
        petal.dispose();
      }
      for (let p = 0; p < 4; p++) {
        const petal = new THREE.ConeGeometry(0.0022, 0.007, 4);
        const a = (p / 4) * Math.PI * 2 + 0.4;
        b.addGeometry(petal, compose(cx + Math.cos(a) * 0.0014, 0.0052, cz + Math.sin(a) * 0.0014, Math.sin(a) * 0.25, 0, -Math.cos(a) * 0.25), innerC);
        petal.dispose();
      }
      const heart = smoothSphere(0.0019, 0);
      b.addGeometry(heart, compose(cx, 0.0056, cz), col('#f6ce4a'));
      heart.dispose();
    }
  }
  return b.build(false);
}

/** A dead tree standing in the swamp: silvered wood, broken limbs, and moss hanging in strands. */
export function makeSnag(seed: number, noise: Noise): THREE.BufferGeometry {
  const r = new Rand(seed);
  const b = new MeshBuilder();
  b.surfaceId = SURFACE.timber;
  const wood = col('#c3bcb3'), dark = col('#9f9992'), mossC = col('#8d9a58');
  const h = r.range(0.2, 0.3);
  const lean = r.range(-0.18, 0.18);
  const shade = (x: number, y: number, z: number, out: THREE.Color) => {
    out.copy(dark).lerp(wood, 0.45 + 0.55 * (noise.noise3(x * 90 + seed, y * 30, z * 90) * 0.5 + 0.5));
    if (y < 0.03) out.lerp(dark, 0.6 * (1 - y / 0.03));
  };
  const trunk = new THREE.CylinderGeometry(0.009, 0.026, h, 8, 5, true);
  displace(trunk, (x, y, z) => noise.noise3(x * 80, y * 40 + seed, z * 80) * 0.004);
  b.addGeometry(trunk, compose(lean * h * 0.5, h * 0.5, 0, 0, 0, -lean), shade);
  trunk.dispose();
  for (let i = 0; i < 4; i++) {
    const a = (i / 4) * Math.PI * 2 + r.range(-0.3, 0.3);
    const root = new THREE.ConeGeometry(0.012, 0.05, 5, 1, true);
    b.addGeometry(root, compose(Math.cos(a) * 0.018, 0.004, Math.sin(a) * 0.012, 0, -a, 1.25), shade);
    root.dispose();
  }
  const limbs = 4 + r.int(3);
  for (let i = 0; i < limbs; i++) {
    const t = r.range(0.45, 0.85);
    const a = r.range(0, Math.PI * 2);
    const len = r.range(0.07, 0.13) * (1.2 - t);
    const tilt = r.range(0.6, 1.1);
    const x0 = lean * h * t, y0 = h * t;
    b.surfaceId = SURFACE.timber;
    const limb = new THREE.CylinderGeometry(0.0025, 0.0065, len, 5, 1, true);
    limb.translate(0, len / 2, 0);
    b.addGeometry(limb, compose(x0, y0, 0, 0, -a, tilt), shade);
    limb.dispose();
    const ex = x0 + Math.cos(a) * Math.sin(tilt) * len, ey = y0 + Math.cos(tilt) * len, ez = Math.sin(a) * Math.sin(tilt) * len;
    for (let k = 0; k < 2; k++) {
      const u = r.range(0.5, 0.9);
      const sx = x0 + (ex - x0) * u, sy = y0 + (ey - y0) * u, sz = ez * u;
      const ta = a + r.range(-0.9, 0.9), tl = len * r.range(0.4, 0.65), tt = tilt * r.range(0.4, 0.8);
      const twig = new THREE.CylinderGeometry(0.0009, 0.0026, tl, 4, 1, true);
      twig.translate(0, tl / 2, 0);
      b.addGeometry(twig, compose(sx, sy, sz, 0, -ta, tt), shade);
      twig.dispose();
    }
    b.surfaceId = SURFACE.plain;
    for (let k = 0; k < 2; k++) {
      const u = r.range(0.4, 1);
      const sx = x0 + (ex - x0) * u, sy = y0 + (ey - y0) * u, sz = ez * u;
      const drop = r.range(0.03, 0.06);
      const pts = [0, 1, 2, 3].map((j) => new THREE.Vector3(sx + Math.sin(j) * 0.002, sy - (drop * j) / 3, sz));
      const side = pts.map((_, j) => new THREE.Vector3(Math.cos(a + 1.57), 0, Math.sin(a + 1.57)).multiplyScalar(0.0035 * (1 - j / 4)));
      ribbon(b, pts, side, pts.map((_, j) => new THREE.Color().copy(mossC).multiplyScalar(1 - j * 0.08)));
    }
  }
  return b.build(false);
}

/** A weeping willow: a root-flared gnarled trunk, soft leafy crown and notched hanging garlands. */
export function makeWillow(seed: number, noise: Noise): THREE.BufferGeometry {
  const r = new Rand(seed);
  const b = new MeshBuilder();
  const h = r.range(0.3, 0.36);
  const trunk = new THREE.CylinderGeometry(0.014, 0.028, h * 0.6, 8, 4, true);
  const tp = trunk.getAttribute('position');
  for (let i = 0; i < tp.count; i++) {
    const x = tp.getX(i), y = tp.getY(i), z = tp.getZ(i);
    const t = (y + h * 0.3) / (h * 0.6);
    const flare = Math.max(0, 1 - t * 3.5);
    const k = 1 + flare * flare * (0.2 + 0.18 * Math.cos(Math.atan2(z, x) * 4)) + noise.noise3(x * 60, y * 20 + seed, z * 60) * 0.14;
    tp.setXYZ(i, x * k, y, z * k);
  }
  trunk.computeVertexNormals();
  b.addGeometry(trunk, compose(0, h * 0.3, 0, 0, 0, r.range(-0.1, 0.1)), (_x, y, _z, out) => out.copy(col('#4e3a28')).lerp(col('#6f5a44'), y * 4));
  trunk.dispose();
  const leafDeep = col('#4f7a2a'), leaf = col('#8fb44a'), leafTip = col('#cad974');
  const top = h * 0.72;
  for (let i = 0; i < 8; i++) {
    const u = r.range(0, Math.PI * 2), d = r.range(0, 0.065);
    const sph = smoothSphere(r.range(0.056, 0.08), 1);
    sph.scale(1.1, 0.7, 1.05);
    displace(sph, (x, y, z) => noise.noise3(x * 34 + i, y * 34 + seed, z * 34) * 0.011);
    b.addGeometry(sph, compose(Math.cos(u) * d, top + r.range(0, 0.042), Math.sin(u) * d), (_x, y, _z, out) => out.copy(leafDeep).lerp(leaf, Math.min(1, (y - top + 0.05) / 0.12)));
    sph.dispose();
  }
  // Leaf-notched weeping willow garlands cascading down around the crown.
  const strands = 46;
  for (let i = 0; i < strands; i++) {
    const a = (i / strands) * Math.PI * 2 + r.range(-0.06, 0.06);
    const rad = r.range(0.08, 0.13);
    const y0 = top + r.range(-0.01, 0.05);
    const len = r.range(0.14, 0.2);
    const dir = new THREE.Vector3(Math.cos(a), 0, Math.sin(a));
    const across = new THREE.Vector3(-dir.z, 0, dir.x);
    const pts: THREE.Vector3[] = [], side: THREE.Vector3[] = [], cols: THREE.Color[] = [];
    for (let s = 0; s <= 6; s++) {
      const t = s / 6;
      const notch = s === 0 || s === 6 ? 0.35 : s % 2 === 1 ? 1.15 : 0.55;
      pts.push(new THREE.Vector3(dir.x * (rad + 0.02 * Math.sin(t * 2)), y0 - len * t, dir.z * (rad + 0.02 * Math.sin(t * 2))));
      side.push(across.clone().multiplyScalar(0.0075 * (1 - t * 0.52) * notch));
      cols.push(new THREE.Color().copy(leaf).lerp(leafTip, t));
    }
    ribbon(b, pts, side, cols);
  }
  const g = b.build(false);
  softenNormals(g, (_x, y) => (y > h * 0.4 ? v3(0, top, 0) : v3(0, y, 0)), 0.6);
  return g;
}
